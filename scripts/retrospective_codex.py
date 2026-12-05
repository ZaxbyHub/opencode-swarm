"""Bounded, structural-only reader for explicitly selected Codex rollout JSONL."""

from __future__ import annotations

import json
import os
import stat
import time
from pathlib import Path

from retrospective_common import SourceError, safe_id

MAX_FILE_BYTES = 64 * 1024 * 1024
MAX_LINE_BYTES = 262_144
MAX_CHILDREN = 32
MAX_SOURCE_SECONDS = 10
ROLES = {"user", "assistant", "system"}
STATUSES = {"pending", "running", "completed", "error", "success", "failed"}


def _open_regular(path):
    """Open only a regular, non-symlink file; callers own and close the fd."""
    if not isinstance(path, (str, os.PathLike)):
        raise SourceError("source_unavailable")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    fd = None
    try:
        before = os.stat(path, follow_symlinks=False)
        reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
        if (not stat.S_ISREG(before.st_mode)
                or (reparse_flag and getattr(before, "st_file_attributes", 0) & reparse_flag)):
            raise SourceError("source_unavailable")
        fd = os.open(path, flags)
        after = os.fstat(fd)
        if (not stat.S_ISREG(after.st_mode)
                or (reparse_flag and getattr(after, "st_file_attributes", 0) & reparse_flag)
                or (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino)):
            raise SourceError("source_unavailable")
        return fd, after.st_size
    except SourceError:
        if fd is not None:
            os.close(fd)
        raise
    except OSError as exc:
        if fd is not None:
            os.close(fd)
        raise SourceError("source_unavailable") from exc


def _decode_line(raw):
    if not raw or len(raw) > MAX_LINE_BYTES or not raw.endswith(b"\n"):
        return None
    try:
        value = json.loads(raw)
    except (ValueError, RecursionError, UnicodeDecodeError):
        return None
    return value if isinstance(value, dict) else None


def _new_message(message_id, role, sequence):
    return {"id": message_id, "role": role, "sequence": sequence}


def _status(item):
    value = item.get("status")
    return value if isinstance(value, str) and value in STATUSES else None


def _has_nonempty_content(item):
    content = item.get("content")
    if isinstance(content, str):
        return bool(content.strip())
    if isinstance(content, list):
        for block in content:
            if isinstance(block, str) and block.strip():
                return True
            if isinstance(block, dict):
                text = block.get("text")
                if isinstance(text, str) and text.strip():
                    return True
    return False


def _part(parts, message_id, sequence, kind, status=None, max_parts=10_000):
    if kind not in {"allowed_observation", "tool", "compaction", "timeline", "tool_call", "tool_result"}:
        return True
    if len(parts) >= max_parts:
        return False
    item = {"message_id": message_id, "sequence": sequence, "kind": kind}
    if isinstance(status, str) and status in STATUSES:
        item["status"] = status
    parts.append(item)
    return True


def _item_kind(item_type):
    if not isinstance(item_type, str):
        return None
    normalized = item_type.casefold()
    if normalized in {"compaction", "compactionevent", "contextcompaction"}:
        return "compaction"
    if normalized in {
        "commandexecution", "functioncall", "functioncalloutput", "mcp tool call",
        "mcptoolcall", "agentmessage", "collabagenttoolcall", "customtoolcall",
        "customtoolcalloutput", "toolcall", "toolresult",
    }:
        if "output" in normalized or "result" in normalized:
            return "tool_result"
        if normalized in {"functioncall", "customtoolcall", "toolcall"}:
            return "tool_call"
        return "tool"
    return None


def _read_rollout(
    path, expected_identity=None, parent_identity=None,
    max_records=10_000, max_bytes=MAX_FILE_BYTES, deadline=None,
):
    """Read one JSONL file within fixed byte, line, record, and child bounds."""
    fd, file_size = _open_regular(path)
    truncated = file_size > max_bytes
    messages, parts, child_ids = [], [], []
    parse_failures = 0
    seen_messages = set()
    read_bytes = 0
    records_read = 0
    metadata = None
    terminal_handback = False
    try:
        with os.fdopen(fd, "rb") as handle:
            metadata_limit = min(MAX_LINE_BYTES + 1, max_bytes)
            raw = handle.readline(metadata_limit)
            if not raw or len(raw) > MAX_LINE_BYTES or len(raw) > max_bytes or not raw.endswith(b"\n"):
                raise SourceError("incomplete_identity")
            header = _decode_line(raw)
            payload = header.get("payload") if isinstance(header, dict) else None
            if not isinstance(payload, dict) or header.get("type") != "session_meta":
                raise SourceError("identity_mismatch")
            metadata = payload
            if expected_identity is not None and metadata.get("id") != expected_identity:
                raise SourceError("identity_mismatch")
            if (metadata.get("session_id") is not None
                    and metadata.get("session_id") != metadata.get("id")):
                raise SourceError("identity_mismatch")
            root_id = safe_id(metadata.get("id"))
            if root_id is None or (expected_identity is not None and root_id != expected_identity):
                raise SourceError("identity_mismatch")
            if deadline is not None and time.monotonic() >= deadline:
                raise SourceError("source_timeout")
            source = metadata.get("source")
            subagent = source.get("subagent") if isinstance(source, dict) else None
            thread_spawn = subagent.get("thread_spawn") if isinstance(subagent, dict) else None
            claims = [metadata.get("parent_thread_id")]
            if isinstance(subagent, dict):
                claims.append(subagent.get("parent_thread_id"))
            if isinstance(thread_spawn, dict):
                claims.append(thread_spawn.get("parent_thread_id"))
            claims = [claim for claim in claims if claim is not None]
            if parent_identity is None:
                if claims or subagent is not None:
                    raise SourceError("not_root")
            else:
                if (not claims or any(safe_id(claim) != parent_identity for claim in claims)):
                    raise SourceError("identity_mismatch")
            read_bytes = handle.tell()
            while records_read < max_records and read_bytes < max_bytes:
                if deadline is not None and time.monotonic() >= deadline:
                    raise SourceError("source_timeout")
                remaining_bytes = max_bytes - read_bytes
                raw = handle.readline(min(MAX_LINE_BYTES + 1, remaining_bytes))
                if not raw:
                    break
                read_bytes += len(raw)
                if len(raw) > MAX_LINE_BYTES or len(raw) > remaining_bytes or not raw.endswith(b"\n"):
                    truncated = True
                    break
                record = _decode_line(raw)
                records_read += 1
                if record is None:
                    parse_failures += 1
                    continue
                record_type = record.get("type")
                ordinal = record.get("ordinal")
                sequence = ordinal if type(ordinal) is int and 0 <= ordinal < 2**63 else records_read
                if record_type == "compacted":
                    truncated = not _part(
                        parts, f"codex-record-{records_read}", sequence, "compaction",
                        max_parts=max_records,
                    ) or truncated
                    continue
                payload = record.get("payload")
                if not isinstance(payload, dict):
                    continue
                item_type = None
                item = None
                if record_type == "event_msg" and isinstance(payload.get("type"), str):
                    if payload.get("type") in {"task_started", "turn_started"}:
                        terminal_handback = False
                if record_type == "response_item":
                    item = payload
                    item_type = item.get("type")
                elif record_type == "event_msg" and payload.get("type") == "item_completed":
                    item = payload.get("item")
                    if isinstance(item, dict):
                        item_type = item.get("type")
                        if item_type == "AgentMessage":
                            terminal_handback = (
                                item.get("phase") == "final_answer"
                                and _has_nonempty_content(item)
                            )
                if not isinstance(item, dict):
                    continue

                item_id = safe_id(item.get("id"))
                if item_id is None:
                    # Stable synthetic IDs contain only the bounded record index.
                    item_id = f"codex-record-{records_read}"
                role = item.get("role")
                if item_type == "message":
                    role = role if isinstance(role, str) and role in ROLES else "other"
                    if item_id not in seen_messages:
                        messages.append(_new_message(item_id, role, sequence))
                        seen_messages.add(item_id)
                    content = item.get("content")
                    if (record_type == "response_item" and role == "assistant"
                            and item.get("phase") == "final_answer"):
                        terminal_handback = _has_nonempty_content(item)
                    if isinstance(content, list):
                        for block in content:
                            if not isinstance(block, dict):
                                continue
                            block_type = block.get("type")
                            if isinstance(block_type, str) and block_type in {"text", "input_text", "output_text"}:
                                truncated = not _part(parts, item_id, sequence, "allowed_observation", max_parts=max_records) or truncated
                            elif isinstance(block_type, str) and block_type in {"tool_call", "function_call", "custom_tool_call"}:
                                truncated = not _part(parts, item_id, sequence, "tool_call", _status(block), max_records) or truncated
                            elif isinstance(block_type, str) and block_type in {"tool_result", "function_call_output", "custom_tool_call_output"}:
                                truncated = not _part(parts, item_id, sequence, "tool_result", _status(block), max_records) or truncated
                else:
                    if isinstance(role, str) and role in ROLES and item_id not in seen_messages:
                        messages.append(_new_message(item_id, role, sequence))
                        seen_messages.add(item_id)
                    kind = _item_kind(item_type)
                    if kind:
                        truncated = not _part(parts, item_id, sequence, kind, _status(item), max_records) or truncated
                    if (record_type == "event_msg" and payload.get("type") == "item_completed"
                            and isinstance(item_type, str)
                            and item_type.casefold() == "collabagenttoolcall"):
                        receiver_values = []
                        if item.get("receiver_thread_id") is not None:
                            receiver_values.append(item.get("receiver_thread_id"))
                        plural = item.get("receiver_thread_ids")
                        if isinstance(plural, str):
                            receiver_values.append(plural)
                        elif isinstance(plural, list):
                            receiver_values.extend(plural[:MAX_CHILDREN + 1])
                            if len(plural) > MAX_CHILDREN:
                                truncated = True
                        elif plural is not None:
                            parse_failures += 1
                        for raw_receiver in receiver_values:
                            receiver = safe_id(raw_receiver)
                            if receiver is None:
                                parse_failures += 1
                            elif receiver not in child_ids:
                                if len(child_ids) < MAX_CHILDREN:
                                    child_ids.append(receiver)
                                else:
                                    truncated = True
            observed_size = os.fstat(handle.fileno()).st_size
            if observed_size != file_size or observed_size > read_bytes:
                truncated = True
    except SourceError:
        raise
    except (OSError, ValueError, TypeError, RecursionError) as exc:
        raise SourceError("source_unavailable") from exc
    for part in parts:
        part["session_id"] = root_id
    return (
        root_id, messages, parts, child_ids, truncated, parse_failures,
        records_read, read_bytes, terminal_handback,
    )


def read_codex(path, identity, supplied_root, children_paths, limit):
    """Read only a verified Codex root and linked, explicitly supplied children.

    Returns structural evidence and coverage for the included JSONL records.
    """
    if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 10_000:
        raise SourceError("invalid_limit")
    if not isinstance(identity, str) or safe_id(identity) != identity:
        raise SourceError("invalid_identity")
    if supplied_root is not None and supplied_root != identity:
        raise SourceError("identity_mismatch")
    if not isinstance(children_paths, (list, tuple)) or len(children_paths) > MAX_CHILDREN:
        raise SourceError("invalid_request")

    deadline = time.monotonic() + MAX_SOURCE_SECONDS
    (root_id, messages, parts, expected_children, truncated, parse_failures,
     records_read, bytes_read, _root_handback) = _read_rollout(
        path, expected_identity=identity, max_records=limit, deadline=deadline,
    )
    included_records = records_read
    child_by_id = {}
    for child_path in children_paths:
        remaining_records = limit - records_read
        remaining_bytes = MAX_FILE_BYTES - bytes_read
        if remaining_records <= 0 or remaining_bytes <= 0:
            truncated = True
            parse_failures += 1
            continue
        try:
            (child_id, child_messages, child_parts, _nested, child_truncated,
             child_errors, child_records, child_bytes, handback) = _read_rollout(
                child_path, parent_identity=root_id,
                max_records=remaining_records, max_bytes=remaining_bytes,
                deadline=deadline,
            )
        except SourceError:
            parse_failures += 1
            # The failed read's exact byte count is intentionally not exposed.
            # Consume the remaining aggregate budget so later paths cannot
            # exceed the overall cap after a rejected file.
            bytes_read = MAX_FILE_BYTES
            truncated = True
            continue
        records_read += child_records
        bytes_read += child_bytes
        if child_truncated:
            truncated = True
        if child_id not in expected_children or child_id in child_by_id:
            parse_failures += 1
            continue
        included_records += child_records
        child_by_id[child_id] = (child_messages, child_parts, _nested, handback and not child_truncated)
        parse_failures += child_errors

    reported_children = list(expected_children)
    for child_id in expected_children:
        captured_data = child_by_id.get(child_id)
        if captured_data is None:
            continue
        for nested_id in captured_data[2]:
            if nested_id not in reported_children:
                if len(reported_children) < MAX_CHILDREN:
                    reported_children.append(nested_id)
                else:
                    truncated = True

    children = []
    for child_id in reported_children:
        captured = child_id in child_by_id and child_by_id[child_id][3]
        children.append({"session_id": child_id, "status": "captured" if captured else "missing"})
        if child_id in child_by_id:
            child_messages, child_parts, _nested, _handback = child_by_id[child_id]
            remaining_messages = max(0, limit - len(messages))
            remaining_parts = max(0, limit - len(parts))
            if len(child_messages) > remaining_messages or len(child_parts) > remaining_parts:
                truncated = True
            messages.extend(child_messages[:remaining_messages])
            parts.extend(child_parts[:remaining_parts])

    record_coverage = {
        "records_read": included_records,
        "records_total": None if truncated else included_records,
    }
    return root_id, [root_id], messages, parts, children, truncated, parse_failures, record_coverage
