"""Bounded, read-only access to ZCode session history."""

from __future__ import annotations

import hashlib
import json
import sqlite3
import time
from pathlib import Path

from retrospective_common import SourceError, safe_id, unique_id

MAX_JSON_BYTES = 262144
MAX_DEPTH = 64
MAX_QUERY_SECONDS = 10
MAX_TOTAL_BYTES = 32 * 1024 * 1024
PART_KINDS = {"text", "tool", "reasoning", "step-start", "step-finish", "compaction", "timeline"}
TOOL_STATUSES = {"completed", "error", "running", "pending"}
ROLES = {"user", "assistant", "system"}


class _Budget:
    def __init__(self, deadline):
        self.deadline = deadline
        self.bytes_read = 0

    def check(self, value=None):
        if time.monotonic() >= self.deadline:
            raise SourceError("source_limit_exceeded")
        if isinstance(value, str):
            self.bytes_read += len(value.encode("utf-8"))
            if self.bytes_read > MAX_TOTAL_BYTES:
                raise SourceError("source_limit_exceeded")


def _parse(value, budget):
    budget.check(value)
    if value is None or not isinstance(value, str) or len(value.encode("utf-8")) > MAX_JSON_BYTES:
        return None
    try:
        result = json.loads(value)
    except (ValueError, RecursionError):
        return None
    return result if isinstance(result, dict) else None


def _bounded_data(column):
    # SQLite measures blob length in bytes before sending any content to Python.
    return f"CASE WHEN length(CAST({column} AS BLOB)) <= {MAX_JSON_BYTES} THEN {column} END"


def _bounded_id(column):
    return f"CASE WHEN length(CAST({column} AS BLOB)) <= 80 THEN {column} END"


def _first_user_digest(db, session_id, limit, budget):
    query = f"SELECT {_bounded_id('id')}, {_bounded_data('data')} FROM message WHERE session_id=? ORDER BY sequence, id LIMIT ?"
    rows = db.execute(query, (session_id, limit + 1))
    for index, (message_id, raw) in enumerate(rows):
        budget.check()
        if index >= limit:
            raise SourceError("incomplete_identity")
        if safe_id(message_id) != message_id or message_id is None:
            raise SourceError("incomplete_identity")
        message = _parse(raw, budget)
        if message is None:
            raise SourceError("incomplete_identity")
        metadata = message.get("metadata")
        source = metadata.get("source") if isinstance(metadata, dict) else None
        if message.get("role") != "user" or source == "hook_context" or source == "environment":
            continue
        parts = db.execute(
            f"SELECT {_bounded_data('data')} FROM part WHERE session_id=? AND message_id=? ORDER BY sequence, id LIMIT ?",
            (session_id, message_id, limit + 1),
        )
        digest = hashlib.sha256()
        has_text = False
        for index, (part_raw,) in enumerate(parts):
            budget.check()
            if index >= limit:
                raise SourceError("incomplete_identity")
            part = _parse(part_raw, budget)
            if part is None:
                raise SourceError("incomplete_identity")
            if part.get("type") == "text" and isinstance(part.get("text"), str):
                text = part["text"].encode("utf-8")
                digest.update(len(text).to_bytes(4, "big"))
                digest.update(text)
                has_text = has_text or bool(part["text"].strip())
                budget.check()
        return digest.hexdigest() if has_text else None
    return None


def read_zcode(path, identity, directory, since, until, first_message_sha256, limit):
    """Return a scoped structural snapshot; no transcript content is returned.

    The tuple is root, candidates, messages, parts, children, truncated,
    parse_failures. Time bounds are inclusive epoch milliseconds.
    """
    if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 10000:
        raise SourceError("invalid_limit")
    if identity is not None and safe_id(identity) != identity:
        raise SourceError("invalid_identity")
    deadline = time.monotonic() + MAX_QUERY_SECONDS
    budget = _Budget(deadline)
    try:
        db = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True, timeout=1)
        db.set_progress_handler(lambda: int(time.monotonic() >= deadline), 1000)
        try:
            db.execute("PRAGMA query_only=ON")
            db.execute("BEGIN")
            candidates = []
            if identity:
                current = identity
                seen = set()
                for _ in range(MAX_DEPTH):
                    budget.check()
                    if current in seen:
                        raise SourceError("identity_cycle")
                    seen.add(current)
                    row = db.execute(f"SELECT {_bounded_id('parent_id')}, parent_id IS NULL FROM session WHERE id=?", (current,)).fetchone()
                    if row is None:
                        raise SourceError("missing_identity")
                    parent = row[0]
                    if row[1]:
                        candidates = [current]
                        break
                    if parent is None or safe_id(parent) != parent:
                        raise SourceError("invalid_identity")
                    current = parent
                else:
                    raise SourceError("identity_depth_exceeded")
            else:
                if not isinstance(directory, str) or not directory or not isinstance(since, int) or not isinstance(until, int) or since > until:
                    raise SourceError("invalid_selection")
                if not isinstance(first_message_sha256, str) or len(first_message_sha256) != 64 or any(c not in "0123456789abcdef" for c in first_message_sha256):
                    raise SourceError("invalid_selection")
                normalized = directory.replace("\\", "/").rstrip("/")
                rows = db.execute(
                    f"SELECT {_bounded_id('id')} FROM session WHERE parent_id IS NULL AND replace(directory, char(92), '/')=? AND time_created BETWEEN ? AND ? ORDER BY id LIMIT ?",
                    (normalized, since, until, limit + 1),
                ).fetchall()
                if len(rows) > limit:
                    raise SourceError("incomplete_identity")
                for (candidate,) in rows:
                    budget.check()
                    if candidate is None or safe_id(candidate) != candidate:
                        raise SourceError("invalid_identity")
                    if _first_user_digest(db, candidate, limit, budget) == first_message_sha256:
                        candidates.append(candidate)
            root = unique_id(candidates)
            if root is None:
                return None, candidates, [], [], [], False, 0

            sessions = [root]
            children = []
            seen = {root}
            truncated = False
            index = 0
            while index < len(sessions):
                budget.check()
                parent = sessions[index]
                index += 1
                rows = db.execute(f"SELECT {_bounded_id('id')} FROM session WHERE parent_id=? ORDER BY id LIMIT ?", (parent, limit + 1)).fetchall()
                for (child,) in rows:
                    budget.check()
                    if child is None or safe_id(child) != child or child in seen:
                        truncated = True
                        continue
                    if len(sessions) >= limit:
                        truncated = True
                        break
                    seen.add(child)
                    sessions.append(child)
                    children.append({"session_id": child, "status": "missing"})
                if len(rows) > limit:
                    truncated = True
            messages, parts = [], []
            message_count = 0
            part_count = 0
            parse_failures = 0
            child_status = {child["session_id"]: child for child in children}
            for session_id in sessions:
                budget.check()
                child = child_status.get(session_id)
                rows = db.execute(
                    f"SELECT {_bounded_id('id')}, sequence, {_bounded_data('data')} FROM message WHERE session_id=? ORDER BY sequence, id LIMIT ?",
                    (session_id, max(0, limit - message_count) + 1),
                )
                for message_id, sequence, raw in rows:
                    budget.check()
                    if message_count >= limit:
                        truncated = True
                        if child is not None:
                            child["status"] = "missing"
                        break
                    message_count += 1
                    message = _parse(raw, budget)
                    role = message.get("role") if message is not None else None
                    if child is not None and (message is None or role in ("user", "assistant")):
                        child["status"] = "missing"
                    assistant = isinstance(message, dict) and message.get("role") == "assistant"
                    timestamp = message.get("time") if isinstance(message, dict) else None
                    completed = isinstance(timestamp, dict) and timestamp.get("completed") is not None
                    has_text = False
                    valid_id = safe_id(message_id)
                    if message is None or valid_id is None or valid_id != message_id or not isinstance(sequence, int):
                        parse_failures += 1
                        messages.append({"id": valid_id, "role": "other", "sequence": sequence if isinstance(sequence, int) else None})
                        # Continue reading parts for parseable identifiers, so coverage
                        # includes every row actually consumed even on malformed JSON.
                        if valid_id is None:
                            truncated = True
                            continue
                    else:
                        messages.append({"id": message_id, "role": role if isinstance(role, str) and role in ROLES else "other", "sequence": sequence})
                    records = db.execute(
                        f"SELECT sequence, {_bounded_data('data')} FROM part WHERE session_id=? AND message_id=? ORDER BY sequence, id LIMIT ?",
                        (session_id, message_id, max(0, limit - part_count) + 1),
                    )
                    for part_sequence, part_raw in records:
                        budget.check()
                        if part_count >= limit:
                            truncated = True
                            break
                        part_count += 1
                        part = _parse(part_raw, budget)
                        if part is None or not isinstance(part_sequence, int):
                            parse_failures += 1
                            parts.append({
                                "session_id": session_id, "message_id": message_id,
                                "sequence": part_sequence if isinstance(part_sequence, int) else None,
                                "kind": "other",
                            })
                            continue
                        kind = part.get("type")
                        if assistant and kind == "text" and isinstance(part.get("text"), str) and part["text"].strip():
                            has_text = True
                        if assistant and kind == "step-finish" and part.get("reason") in ("stop", "end_turn", "completed"):
                            completed = True
                        # Text contributes only a structural event. Internal
                        # reasoning is counted for coverage but never projected.
                        evidence_kind = "allowed_observation" if kind == "text" else (
                            kind if isinstance(kind, str) and kind in PART_KINDS else "other"
                        )
                        item = {
                            "session_id": session_id, "message_id": message_id,
                            "sequence": part_sequence, "kind": evidence_kind,
                        }
                        state = part.get("state")
                        status = state.get("status") if kind == "tool" and isinstance(state, dict) else None
                        if isinstance(status, str) and status in TOOL_STATUSES:
                            item["status"] = status
                        parts.append(item)
                    if child is not None and assistant and completed and has_text:
                        child["status"] = "captured"
            return root, candidates, messages, parts, children, truncated, parse_failures
        finally:
            db.close()
    except sqlite3.Error as exc:
        if time.monotonic() >= deadline:
            raise SourceError("source_limit_exceeded") from exc
        raise SourceError("source_unavailable") from exc
