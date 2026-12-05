"""Shared identity and bounded report projection for retrospective evidence."""

import hashlib
import re

REPORT_SCHEMA = "session-retrospective-report-v1"
KINDS = frozenset({
    "allowed_observation", "tool", "compaction", "timeline",
    "step-start", "step-finish", "tool_call", "tool_result",
})
STATUSES = frozenset({"pending", "running", "completed", "error", "success", "failed"})
IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\Z", re.ASCII)
FIXTURE_ID = re.compile(
    r"(?:codex-root-[0-9]{3}|zcode-root-[a-z]|child-[a-z]|m[0-9]+)\Z", re.ASCII
)


class SourceError(Exception):
    """The source could not be safely read or bound to the request."""


def safe_id(value):
    if isinstance(value, str) and IDENTIFIER.fullmatch(value):
        return value
    return None


def unique_id(ids):
    candidates = {candidate for item in ids if (candidate := safe_id(item))}
    return next(iter(candidates)) if len(candidates) == 1 else None


def opaque_id(value):
    return "id-" + hashlib.sha256(value.encode("ascii")).hexdigest()[:32]


def public_report(report, *, synthetic=False):
    """Prevent credential-like source values from escaping via identifier fields."""
    def publish(value):
        if synthetic and FIXTURE_ID.fullmatch(value):
            return value
        return opaque_id(value)

    root = report.get("root_session_id")
    if root is not None:
        report["root_session_id"] = publish(root)
    for field in ("candidate_ids", "child_ids"):
        if field in report:
            report[field] = [publish(value) for value in report[field]]
    if coverage := report.get("coverage"):
        coverage["missing_child_ids"] = [
            publish(value) for value in coverage["missing_child_ids"]
        ]
    for observation in report.get("observations", []):
        observation["message_id"] = publish(observation["message_id"])
        if "session_id" in observation:
            observation["session_id"] = publish(observation["session_id"])
    return report


def selection(harness, verified, supplied, candidate_ids=()):
    """Choose only a verified identity or a uniquely qualified root."""
    result = {"schema": REPORT_SCHEMA, "harness": harness, "root_session_id": None}
    if verified is not None and supplied is not None and supplied != verified:
        return {
            **result, "status": "identity_mismatch",
            "reason": "supplied_root_does_not_match_verified_harness_identity",
        }
    if verified and safe_id(verified):
        return {**result, "status": "selected", "root_session_id": verified}
    ids = sorted({value for item in candidate_ids if (value := safe_id(item))})
    selected = unique_id(ids)
    return {
        **result,
        "status": "selected" if selected else ("ambiguous" if ids else "not_found"),
        "root_session_id": selected,
        "candidate_ids": ids,
        "selection_basis": "qualified_root" if selected else None,
    }


def project_evidence(report, messages, parts, children, truncated, parse_failures):
    """Project only known structural facts after successful identity selection."""
    if report["status"] != "selected":
        return report
    missing = sorted({
        value for child in children
        if child.get("status") != "captured" and (value := safe_id(child.get("session_id")))
    })
    observations = []
    for row in parts:
        kind = row.get("kind")
        message_id = safe_id(row.get("message_id"))
        sequence = row.get("sequence")
        if (not isinstance(kind, str) or kind not in KINDS or message_id is None
                or type(sequence) is not int or sequence < 0):
            continue
        event = {"kind": kind, "message_id": message_id, "sequence": sequence}
        if session_id := safe_id(row.get("session_id")):
            event["session_id"] = session_id
        status = row.get("status")
        if isinstance(status, str) and status in STATUSES:
            event["status"] = status
        observations.append(event)
    incomplete = truncated or bool(parse_failures)
    status = "incomplete" if incomplete else (
        "complete_with_missing_child" if missing else "complete"
    )
    return {
        **report, "status": status,
        "child_ids": sorted({
            value for child in children if (value := safe_id(child.get("session_id")))
        }),
        "coverage": {
            "messages_read": len(messages),
            "messages_total": None if truncated else len(messages),
            "parts_read": len(parts),
            "parts_total": None if truncated else len(parts),
            "children_seen": len(children),
            "children_captured": sum(child.get("status") == "captured" for child in children),
            "missing_child_ids": missing,
            "parse_failures": parse_failures,
        },
        "observations": observations,
    }
