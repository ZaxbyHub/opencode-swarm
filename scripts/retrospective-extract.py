#!/usr/bin/env python3
"""Extract bounded structural evidence from an explicitly selected session store."""

import argparse
import json
import os
from pathlib import Path
import re
import sys

# Extraction also runs from read-only checkouts.
sys.dont_write_bytecode = True

from retrospective_common import (
    REPORT_SCHEMA, SourceError, project_evidence, public_report, safe_id, selection,
)

MAX_RECORDS = 10_000
MAX_OUTPUT_BYTES = 262_144
MAX_FIXTURE_BYTES = 16_384
MAX_FIXTURE_RECORDS = 32
MAX_FIXTURE_CASES = 4
FIXTURE_SCHEMA = "session-retrospective-identity-fixture-v1"


def encoded(report):
    return json.dumps(report, ensure_ascii=True, separators=(",", ":")).encode("ascii") + b"\n"


def emit(report, limit):
    data = encoded(report)
    if len(data) > limit:
        observations = report.get("observations")
        reduced = {
            **report, "status": "incomplete", "reason": "output_limit",
            "observations": [],
        }
        data = encoded(reduced) if observations else b""
        if not data or len(data) > limit:
            data = encoded({"schema": REPORT_SCHEMA, "status": "output_limit"})
        else:
            # The longest fitting prefix preserves provenance and counts.
            low, high = 0, len(observations)
            while low < high:
                middle = (low + high + 1) // 2
                reduced["observations"] = observations[:middle]
                candidate = encoded(reduced)
                if len(candidate) <= limit:
                    data = candidate
                    low = middle
                else:
                    high = middle - 1
        sys.stdout.buffer.write(data)
        return 2
    sys.stdout.buffer.write(data)
    return 0


def fixture_report(data, limit):
    """Adapt synthetic inputs to the production resolver and projector."""
    harness = data.get("request_harness")
    if harness is None and "selected_root" in data:
        report = selection("codex", data.get("selected_root"), None)
        rows = [data[k] for k in ("messages", "parts", "children")]
        if any(not isinstance(row, list) or len(row) > limit for row in rows):
            raise SourceError("input_limit")
        return project_evidence(report, *rows, False, 0)
    if harness == "codex":
        verified = data.get("codex_thread_id")
        supplied = data.get("supplied_root_session_id")
        report = selection(harness, verified, supplied)
        if report["status"] == "identity_mismatch":
            return report
        if data.get("codex_record", {}).get("session_id") != verified:
            raise SourceError("identity_mismatch")
        return {
            **report, "selection_basis": "verified_codex_thread_id_and_matching_codex_record",
            "ambiguity": None,
        }
    if harness == "zcode":
        verified = data.get("zcode_session_id")
        roots = data.get("root_candidates", [])
        if not isinstance(roots, list) or len(roots) > limit:
            raise SourceError("input_limit")
        qualified = [
            row.get("session_id") for row in roots
            if row.get("parent_id") is None and row.get("directory") == data.get("directory")
            and row.get("first_user_matches") is True
        ]
        return selection(harness, verified, None, qualified)
    raise SourceError("invalid_fixture")


def run_fixture(path):
    if not path.is_file():
        raise SourceError("source_unavailable")
    with path.open("rb") as source:
        raw = source.read(MAX_FIXTURE_BYTES + 1)
    if len(raw) > MAX_FIXTURE_BYTES:
        raise SourceError("input_limit")
    fixture = json.loads(raw)
    cases = fixture["cases"]
    if fixture["schema"] != FIXTURE_SCHEMA or not 1 <= len(cases) <= MAX_FIXTURE_CASES:
        raise SourceError("invalid_fixture")
    limits = fixture["limits"]
    if (type(limits["max_records"]) is not int or type(limits["max_output_bytes"]) is not int
            or not 1 <= limits["max_records"] <= MAX_FIXTURE_RECORDS
            or not 128 <= limits["max_output_bytes"] <= MAX_OUTPUT_BYTES):
        raise SourceError("invalid_fixture")
    valid_case_ids = {
        "codex-identity-wins-over-overlapping-zcode-roots",
        "zcode-unset-id-overlapping-roots-is-ambiguous",
        "supplied-root-identity-mismatch-is-refused",
        "private-markers-excluded-and-coverage-bounded",
    }
    reports = [{
        "id": case["id"],
        "report": public_report(fixture_report(case["input"], limits["max_records"]), synthetic=True),
    } for case in cases if case["id"] in valid_case_ids]
    if len(reports) != len(cases) or len({case["id"] for case in reports}) != len(cases):
        raise SourceError("invalid_fixture")
    return emit({"schema": "session-retrospective-fixture-report-v1", "cases": reports},
                limits["max_output_bytes"])


def live_report(args):
    harness = args.harness
    environment_identity = os.environ.get(
        "CODEX_THREAD_ID" if harness == "codex" else "ZCODE_SESSION_ID"
    )
    identity = environment_identity or args.session_id
    if identity and not safe_id(identity):
        raise SourceError("invalid_identity")
    if environment_identity and args.session_id and args.session_id != environment_identity:
        raise SourceError("identity_mismatch")
    source_coverage = {}
    if harness == "codex":
        if not identity:
            raise SourceError("selection_required")
        if args.root_id and args.root_id != identity:
            raise SourceError("identity_mismatch")
        from retrospective_codex import read_codex

        *data, source_coverage = read_codex(
            args.source, identity, args.root_id, args.child_rollout, args.max_records,
        )
    else:
        if args.child_rollout:
            raise SourceError("invalid_request")
        if not identity and (
            not args.directory or args.since_ms is None or args.until_ms is None
            or not 0 <= args.since_ms <= args.until_ms < 2**63
            or args.until_ms - args.since_ms > 7 * 86_400_000
            or not re.fullmatch(r"[0-9a-f]{64}", args.first_message_sha256 or "")
        ):
            raise SourceError("selection_required")
        from retrospective_sources import read_zcode

        data = read_zcode(args.source, identity, args.directory, args.since_ms,
                          args.until_ms, args.first_message_sha256, args.max_records)
    root, candidates, messages, parts, children, truncated, parse_failures = data
    if root is None and truncated:
        raise SourceError("selection_incomplete")
    report = selection(harness, root, args.root_id, candidates)
    if report["status"] != "selected":
        return report
    if harness == "codex":
        report["selection_basis"] = (
            "environment_codex_id_matches_rollout" if environment_identity
            else "explicit_session_id_matches_rollout"
        )
    else:
        report["selection_basis"] = (
            "qualified_root" if not identity else
            "environment_zcode_id_parent_chain" if environment_identity else "explicit_session_id_parent_chain"
        )
    evidence = project_evidence(report, messages, parts, children, truncated, parse_failures)
    evidence["coverage"].update(source_coverage)
    return evidence


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", type=Path, help="Run a bounded synthetic fixture")
    parser.add_argument("--harness", choices=("codex", "zcode"))
    parser.add_argument("--source", type=Path, help="Absolute rollout or SQLite path")
    parser.add_argument("--session-id", help="Explicit identity when harness environment is absent")
    parser.add_argument("--root-id", help="Expected root identity")
    parser.add_argument("--child-rollout", type=Path, action="append", default=[],
                        help="Absolute path to an explicitly selected Codex child rollout")
    parser.add_argument("--directory")
    parser.add_argument("--since-ms", type=int)
    parser.add_argument("--until-ms", type=int)
    parser.add_argument("--first-message-sha256")
    parser.add_argument("--max-records", type=int, default=MAX_RECORDS)
    parser.add_argument("--max-output-bytes", type=int, default=MAX_OUTPUT_BYTES)
    args = parser.parse_args()
    try:
        if args.fixture:
            if args.source or args.harness:
                raise SourceError("invalid_request")
            return run_fixture(args.fixture)
        if (not args.source or not args.harness or not 1 <= args.max_records <= MAX_RECORDS
                or not 128 <= args.max_output_bytes <= MAX_OUTPUT_BYTES
                or len(args.child_rollout) > 32 or not args.source.is_absolute()
                or any(not child.is_absolute() for child in args.child_rollout)
                or not args.source.is_file()):
            raise SourceError("invalid_request")
        report = live_report(args)
        exit_code = emit(public_report(report), args.max_output_bytes)
        return exit_code or (0 if report["status"].startswith("complete") else 2)
    except SourceError as error:
        emit({"schema": REPORT_SCHEMA, "status": str(error)}, MAX_OUTPUT_BYTES)
        return 2
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
        emit({"schema": REPORT_SCHEMA, "status": "invalid_source"}, MAX_OUTPUT_BYTES)
        return 2


if __name__ == "__main__":
    sys.exit(main())
