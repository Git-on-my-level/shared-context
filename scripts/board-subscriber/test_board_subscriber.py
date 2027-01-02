import contextlib
import fcntl
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import board_subscriber as board


def item(thread="t", message="m", **fields):
    return {"thread_id": thread, "latest_message_id": message, "subject": "Check {circle}",
            "to_agent": "local", "needs_reply_from": None, "last_message_by": "remote",
            **fields}


class SubscriberTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "state.json"
        config = self.path.with_name("config.json")
        config.write_text(json.dumps({
            "agent_id": "local", "circle": "team/board", "token_file": "token",
            "wake_command": ["agent", "{agent_id}", "{thread_id}", "{subject}"],
            "wake_prompt": "{circle} {latest_message_id}",
        }))
        self.config = board.load_config(config)
        self.config.update(state_file=str(self.path), token_file=str(self.path.with_name("token")))
        config.write_text(json.dumps(self.config))
        Path(self.config["token_file"]).write_text("fake-token")
        self.argv = ["board_subscriber.py", "--config", str(config)]
        self.page = {"commits": [{}], "current_head": 8, "next_since_head": 7}
        self.agents = [{"agent_id": "local", "active": True}]
        self.rows = [item()]
        self.head = 8
        self.truncated = False
        self.views = []
        self.calls = []
        runner = patch.object(subprocess, "run", return_value=Mock(returncode=0))
        self.run_command = runner.start()
        self.addCleanup(runner.stop)

    def call(self, name, arguments):
        self.calls.append((name, arguments))
        if name == "changes":
            return self.page
        if name == "discover":
            self.assertEqual(arguments["tables"], ["v_waiting_on"])
            return {"circles": [{"tables": self.views}]}
        self.assertEqual(name, "query")
        self.assertEqual(arguments["params"], ["local"])
        self.assertEqual(arguments["circle"], "team/board")
        if arguments["sql"] == board.AGENT_SQL:
            return {"rows": self.agents}
        offset = int(arguments["sql"].rsplit("OFFSET ", 1)[1])
        return {"rows": self.rows[offset:offset + board.PAGE_SIZE],
                "head": self.head, "truncated": self.truncated}

    def tick(self, status=0, **options):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            result = board.tick(self.config, self.path, self.call, **options)
        self.assertEqual(result, status)
        return [json.loads(line) for line in output.getvalue().splitlines()]

    def state(self):
        return json.loads(self.path.read_text())

    def test_exclusions_on_waiting_and_legacy_inboxes(self):
        self.config.update(exclude_from_agents=["muted"], exclude_topics=["quiet"],
                           max_wakes_per_tick=1)
        for waiting in (True, False):
            self.views = [{"name": "v_waiting_on", "kind": "view"}] if waiting else []
            self.rows = [item("starter", from_agent="muted"),
                         item("author", last_message_by="muted", needs_reply_from="local"),
                         item("topic", topic="quiet"),
                         item("allowed", message=str(waiting), needs_reply_from="local")]
            self.assertEqual([r["thread_id"] for r in self.tick()], ["allowed"])
            self.assertEqual("v_waiting_on" in self.calls[-1][1]["sql"], waiting)
        self.assertEqual(list(self.state()["thread_wakes"]), ["allowed"])

    def test_exclusion_config(self):
        config = Path(self.argv[-1])
        for field in ("exclude_from_agents", "exclude_topics"):
            self.assertEqual(self.config[field], [])
            for invalid in ("agent", None, ["ok", 1]):
                config.write_text(json.dumps({**self.config, field: invalid}))
                with self.assertRaises(ValueError):
                    board.load_config(config)

    def test_quiet_tick(self):
        self.page = {"changes": [], "head": 5}
        self.assertEqual(self.tick(), [])
        self.assertEqual(self.calls, [("changes", {
            "circle": "team/board", "since_head": 0, "tables": ["threads", "messages"], "limit": 50,
        })])
        self.assertEqual(self.state()["since_head"], 5)
        self.run_command.assert_not_called()

    def test_wake_and_dedupe(self):
        self.assertEqual(self.tick(), [{"thread_id": "t", "ok": True, "detail": "exit 0"}])
        self.run_command.assert_called_once_with(
            ["agent", "local", "t", "Check {circle}"], input=b"team/board m",
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
        self.assertEqual(self.state()["since_head"], 7)
        key = json.dumps(["t", "m"])
        self.assertEqual(self.state()["thread_wakes"]["t"], [self.state()["dispatched"][key]])
        self.page["next_since_head"] = 8
        self.assertEqual(self.tick(), [])
        self.assertEqual(self.calls[4][1]["since_head"], 7)
        self.assertEqual(self.run_command.call_count, 1)

    def test_prefers_outstanding_requests_and_falls_back_on_old_boards(self):
        self.views = [{"name": "v_waiting_on", "kind": "view"}]
        self.rows = [item(message="ask", needs_reply_from="local", to_agent="other")]
        self.assertEqual(len(self.tick()), 1)
        self.assertIn("FROM v_waiting_on WHERE needs_reply_from = $1", self.calls[-1][1]["sql"])
        self.assertEqual(self.run_command.call_args.kwargs["input"], b"team/board ask")
        self.views = []
        self.assertEqual(self.tick(), [])
        self.assertNotIn("v_waiting_on", self.calls[-1][1]["sql"])
        self.assertIn("FROM v_inbox", self.calls[-1][1]["sql"])

    def test_addressing(self):
        self.assertIn(
            "WHERE (needs_reply_from = $1 OR (needs_reply_from IS NULL AND to_agent = $1)) "
            "AND (last_message_by IS NULL OR last_message_by <> $1) ORDER BY", board.INBOX_SQL)
        self.rows = [item("self", last_message_by="local"),
                     item("other", needs_reply_from="remote"),
                     item("reply", to_agent="remote", needs_reply_from="local"),
                     item("empty", None)]
        self.assertEqual([row["thread_id"] for row in self.tick()], ["reply", "empty"])

    def test_failed_wake_retried_without_repeating_success(self):
        self.rows.append(item("second"))
        self.run_command.side_effect = [Mock(returncode=1), Mock(returncode=0), Mock(returncode=0)]
        self.assertEqual([row["ok"] for row in self.tick(status=1)], [False, True])
        self.assertEqual(self.state()["since_head"], 0)
        self.assertEqual(list(self.state()["dispatched"]), [json.dumps(["second", "m"])])
        self.assertEqual([row["thread_id"] for row in self.tick()], ["t"])
        self.assertEqual(self.state()["since_head"], 7)

    def test_budget_config(self):
        config = Path(self.argv[-1])
        for field, default in (("max_wakes_per_thread_30m", 6),
                               ("max_wakes_per_thread_24h", 24), ("max_wakes_per_24h", 40)):
            self.assertEqual(self.config[field], default)
            for value in (True, 0, -1, 1.5, "1"):
                config.write_text(json.dumps({**self.config, field: value}))
                with self.assertRaises(ValueError):
                    board.load_config(config)
            config.write_text(json.dumps({**self.config, field: 2}))
            self.assertEqual(board.load_config(config)[field], 2)

    def test_thread_caps_defer_without_starving_other_threads(self):
        now = 1700000000
        for reason, times, delay in (
            ("thread_30m_cap", [now - 60] + [now] * 5, 1740),
            ("thread_24h_cap", [now - 7200] + [now - 3600] * 23, board.DAY - 7200),
        ):
            with self.subTest(reason=reason):
                self.path.write_text(json.dumps({
                    "since_head": 2, "dispatched": {}, "thread_wakes": {"t": times},
                }))
                self.rows = [item(), item("other")]
                self.page = {"commits": [], "head": 7}
                with patch.object(time, "time", return_value=now):
                    deferred, success = self.tick(force=True)
                self.assertEqual(deferred, {
                    "thread_id": "t", "message_id": "m", "deferred": True, "reason": reason,
                    "next_eligible_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now + delay)),
                })
                self.assertEqual(success["thread_id"], "other")
                self.assertTrue(self.state()["retry"])
                self.assertEqual(self.state()["since_head"], 2)
                with patch.object(time, "time", return_value=now + delay):
                    self.assertEqual([r["thread_id"] for r in self.tick()], ["t"])
                self.assertFalse(self.state()["retry"])
                self.assertEqual(self.state()["since_head"], 7)

    def test_host_cap_counts_only_successes_and_stops_tick(self):
        self.config["max_wakes_per_24h"] = 2
        self.rows = [item(str(n)) for n in range(5)]
        self.run_command.side_effect = [Mock(returncode=1)] + [Mock(returncode=0)] * 4
        with patch.object(time, "time", return_value=1700000000):
            logs = self.tick(status=1)
            self.assertEqual([r["ok"] for r in logs[:-1]], [False, True, True])
            self.assertEqual(logs[-1], {"thread_id": "3", "message_id": "m", "deferred": True,
                                       "reason": "host_24h_cap", "next_eligible_at": "2023-11-15T22:13:20Z"})
            self.assertEqual(len(self.tick()), 1)
            self.assertEqual(self.run_command.call_count, 3)
            self.assertTrue(self.state()["retry"])
            self.assertEqual(self.state()["since_head"], 0)
        with patch.object(time, "time", return_value=1700000000 + board.DAY):
            self.assertEqual([r["thread_id"] for r in self.tick() if r.get("ok")], ["0", "3"])
            self.assertEqual(set(self.state()["thread_wakes"]), {"0", "3"})

    def test_dedupe_outlives_wake_history_and_retains_visible_keys(self):
        now = 1700000000
        self.rows = [item(), item("gone")]
        with patch.object(time, "time", return_value=now):
            self.tick()
        self.rows = [item()]
        with patch.object(time, "time", return_value=now + 3 * board.DAY):
            self.assertEqual(self.tick(), [])
            self.assertEqual(self.state()["thread_wakes"], {})
            self.assertEqual(len(self.state()["dispatched"]), 2)
        with patch.object(time, "time", return_value=now + 19 * board.DAY):
            self.assertEqual(self.tick(), [])
            self.assertEqual(list(self.state()["dispatched"]), [json.dumps(["t", "m"])])

    def test_torn_inbox_retries_even_after_quiet_force(self):
        self.page = {"commits": [], "head": 7}
        self.rows = [item(str(n)) for n in range(board.PAGE_SIZE + 1)]
        def changing_head(name, arguments):
            result = self.call(name, arguments)
            if "head" in result and name == "query":
                self.head += 1
            return result

        with self.assertRaisesRegex(ValueError, "head changed"):
            board.tick(self.config, self.path, changing_head, force=True)
        self.run_command.assert_not_called()
        self.assertTrue(self.state()["retry"])
        self.assertEqual(self.state()["since_head"], 0)
        self.assertEqual(len(self.tick()), 3)

    def test_backlog_resumes_and_revisits_shifted_rows(self):
        self.rows = [item(str(n), last_message_by="local")
                     for n in range(board.PAGE_SIZE * board.MAX_PAGES)] + [item("tail")]
        self.assertEqual(self.tick(), [])
        self.assertTrue(self.state()["retry"])
        self.assertEqual(self.state()["since_head"], 0)
        self.head += 1
        self.rows.insert(0, item("new"))
        self.assertEqual(self.tick()[0]["thread_id"], "tail")
        self.assertEqual(self.state()["since_head"], 0)
        self.assertEqual(self.tick()[0]["thread_id"], "new")
        self.assertEqual(self.tick(), [])
        self.assertFalse(self.state()["retry"])
        self.assertEqual(self.state()["since_head"], 7)

    @patch.object(board, "PAGE_SIZE", 2)
    @patch.object(board, "MAX_PAGES", 1)
    def test_large_scan_resumes_after_failure_and_tick_limit(self):
        self.config["max_wakes_per_tick"] = 1
        self.rows = [item("failed"), item("next"), item("tail")]
        self.run_command.side_effect = [Mock(returncode=1)] + [Mock(returncode=0)] * 3
        self.tick(status=1)
        self.assertEqual(self.tick()[0]["thread_id"], "next")
        self.assertEqual(self.tick()[0]["thread_id"], "tail")
        self.assertEqual(self.state()["since_head"], 0)
        self.assertEqual(self.tick()[0]["thread_id"], "failed")
        self.assertEqual(self.tick(), [])
        self.assertEqual(self.state()["since_head"], 7)

    def test_tick_limit_keeps_pending_work(self):
        self.rows = [item(str(n)) for n in range(4)]
        self.assertEqual(len(self.tick()), 3)
        self.assertEqual(self.state()["since_head"], 0)
        self.assertEqual(len(self.tick()), 1)
        self.assertEqual(self.state()["since_head"], 7)

    def test_dry_run_forced_on_quiet_board(self):
        self.page = {"commits": [], "current_head": 4}
        self.assertEqual(self.tick(dry_run=True, force=True)[0]["detail"], "would wake")
        self.run_command.assert_not_called()
        self.assertFalse(self.path.exists())

    def test_quiet_retry_after_failed_force(self):
        self.page = {"commits": [], "head": 0}
        self.run_command.side_effect = [Mock(returncode=1), Mock(returncode=0)]
        self.tick(status=1, force=True)
        self.assertTrue(self.state()["retry"])
        self.assertEqual(len(self.tick()), 1)
        self.assertFalse(self.state()["retry"])
        self.tick()
        self.assertEqual(self.calls[-1][0], "changes")

    def test_quiet_retry_after_tick_limit(self):
        self.page = {"commits": [], "head": 0}
        self.rows.append(item("second"))
        self.config["max_wakes_per_tick"] = 1
        self.tick(force=True)
        self.assertTrue(self.state()["retry"])
        self.assertEqual(self.tick()[0]["thread_id"], "second")
        self.assertFalse(self.state()["retry"])

    def test_truncated_inbox_reads_next_page(self):
        self.config["max_wakes_per_24h"] = board.PAGE_SIZE + 1
        self.page = {"commits": [], "next_since_head": 7}
        self.rows = [item("t%03d" % n) for n in range(board.PAGE_SIZE)]
        self.rows.append(item("later", message="m-later"))
        self.truncated = True
        woken = self.tick(force=True)
        self.assertEqual(len(woken), 3)
        offsets = [c[1]["sql"].rsplit("OFFSET ", 1)[1] for c in self.calls
                   if c[0] == "query" and "OFFSET" in c[1]["sql"]]
        self.assertEqual(offsets[:2], ["0", str(board.PAGE_SIZE)])
        # Per-tick limit defers the rest, so the next tick rechecks without new commits.
        self.assertTrue(self.state()["retry"])
        self.truncated = False
        for _ in range(20):
            if not self.state()["retry"]:
                break
            self.tick()
        self.assertEqual(len(self.state()["dispatched"]), board.PAGE_SIZE + 1)
        self.assertFalse(self.state()["retry"])
        self.assertEqual(self.state()["since_head"], 7)

    def test_more_changes(self):
        self.page = {"commits": [], "next_since_head": 7, "has_more": True}
        self.tick()
        self.assertEqual(self.state()["since_head"], 7)
        self.assertTrue(self.state()["retry"])
        self.page["has_more"] = False
        self.rows.append(item("second"))
        self.assertEqual(self.tick()[0]["thread_id"], "second")
        self.assertFalse(self.state()["retry"])

    def test_dedupe_separator_collision(self):
        self.rows = [item("a:b", "c"), item("a", "b:c")]
        self.assertEqual(len(self.tick()), 2)
        self.assertEqual(self.tick(), [])

    def test_argv_safety_and_original_prompt(self):
        self.rows = [item("-thread", "-message", subject="-one\r\ntwo\nthree")]
        self.config["wake_command"].append("id={latest_message_id}")
        self.config["wake_prompt"] = board.DEFAULT_PROMPT
        self.tick()
        args, kwargs = self.run_command.call_args
        self.assertEqual(args[0], ["agent", "local", "_-thread", "_-one two three", "id=_-message"])
        prompt = kwargs["input"].decode()
        self.assertIn("Thread -thread", prompt)
        self.assertIn("-one\r\ntwo\nthree", prompt)
        self.assertIn("Do not change the board schema.", prompt)

    def test_missing_or_inactive(self):
        for self.agents in ([], [{"agent_id": "local", "active": False}]):
            with contextlib.redirect_stderr(io.StringIO()) as errors:
                self.assertEqual(self.tick(), [])
            self.assertEqual(len(errors.getvalue().splitlines()), 1)
        self.run_command.assert_not_called()
        self.assertFalse(self.path.exists())

    def test_overlapping_tick_skips_http(self):
        with self.path.with_suffix(".json.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with patch.object(sys, "argv", self.argv), patch.object(board, "call_tool") as call:
                self.assertEqual(board.main(), 0)
                call.assert_not_called()

    def test_network_failure_preserves_state_and_redacts_error(self):
        self.tick()
        before = self.path.read_bytes()
        errors = io.StringIO()
        with patch.object(sys, "argv", self.argv), contextlib.redirect_stderr(errors):
            with patch.object(board, "call_tool", side_effect=TimeoutError("fake-token")):
                self.assertEqual(board.main(), 1)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(len(errors.getvalue().splitlines()), 1)
        self.assertNotIn("fake-token", errors.getvalue())

    def test_new_optional_config_validation_and_example(self):
        config = Path(self.argv[-1])
        self.assertIsNone(self.config["resume_command"])
        self.assertIsNone(self.config["resume_prompt"])
        self.assertIsNone(self.config["session_map_file"])
        self.assertEqual(self.config["debounce_seconds"], 0)
        self.assertEqual(self.config["max_no_progress_wakes"], 0)
        for bad in ([], [""], ["cmd", 1], "cmd"):
            config.write_text(json.dumps({**self.config, "resume_command": bad}))
            with self.assertRaises(ValueError):
                board.load_config(config)
        for bad in ("", 123, []):
            config.write_text(json.dumps({**self.config, "resume_prompt": bad}))
            with self.assertRaises(ValueError):
                board.load_config(config)
        for bad in ("", "   ", 123):
            config.write_text(json.dumps({**self.config, "session_map_file": bad}))
            with self.assertRaises(ValueError):
                board.load_config(config)
        for field in ("debounce_seconds", "max_no_progress_wakes", "no_progress_cooldown_seconds"):
            for bad in (True, -1, 1.5, "1"):
                config.write_text(json.dumps({**self.config, field: bad}))
                with self.assertRaises(ValueError):
                    board.load_config(config)
            config.write_text(json.dumps({**self.config, field: 0}))
            self.assertEqual(board.load_config(config)[field], 0)
            config.write_text(json.dumps({**self.config, field: 5}))
            self.assertEqual(board.load_config(config)[field], 5)
        # max_debounce_seconds defaults to debounce_seconds * 2 and cannot be smaller than debounce_seconds.
        config.write_text(json.dumps({**self.config, "debounce_seconds": 300, "max_debounce_seconds": None}))
        self.assertEqual(board.load_config(config)["max_debounce_seconds"], 600)
        config.write_text(json.dumps({**self.config, "debounce_seconds": 300, "max_debounce_seconds": 200}))
        with self.assertRaises(ValueError):
            board.load_config(config)
        example = Path(__file__).resolve().with_name("board-subscriber.example.json")
        loaded = board.load_config(example)
        self.assertEqual(loaded["debounce_seconds"], 600)
        self.assertEqual(loaded["max_debounce_seconds"], 1200)
        self.assertEqual(loaded["max_no_progress_wakes"], 4)
        self.assertEqual(loaded["no_progress_cooldown_seconds"], 3600)
        self.assertIn("{session_id}", loaded["resume_command"])
        self.assertTrue(loaded["session_map_file"])

    def test_session_resume_from_state_and_external_map_file(self):
        map_file = self.path.with_name("sessions.json")
        self.config.update(
            resume_command=["resume", "--session", "{session_id}", "--thread", "{thread_id}"],
            resume_prompt="resume {session_id} {latest_message_id}",
            session_map_file=str(map_file),
        )
        # Missing session_map_file degrades cleanly; state session_map still applies.
        self.path.write_text(json.dumps({
            "since_head": 0, "dispatched": {}, "thread_wakes": {},
            "session_map": {"t1": "sess-state", "t3": "sess-cleared"},
        }))
        self.rows = [item("t1", "m1"), item("t2", "m2")]
        logs = self.tick(dry_run=True)
        self.assertEqual(logs, [
            {"thread_id": "t1", "ok": True, "detail": "would resume", "resumed": True, "session_id": "sess-state"},
            {"thread_id": "t2", "ok": True, "detail": "would wake"},
        ])
        # External map file supports string, object with session_id, and null to clear.
        map_file.write_text(json.dumps({
            "t1": "-sess\noverride",
            "t2": {"session_id": "sess-obj"},
            "t3": None,
        }))
        self.rows = [item("t1", "m1"), item("t2", "m2"), item("t3", "m3")]
        logs = self.tick()
        self.assertEqual(logs, [
            {"thread_id": "t1", "ok": True, "detail": "exit 0", "resumed": True, "session_id": "-sess\noverride"},
            {"thread_id": "t2", "ok": True, "detail": "exit 0", "resumed": True, "session_id": "sess-obj"},
            {"thread_id": "t3", "ok": True, "detail": "exit 0"},
        ])
        calls = self.run_command.call_args_list
        self.assertEqual(calls[0].args[0], ["resume", "--session", "_-sess override", "--thread", "t1"])
        self.assertEqual(calls[0].kwargs["input"], b"resume -sess\noverride m1")
        self.assertEqual(calls[1].args[0], ["resume", "--session", "sess-obj", "--thread", "t2"])
        self.assertEqual(calls[1].kwargs["input"], b"resume sess-obj m2")
        self.assertEqual(calls[2].args[0], ["agent", "local", "t3", "Check {circle}"])
        self.assertEqual(calls[2].kwargs["input"], b"team/board m3")

    def test_dead_session_falls_back_on_nonzero_exit_but_not_on_timeout(self):
        self.config.update(
            resume_command=["resume", "--session", "{session_id}", "{thread_id}"],
            resume_prompt="resume {session_id}",
        )
        self.path.write_text(json.dumps({
            "since_head": 0, "dispatched": {}, "thread_wakes": {},
            "session_map": {"dead": "sess-dead", "slow": "sess-slow"},
        }))
        # Nonzero exit falls back once to wake_command and removes dead session from state["session_map"].
        self.rows = [item("dead", "m1")]
        self.run_command.side_effect = [Mock(returncode=1), Mock(returncode=0)]
        logs = self.tick()
        self.assertEqual(logs, [{
            "thread_id": "dead", "ok": True, "detail": "exit 0",
            "resume_fallback": True, "stale_session_id": "sess-dead",
        }])
        self.assertEqual(self.run_command.call_count, 2)
        self.assertEqual(self.run_command.call_args_list[0].args[0], ["resume", "--session", "sess-dead", "dead"])
        self.assertEqual(self.run_command.call_args_list[1].args[0], ["agent", "local", "dead", "Check {circle}"])
        self.assertNotIn("dead", self.state()["session_map"])
        self.assertIn("slow", self.state()["session_map"])
        # Timeout does NOT fall back to wake_command and keeps the session mapped.
        self.run_command.reset_mock()
        self.run_command.side_effect = subprocess.TimeoutExpired(cmd="resume", timeout=120)
        self.rows = [item("slow", "m2")]
        self.page = {"commits": [{}], "current_head": 9, "next_since_head": 9}
        logs = self.tick(status=1)
        self.assertEqual(logs, [{
            "thread_id": "slow", "ok": False, "detail": "timeout",
            "resumed": True, "session_id": "sess-slow",
        }])
        self.assertEqual(self.run_command.call_count, 1)
        self.assertEqual(self.state()["session_map"]["slow"], "sess-slow")

    def test_waiting_status_filtering(self):
        self.rows = [
            item("wait-null", "m1", status="waiting", needs_reply_from=None, latest_kind="question"),
            item("wait-req-null", "m2", status="waiting_requester", needs_reply_from=None, latest_kind="followup"),
            item("wait-other", "m3", status="waiting", needs_reply_from="someone-else", latest_kind="question"),
            # Explicit unanswered needs_reply_from == agent always wakes (regardless of timestamps).
            item("wait-older-ask", "m4", status="waiting", needs_reply_from="local",
                 last_message_at="2027-01-02T10:00:00Z"),
            item("wait-req-ask", "m5", status="waiting_requester", needs_reply_from="local",
                 last_message_at="2027-01-02T11:00:00+00"),
        ]
        self.assertEqual([r["thread_id"] for r in self.tick()], ["wait-older-ask", "wait-req-ask"])
        # Dispatched dedupe prevents waking again on the same message.
        self.assertEqual(self.tick(force=True), [])

    def test_turn_kind_denylist_trailing_status_and_answer_resume(self):
        self.config.update(
            resume_command=["resume", "{session_id}", "{thread_id}"],
            max_wakes_per_tick=15,
        )
        self.path.write_text(json.dumps({
            "since_head": 0, "dispatched": {}, "thread_wakes": {},
            "session_map": {"opened-answer": "orig-sess"},
        }))
        self.rows = [
            item("status-null", "m1", latest_kind="status", needs_reply_from=None),
            item("closing-null", "m2", latest_kind="closing", needs_reply_from=None),
            # Deny-list allows clarification, note, and custom kinds when needs_reply_from is NULL.
            item("clarification-null", "m3", latest_kind="clarification", needs_reply_from=None),
            item("custom-null", "m4", latest_kind="review_request", needs_reply_from=None),
            item("status-explicit", "m5", latest_kind="status", needs_reply_from="local"),
            item("question-null", "m6", latest_kind="question", needs_reply_from=None),
            item("followup-null", "m7", latest_kind="followup", needs_reply_from=None),
            item("handoff-null", "m8", latest_kind="handoff", needs_reply_from=None),
            # Trailing status after an earlier handoff since our last post must NOT hide the handoff.
            item("trailing-status", "m-status-1", latest_kind="status", needs_reply_from=None,
                 actionable_message_id="m-handoff", actionable_kind="handoff"),
            item("opened-status", "m9", from_agent="local", to_agent="remote",
                 latest_kind="status", needs_reply_from=None),
            item("opened-answer", "m10", from_agent="local", to_agent="remote",
                 latest_kind="answer", needs_reply_from=None),
            # Opened thread where an answer was followed by a followup/clarification (needs_reply_from IS NULL).
            item("opened-answer-followup", "m11", from_agent="local", to_agent="remote",
                 latest_kind="followup", needs_reply_from=None, answer_message_id="m11-ans"),
        ]
        logs = self.tick()
        self.assertEqual(
            [r["thread_id"] for r in logs],
            ["clarification-null", "custom-null", "status-explicit", "question-null",
             "followup-null", "handoff-null", "trailing-status", "opened-answer",
             "opened-answer-followup"],
        )
        self.assertTrue(logs[-2].get("resumed"))
        self.assertEqual(logs[-2].get("session_id"), "orig-sess")
        self.assertEqual(self.run_command.call_args_list[-2].args[0], ["resume", "orig-sess", "opened-answer"])
        # Another trailing status on trailing-status still points to m-handoff (already dispatched) -> no re-wake.
        self.rows = [
            item("trailing-status", "m-status-2", latest_kind="status", needs_reply_from=None,
                 actionable_message_id="m-handoff", actionable_kind="handoff"),
            item("opened-answer", "m10", from_agent="local", to_agent="remote",
                 latest_kind="answer", needs_reply_from=None),
        ]
        self.assertEqual(self.tick(force=True), [])

    def test_non_urgent_burst_debounce_starvation_cap_and_future_clamp(self):
        now = 1700001000
        self.config["debounce_seconds"] = 600
        self.config["max_debounce_seconds"] = 1200
        # Burst of two messages on the same thread (m1 old enough, m2 recent) + an urgent thread.
        self.rows = [
            item("burst", "m1", priority="normal", needs_reply_from="local", last_message_at=now - 700),
            item("burst", "m2", priority="normal", needs_reply_from="local", last_message_at=now - 100),
            item("hot", "m3", priority="urgent", needs_reply_from="local", last_message_at=now - 10),
        ]
        with patch.object(time, "time", return_value=now):
            logs = self.tick()
        # oldest_ts = now - 700 -> first_seen + 1200 = now + 500 == latest_ts + 600 = now + 500.
        self.assertEqual(logs[0], {
            "thread_id": "burst", "message_id": "m2", "deferred": True, "reason": "debounce",
            "next_eligible_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now + 500)),
        })
        self.assertEqual(logs[1], {"thread_id": "hot", "ok": True, "detail": "exit 0"})
        self.assertTrue(self.state()["retry"])
        self.assertEqual(self.state()["since_head"], 0)
        # Even if a brand-new message m4 arrives every 9m (e.g. at now + 440), max_debounce_seconds
        # caps the wait at first_seen + 1200 (now + 500) so the thread cannot starve forever!
        self.rows = [
            item("burst", "m1", priority="normal", needs_reply_from="local", last_message_at=now - 700),
            item("burst", "m2", priority="normal", needs_reply_from="local", last_message_at=now - 100),
            item("burst", "m4", priority="normal", needs_reply_from="local", last_message_at=now + 440),
        ]
        with patch.object(time, "time", return_value=now + 440):
            logs = self.tick()
        self.assertEqual(logs, [{
            "thread_id": "burst", "message_id": "m4", "deferred": True, "reason": "debounce",
            "next_eligible_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now + 500)),
        }])
        with patch.object(time, "time", return_value=now + 500):
            logs = self.tick()
        self.assertEqual(logs, [{"thread_id": "burst", "ok": True, "detail": "exit 0"}])
        self.assertEqual(self.run_command.call_args.kwargs["input"], b"team/board m4")
        self.assertFalse(self.state()["retry"])
        self.assertEqual(self.state()["since_head"], 7)
        self.assertNotIn("burst", self.state()["debounce_first_seen"])
        # Future-dated created_at is clamped to first-observed time so it never pins the cursor.
        self.rows = [item("future", "mf", priority="normal", last_message_at=now + 86400 * 365)]
        self.page = {"commits": [{}], "current_head": 9, "next_since_head": 9}
        with patch.object(time, "time", return_value=now + 1000):
            logs = self.tick()
        self.assertEqual(logs, [{
            "thread_id": "future", "message_id": "mf", "deferred": True, "reason": "debounce",
            "next_eligible_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now + 1600)),
        }])
        with patch.object(time, "time", return_value=now + 1600):
            logs = self.tick()
        self.assertEqual(logs, [{"thread_id": "future", "ok": True, "detail": "exit 0"}])
        self.assertEqual(self.state()["since_head"], 9)
        # Clearing debounce_first_seen when a thread has no pending rows (e.g. agent replied early).
        self.rows = [item("early", "me1", priority="normal", last_message_at=now + 2000)]
        self.page = {"commits": [{}], "current_head": 10, "next_since_head": 10}
        with patch.object(time, "time", return_value=now + 2100):
            self.assertEqual(self.tick()[0]["reason"], "debounce")
        self.assertIn("early", self.state()["debounce_first_seen"])
        # Agent replies before debounce fires -> empty inbox scan clears debounce_first_seen.
        self.rows = []
        self.page = {"commits": [{}], "current_head": 11, "next_since_head": 11}
        with patch.object(time, "time", return_value=now + 2200):
            self.assertEqual(self.tick(), [])
        self.assertNotIn("early", self.state()["debounce_first_seen"])

    def test_no_progress_breaker_urgent_exempt_distinct_question_and_cooldown(self):
        now = 1700000000
        self.config["max_no_progress_wakes"] = 3
        self.config["no_progress_cooldown_seconds"] = 3600
        with patch.object(time, "time", return_value=now):
            for idx in range(1, 4):
                self.rows = [item("loop", f"m{idx}", status="open", latest_kind="followup",
                                  latest_preview="Still checking on this")]
                logs = self.tick()
                self.assertEqual(logs, [{"thread_id": "loop", "ok": True, "detail": "exit 0"}])
        self.assertEqual(self.state()["thread_progress"]["loop"]["streak"], 3)
        # 4th non-urgent followup trips the breaker and does not hold cursor.
        self.rows = [item("loop", "m4", status="open", latest_kind="followup",
                          latest_preview="Ping again")]
        self.page = {"commits": [{}], "current_head": 9, "next_since_head": 9}
        with patch.object(time, "time", return_value=now + 60):
            logs = self.tick()
        self.assertEqual(logs, [{
            "thread_id": "loop", "message_id": "m4", "skipped": True,
            "reason": "no_progress_breaker", "consecutive_wakes": 3,
        }])
        self.assertFalse(self.state()["retry"])
        self.assertEqual(self.state()["since_head"], 9)
        self.assertEqual(self.run_command.call_count, 3)
        # Quiet re-check does not re-log m4.
        with patch.object(time, "time", return_value=now + 120):
            self.assertEqual(self.tick(force=True), [])
        # Urgent priority is always exempt from the breaker even with identical fingerprint.
        self.rows = [item("loop", "m-urg", status="open", priority="urgent", latest_kind="followup",
                          latest_preview="Urgent escalation")]
        with patch.object(time, "time", return_value=now + 180):
            logs = self.tick(force=True)
        self.assertEqual(logs, [{"thread_id": "loop", "ok": True, "detail": "exit 0"}])
        # After cooldown elapses, the streak resets and a normal followup wakes again.
        self.rows = [item("loop", "m-cool", status="open", latest_kind="followup",
                          latest_preview="Checking after cooldown")]
        with patch.object(time, "time", return_value=now + 180 + 3600):
            logs = self.tick(force=True)
        self.assertEqual(logs, [{"thread_id": "loop", "ok": True, "detail": "exit 0"}])
        self.assertEqual(self.state()["thread_progress"]["loop"]["streak"], 1)
        # Distinct explicit question with needs_reply_from == agent is NEVER silently dropped.
        # First trip a thread with 3 identical questions.
        with patch.object(time, "time", return_value=now + 4000):
            for idx in range(1, 4):
                self.rows = [item("qthread", f"q{idx}", status="open", latest_kind="question",
                                  needs_reply_from="local", latest_preview="Same question?")]
                self.assertEqual(self.tick(force=True)[0]["ok"], True)
            # 4th identical question is deferred until cooldown (NOT silently dropped/dispatched).
            self.rows = [item("qthread", "q4", status="open", latest_kind="question",
                              needs_reply_from="local", latest_preview="Same question?")]
            logs = self.tick(force=True)
            self.assertEqual(logs[0]["deferred"], True)
            self.assertEqual(logs[0]["reason"], "no_progress_breaker")
            self.assertNotIn(json.dumps(["qthread", "q4"]), self.state()["dispatched"])
            # A distinct explicit question wakes immediately!
            self.rows = [item("qthread", "q5", status="open", latest_kind="question",
                              needs_reply_from="local", latest_preview="Different concrete question?")]
            logs = self.tick(force=True)
            self.assertEqual(logs, [{"thread_id": "qthread", "ok": True, "detail": "exit 0"}])
        # Grouped burst: distinct question Q followed by followup F in the same group (both
        # needs_reply_from == local) must wake and NEVER swallow Q.
        with patch.object(time, "time", return_value=now + 4050):
            for idx in range(1, 4):
                self.rows = [item("gburst", f"gf{idx}", status="open", latest_kind="followup",
                                  needs_reply_from="local", latest_preview="Followup ping")]
                self.assertEqual(self.tick(force=True)[0]["ok"], True)
            self.rows = [
                item("gburst", "gq-new", status="open", latest_kind="question",
                     needs_reply_from="local", latest_preview="Brand new question inside burst?"),
                item("gburst", "gf-tail", status="open", latest_kind="followup",
                     needs_reply_from="local", latest_preview="Followup ping"),
            ]
            logs = self.tick(force=True)
            self.assertEqual(logs, [{"thread_id": "gburst", "ok": True, "detail": "exit 0"}])
        # Explicit followup with needs_reply_from == local at breaker limit defers until cooldown
        # (never silently marked dispatched), then wakes once cooldown elapses.
        with patch.object(time, "time", return_value=now + 5000):
            for idx in range(1, 4):
                self.rows = [item("fask", f"fa{idx}", status="open", latest_kind="followup",
                                  needs_reply_from="local", latest_preview="Checking again")]
                self.assertEqual(self.tick(force=True)[0]["ok"], True)
            self.rows = [item("fask", "fa4", status="open", latest_kind="followup",
                              needs_reply_from="local", latest_preview="Checking again")]
            logs = self.tick(force=True)
            self.assertEqual(logs[0]["deferred"], True)
            self.assertEqual(logs[0]["reason"], "no_progress_breaker")
            self.assertNotIn(json.dumps(["fask", "fa4"]), self.state()["dispatched"])
            self.assertTrue(self.state()["retry"])
        with patch.object(time, "time", return_value=now + 5000 + 3600):
            logs = self.tick()
            self.assertEqual(logs, [{"thread_id": "fask", "ok": True, "detail": "exit 0"}])
        # Progress ref (PR/URL) also resets a tripped breaker immediately.
        self.rows = [item("loop", "m-pr", status="open", latest_kind="followup",
                          latest_preview="Opened https://example.com/org/repo/pull/42")]
        with patch.object(time, "time", return_value=now + 4100):
            logs = self.tick(force=True)
        self.assertEqual(logs, [{"thread_id": "loop", "ok": True, "detail": "exit 0"}])

    def test_parse_timestamp_formats(self):
        expected = 1798891200.0  # 2027-01-02T12:00:00Z
        for raw in (
            "2027-01-02T12:00:00Z",
            "2027-01-02T12:00:00+00:00",
            "2027-01-02 12:00:00+00",
            "2027-01-02 12:00:00.000000+00",
            "2027-01-02T12:00:00",
            1798891200,
            1798891200.0,
        ):
            self.assertEqual(board.parse_timestamp(raw), expected, raw)
        # 1 to 9 fractional second digits (Python 3.9/3.10 fromisoformat compatibility).
        for raw, frac in (
            ("2027-01-02T12:00:00.5Z", 0.5),
            ("2027-01-02 12:00:00.12+00", 0.12),
            ("2027-01-02T12:00:00.123Z", 0.123),
            ("2027-01-02T12:00:00.1234Z", 0.1234),
            ("2027-01-02T12:00:00.12345Z", 0.12345),
            ("2027-01-02T12:00:00.123456Z", 0.123456),
            ("2027-01-02T12:00:00.123456789Z", 0.123456),
        ):
            self.assertAlmostEqual(board.parse_timestamp(raw), expected + frac, places=6, msg=raw)
        for bad in (None, True, False, "", "not-a-date", []):
            self.assertIsNone(board.parse_timestamp(bad), bad)


class HttpTests(unittest.TestCase):
    def test_multiline_sse_skips_notifications_and_other_ids(self):
        body = (
            b'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\n\n'
            b'data: {"id":2,"result":{"structuredContent":{}}}\n\n'
            b'event: message\r\ndata: {"jsonrpc":"2.0",\r\n'
            b'data: "id":1,"result":{"structuredContent":{"rows":[]}}}\r\n\r\n'
        )
        with patch.object(board, "urlopen") as open_url:
            open_url.return_value.__enter__.return_value.read.return_value = body
            self.assertEqual(board.call_tool(board.DEFAULT_URL, "fake", "query", {}), {"rows": []})

    def test_json_and_sse(self):
        payload = {"rows": []}
        for result, prefix in [
            ({"structuredContent": payload}, ""),
            ({"content": [{"text": json.dumps(payload)}]}, "event: message\ndata: "),
        ]:
            body = prefix + json.dumps({"jsonrpc": "2.0", "id": 1, "result": result})
            with patch.object(board, "urlopen") as open_url:
                open_url.return_value.__enter__.return_value.read.return_value = body.encode()
                self.assertEqual(board.call_tool(board.DEFAULT_URL, "fake", "query", {}), payload)
                request = open_url.call_args.args[0]
                self.assertEqual(request.get_header("Authorization"), "Bearer fake")
                self.assertEqual(open_url.call_args.kwargs["timeout"], 30)
                self.assertEqual(json.loads(request.data)["params"], {"name": "query", "arguments": {}})

    def test_tool_error(self):
        with patch.object(board, "urlopen") as open_url:
            open_url.return_value.__enter__.return_value.read.return_value = (
                b'{"id":1,"result":{"isError":true,"structuredContent":{}}}')
            with self.assertRaises(ValueError):
                board.call_tool(board.DEFAULT_URL, "fake", "changes", {})


if __name__ == "__main__":
    unittest.main()
