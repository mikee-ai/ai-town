#!/usr/bin/env python3
"""Unit tests for scripts/autonomy_dispatcher.py (US-004)."""

from __future__ import annotations

import io
import json
import sys
import unittest
import urllib.error
from contextlib import redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import autonomy_dispatcher as ad  # noqa: E402

NOW = 1_800_000_000_000  # arbitrary fixed clock
DAY_MS = 24 * 3_600_000


def early_bird(**overrides):
    profile = {
        "channelNumber": 110,
        "hubSlug": "ballantyne",
        "casing": "lowercase",
        "lengthStyle": "short",
        "ratingBias": "balanced",
        "chronotype": "early_bird",
        "activeHourStart": 6,
        "activeHourEnd": 19,
        "preferredSubreddits": ["r/charlotte"],
    }
    profile.update(overrides)
    return profile


def idle_status(**overrides):
    status = {
        "ok": True,
        "channelNumber": 110,
        "status": "idle",
        "quarantined": False,
        "activeJobId": None,
        "lastJobAt": NOW - 3 * DAY_MS,
    }
    status.update(overrides)
    return status


class FakeResponse:
    def __init__(self, payload) -> None:
        self._body = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc_info) -> bool:
        return False


class FakeClient:
    """Records GETs/POSTs; serves canned profile/status/history per channel."""

    def __init__(self, profiles=None, statuses=None, history=None, fail_channels=()) -> None:
        self.profiles = profiles or {}
        self.statuses = statuses or {}
        self.history = history or {}
        self.fail_channels = set(fail_channels)
        self.calls: list[tuple[str, int]] = []
        self.enqueued: list[dict] = []

    def get_profile(self, channel_number):
        self.calls.append(("profile", channel_number))
        if channel_number in self.fail_channels:
            raise urllib.error.HTTPError("url", 500, "boom", {}, io.BytesIO(b""))
        return self.profiles.get(channel_number, {"ok": False})

    def get_status(self, channel_number):
        self.calls.append(("status", channel_number))
        return self.statuses.get(channel_number, {"ok": False})

    def get_history(self, channel_number, limit=5):
        self.calls.append(("history", channel_number))
        return {"ok": True, "messages": self.history.get(channel_number, [])}

    def enqueue_task(self, channel_number, prompt):
        self.calls.append(("run", channel_number))
        self.enqueued.append({"channelNumber": channel_number, "prompt": prompt})
        return {"ok": True, "job": {"jobId": f"ch{channel_number:04d}-job-0001"}}


def decide(profile, status, hour=10, now_ms=NOW):
    return ad.select_eligible_trigger(profile, status, hour, now_ms)


class ActiveHourGatingTests(unittest.TestCase):
    def test_inside_window_is_eligible(self):
        res = decide(early_bird(), idle_status(), hour=7)
        self.assertTrue(res["eligible"])
        self.assertIsNone(res["reason"])
        self.assertIn("Resident ch0110", res["prompt"])

    def test_outside_window_skips(self):
        res = decide(early_bird(), idle_status(), hour=3)
        self.assertFalse(res["eligible"])
        self.assertEqual(res["reason"], "outside_active_hours")
        self.assertIsNone(res["prompt"])

    def test_window_boundaries_are_inclusive(self):
        self.assertTrue(decide(early_bird(), idle_status(), hour=6)["eligible"])
        self.assertTrue(decide(early_bird(), idle_status(), hour=19)["eligible"])
        self.assertFalse(decide(early_bird(), idle_status(), hour=20)["eligible"])

    def test_night_owl_window_wraps_past_midnight(self):
        owl = early_bird(chronotype="night_owl", activeHourStart=13, activeHourEnd=1)
        self.assertTrue(decide(owl, idle_status(), hour=23)["eligible"])
        self.assertTrue(decide(owl, idle_status(), hour=1)["eligible"])
        self.assertFalse(decide(owl, idle_status(), hour=5)["eligible"])

    def test_missing_active_hours_fails_closed(self):
        bare = early_bird()
        del bare["activeHourStart"]
        del bare["activeHourEnd"]
        res = decide(bare, idle_status())
        self.assertFalse(res["eligible"])
        self.assertEqual(res["reason"], "no_active_hours")

    def test_missing_profile_or_status_fails_closed(self):
        self.assertEqual(decide(None, idle_status())["reason"], "profile_unavailable")
        self.assertEqual(decide(early_bird(), None)["reason"], "status_unavailable")


class CooldownTests(unittest.TestCase):
    def test_posted_two_hours_ago_skips(self):
        res = decide(early_bird(), idle_status(lastPostAt=NOW - 2 * 3_600_000))
        self.assertFalse(res["eligible"])
        self.assertEqual(res["reason"], "posted_within_24h")
        self.assertGreater(res["cooldownRemainingMs"], 0)
        self.assertLessEqual(res["cooldownRemainingMs"], 24 * 3_600_000)

    def test_posted_twenty_five_hours_ago_is_eligible(self):
        res = decide(early_bird(), idle_status(lastPostAt=NOW - 25 * 3_600_000))
        self.assertTrue(res["eligible"])

    def test_exactly_24h_ago_is_eligible(self):
        res = decide(early_bird(), idle_status(lastPostAt=NOW - DAY_MS))
        self.assertTrue(res["eligible"])

    def test_profile_side_last_post_also_counts(self):
        profile = early_bird(lastPostAt=NOW - 3_600_000)
        res = decide(profile, idle_status())
        self.assertFalse(res["eligible"])
        self.assertEqual(res["reason"], "posted_within_24h")

    def test_no_post_history_is_eligible(self):
        res = decide(early_bird(), idle_status(lastJobAt=None))
        self.assertTrue(res["eligible"])


class BusyAndQuarantineTests(unittest.TestCase):
    def test_running_status_skips_busy(self):
        res = decide(early_bird(), idle_status(status="running"))
        self.assertFalse(res["eligible"])
        self.assertEqual(res["reason"], "busy")

    def test_claimed_status_skips_busy(self):
        self.assertEqual(decide(early_bird(), idle_status(status="claimed"))["reason"], "busy")

    def test_active_job_id_skips_busy(self):
        res = decide(early_bird(), idle_status(activeJobId="ch0110-job-0001"))
        self.assertEqual(res["reason"], "busy")

    def test_idle_with_finished_job_is_not_busy(self):
        res = decide(early_bird(), idle_status(lastJobId="ch0110-job-0001"))
        self.assertTrue(res["eligible"])

    def test_quarantined_status_skips(self):
        self.assertEqual(
            decide(early_bird(), idle_status(status="quarantined"))["reason"], "quarantined"
        )

    def test_quarantined_flag_skips(self):
        self.assertEqual(
            decide(early_bird(), idle_status(quarantined=True))["reason"], "quarantined"
        )

    def test_quarantine_beats_busy_and_hours(self):
        res = decide(early_bird(), idle_status(status="quarantined", activeJobId="x"), hour=3)
        self.assertEqual(res["reason"], "quarantined")


class PromptTests(unittest.TestCase):
    def test_prompt_carries_voice_and_fail_closed_rules(self):
        prompt = ad.build_task_prompt(early_bird())
        self.assertIn("lowercase", prompt)
        self.assertIn("short", prompt)
        self.assertIn("6:00-19:00", prompt)
        self.assertIn("Do NOT post", prompt)
        self.assertIn("{\"draftText\":", prompt)

    def test_prompt_includes_recent_inbound_subject(self):
        prompt = ad.build_task_prompt(
            early_bird(), [{"direction": "inbound", "subject": "cortado recommendation?"}]
        )
        self.assertIn("cortado recommendation?", prompt)

    def test_prompt_length_is_bounded(self):
        prompt = ad.build_task_prompt(early_bird(), [{"subject": "x" * 5000}])
        self.assertLessEqual(len(prompt), ad.MAX_PROMPT_CHARS)


class ChannelParsingTests(unittest.TestCase):
    def test_comma_list(self):
        self.assertEqual(ad.parse_channels("110, 442,110"), [110, 442])

    def test_sample_alias(self):
        self.assertEqual(ad.parse_channels("sample"), list(ad.SAMPLE_CHANNELS))

    def test_empty_falls_back_to_sample(self):
        self.assertEqual(ad.parse_channels(""), list(ad.SAMPLE_CHANNELS))

    def test_out_of_range_rejected(self):
        with self.assertRaises(ad.DispatcherError):
            ad.parse_channels("0")
        with self.assertRaises(ad.DispatcherError):
            ad.parse_channels("1621")

    def test_non_numeric_rejected(self):
        with self.assertRaises(ad.DispatcherError):
            ad.parse_channels("abc")


class DispatchOnceTests(unittest.TestCase):
    def setUp(self):
        self.profiles = {110: early_bird(), 442: early_bird(channelNumber=442)}
        self.statuses = {110: idle_status(), 442: idle_status(channelNumber=442)}

    def test_eligible_channel_enqueues_one_task_job(self):
        client = FakeClient(self.profiles, self.statuses)
        results = ad.dispatch_once(
            client, [110, 442], now_ms=NOW, local_hour=10, pause_sec=0, max_jobs=3
        )
        self.assertEqual([r["action"] for r in results], ["enqueued", "enqueued"])
        self.assertEqual([c["channelNumber"] for c in client.enqueued], [110, 442])
        self.assertEqual(results[0]["jobId"], "ch0110-job-0001")

    def test_enqueue_payload_is_mode_task(self):
        captured = {}

        class PayloadClient(FakeClient):
            def enqueue_task(self, channel_number, prompt):
                captured["channel"] = channel_number
                captured["prompt"] = prompt
                return {"ok": True, "job": {"jobId": "j1"}}

        ad.dispatch_once(
            PayloadClient(self.profiles, self.statuses),
            [110],
            now_ms=NOW,
            local_hour=10,
            pause_sec=0,
        )
        self.assertEqual(captured["channel"], 110)
        self.assertIn("lowercase", captured["prompt"])

    def test_real_client_posts_mode_task_to_computer_run(self):
        seen: dict = {}

        def opener(request, timeout=None):
            seen["url"] = request.full_url
            seen["method"] = request.get_method()
            seen["body"] = json.loads(request.data.decode("utf-8"))
            seen["token"] = request.get_header("X-admin-token")
            return FakeResponse({"ok": True, "job": {"jobId": "j1"}})

        client = ad.DispatcherClient("http://127.0.0.1:8808", "tok", opener=opener)
        client.enqueue_task(110, "draft only")
        self.assertEqual(seen["url"], "http://127.0.0.1:8808/admin-api/computer/run")
        self.assertEqual(seen["method"], "POST")
        self.assertEqual(seen["body"]["mode"], "task")
        self.assertEqual(seen["body"]["channelNumber"], 110)
        self.assertEqual(seen["token"], "tok")

    def test_real_client_refuses_non_loopback_http(self):
        with self.assertRaises(ad.OrchestratorError):
            ad.DispatcherClient("http://aitown.tv", "tok")

    def test_dispatch_never_calls_external_publish_paths(self):
        client = FakeClient(self.profiles, self.statuses)
        ad.dispatch_once(client, [110], now_ms=NOW, local_hour=10, pause_sec=0)
        self.assertEqual([call[0] for call in client.calls if call[0] == "run"], ["run"])
        self.assertEqual(len(client.enqueued), 1)

    def test_dry_run_enqueues_nothing(self):
        client = FakeClient(self.profiles, self.statuses)
        results = ad.dispatch_once(
            client, [110, 442], now_ms=NOW, local_hour=10, dry_run=True, pause_sec=0
        )
        self.assertEqual([r["action"] for r in results], ["dry_run", "dry_run"])
        self.assertEqual(client.enqueued, [])
        self.assertFalse([c for c in client.calls if c[0] == "run"])
        self.assertTrue(all(r["prompt"] for r in results))

    def test_ineligible_channel_is_skipped_without_run(self):
        client = FakeClient(self.profiles, self.statuses)
        results = ad.dispatch_once(client, [110], now_ms=NOW, local_hour=3, pause_sec=0)
        self.assertEqual(results[0]["reason"], "outside_active_hours")
        self.assertEqual(client.enqueued, [])

    def test_fetch_failure_fails_closed(self):
        client = FakeClient(self.profiles, self.statuses, fail_channels={110})
        results = ad.dispatch_once(client, [110], now_ms=NOW, local_hour=10, pause_sec=0)
        self.assertFalse(results[0]["eligible"])
        self.assertTrue(results[0]["reason"].startswith("fetch_failed"))
        self.assertEqual(client.enqueued, [])

    def test_max_jobs_paces_the_batch(self):
        client = FakeClient(self.profiles, self.statuses)
        sleeps: list[float] = []
        results = ad.dispatch_once(
            client,
            [110, 442],
            now_ms=NOW,
            local_hour=10,
            max_jobs=1,
            pause_sec=5,
            sleeper=sleeps.append,
        )
        self.assertEqual([r["action"] for r in results], ["enqueued", "skip"])
        self.assertEqual(results[1]["reason"], "max_jobs_reached")
        self.assertEqual(len(client.enqueued), 1)
        self.assertEqual(sleeps, [])


class CliTests(unittest.TestCase):
    def build(self):
        return FakeClient(
            {110: early_bird(), 442: early_bird(channelNumber=442)},
            {110: idle_status(), 442: idle_status(channelNumber=442, status="running")},
        )

    def run_main(self, argv):
        buffer = io.StringIO()
        with redirect_stdout(buffer):
            code = ad.main(argv, client=self.build(), sleeper=lambda _s: None)
        return code, buffer.getvalue()

    def test_dry_run_output(self):
        code, output = self.run_main(["--once", "--dry-run", "--channels", "110,442"])
        self.assertEqual(code, 0)
        self.assertIn("[ch0110] dry-run: would enqueue mode=task", output)
        self.assertIn("[ch0442] skip: busy", output)
        self.assertIn("0 enqueued", output)
        self.assertIn("1 dry-run eligible", output)

    def test_json_output_contains_decisions(self):
        code, output = self.run_main(["--once", "--dry-run", "--channels", "110", "--json"])
        self.assertEqual(code, 0)
        payload = json.loads(output.split("\nsummary:")[0])
        self.assertEqual(payload[0]["channelNumber"], 110)
        self.assertEqual(payload[0]["action"], "dry_run")

    def test_bad_channel_exits_two(self):
        code, _ = self.run_main(["--once", "--channels", "nope"])
        self.assertEqual(code, 2)

    def test_format_decisions_lines(self):
        lines = ad.format_decisions(
            [
                {"channelNumber": 110, "action": "enqueued", "jobId": "j1"},
                {"channelNumber": 442, "action": "skip", "reason": "quarantined"},
            ]
        )
        self.assertEqual(lines[0], "[ch0110] enqueued mode=task job=j1")
        self.assertEqual(lines[1], "[ch0442] skip: quarantined")


class HelperTests(unittest.TestCase):
    def test_hour_window_wrap(self):
        self.assertTrue(ad.is_hour_within_active_window(0, 22, 3))
        self.assertFalse(ad.is_hour_within_active_window(12, 22, 3))
        self.assertTrue(ad.is_hour_within_active_window(20, 9, 22))
        self.assertFalse(ad.is_hour_within_active_window(25, 9, 22))  # 25 -> 01:00

    def test_normalize_profile_nested_shapes(self):
        self.assertEqual(ad.normalize_profile({"ok": True, "voice": {"channelNumber": 1}})["channelNumber"], 1)
        self.assertEqual(ad.normalize_profile({"profile": {"channelNumber": 2}})["channelNumber"], 2)
        self.assertIsNone(ad.normalize_profile(None))


if __name__ == "__main__":
    unittest.main()
