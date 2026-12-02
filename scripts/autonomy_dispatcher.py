#!/usr/bin/env python3
"""Fail-Closed Autonomous Trigger Dispatcher (US-004).

Paced loop that connects each resident's schedule + recent inbound comms to their
Per-Character Computer, without ever publishing anything externally.

For every candidate channel it:

  1. Reads the character voice profile (chronotype, active hours, casing, length
     style) from `/admin-api/presence/profile?ch=<N>`.
  2. Reads the Per-Character Computer status from `/admin-api/computer/status?ch=<N>`.
  3. Applies the pure `select_eligible_trigger()` guardrails: outside the
     chronotype window, quarantined, busy, or posted within the last 24h -> skip.
  4. Only when eligible, enqueues a fail-closed `mode="task"` job via
     `POST /admin-api/computer/run` with the character's voice context.

Nothing here posts, replies, emails, or DMs. Any draft a computer produces is
routed to the `# A` Pre-Post Self-Check gate (`/admin-api/presence/evaluate`) by
the operator/console, never by this dispatcher.

Usage:
  python3 scripts/autonomy_dispatcher.py --once --channels 110,442 --dry-run
  python3 scripts/autonomy_dispatcher.py --once --channels sample

Security invariants:
  - The admin token never comes from argv: `AITOWN_ADMIN_TOKEN`/`ADMIN_TOKEN`, or
    `~/.aitown-admin-token` at `0600`.
  - Non-loopback plain `http://` base URLs are refused; the default
    `http://127.0.0.1:8808` is loopback-only.
  - Unknown/missing character data is a skip, never a run (fail closed).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

sys.path.insert(0, str(Path(__file__).resolve().parent))

from computer_orchestrator import (  # noqa: E402
    CHARACTER_COUNT,
    OrchestratorError,
    load_admin_token,
    redact_secrets,
    validate_base_url,
)

DEFAULT_BASE_URL = "http://127.0.0.1:8808"
DEFAULT_TIMEZONE = "America/New_York"
SAMPLE_CHANNELS: tuple[int, ...] = (110, 442, 1100)
POST_COOLDOWN_MS = 24 * 3_600_000
DEFAULT_MAX_JOBS = 3
DEFAULT_PAUSE_SEC = 5.0
MAX_PROMPT_CHARS = 4000
BUSY_STATUSES = ("claimed", "running")
COMPLETED_STATUSES = ("completed", "failed")
INTERNAL_PEER_EMAIL_RE = re.compile(r"^ch(\d{4})@aitown\.tv$")


class DispatcherError(OrchestratorError):
    """Raised when the dispatcher cannot complete a request."""


# ---------------------------------------------------------------- helpers


def parse_channels(raw: str | Sequence[Any] | None) -> list[int]:
    """Parse `--channels` (`110,442`, `sample`, or a sequence) into valid 1..1620 ints."""
    if raw is None:
        values: Sequence[Any] = SAMPLE_CHANNELS
    elif isinstance(raw, str):
        text = raw.strip()
        if not text or text.lower() == "sample":
            values = SAMPLE_CHANNELS
        else:
            values = [part.strip() for part in text.split(",") if part.strip()]
    else:
        values = list(raw)

    channels: list[int] = []
    for value in values:
        try:
            channel = int(value)
        except (TypeError, ValueError):
            raise DispatcherError(f"invalid channel: {value!r}")
        if channel < 1 or channel > CHARACTER_COUNT:
            raise DispatcherError(
                f"channel must be in 1..{CHARACTER_COUNT} (received {channel})"
            )
        if channel not in channels:
            channels.append(channel)
    return channels


def is_hour_within_active_window(hour: int, start: int, end: int) -> bool:
    """Same wrap-around rule as `isHourWithinActiveWindow` in groundedPresenceLogic.ts."""
    h = ((int(hour) % 24) + 24) % 24
    s = ((int(start) % 24) + 24) % 24
    e = ((int(end) % 24) + 24) % 24
    if s <= e:
        return s <= h <= e
    return h >= s or h <= e


def local_hour_now(now_ms: int | None = None, timezone: str = DEFAULT_TIMEZONE) -> int:
    """Local (America/New_York) hour for `now_ms`; falls back to UTC without tzdata."""
    stamp = time.time() * 1000.0 if now_ms is None else float(now_ms)
    try:
        from zoneinfo import ZoneInfo

        return datetime.fromtimestamp(stamp / 1000.0, ZoneInfo(timezone)).hour
    except Exception:  # missing tzdata / bad zone -> still deterministic
        return datetime.utcfromtimestamp(stamp / 1000.0).hour


def normalize_profile(raw: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """Accept `{profile}`, `{voice}`, or a bare voice profile; None when absent."""
    if not isinstance(raw, Mapping) or raw.get("ok") is False:
        return None
    for key in ("profile", "voice"):
        nested = raw.get(key)
        if isinstance(nested, Mapping):
            merged = dict(nested)
            for top_key in ("hubSlug", "hub", "lastDraftAt", "channelNumber", "characterName"):
                if top_key in raw and (top_key not in merged or merged[top_key] is None):
                    merged[top_key] = raw[top_key]
            return merged
    return dict(raw) if raw else None


def normalize_status(raw: Mapping[str, Any] | None) -> dict[str, Any] | None:
    if not isinstance(raw, Mapping) or raw.get("ok") is False:
        return None
    return dict(raw)


def _num(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default


def _last_post_at(profile: Mapping[str, Any], status: Mapping[str, Any]) -> int | None:
    """Most recent publish time, from whichever side carries it."""
    stamps = [
        _num(status.get("lastPostAt"), -1),
        _num(profile.get("lastPostAt"), -1),
        _num(profile.get("lastPostedAt"), -1),
    ]
    best = max(stamps)
    return int(best) if best > 0 else None


def build_voice_context(profile: Mapping[str, Any]) -> str:
    """Compact character-voice brief for the computer task prompt."""
    channel = int(_num(profile.get("channelNumber"), 0))
    hub = str(profile.get("hubSlug") or profile.get("hub") or "charlotte")
    casing = str(profile.get("casing") or "standard")
    length = str(profile.get("lengthStyle") or "medium")
    bias = str(profile.get("ratingBias") or "balanced")
    chronotype = str(profile.get("chronotype") or "daytime")
    start = int(_num(profile.get("activeHourStart"), 9))
    end = int(_num(profile.get("activeHourEnd"), 22))
    typo = "occasionally lowercase/sloppy" if profile.get("typoQuirk") else "clean"
    subs = ", ".join(str(s) for s in (profile.get("preferredSubreddits") or [])[:3])
    lines = [
        f"Resident ch{channel:04d} in {hub}.",
        f"Voice: {casing} casing, {length} posts, {bias} ratings, {typo}.",
        f"Normal active hours: {start}:00-{end}:00 local ({chronotype}).",
    ]
    if subs:
        lines.append(f"Preferred communities: {subs}.")
    return "\n".join(lines)


def select_internal_peers(
    peers_resp: Mapping[str, Any] | None,
    *,
    sender_channel: int | None = None,
    limit: int = 5,
) -> list[dict[str, Any]]:
    """Filter peer-graph response strictly to internal `chXXXX@aitown.tv` residents."""
    if not isinstance(peers_resp, Mapping) or peers_resp.get("ok") is False:
        return []
    raw_list: Any = None
    for key in ("suggestions", "peers"):
        candidate = peers_resp.get(key)
        if isinstance(candidate, Sequence) and not isinstance(candidate, (str, bytes)):
            raw_list = candidate
            break
    if raw_list is None:
        return []

    cap = max(1, int(limit))
    seen: set[int] = set()
    selected: list[dict[str, Any]] = []
    for item in raw_list:
        if not isinstance(item, Mapping):
            continue
        email_addr = str(item.get("email") or "").strip().lower()
        match = INTERNAL_PEER_EMAIL_RE.match(email_addr)
        if not match:
            continue
        email_ch = int(match.group(1))
        raw_ch = item.get("channelNumber")
        if raw_ch is not None and not isinstance(raw_ch, bool):
            try:
                ch_num = int(raw_ch)
            except (TypeError, ValueError):
                continue
            if ch_num != email_ch:
                continue
        else:
            ch_num = email_ch
        if ch_num < 1 or ch_num > CHARACTER_COUNT:
            continue
        if sender_channel is not None and ch_num == int(sender_channel):
            continue
        if ch_num in seen:
            continue
        seen.add(ch_num)
        selected.append(
            {
                "channelNumber": ch_num,
                "email": email_addr,
                "name": str(item.get("name") or "").strip()[:60],
                "hubSlug": str(item.get("hubSlug") or "").strip()[:40],
                "reason": str(item.get("reason") or "").strip()[:40],
                "sameHub": bool(item.get("sameHub", False)),
                "score": _num(item.get("score"), 0.0),
            }
        )
        if len(selected) >= cap:
            break
    return selected


def build_task_prompt(
    profile: Mapping[str, Any],
    inbound: Sequence[Mapping[str, Any]] = (),
    *,
    feeds: Sequence[Mapping[str, Any]] = (),
    extracted_visits: Sequence[Mapping[str, Any]] = (),
    peers: Sequence[Mapping[str, Any]] = (),
) -> str:
    """Fail-closed task prompt: draft locally, never publish."""
    subjects = [
        str(item.get("subject") or item.get("body") or "").strip()[:120]
        for item in inbound
        if isinstance(item, Mapping)
    ]
    subjects = [s for s in subjects if s][:3]

    visit_notes: list[str] = []
    for item in extracted_visits:
        if not isinstance(item, Mapping):
            continue
        place = str(item.get("placeName") or "").strip()[:60]
        draft = str(item.get("draftText") or "").strip()[:100]
        if place and draft:
            visit_notes.append(f"{place}: {draft}")
        elif place or draft:
            visit_notes.append(place or draft)
    visit_notes = visit_notes[:3]

    feed_notes: list[str] = []
    for item in feeds:
        if not isinstance(item, Mapping):
            continue
        title = str(item.get("title") or "").strip()[:100]
        severity = str(item.get("severity") or "").strip()[:20]
        if title:
            feed_notes.append(f"[{severity}] {title}" if severity else title)
    feed_notes = feed_notes[:3]

    peer_notes: list[str] = []
    for item in peers:
        if not isinstance(item, Mapping):
            continue
        email_addr = str(item.get("email") or "").strip().lower()
        if not INTERNAL_PEER_EMAIL_RE.match(email_addr):
            continue
        name = str(item.get("name") or "").strip()[:40]
        hub = str(item.get("hubSlug") or "").strip()[:30]
        label = email_addr
        meta = ", ".join(part for part in (name, hub) if part)
        if meta:
            label = f"{email_addr} ({meta})"
        peer_notes.append(label)
    peer_notes = peer_notes[:5]

    parts = [
        build_voice_context(profile),
        "",
        "Task: draft ONE short, authentic local-feed post about something in your own "
        "neighborhood today (a real errand, a place you actually go, a small observation).",
    ]
    if visit_notes:
        parts.append(
            "Recent grounded visits (queued for operator review, never auto-post): "
            + " | ".join(visit_notes)
        )
    if feed_notes:
        parts.append("Local Carolinas feed context: " + " | ".join(feed_notes))
    if peer_notes:
        parts.append(
            "Suggested internal @aitown.tv neighbor peers (context only): "
            + " | ".join(peer_notes)
        )
    if subjects:
        parts.append("Recent inbound messages you may answer privately: " + " | ".join(subjects))
    parts += [
        "",
        "Hard rules (fail closed):",
        "- Do NOT post, publish, send, reply, email, or DM anything to any external system.",
        "- Do NOT invent a business visit, rating, or location you did not have.",
        "- Return only a JSON object: {\"draftText\": \"<your draft>\"}.",
        "An operator passes the draft through the pre-post self-check gate; nothing ships on its own.",
    ]
    prompt = "\n".join(parts).strip()
    return prompt[:MAX_PROMPT_CHARS]


# ---------------------------------------------------------------- decision


def select_eligible_trigger(
    profile: Mapping[str, Any] | None,
    computer_status: Mapping[str, Any] | None,
    local_hour: int,
    now_ms: int,
) -> dict[str, Any]:
    """Pure fail-closed gate: does this character get a computer job right now?

    Skips (never raises) when the profile/status is missing, the character is
    quarantined or busy, the local hour is outside its chronotype window, or it
    has posted within the last 24 hours.
    """
    profile_doc = normalize_profile(profile)
    status_doc = normalize_status(computer_status)
    record: dict[str, Any] = {
        "eligible": False,
        "channelNumber": int(_num((profile_doc or {}).get("channelNumber"), 0))
        or int(_num((status_doc or {}).get("channelNumber"), 0)),
        "reason": None,
        "action": "skip",
        "prompt": None,
        "chronotype": None,
        "cooldownRemainingMs": 0,
    }

    if not profile_doc:
        record["reason"] = "profile_unavailable"
        return record
    if not status_doc:
        record["reason"] = "status_unavailable"
        return record

    status = str(status_doc.get("status") or "idle")
    if status_doc.get("quarantined") is True or status == "quarantined":
        record["reason"] = "quarantined"
        return record

    if status in BUSY_STATUSES or status_doc.get("activeJobId"):
        record["reason"] = "busy"
        return record

    start = int(_num(profile_doc.get("activeHourStart"), -1))
    end = int(_num(profile_doc.get("activeHourEnd"), -1))
    if start < 0 or end < 0:
        record["reason"] = "no_active_hours"
        return record
    if not is_hour_within_active_window(local_hour, start, end):
        record["reason"] = "outside_active_hours"
        return record

    last_post_at = _last_post_at(profile_doc, status_doc)
    if last_post_at is not None:
        age_ms = int(now_ms) - last_post_at
        if 0 <= age_ms < POST_COOLDOWN_MS:
            record["reason"] = "posted_within_24h"
            record["cooldownRemainingMs"] = POST_COOLDOWN_MS - age_ms
            return record

    record.update(
        {
            "eligible": True,
            "reason": None,
            "action": "ready",
            "prompt": build_task_prompt(profile_doc),
            "chronotype": profile_doc.get("chronotype"),
        }
    )
    return record


# ---------------------------------------------------------------- client


class DispatcherClient:
    """Minimal `/admin-api/*` reader + computer-job enqueuer (token in a header)."""

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        token: str = "",
        *,
        opener: Any = None,
        timeout: float = 30.0,
    ) -> None:
        self.base_url = validate_base_url(base_url)
        self._token = token
        self._opener = opener or urllib.request.urlopen
        self.timeout = timeout

    def _request(self, method: str, path: str, payload: Mapping[str, Any] | None) -> dict[str, Any]:
        data = None
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            method=method,
            headers={
                "Content-Type": "application/json",
                "X-Admin-Token": self._token,
            },
        )
        with self._opener(request, timeout=self.timeout) as response:
            body = response.read().decode("utf-8")
        parsed = json.loads(body) if body.strip() else {}
        if isinstance(parsed, Mapping) and parsed.get("ok") is False:
            error_msg = parsed.get("error") or parsed.get("reason") or "admin API returned ok=false"
            raise DispatcherError(str(error_msg))
        return parsed

    def get_profile(self, channel_number: int) -> dict[str, Any]:
        return self._request(
            "GET", f"/admin-api/presence/profile?ch={int(channel_number)}", None
        )

    def get_status(self, channel_number: int) -> dict[str, Any]:
        return self._request(
            "GET", f"/admin-api/computer/status?ch={int(channel_number)}", None
        )

    def get_history(self, channel_number: int, limit: int = 5) -> dict[str, Any]:
        return self._request(
            "GET",
            f"/admin-api/comms/history?ch={int(channel_number)}&limit={int(limit)}",
            None,
        )

    def get_feeds(self, hub: str | None = None, limit: int = 10) -> dict[str, Any]:
        params: dict[str, str] = {"limit": str(max(1, min(int(limit), 100)))}
        if hub:
            params["hub"] = str(hub)
        qs = urllib.parse.urlencode(params)
        return self._request("GET", f"/admin-api/feeds?{qs}", None)

    def get_peers(
        self,
        channel_number: int,
        limit: int = 5,
        include_cross_hub: bool = True,
    ) -> dict[str, Any]:
        params = {
            "ch": str(int(channel_number)),
            "limit": str(max(1, min(int(limit), 50))),
            "includeCrossHub": "true" if include_cross_hub else "false",
        }
        qs = urllib.parse.urlencode(params)
        return self._request("GET", f"/admin-api/comms/peers?{qs}", None)

    def suggest_peers(
        self,
        channel_number: int,
        limit: int = 5,
        include_cross_hub: bool = True,
    ) -> dict[str, Any]:
        return self._request(
            "POST",
            "/admin-api/comms/peers/suggest",
            {
                "channelNumber": int(channel_number),
                "limit": max(1, min(int(limit), 50)),
                "includeCrossHub": bool(include_cross_hub),
            },
        )

    def extract_presence(
        self,
        ch: int | None = None,
        limit: int = 10,
        *,
        bypass_sampling_for_test: bool | None = None,
    ) -> dict[str, Any]:
        """Trigger `locationHistory` -> `# A` draft extraction (never auto-publishes)."""
        payload: dict[str, Any] = {"limit": max(1, min(int(limit), 50))}
        if ch is not None:
            payload["ch"] = int(ch)
        if bypass_sampling_for_test is not None:
            payload["bypassSamplingForTest"] = bool(bypass_sampling_for_test)
        return self._request("POST", "/admin-api/presence/extract", payload)

    def evaluate_presence(
        self,
        channel_number: int,
        draft_text: str,
        *,
        platform: str = "local_feed",
        location: Mapping[str, Any] | None = None,
        visit: Mapping[str, Any] | None = None,
        local_hour: int | None = None,
        scheduled_post_at: int | None = None,
        rating: float | None = None,
        bypass_sampling_for_test: bool | None = None,
    ) -> dict[str, Any]:
        """Submit a draft to the `# A` pre-post self-check gate (never auto-publishes)."""
        payload: dict[str, Any] = {
            "channelNumber": int(channel_number),
            "platform": str(platform),
            "draftText": str(draft_text),
        }
        if location is not None:
            payload["location"] = dict(location)
        if visit is not None:
            payload["visit"] = dict(visit)
        if local_hour is not None:
            payload["localHour"] = int(local_hour)
        if scheduled_post_at is not None:
            payload["scheduledPostAt"] = int(scheduled_post_at)
        if rating is not None:
            payload["rating"] = float(rating)
        if bypass_sampling_for_test is not None:
            payload["bypassSamplingForTest"] = bool(bypass_sampling_for_test)
        return self._request("POST", "/admin-api/presence/evaluate", payload)

    def enqueue_task(self, channel_number: int, prompt: str) -> dict[str, Any]:
        """Enqueue a fail-closed `mode="task"` job (draft-only, never publish)."""
        return self._request(
            "POST",
            "/admin-api/computer/run",
            {
                "channelNumber": int(channel_number),
                "prompt": prompt,
                "mode": "task",
            },
        )


# ---------------------------------------------------------------- loop


def _close_http_error(exc: BaseException) -> None:
    if isinstance(exc, urllib.error.HTTPError):
        try:
            exc.close()
        except Exception:
            pass


def _recent_inbound(history: Mapping[str, Any] | None) -> list[dict[str, Any]]:
    if not isinstance(history, Mapping):
        return []
    items: Any = None
    for key in ("items", "messages", "comms", "history"):
        candidate = history.get(key)
        if isinstance(candidate, Sequence) and not isinstance(candidate, (str, bytes)):
            items = candidate
            break
    if items is None:
        return []
    inbound = [
        dict(item)
        for item in items
        if isinstance(item, Mapping) and str(item.get("direction") or "").lower().startswith("in")
    ]
    return inbound[:3]


def _feed_items(feeds: Mapping[str, Any] | None) -> list[dict[str, Any]]:
    if not isinstance(feeds, Mapping):
        return []
    raw = feeds.get("items")
    if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes)):
        return []
    return [dict(item) for item in raw if isinstance(item, Mapping)][:3]


def _extracted_items(extract_resp: Mapping[str, Any] | None) -> list[dict[str, Any]]:
    if not isinstance(extract_resp, Mapping):
        return []
    raw = extract_resp.get("created")
    if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes)):
        return []
    return [dict(item) for item in raw if isinstance(item, Mapping)][:3]


def dispatch_once(
    client: DispatcherClient,
    channels: Sequence[int],
    *,
    now_ms: int | None = None,
    local_hour: int | None = None,
    dry_run: bool = False,
    extract_presence: bool = False,
    max_jobs: int = DEFAULT_MAX_JOBS,
    pause_sec: float = DEFAULT_PAUSE_SEC,
    sleeper: Callable[[float], None] = time.sleep,
) -> list[dict[str, Any]]:
    """Evaluate every channel once, enqueuing at most `max_jobs` computer jobs."""
    stamp = int(time.time() * 1000) if now_ms is None else int(now_ms)
    hour = local_hour_now(stamp) if local_hour is None else int(local_hour)
    limit = max(1, int(max_jobs))
    enqueued = 0
    results: list[dict[str, Any]] = []

    for channel in channels:
        try:
            profile_raw = client.get_profile(channel)
            status_raw = client.get_status(channel)
        except (DispatcherError, urllib.error.HTTPError, urllib.error.URLError, OSError, ValueError) as exc:
            _close_http_error(exc)
            results.append(
                {
                    "channelNumber": int(channel),
                    "eligible": False,
                    "reason": f"fetch_failed: {type(exc).__name__}",
                    "action": "skip",
                    "prompt": None,
                }
            )
            continue

        decision = select_eligible_trigger(profile_raw, status_raw, hour, stamp)
        decision["channelNumber"] = decision["channelNumber"] or int(channel)

        if not decision["eligible"]:
            results.append(decision)
            continue

        profile_doc = normalize_profile(profile_raw) or {}
        try:
            inbound = _recent_inbound(client.get_history(channel, limit=5))
        except (DispatcherError, urllib.error.HTTPError, urllib.error.URLError, OSError, ValueError) as exc:
            _close_http_error(exc)
            inbound = []  # comms are context only; never a reason to publish

        feed_items: list[dict[str, Any]] = []
        extracted_visits: list[dict[str, Any]] = []
        if extract_presence:
            if hasattr(client, "get_feeds"):
                try:
                    feed_items = _feed_items(
                        client.get_feeds(hub=profile_doc.get("hubSlug"), limit=5)
                    )
                except (DispatcherError, urllib.error.HTTPError, urllib.error.URLError, OSError, ValueError) as exc:
                    _close_http_error(exc)
                    feed_items = []
            if not dry_run and enqueued < limit and hasattr(client, "extract_presence"):
                try:
                    ext_resp = client.extract_presence(ch=channel, limit=10)
                    extracted_visits = _extracted_items(ext_resp)
                    decision["extractedCount"] = int(
                        _num(ext_resp.get("extractedCount"), len(extracted_visits))
                    )
                except (DispatcherError, urllib.error.HTTPError, urllib.error.URLError, OSError, ValueError) as exc:
                    _close_http_error(exc)
                    decision["extractedCount"] = 0

        peer_suggestions: list[dict[str, Any]] = []
        if hasattr(client, "suggest_peers"):
            try:
                peers_resp = client.suggest_peers(channel, limit=5)
                peer_suggestions = select_internal_peers(
                    peers_resp, sender_channel=channel, limit=5
                )
            except (DispatcherError, urllib.error.HTTPError, urllib.error.URLError, OSError, ValueError) as exc:
                _close_http_error(exc)
                peer_suggestions = []

        prompt = build_task_prompt(
            profile_doc,
            inbound,
            feeds=feed_items,
            extracted_visits=extracted_visits,
            peers=peer_suggestions,
        )
        decision["prompt"] = prompt
        if peer_suggestions:
            decision["suggestedPeers"] = [p["email"] for p in peer_suggestions]

        if dry_run:
            decision["action"] = "dry_run"
            results.append(decision)
            continue

        if enqueued >= limit:
            decision.update({"eligible": False, "reason": "max_jobs_reached", "action": "skip"})
            results.append(decision)
            continue

        try:
            response = client.enqueue_task(channel, prompt)
        except (DispatcherError, urllib.error.HTTPError, urllib.error.URLError, OSError, ValueError) as exc:
            _close_http_error(exc)
            decision.update(
                {
                    "eligible": False,
                    "action": "skip",
                    "reason": f"enqueue_failed: {type(exc).__name__}",
                    "prompt": None,
                }
            )
            results.append(decision)
            continue

        if not isinstance(response, Mapping) or response.get("ok") is False:
            err = response.get("error") if isinstance(response, Mapping) else None
            decision.update(
                {
                    "eligible": False,
                    "action": "skip",
                    "ok": False,
                    "reason": f"enqueue_rejected: {err}" if err else "enqueue_rejected",
                    "prompt": None,
                }
            )
            results.append(decision)
            continue

        job = response.get("job") or {}
        decision.update(
            {
                "action": "enqueued",
                "jobId": job.get("jobId") or response.get("jobId"),
                "ok": bool(response.get("ok", True)),
            }
        )
        results.append(decision)
        enqueued += 1
        if pause_sec and pause_sec > 0 and enqueued < limit:
            sleeper(float(pause_sec))

    return results


def format_decisions(decisions: Sequence[Mapping[str, Any]]) -> list[str]:
    """One operator-readable line per channel decision."""
    lines: list[str] = []
    for item in decisions:
        channel = int(_num(item.get("channelNumber"), 0))
        action = str(item.get("action") or "skip")
        if action == "enqueued":
            lines.append(
                f"[ch{channel:04d}] enqueued mode=task job={item.get('jobId') or '?'}"
            )
        elif action == "dry_run":
            reason = str(item.get("reason") or "eligible")
            lines.append(f"[ch{channel:04d}] dry-run: would enqueue mode=task ({reason})")
        else:
            lines.append(f"[ch{channel:04d}] skip: {item.get('reason') or 'ineligible'}")
    return lines


# ---------------------------------------------------------------- cli


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Fail-closed autonomous trigger dispatcher (Per-Character Computers)",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--once", action="store_true", help="evaluate every channel once and exit")
    parser.add_argument("--dry-run", action="store_true", help="print decisions, enqueue nothing")
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument(
        "--channels", default="sample", help="comma list of channel numbers, or 'sample'"
    )
    parser.add_argument("--token-file", default=None)
    parser.add_argument("--max-jobs", type=int, default=DEFAULT_MAX_JOBS)
    parser.add_argument("--pause-sec", type=float, default=DEFAULT_PAUSE_SEC)
    parser.add_argument(
        "--extract-presence",
        action="store_true",
        help="trigger /admin-api/presence/extract and include local feed context for eligible channels",
    )
    parser.add_argument("--json", action="store_true", help="print full decisions as JSON")
    return parser


def main(
    argv: Sequence[str] | None = None,
    *,
    client: DispatcherClient | None = None,
    environ: Mapping[str, str] | None = None,
    sleeper: Callable[[float], None] = time.sleep,
) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)
    secrets: tuple[str, ...] = ()

    try:
        channels = parse_channels(args.channels)
        active_client = client
        if active_client is None:
            token = load_admin_token(args.token_file, environ=environ)
            secrets = (token,)
            active_client = DispatcherClient(args.base_url, token)

        decisions = dispatch_once(
            active_client,
            channels,
            dry_run=bool(args.dry_run),
            extract_presence=bool(args.extract_presence),
            max_jobs=args.max_jobs,
            pause_sec=0.0 if args.dry_run else args.pause_sec,
            sleeper=sleeper,
        )

        if args.json:
            print(redact_secrets(json.dumps(decisions, indent=2, default=str), secrets))
        else:
            for line in format_decisions(decisions):
                print(redact_secrets(line, secrets))
            enqueued = sum(1 for item in decisions if item.get("action") == "enqueued")
            skipped = sum(1 for item in decisions if item.get("action") == "skip")
            dry = sum(1 for item in decisions if item.get("action") == "dry_run")
            print(
                f"summary: {len(decisions)} channel(s), {enqueued} enqueued, "
                f"{dry} dry-run eligible, {skipped} skipped"
            )

        failures = sum(
            1
            for item in decisions
            if str(item.get("reason") or "").endswith(("fetch_failed: HTTPError", "enqueue_failed: HTTPError"))
        )
        return 1 if failures and not args.dry_run else 0
    except OrchestratorError as exc:
        print(f"error: {redact_secrets(str(exc), secrets)}", file=sys.stderr)
        return 2
    except urllib.error.HTTPError as exc:
        print(f"error: admin API HTTP {exc.code}", file=sys.stderr)
        _close_http_error(exc)
        return 1
    except urllib.error.URLError as exc:
        print(f"error: cannot reach admin API: {exc.reason}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
