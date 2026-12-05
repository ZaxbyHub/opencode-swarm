"""Run with python -m unittest discover -s tests/unit/skills -p test_retrospective_sources.py."""

from contextlib import closing
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPTS = Path(__file__).resolve().parents[3] / "scripts"
sys.path.insert(0, str(SCRIPTS))
SPEC = importlib.util.spec_from_file_location("retrospective_extract", SCRIPTS / "retrospective-extract.py")
CLI = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CLI)
from retrospective_common import opaque_id, project_evidence, selection
import retrospective_codex


def run_cli(*arguments):
    output = io.BytesIO()
    stdout = type("Output", (), {"buffer": output})()
    with patch.object(sys, "argv", ["retrospective-extract", *map(str, arguments)]):
        with patch.object(sys, "stdout", stdout), patch.dict("os.environ", {}, clear=True):
            status = CLI.main()
    return status, json.loads(output.getvalue())


class LiveSources(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)

    def make_store(self):
        path = self.root / "store #1.sqlite"
        db = sqlite3.connect(path)
        self.addCleanup(db.close)
        db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, time_created INTEGER);
            CREATE TABLE message (id TEXT, session_id TEXT, sequence INTEGER, data TEXT);
            CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, sequence INTEGER, data TEXT);
            INSERT INTO session VALUES ('ses_root', NULL, '/fixture', 100);
            INSERT INTO session VALUES ('ses_child', 'ses_root', '/fixture', 110);
            INSERT INTO session VALUES ('ses_other', NULL, '/fixture', 120);
            INSERT INTO message VALUES ('msg_root', 'ses_root', 1, '{"role":"user"}');
            INSERT INTO message VALUES ('msg_child', 'ses_child', 1, '{"role":"assistant","time":{"completed":130}}');
            INSERT INTO message VALUES ('msg_other', 'ses_other', 1, '{"role":"user"}');
            INSERT INTO part VALUES ('prt_root', 'msg_root', 'ses_root', 1,
                '{"type":"text","text":"PRIVATE-MARKER"}');
            INSERT INTO part VALUES ('prt_child', 'msg_child', 'ses_child', 1,
                '{"type":"tool","state":{"status":"completed","output":"PRIVATE-MARKER"}}');
            INSERT INTO part VALUES ('prt_handback', 'msg_child', 'ses_child', 2,
                '{"type":"text","text":"PRIVATE-MARKER","state":{"status":"completed"}}');
            INSERT INTO part VALUES ('prt_reasoning', 'msg_child', 'ses_child', 3,
                '{"type":"reasoning","text":"PRIVATE-REASONING"}');
            INSERT INTO part VALUES ('prt_other', 'msg_other', 'ses_other', 1,
                '{"type":"text","text":"PRIVATE-MARKER"}');
        """)
        db.commit()
        return path

    def test_zcode_reads_live_wal_and_follows_child_identity(self):
        path = self.make_store()
        raw = path.read_bytes()
        wal = path.with_name(path.name + "-wal")
        wal_data = wal.read_bytes()
        status, report = run_cli("--harness", "zcode", "--source", path, "--session-id", "ses_child")
        self.assertEqual(
            (status, report["status"], report["root_session_id"]),
            (0, "complete", opaque_id("ses_root")),
        )
        self.assertEqual(report["coverage"]["messages_read"], 2)
        self.assertEqual(report["coverage"]["children_captured"], 1)
        self.assertEqual(report["coverage"]["parts_read"], 4)
        self.assertEqual(report["observations"], [
            {"kind": "allowed_observation", "message_id": opaque_id("msg_root"), "sequence": 1,
             "session_id": opaque_id("ses_root")},
            {"kind": "tool", "message_id": opaque_id("msg_child"), "sequence": 1,
             "status": "completed", "session_id": opaque_id("ses_child")},
            {"kind": "allowed_observation", "message_id": opaque_id("msg_child"), "sequence": 2,
             "session_id": opaque_id("ses_child")},
        ])
        self.assertNotIn("PRIVATE-MARKER", json.dumps(report))
        self.assertNotIn("PRIVATE-REASONING", json.dumps(report))
        self.assertEqual(path.read_bytes(), raw)
        self.assertEqual(wal.read_bytes(), wal_data)

        # Real top-level compaction records may contain private payload data;
        # only their structural kind may enter the report.
        rollout = self.write_rollout("compaction.jsonl", [
            {"type": "session_meta", "payload": {"id": "thread-compact", "session_id": "thread-compact"}},
            {"type": "compacted", "payload": {
                "text": "PRIVATE-COMPACTION-MARKER",
                "nested": {"summary": "PRIVATE-NESTED-MARKER"},
            }},
        ])
        status, report = run_cli("--harness", "codex", "--source", rollout,
                                 "--session-id", "thread-compact")
        self.assertEqual((status, report["status"]), (0, "complete"))
        self.assertTrue(any(row["kind"] == "compaction" for row in report["observations"]))
        self.assertNotIn("PRIVATE-COMPACTION-MARKER", json.dumps(report))
        self.assertNotIn("PRIVATE-NESTED-MARKER", json.dumps(report))

    def test_zcode_fallback_refuses_ambiguous_roots(self):
        path = self.make_store()
        status, report = run_cli(
            "--harness", "zcode", "--source", path,
            "--directory", "/fixture", "--since-ms", 99, "--until-ms", 121,
            "--first-message-sha256",
            hashlib.sha256(len(b"PRIVATE-MARKER").to_bytes(4, "big") + b"PRIVATE-MARKER").hexdigest(),
            "--root-id", "ses_root",
        )
        self.assertEqual((status, report["status"], report["root_session_id"]), (2, "ambiguous", None))
        self.assertEqual(report["candidate_ids"], [opaque_id("ses_other"), opaque_id("ses_root")])
        for refusal in (
            selection("zcode", None, None),
            selection("zcode", None, None, ["ses_root", "ses_other"]),
            selection("zcode", "ses_root", "ses_other"),
        ):
            with self.subTest(status=refusal["status"]):
                self.assertEqual(project_evidence(refusal, [], [], [], False, 0), refusal)

    def test_zcode_unfinished_child_and_private_identifier_are_distinct(self):
        path = self.make_store()
        identifier = "ghp_SYNTHETIC_EXAMPLE"
        with closing(sqlite3.connect(path)) as db, db:
            db.execute(
                "INSERT INTO message VALUES ('msg_new', 'ses_child', 2, ?)",
                ('{"role":"assistant"}',),
            )
            db.execute("INSERT INTO session VALUES (?, 'ses_root', '/fixture', 125)", (identifier,))
        status, report = run_cli("--harness", "zcode", "--source", path, "--session-id", "ses_root")
        self.assertEqual((status, report["status"]), (0, "complete_with_missing_child"))
        self.assertEqual(report["coverage"]["children_captured"], 0)
        self.assertCountEqual(
            report["coverage"]["missing_child_ids"], [opaque_id("ses_child"), opaque_id(identifier)]
        )
        self.assertNotIn(identifier, json.dumps(report))

    def test_zcode_empty_user_text_does_not_match_empty_digest(self):
        path = self.make_store()
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("UPDATE part SET data=? WHERE id='prt_root'", ('{"type":"text","text":""}',))
        status, report = run_cli(
            "--harness", "zcode", "--source", path,
            "--directory", "/fixture", "--since-ms", 99, "--until-ms", 101,
            "--first-message-sha256", hashlib.sha256((0).to_bytes(4, "big")).hexdigest(),
        )
        self.assertEqual((status, report["status"]), (2, "not_found"))

    def write_rollout(self, name, records):
        path = self.root / name
        path.write_text("".join(json.dumps(row) + "\n" for row in records), encoding="utf-8")
        return path

    def test_codex_metadata_mismatch_is_refused(self):
        for claimed_id in ("unrelated", "thread-root"):
            with self.subTest(claimed_id=claimed_id):
                path = self.write_rollout("wrong.jsonl", [{
                    "type": "session_meta", "payload": {"id": claimed_id, "session_id": "unrelated"},
                }])
                status, report = run_cli("--harness", "codex", "--source", path,
                                         "--session-id", "thread-root")
                self.assertEqual((status, report["status"]), (2, "identity_mismatch"))
                self.assertNotIn("unrelated", json.dumps(report))
        path = self.write_rollout("child-as-root.jsonl", [{
            "type": "session_meta", "payload": {
                "id": "thread-root", "session_id": "thread-root", "parent_thread_id": "other",
            },
        }])
        status, report = run_cli("--harness", "codex", "--source", path, "--session-id", "thread-root")
        self.assertEqual((status, report["status"]), (2, "not_root"))
        status, report = run_cli("--harness", "codex", "--source", path)
        self.assertEqual((status, report["status"]), (2, "selection_required"))
        status, report = run_cli("--harness", "codex", "--source", path,
                                 "--session-id", "thread-root", "--child-rollout", "relative.jsonl")
        self.assertEqual((status, report["status"]), (2, "invalid_request"))

    def test_codex_linked_handbacks_and_private_values(self):
        root = "thread-root"
        child = "thread-child"
        missing = "thread-missing"
        grandchild = "thread-grandchild"
        secret = "ghp_SYNTHETIC_EXAMPLE"
        path = self.write_rollout("root.jsonl", [
            {"type": "session_meta", "payload": {"id": root, "session_id": root}},
            {"type": "response_item", "ordinal": 2**80, "payload": {
                "type": "message", "id": secret, "role": "user",
                "content": [{"type": "input_text", "text": "PRIVATE-MARKER"}],
            }},
            {"type": "event_msg", "payload": {"type": "item_completed", "item": {
                "type": "CollabAgentToolCall", "receiver_thread_ids": [child],
            }}},
            {"type": "event_msg", "payload": {"type": "item_completed", "item": {
                "type": "CollabAgentToolCall", "receiver_thread_id": missing,
            }}},
        ])
        child_path = self.write_rollout("child.jsonl", [
            {"type": "session_meta", "payload": {
                "id": child, "session_id": child, "parent_thread_id": root,
                "source": {"subagent": {"parent_thread_id": root}},
            }},
            {"type": "event_msg", "payload": {"type": "item_completed", "item": {
                "type": "CollabAgentToolCall", "receiver_thread_ids": [grandchild],
            }}},
            {"type": "response_item", "payload": {
                "type": "message", "id": secret, "role": "assistant",
                "content": [{"type": "output_text", "text": "PRIVATE-MARKER"}],
            }},
            {"type": "event_msg", "payload": {"type": "item_completed", "item": {
                "type": "AgentMessage", "id": "handback-event", "phase": "final_answer",
                "content": [{"type": "Text", "text": "PRIVATE-MARKER"}],
            }}},
        ])
        status, report = run_cli("--harness", "codex", "--source", path, "--session-id", root,
                                 "--child-rollout", child_path)
        self.assertEqual((status, report["status"]), (0, "complete_with_missing_child"))
        self.assertEqual(report["root_session_id"], opaque_id(root))
        self.assertEqual(report["selection_basis"], "explicit_session_id_matches_rollout")
        self.assertEqual(report["coverage"]["children_captured"], 1)
        self.assertCountEqual(
            report["coverage"]["missing_child_ids"], [opaque_id(missing), opaque_id(grandchild)]
        )
        self.assertEqual(
            {row["session_id"] for row in report["observations"]},
            {opaque_id(root), opaque_id(child)},
        )
        self.assertNotIn(opaque_id("handback-event"), {row["message_id"] for row in report["observations"]})
        self.assertTrue(all(row["sequence"] < 2**63 for row in report["observations"]))
        self.assertNotIn(secret, json.dumps(report))
        self.assertNotIn("PRIVATE-MARKER", json.dumps(report))

        # Verified lineage is enough to retain sanitized evidence from an
        # unfinished child; the child still counts as missing a handback.
        unfinished = self.write_rollout("unfinished-child.jsonl", [
            {"type": "session_meta", "payload": {
                "id": child, "session_id": child, "parent_thread_id": root,
            }},
            {"type": "response_item", "payload": {
                "type": "CommandExecution", "id": "unfinished-tool", "status": "running",
                "command": "PRIVATE-COMMAND-MARKER",
            }},
        ])
        status, report = run_cli("--harness", "codex", "--source", path,
                                 "--session-id", root, "--child-rollout", unfinished)
        self.assertEqual((status, report["status"]), (0, "complete_with_missing_child"))
        self.assertEqual(report["coverage"]["children_captured"], 0)
        self.assertIn(opaque_id(child), report["coverage"]["missing_child_ids"])
        self.assertTrue(any(
            row.get("session_id") == opaque_id(child) and row["kind"] == "tool"
            for row in report["observations"]
        ))
        self.assertNotIn("PRIVATE-COMMAND-MARKER", json.dumps(report))

        coverage_path = self.write_rollout("coverage.jsonl", [
            {"type": "session_meta", "payload": {"id": "thread-counts", "session_id": "thread-counts"}},
            {"type": "future_metadata", "payload": {"private": "PRIVATE-UNKNOWN-MARKER"}},
            {"type": "response_item", "payload": {
                "type": "CommandExecution", "id": "counted-tool", "status": "completed",
            }},
        ])
        status, report = run_cli("--harness", "codex", "--source", coverage_path,
                                 "--session-id", "thread-counts")
        self.assertEqual(status, 0)
        self.assertEqual((report["coverage"]["records_read"], report["coverage"]["records_total"]), (2, 2))
        self.assertEqual([row["kind"] for row in report["observations"]], ["tool"])
        self.assertNotIn("PRIVATE-UNKNOWN-MARKER", json.dumps(report))

        append_path = self.write_rollout("growing.jsonl", [
            {"type": "session_meta", "payload": {"id": "thread-growing", "session_id": "thread-growing"}},
            {"type": "future_metadata", "payload": {}},
        ])
        original_open_regular = retrospective_codex._open_regular

        def append_after_size_observed(source):
            opened = original_open_regular(source)
            with append_path.open("ab") as handle:
                handle.write(b'{"type":"future_one","payload":{}}\n')
                handle.write(b'{"type":"future_two","payload":{}}\n')
            return opened

        with patch.object(retrospective_codex, "_open_regular", side_effect=append_after_size_observed):
            status, report = run_cli("--harness", "codex", "--source", append_path,
                                     "--session-id", "thread-growing", "--max-records", 1)
        self.assertEqual((status, report["status"]), (2, "incomplete"))
        self.assertEqual(report["coverage"]["records_read"], 1)
        self.assertIsNone(report["coverage"]["records_total"])

        with child_path.open("a", encoding="utf-8") as handle:
            json.dump({"type": "event_msg", "payload": {"type": "task_started"}}, handle)
            handle.write("\n")
        status, report = run_cli("--harness", "codex", "--source", path, "--session-id", root,
                                 "--child-rollout", child_path)
        self.assertEqual((status, report["status"]), (0, "complete_with_missing_child"))
        self.assertEqual(report["coverage"]["children_captured"], 0)
        self.assertEqual(report["coverage"]["parse_failures"], 0)

    def test_output_cap_returns_valid_refusal(self):
        status, report = run_cli("--harness", "zcode", "--source", self.make_store(),
                                 "--session-id", "ses_root", "--max-output-bytes", 128)
        self.assertEqual((status, report["status"]), (2, "output_limit"))
        self.assertLessEqual(len(CLI.encoded(report)), 128)


if __name__ == "__main__":
    unittest.main()
