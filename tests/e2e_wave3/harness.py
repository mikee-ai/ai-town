"""Pure-Python-3.14-stdlib dual-mode E2E harness for AI Town Wave 3.

Zero third-party dependencies (no pytest). Supports:
  - harness mode (default when AITOWN_BASE_URL is unset): loopback servers on 127.0.0.1:0
  - live mode (when AITOWN_BASE_URL is set): opaque-box HTTP & CLI checks against live host
  - strict repo checks (AITOWN_E2E_STRICT_REPO=1)
  - safe mutation gate (AITOWN_E2E_ALLOW_SAFE_MUTATIONS=1)
"""

from __future__ import annotations

import base64
import dataclasses
import email
import email.policy
import hmac
import html
import http.server
import json
import math
import os
import re
import secrets
import shutil
import socket
import socketserver
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Mapping, Sequence

E2E_ROOT = Path(__file__).resolve().parent
REPO_ROOT = E2E_ROOT.parent.parent
CHARACTER_COUNT = 1620
INTERNAL_DOMAIN = "aitown.tv"

LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")
TOKEN_ENV_KEYS = ("AITOWN_ADMIN_TOKEN", "ADMIN_TOKEN")
WAVE2_OVERVIEW_KEYS = (
    "totalCharacters",
    "esimConnected",
    "gmailConnected",
    "fullyConnected",
    "locationHistoryConnected",
    "calendarConnected",
    "androidDevicesConnected",
    "ipGeoLockedCount",
    "blockedDevicesCount",
    "pendingRepliesCount",
    "esimPoolUnassigned",
    "gmailPoolUnassigned",
    "challengedGmails",
    "recycleRiskEsims",
    "byHub",
)
WAVE3_OVERVIEW_KEYS = (
    "alerts",
    "computers",
    "stalwart",
    "groundedPresence",
    "deliverability",
    "llmTelemetry",
)

MIN_DWELL_MINUTES: dict[str, int] = {
    "cafe": 15,
    "restaurant": 25,
    "shop": 10,
    "park": 45,
    "trail": 45,
    "venue": 45,
    "commute": 10,
    "other": 15,
}

FORBIDDEN_SLOP_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ('marketing phrase "hidden gem"', re.compile(r"\bhidden\s+gem\b", re.I)),
    ('marketing phrase "must-visit"', re.compile(r"\bmust[\s-]visit\b", re.I)),
    ('marketing phrase "game changer"', re.compile(r"\bgame[\s-]changer\b", re.I)),
    ('marketing phrase "10/10 would recommend"', re.compile(r"\b10/10\s+would\s+recommend\b", re.I)),
    (
        'marketing phrase "cannot recommend enough"',
        re.compile(r"\bcan(?:not|'t)\s+recommend\s+(?:this\s+|them\s+)?enough\b", re.I),
    ),
    ('marketing phrase "elevated experience"', re.compile(r"\belevated\s+experience\b", re.I)),
    ("excessive exclamation marks", re.compile(r"!{2,}")),
    ("aitown.tv link in post body", re.compile(r"aitown\.tv", re.I)),
)

HUB_COORDINATES: dict[str, tuple[float, float, str, str, str]] = {
    "ballantyne": (35.0527, -80.8481, "Ballantyne", "Charlotte", "NC"),
    "charlotte": (35.2271, -80.8431, "Charlotte", "Charlotte", "NC"),
    "asheville": (35.5951, -82.5515, "Asheville", "Asheville", "NC"),
    "greenville": (34.8526, -82.3940, "Greenville", "Greenville", "SC"),
    "charleston": (32.7765, -79.9311, "Charleston", "Charleston", "SC"),
    "raleigh": (35.7796, -78.6382, "Raleigh", "Raleigh", "NC"),
}

SECRET_KEYS_FORBIDDEN_IN_SEEDS = frozenset(
    {
        "password",
        "appPassword",
        "totpSecret",
        "oauthRefreshToken",
        "iccid",
        "lpaUri",
        "imei",
        "confirmationCode",
        "matchingId",
        "proxyPassword",
    }
)


class TestSafetyError(RuntimeError):
    """Raised when a test attempts an unsafe external action or non-@aitown.tv sink."""


@dataclasses.dataclass
class HttpResult:
    status: int
    headers: dict[str, str]
    body_bytes: bytes
    text: str
    json_data: Any

    def header(self, name: str, default: str = "") -> str:
        target = name.lower()
        for k, v in self.headers.items():
            if k.lower() == target:
                return v
        return default


@dataclasses.dataclass
class CliResult:
    returncode: int
    stdout: str
    stderr: str
    duration_sec: float
    argv: list[str]


# ------------------------------------------------------------------ safety & hygiene


def assert_internal_aitown_email(addr: str) -> str:
    """Fail closed unless `addr` is a single valid internal `@aitown.tv` address."""
    raw = str(addr or "")
    if any(ch in raw for ch in ("\r", "\n", "\x00", ",", ";")):
        raise TestSafetyError(f"Unsafe email address syntax: {addr!r}")
    normalized = raw.strip().lower()
    if not normalized or normalized.count("@") != 1:
        raise TestSafetyError(f"Invalid email address: {addr!r}")
    local, domain = normalized.split("@", 1)
    if not local or any(ch.isspace() for ch in normalized):
        raise TestSafetyError(f"Invalid email local part: {addr!r}")
    if domain != INTERNAL_DOMAIN:
        raise TestSafetyError(
            f"External recipient {addr!r} blocked by fail-closed @{INTERNAL_DOMAIN} test guard"
        )
    return normalized


def redact_secrets(text: Any, secret_values: Sequence[str] = ()) -> str:
    """Strip URL credentials, Bearer/X-Admin-Token headers, and explicit secret values."""
    if text is None:
        return ""
    if isinstance(text, (dict, list, tuple)):
        rendered = json.dumps(text, default=str)
    elif isinstance(text, bytes):
        rendered = text.decode("utf-8", errors="replace")
    else:
        rendered = str(text)
    if not rendered:
        return ""
    redacted = re.sub(
        r"([A-Za-z][A-Za-z0-9+.\-]*://)[^/\s:@]+(:[^/\s@]*)?@",
        r"\1***:***@",
        rendered,
    )
    redacted = re.sub(r"(?i)\b(bearer\s+)[A-Za-z0-9._\-+/=]{6,}", r"\1***", redacted)
    redacted = re.sub(
        r"(?i)(x-admin-token[\"']?\s*[:=]\s*)[\"']?[A-Za-z0-9._\-+/=]{6,}",
        r"\1***",
        redacted,
    )
    for secret in secret_values:
        if secret and len(secret) >= 4:
            redacted = redacted.replace(secret, "***")
    return redacted


def assert_no_secrets_leaked(text: Any, secret_values: Sequence[str] = ()) -> None:
    """Assert that none of `secret_values` or raw credential patterns appear in `text`."""
    if isinstance(text, (dict, list, tuple)):
        haystack = json.dumps(text, default=str)
    elif isinstance(text, bytes):
        haystack = text.decode("utf-8", errors="replace")
    else:
        haystack = str(text or "")

    for secret in secret_values:
        if secret and secret in haystack:
            raise AssertionError("Secret value leaked in output/payload (redacted check failed)")
    if re.search(r"[A-Za-z][A-Za-z0-9+.\-]*://[^/\s:@]+:[^/\s@]+@", haystack):
        raise AssertionError("Credentialed URL (user:pass@host) leaked in output/payload")


def make_secret_file(
    directory: str | Path,
    name: str,
    content: str,
    mode: int = 0o600,
) -> Path:
    """Create a secret file with explicit POSIX permissions (default 0600)."""
    target_dir = Path(directory)
    target_dir.mkdir(parents=True, exist_ok=True)
    path = target_dir / name
    path.write_text(content, encoding="utf-8")
    os.chmod(path, mode)
    return path


def validate_base_url(base_url: str) -> str:
    """Refuse non-http(s) or non-loopback plain `http://` URLs."""
    raw = str(base_url or "").strip()
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"base URL must be http(s): {base_url!r}")
    host = (parsed.hostname or "").lower()
    if parsed.scheme == "http" and host not in LOOPBACK_HOSTS:
        raise ValueError(f"base URL must use https outside loopback (got {base_url!r})")
    return raw.rstrip("/")


def load_admin_token(
    token_file: str | Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> str:
    """Load admin token from explicit `0600` file, env, `AITOWN_TOKEN_FILE`, or `~/.aitown-admin-token`."""
    env = os.environ if environ is None else environ

    def _read_0600(path: Path) -> str:
        if not path.exists():
            raise FileNotFoundError(f"Admin token file not found: {path}")
        mode = path.stat().st_mode & 0o777
        if mode & 0o077:
            raise PermissionError(f"Token file {path} must be 0600 (found {oct(mode)})")
        tok = path.read_text(encoding="utf-8").strip()
        if not tok:
            raise ValueError(f"Token file is empty: {path}")
        return tok

    if token_file:
        return _read_0600(Path(token_file).expanduser())
    for key in TOKEN_ENV_KEYS:
        val = str(env.get(key, "") or "").strip()
        if val:
            return val
    env_file = str(env.get("AITOWN_TOKEN_FILE", "") or "").strip()
    if env_file:
        return _read_0600(Path(env_file).expanduser())
    default_path = Path(str(env.get("HOME", "") or "~")).expanduser() / ".aitown-admin-token"
    if default_path.exists():
        return _read_0600(default_path)
    raise RuntimeError(
        "Missing admin token: set AITOWN_ADMIN_TOKEN/ADMIN_TOKEN or 0600 ~/.aitown-admin-token"
    )


def scrub_pii(raw: str, max_len: int = 160) -> str:
    """Mirror `scrubPublicCommsSummary` in convex/geo/realComms.ts."""
    if not raw:
        return ""
    cleaned = str(raw)
    cleaned = re.sub(
        r"[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9-]+\.)+[a-z]{2,63}",
        "[email]",
        cleaned,
        flags=re.I,
    )
    cleaned = re.sub(r"\bhttps?://\S+", "[link]", cleaned, flags=re.I)
    cleaned = re.sub(r"\b(?:[a-z0-9-]+\.)+[a-z]{2,24}/\S*", "[link]", cleaned, flags=re.I)
    cleaned = re.sub(r"(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b", "[phone]", cleaned)
    cleaned = re.sub(r"\b\d{3,4}[-\s]\d{3,4}\b", "[code]", cleaned)
    cleaned = re.sub(r"\b\d{4,22}\b", "[code]", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) <= max_len:
        return cleaned
    return f"{cleaned[: max(0, max_len - 3)].rstrip()}..."


def strip_html_xss(raw: str, max_len: int = 500) -> str:
    """Strip <script>/<style> blocks and HTML tags safely for local feed normalization."""
    text = str(raw or "")
    text = re.sub(r"(?is)<\s*(script|style)\b[^>]*>.*?<\s*/\s*\1\s*>", " ", text)
    text = re.sub(r"<[^>]+>", " ", text)
    text = html.unescape(text)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) > max_len:
        return f"{text[: max(0, max_len - 3)].rstrip()}..."
    return text


def parse_rss_items(raw_xml: str) -> list[dict[str, str]]:
    """Pure-Python RSS/Atom item parser (independent of libexpat availability)."""
    text = str(raw_xml or "").strip()
    has_rss = bool(re.search(r"(?is)<rss\b", text) and re.search(r"(?is)</rss\s*>", text))
    has_feed = bool(re.search(r"(?is)<feed\b", text) and re.search(r"(?is)</feed\s*>", text))
    if not (has_rss or has_feed):
        raise ValueError("Malformed RSS/Atom XML: missing closing root tag")

    def _unwrap_cdata(val: str) -> str:
        m = re.match(r"^\s*<!\[CDATA\[(.*?)\]\]>\s*$", val, flags=re.S)
        return m.group(1) if m else html.unescape(val)

    def _tag_text(block: str, tag: str) -> str:
        m = re.search(rf"(?is)<{tag}\b[^>]*>(.*?)</{tag}\s*>", block)
        return _unwrap_cdata(m.group(1)).strip() if m else ""

    items: list[dict[str, str]] = []
    for block in re.findall(r"(?is)<(?:item|entry)\b[^>]*>(.*?)</(?:item|entry)\s*>", text):
        items.append(
            {
                "guid": _tag_text(block, "guid") or _tag_text(block, "id"),
                "category": _tag_text(block, "category"),
                "title": _tag_text(block, "title"),
                "description": _tag_text(block, "description") or _tag_text(block, "summary"),
                "link": _tag_text(block, "link"),
            }
        )
    return items


def _fnv1a(text: str) -> int:
    h = 2166136261
    for ch in text:
        h ^= ord(ch)
        h = (h * 16777619) & 0xFFFFFFFF
    return h


def derive_voice_profile(channel_number: int, hub_slug: str = "charlotte") -> dict[str, Any]:
    """Exact port of `deriveVoiceProfile` from convex/geo/groundedPresenceLogic.ts."""
    seed = _fnv1a(f"voice:ch:{channel_number}")
    casing = "lowercase" if seed % 4 == 0 else "standard"
    len_mod = (seed >> 3) % 3
    length_style = "short" if len_mod == 0 else ("medium" if len_mod == 1 else "rambling")
    typo_quirk = ((seed >> 6) % 5) == 0
    bias_mod = (seed >> 9) % 3
    rating_bias = "picky" if bias_mod == 0 else ("balanced" if bias_mod == 1 else "optimist")
    chrono_mod = (seed >> 12) % 3
    chronotype = "early_bird" if chrono_mod == 0 else ("daytime" if chrono_mod == 1 else "night_owl")
    if chronotype == "early_bird":
        start, end = 6, 19
    elif chronotype == "daytime":
        start, end = 9, 22
    else:
        start, end = 13, 1
    clean_hub = re.sub(r"[^a-z0-9]", "", (hub_slug or "charlotte").lower())
    return {
        "channelNumber": channel_number,
        "casing": casing,
        "lengthStyle": length_style,
        "typoQuirk": typo_quirk,
        "ratingBias": rating_bias,
        "chronotype": chronotype,
        "activeHourStart": start,
        "activeHourEnd": end,
        "preferredSubreddits": [f"r/{clean_hub}", "r/NorthCarolina", "r/SouthCarolina"],
    }


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def is_hour_within_active_window(hour: int, start: int, end: int) -> bool:
    h = ((int(hour) % 24) + 24) % 24
    if start <= end:
        return start <= h <= end
    return h >= start or h <= end


# ------------------------------------------------------------------ MockConvexServer


class MockConvexServer:
    """Stateful in-memory loopback contract server for Convex HTTP `/admin-api/*` + public routes."""

    def __init__(self, admin_token: str = "e2e-test-admin-token-001") -> None:
        self.admin_token = admin_token
        self.lock = threading.RLock()
        self.feeds_upstream: dict[str, str] = {}
        self.request_log: list[dict[str, Any]] = []
        self._httpd: http.server.ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.reset()

    def reset(self) -> None:
        with self.lock:
            now_ms = int(time.time() * 1000)
            self.request_log.clear()
            self.residents: dict[int, dict[str, Any]] = {}
            self.computers: dict[int, dict[str, Any]] = {}
            self.computer_jobs: list[dict[str, Any]] = []
            self.llm_telemetry: list[dict[str, Any]] = []
            self.geo_memories: list[dict[str, Any]] = []
            self.location_history: list[dict[str, Any]] = []
            self.presence_drafts: list[dict[str, Any]] = []
            self.local_feed_items: dict[str, dict[str, Any]] = {}
            self.town_events: list[dict[str, Any]] = []
            self.comms: list[dict[str, Any]] = []
            self.reply_allowlists: dict[int, list[str]] = {}
            self.stalwart_outbox: list[dict[str, Any]] = []
            self.stalwart_brake_reset_at: int = 0
            self.deliverability_reports: dict[str, dict[str, Any]] = {}
            self.alerts: list[dict[str, Any]] = []
            self.relationships: list[dict[str, Any]] = []
            self.esims: list[dict[str, Any]] = []
            self.gmails: list[dict[str, Any]] = []
            self.devices: list[dict[str, Any]] = []

            defaults = [
                (110, "ballantyne", 1, "Maya Lin", "Graphic Designer", "Keep local design notes grounded."),
                (111, "ballantyne", 2, "Caleb Vance", "Coffee Roaster", "Track Ballantyne morning regulars."),
                (442, "charlotte", 3, "Nora Patel", "Civic Reporter", "Cover South End transit updates."),
                (500, "asheville", 4, "Eli Brooks", "Trail Guide", "Watch Blue Ridge weather advisories."),
                (1100, "greenville", 5, "Samira Hassan", "Bookshop Owner", "Curate Swamp Rabbit reading nights."),
            ]
            for ch, hub, idx, name, role, goal in defaults:
                self.seed_resident(
                    channel_number=ch,
                    hub_slug=hub,
                    idx=idx,
                    name=name,
                    role=role,
                    current_goal=goal,
                    now_ms=now_ms,
                )

            # Seed sample relationships for peer graph tests
            self.seed_relationship(110, 111, affinity=88, familiarity=74, label="neighbors")
            self.seed_relationship(110, 442, affinity=45, familiarity=30, label="acquaintance")

    def seed_resident(
        self,
        *,
        channel_number: int,
        hub_slug: str = "ballantyne",
        idx: int | None = None,
        name: str | None = None,
        role: str = "Resident",
        current_goal: str = "Explore neighborhood spots.",
        persona_markdown: str | None = None,
        with_vault_secrets: bool = True,
        provision_computer: bool = False,
        now_ms: int | None = None,
    ) -> dict[str, Any]:
        with self.lock:
            now_ms = now_ms or int(time.time() * 1000)
            lat, lng, *_ = HUB_COORDINATES.get(hub_slug, HUB_COORDINATES["charlotte"])
            ch = int(channel_number)
            ch_id = f"ch{ch:04d}"
            res = {
                "channelNumber": ch,
                "chId": ch_id,
                "hubSlug": hub_slug,
                "idx": idx if idx is not None else ch,
                "name": name or f"Resident {ch_id}",
                "role": role,
                "homeLat": lat,
                "homeLng": lng,
                "currentGoal": current_goal,
                "personaMarkdown": persona_markdown or f"# {name or ch_id}\nRole: {role} in {hub_slug}.",
                "characterfile": {"name": name or ch_id, "hub": hub_slug, "role": role},
                "status": "active",
                # Simulated internal vault fields that MUST NEVER leak into identitySeed
                "password": f"vault-pw-{ch}-secret",
                "appPassword": f"vault-app-pw-{ch}-secret",
                "totpSecret": f"JBSWY3DPEHPK3P{ch:02d}",
                "iccid": f"89012600000000{ch:04d}",
                "imei": f"35693803564{ch:04d}",
                "proxyEndpoint": f"http://proxyuser:proxypass{ch}@10.9.9.1:3128",
            }
            self.residents[ch] = res
            if with_vault_secrets:
                self.esims = [e for e in self.esims if e["channelNumber"] != ch]
                self.esims.append(
                    {
                        "channelNumber": ch,
                        "hubSlug": hub_slug,
                        "idx": res["idx"],
                        "status": "active",
                        "iccid": res["iccid"],
                        "lpaUri": f"LPA:1$smdp.example$CODE{ch}",
                        "phoneNumber": f"+1704555{ch:04d}",
                    }
                )
                self.gmails = [g for g in self.gmails if g["channelNumber"] != ch]
                self.gmails.append(
                    {
                        "channelNumber": ch,
                        "hubSlug": hub_slug,
                        "idx": res["idx"],
                        "email": f"{ch_id}@aitown.tv",
                        "warmupStatus": "active",
                        "challengeCount": 0,
                        "password": res["password"],
                        "appPassword": res["appPassword"],
                        "totpSecret": res["totpSecret"],
                    }
                )
                self.devices = [d for d in self.devices if d["channelNumber"] != ch]
                self.devices.append(
                    {
                        "channelNumber": ch,
                        "hubSlug": hub_slug,
                        "idx": res["idx"],
                        "deviceId": f"dev-{ch_id}",
                        "lockComplianceStatus": "verified_locked",
                        "homeSignupExitIp": "198.51.100.10",
                        "proxyEndpoint": res["proxyEndpoint"],
                        "egressMode": "residential_proxy",
                    }
                )
            if provision_computer or ch not in self.computers:
                if provision_computer:
                    self._ensure_computer(ch, now_ms)
            return dict(res)

    def seed_relationship(
        self,
        ch_a: int,
        ch_b: int,
        *,
        affinity: int = 75,
        familiarity: int = 60,
        label: str = "friend",
    ) -> None:
        with self.lock:
            self.relationships.append(
                {
                    "fromChannel": int(ch_a),
                    "toChannel": int(ch_b),
                    "affinity": affinity,
                    "familiarity": familiarity,
                    "label": label,
                }
            )

    def seed_visit(
        self,
        *,
        channel_number: int,
        visit_id: str,
        place_key: str,
        place_name: str,
        category: str = "cafe",
        dwell_minutes: int = 30,
        activity_detail: str = "Worked on sketches with an iced coffee",
        draft_text: str | None = None,
        started_at: int | None = None,
    ) -> dict[str, Any]:
        with self.lock:
            now_ms = int(time.time() * 1000)
            res = self.residents.get(int(channel_number))
            lat = res["homeLat"] if res else 35.0527
            lng = res["homeLng"] if res else -80.8481
            end_ms = (started_at + dwell_minutes * 60_000) if started_at else now_ms - 60_000
            start_ms = started_at if started_at else end_ms - dwell_minutes * 60_000
            visit = {
                "visitId": visit_id,
                "channelNumber": int(channel_number),
                "placeKey": place_key,
                "placeName": place_name,
                "category": category,
                "startedAt": start_ms,
                "endedAt": end_ms,
                "lat": lat,
                "lng": lng,
                "activityDetail": activity_detail,
                "draftText": draft_text or f"stopped by {place_name} for {activity_detail.lower()}",
                "extracted": False,
            }
            self.location_history.append(visit)
            return dict(visit)

    def set_computer_status(self, channel_number: int, status: str) -> None:
        with self.lock:
            comp = self._ensure_computer(int(channel_number), int(time.time() * 1000))
            comp["status"] = status
            comp["updatedAt"] = int(time.time() * 1000)

    def set_reply_allowlist(self, channel_number: int, allowlist: Sequence[str]) -> None:
        with self.lock:
            self.reply_allowlists[int(channel_number)] = [str(x).strip().lower() for x in allowlist if str(x).strip()]

    def set_feeds_upstream(self, urls: Mapping[str, str]) -> None:
        with self.lock:
            self.feeds_upstream = dict(urls)

    def start(self) -> "MockConvexServer":
        if self._httpd is not None:
            return self
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def _send(self, status: int, payload: Any, *, content_type: str = "application/json; charset=utf-8", admin_headers: bool = True, extra_headers: Mapping[str, str] | None = None) -> None:
                if isinstance(payload, bytes):
                    body = payload
                elif isinstance(payload, str):
                    body = payload.encode("utf-8")
                else:
                    body = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                if admin_headers:
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("X-Content-Type-Options", "nosniff")
                if extra_headers:
                    for k, v in extra_headers.items():
                        self.send_header(k, v)
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(body)

            def _read_json(self) -> dict[str, Any]:
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length) if length > 0 else b""
                if not raw.strip():
                    return {}
                obj = json.loads(raw.decode("utf-8"))
                if not isinstance(obj, dict):
                    raise ValueError("Request JSON body must be an object")
                obj.pop("token", None)
                return obj

            def _handle(self) -> None:
                parsed = urllib.parse.urlsplit(self.path)
                path = parsed.path.rstrip("/") or "/"
                qs = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)

                with parent.lock:
                    parent.request_log.append(
                        {
                            "method": self.command,
                            "path": path,
                            "query": parsed.query,
                            "at": int(time.time() * 1000),
                        }
                    )

                if path == "/channel-meta" and self.command == "GET":
                    ch = int((qs.get("ch") or ["1"])[0])
                    res = parent.residents.get(ch)
                    if not res:
                        self._send(404, {"ok": False, "error": f"Channel {ch} not found"}, admin_headers=False)
                        return
                    self._send(
                        200,
                        {"channelNumber": ch, "name": res["name"], "hubSlug": res["hubSlug"], "role": res["role"]},
                        admin_headers=False,
                    )
                    return

                if path == "/calendar-ics" and self.command in ("GET", "HEAD"):
                    ch = int((qs.get("ch") or ["1"])[0])
                    if ch < 1 or ch > CHARACTER_COUNT:
                        self._send(400, "Invalid channel", content_type="text/plain; charset=utf-8", admin_headers=False)
                        return
                    ics = (
                        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//AI Town//E2E//EN\r\n"
                        f"X-WR-CALNAME:ch{ch:04d}@aitown.tv\r\nEND:VCALENDAR\r\n"
                    )
                    self._send(
                        200,
                        ics,
                        content_type="text/calendar; charset=utf-8",
                        admin_headers=False,
                        extra_headers={"Content-Disposition": f'inline; filename="aitown-ch{ch:04d}.ics"'},
                    )
                    return

                if path.startswith("/admin-api"):
                    if "token" in qs or "admin_token" in qs:
                        self._send(
                            400,
                            {
                                "ok": False,
                                "error": "Do not pass admin token in URL query parameters; use Authorization: Bearer <token> or X-Admin-Token header.",
                            },
                        )
                        return
                    if path == "/admin-api/health" and self.command == "GET":
                        self._send(200, {"ok": True, "service": "aitown-admin-backend", "authRequired": True})
                        return

                    auth = self.headers.get("Authorization", "")
                    x_tok = self.headers.get("X-Admin-Token", "").strip()
                    supplied = ""
                    if auth.lower().startswith("bearer "):
                        supplied = auth[7:].strip()
                    elif x_tok:
                        supplied = x_tok
                    if not supplied:
                        self._send(401, {"ok": False, "error": "Missing admin token. Pass Authorization: Bearer <token> or X-Admin-Token header."})
                        return
                    if not hmac.compare_digest(supplied, parent.admin_token):
                        self._send(401, {"ok": False, "error": "Admin token rejected"})
                        return

                    try:
                        body = self._read_json() if self.command in ("POST", "PUT", "DELETE") else {}
                    except Exception as exc:
                        self._send(400, {"ok": False, "error": str(exc)})
                        return

                    status, resp = parent._dispatch_admin(self.command, path, qs, body)
                    self._send(status, resp)
                    return

                self._send(404, {"ok": False, "error": f"Unknown route: {path}"})

            def do_GET(self) -> None:
                self._handle()

            def do_HEAD(self) -> None:
                self._handle()

            def do_POST(self) -> None:
                self._handle()

            def do_DELETE(self) -> None:
                self._handle()

        self._httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    @property
    def port(self) -> int:
        if self._httpd is None:
            raise RuntimeError("MockConvexServer not started")
        return int(self._httpd.server_address[1])

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def __enter__(self) -> "MockConvexServer":
        return self.start()

    def __exit__(self, *_: Any) -> None:
        self.stop()

    # ------------------------------------------------------------------ internal state handlers

    def _ensure_computer(self, ch: int, now_ms: int) -> dict[str, Any]:
        if ch in self.computers:
            return self.computers[ch]
        res = self.residents[ch]
        slug = f"ch{ch:04d}"
        comp = {
            "channelNumber": ch,
            "hubSlug": res["hubSlug"],
            "idx": res["idx"],
            "characterName": res["name"],
            "slug": slug,
            "baseDir": f"/home/mikee/aitown-computers/{slug}",
            "status": "idle",
            "runtimeKind": "agent_zero_ephemeral",
            "image": "agent0ai/agent-zero:latest",
            "memoryMb": 512,
            "cpus": 0.5,
            "networkEnabled": True,
            "ipClass": "residential_home",
            "activeJobId": None,
            "lastJobId": None,
            "lastBootAt": None,
            "lastJobAt": None,
            "totalJobs": 0,
            "createdAt": now_ms,
            "updatedAt": now_ms,
        }
        self.computers[ch] = comp
        return comp

    def _active_job_count(self) -> int:
        return sum(1 for j in self.computer_jobs if j["status"] in ("claimed", "running"))

    def _evaluate_bounce_brake(self) -> dict[str, Any]:
        cutoff = self.stalwart_brake_reset_at
        terminal = [
            m
            for m in self.stalwart_outbox
            if m["status"] in ("sent", "bounced", "complained") and m["updatedAt"] >= cutoff
        ]
        sent_count = len(terminal)
        hard_bounces = sum(1 for m in terminal if m["status"] == "bounced" and m.get("bounceType") == "hard")
        complaints = sum(1 for m in terminal if m["status"] == "complained")
        hard_rate = (hard_bounces / sent_count) if sent_count > 0 else 0.0
        comp_rate = (complaints / sent_count) if sent_count > 0 else 0.0
        sampled = sent_count >= 10
        reasons: list[str] = []
        if sampled and hard_rate > 0.03:
            reasons.append(f"hard bounce rate {hard_rate * 100:.2f}% exceeds 3%")
        if sampled and comp_rate > 0.001:
            reasons.append(f"complaint rate {comp_rate * 100:.2f}% exceeds 0.1%")
        return {
            "tripped": len(reasons) > 0,
            "reason": "; ".join(reasons) if reasons else None,
            "sentCount": sent_count,
            "hardBounceCount": hard_bounces,
            "complaintCount": complaints,
            "hardBounceRate": hard_rate,
            "complaintRate": comp_rate,
            "minSampleSize": 10,
            "sampled": sampled,
        }

    def _raise_brake_alert(self, brake: dict[str, Any], now_ms: int) -> str:
        for alert in self.alerts:
            if alert["status"] == "open" and alert["category"] == "stalwart_bounce_brake":
                alert["message"] = f"Stalwart outbound brake TRIPPED: {brake['reason']}"
                alert["occurrences"] = alert.get("occurrences", 1) + 1
                alert["updatedAt"] = now_ms
                return alert["alertId"]
        alert_id = f"alert-{len(self.alerts) + 1:04d}"
        self.alerts.append(
            {
                "alertId": alert_id,
                "category": "stalwart_bounce_brake",
                "severity": "high",
                "status": "open",
                "message": f"Stalwart outbound brake TRIPPED: {brake['reason']}",
                "occurrences": 1,
                "createdAt": now_ms,
                "updatedAt": now_ms,
            }
        )
        return alert_id

    def _compute_llm_telemetry(self, since_ms: int | None = None, limit: int = 100) -> dict[str, Any]:
        rows = self.llm_telemetry
        if since_ms is not None:
            rows = [r for r in rows if r["createdAt"] >= since_ms]
        rows = sorted(rows, key=lambda r: r["createdAt"], reverse=True)
        total = len(rows)
        ok_count = sum(1 for r in rows if r["ok"])
        err_count = total - ok_count
        fb_count = sum(1 for r in rows if r["fallbackUsed"])
        latencies = sorted(float(r["latencyMs"]) for r in rows)
        avg_lat = (sum(latencies) / total) if total > 0 else 0.0
        p50 = latencies[int(0.50 * (total - 1))] if total > 0 else 0.0
        p95 = latencies[min(total - 1, int(math.ceil(0.95 * total)) - 1)] if total > 0 else 0.0
        by_tier: dict[str, int] = {}
        by_source: dict[str, int] = {}
        for r in rows:
            by_tier[r["tier"]] = by_tier.get(r["tier"], 0) + 1
            by_source[r["source"]] = by_source.get(r["source"], 0) + 1
        return {
            "ok": True,
            "totalCalls": total,
            "okCount": ok_count,
            "errorCount": err_count,
            "fallbackCount": fb_count,
            "fallbackRate": (fb_count / total) if total > 0 else 0.0,
            "avgLatencyMs": round(avg_lat, 2),
            "p50LatencyMs": round(p50, 2),
            "p95LatencyMs": round(p95, 2),
            "byTier": by_tier,
            "bySource": by_source,
            "items": rows[:limit],
        }

    def _compute_deliverability(self, since_ms: int | None = None) -> dict[str, Any]:
        rows = list(self.deliverability_reports.values())
        if since_ms is not None:
            rows = [r for r in rows if r["receivedAt"] >= since_ms]
        if not rows:
            return {
                "ok": True,
                "sinceMs": since_ms,
                "hasData": False,
                "reportCount": 0,
                "totalMessages": 0,
                "spfPassRate": None,
                "dkimPassRate": None,
                "dmarcAlignedRate": None,
                "tlsSuccessRate": None,
                "healthGrade": "no_data",
                "reasons": ["No DMARC or TLS-RPT reports ingested yet"],
            }
        tot = sum(r["totalMessages"] for r in rows)
        spf = sum(r["spfPassCount"] for r in rows)
        dkim = sum(r["dkimPassCount"] for r in rows)
        dmarc = sum(r["dmarcAlignedCount"] for r in rows)
        tls_ok = sum(r["tlsSuccessCount"] for r in rows)
        tls_fail = sum(r["tlsFailureCount"] for r in rows)
        tls_tot = tls_ok + tls_fail
        spf_rate = (spf / tot) if tot > 0 else 1.0
        dkim_rate = (dkim / tot) if tot > 0 else 1.0
        dmarc_rate = (dmarc / tot) if tot > 0 else 1.0
        tls_rate = (tls_ok / tls_tot) if tls_tot > 0 else 1.0
        grade = "healthy" if min(spf_rate, dkim_rate, dmarc_rate, tls_rate) >= 0.95 else "degraded"
        return {
            "ok": True,
            "sinceMs": since_ms,
            "hasData": True,
            "reportCount": len(rows),
            "totalMessages": tot,
            "spfPassRate": round(spf_rate, 4),
            "dkimPassRate": round(dkim_rate, 4),
            "dmarcAlignedRate": round(dmarc_rate, 4),
            "tlsSuccessRate": round(tls_rate, 4),
            "healthGrade": grade,
            "reasons": [] if grade == "healthy" else ["Authentication or TLS pass rate below 95%"],
        }

    def _build_identity_seed(self, ch: int) -> dict[str, Any]:
        res = self.residents[ch]
        memories = [
            {
                "kind": m["kind"],
                "text": m["text"],
                "importance": m["importance"],
                "placeName": m.get("placeName"),
                "createdAt": m["createdAt"],
            }
            for m in reversed(self.geo_memories)
            if m["channelNumber"] == ch
        ][:10]
        rels = [
            {
                "targetChannel": r["toChannel"] if r["fromChannel"] == ch else r["fromChannel"],
                "affinity": r["affinity"],
                "familiarity": r["familiarity"],
                "label": r["label"],
            }
            for r in self.relationships
            if r["fromChannel"] == ch or r["toChannel"] == ch
        ]
        # Strip any forbidden vault keys explicitly
        seed = {
            "channelNumber": ch,
            "chId": res["chId"],
            "name": res["name"],
            "hubSlug": res["hubSlug"],
            "role": res["role"],
            "personaMarkdown": res["personaMarkdown"],
            "characterfile": dict(res["characterfile"]),
            "voiceProfile": derive_voice_profile(ch, res["hubSlug"]),
            "recentMemories": memories,
            "relationships": rels,
            "currentGoal": res["currentGoal"],
        }
        for bad in SECRET_KEYS_FORBIDDEN_IN_SEEDS:
            seed.pop(bad, None)
        return seed

    def _evaluate_presence(
        self,
        *,
        ch: int,
        platform: str,
        draft_text: str,
        location: Mapping[str, Any],
        visit: Mapping[str, Any] | None,
        local_hour: int,
        scheduled_post_at: int,
        rating: float | None = None,
        bypass_sampling: bool = False,
        source_visit_id: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        if ch not in self.residents:
            return 404, {"ok": False, "error": f"Resident not found for channel {ch}"}
        res = self.residents[ch]
        voice = derive_voice_profile(ch, res["hubSlug"])
        reasons: list[str] = []

        # 1. Grounded visit check
        grounded = True
        if not visit or not str(visit.get("placeKey") or "").strip() or not str(visit.get("placeName") or "").strip():
            grounded = False
            reasons.append("No logged GPS/activity visit provided (no visit = no post)")
        else:
            cat = str(visit.get("category") or "other")
            min_req = MIN_DWELL_MINUTES.get(cat, 15)
            dwell_min = (float(visit.get("endedAt", 0)) - float(visit.get("startedAt", 0))) / 60_000.0
            if not math.isfinite(dwell_min) or dwell_min < min_req:
                grounded = False
                reasons.append(f"Dwell time {max(0, round(dwell_min))}m is below {min_req}m minimum for {cat}")
            if len(str(visit.get("activityDetail") or "").strip()) < 12:
                grounded = False
                reasons.append("Visit log lacks a concrete activity detail to ground the post")

        # 2. Location & IP integrity
        loc_ok = True
        ip_class = str(location.get("ipClass") or "unknown")
        origin_mode = str(location.get("originMode") or "home")
        gps_lat = float(location.get("gpsLat", res["homeLat"]))
        gps_lng = float(location.get("gpsLng", res["homeLng"]))
        if ip_class in ("datacenter", "vpn", "unknown"):
            loc_ok = False
            reasons.append(f'Disallowed IP class "{ip_class}" (never post from datacenter/VPN IPs)')
        dist_km = haversine_km(res["homeLat"], res["homeLng"], gps_lat, gps_lng)
        if origin_mode == "home":
            if ip_class != "residential_home":
                loc_ok = False
                reasons.append("Home origin must use residential_home connection")
            if dist_km > 2.0:
                loc_ok = False
                reasons.append(f'GPS is {dist_km:.1f}km from home while originMode is "home"')
        else:
            if ip_class != "mobile_carrier":
                loc_ok = False
                reasons.append("Out-and-about origin must use mobile_carrier connection")
            if dist_km > 35.0:
                loc_ok = False
                reasons.append(f"Mobile GPS is {dist_km:.1f}km from home hub (max 35km)")

        # 3. Authentic local voice & anti-slop
        voice_ok = True
        trimmed = (draft_text or "").strip()
        if len(trimmed) < 15:
            voice_ok = False
            reasons.append("Draft text is too short to be a grounded local post")
        for label, pat in FORBIDDEN_SLOP_PATTERNS:
            if pat.search(trimmed):
                voice_ok = False
                reasons.append(f"Contains forbidden {label}")

        def _tokens(txt: str) -> set[str]:
            return {w for w in re.sub(r"[^a-z0-9\s]", " ", txt.lower()).split() if len(w) >= 4}

        my_toks = _tokens(trimmed)
        for peer_draft in self.presence_drafts:
            if peer_draft["channelNumber"] != ch and peer_draft.get("decision") == "approve_draft":
                other_toks = _tokens(peer_draft["draftText"])
                if my_toks and other_toks:
                    sim = len(my_toks & other_toks) / len(my_toks | other_toks)
                    if sim >= 0.55:
                        voice_ok = False
                        reasons.append(f"Phrasing overlap ({round(sim * 100)}%) with another character's recent post")
                        break

        # 4. Timing & cooldowns
        spam_ok = True
        if not is_hour_within_active_window(local_hour, voice["activeHourStart"], voice["activeHourEnd"]):
            spam_ok = False
            reasons.append("Outside character active hours")

        char_approved = [d for d in self.presence_drafts if d["channelNumber"] == ch and d["passed"]]
        if char_approved:
            last_post = max(d["scheduledPostAt"] for d in char_approved)
            if 0 <= (scheduled_post_at - last_post) < 24 * 3_600_000:
                spam_ok = False
                reasons.append("Character 24h posting cap active")

        if visit and visit.get("placeKey"):
            pk = str(visit["placeKey"])
            fleet_hits = [
                d
                for d in self.presence_drafts
                if d.get("placeKey") == pk and d["passed"] and d["channelNumber"] != ch
            ]
            if fleet_hits:
                last_fleet = max(d["scheduledPostAt"] for d in fleet_hits)
                if 0 <= (scheduled_post_at - last_fleet) < 14 * 86_400_000:
                    spam_ok = False
                    reasons.append(f"14-day fleet business cooldown active for {pk}")

        if visit and not bypass_sampling:
            vid = str(visit.get("visitId") or "")
            if _fnv1a(f"post-gate:{ch}:{vid}") % 9 != 0:
                spam_ok = False
                reasons.append("Skipped by 1-in-9 grounded posting gate")

        passed = grounded and loc_ok and voice_ok and spam_ok
        if passed:
            decision = "approve_draft"
        elif not grounded or not loc_ok or not spam_ok:
            decision = "skip"
        else:
            decision = "rewrite"

        now_ms = int(time.time() * 1000)
        draft_id = f"draft-{len(self.presence_drafts) + 1:04d}"
        doc = {
            "_id": draft_id,
            "draftId": draft_id,
            "hubSlug": res["hubSlug"],
            "idx": res["idx"],
            "channelNumber": ch,
            "characterName": res["name"],
            "platform": platform,
            "placeKey": visit.get("placeKey") if visit else None,
            "placeName": visit.get("placeName") if visit else None,
            "visitId": visit.get("visitId") if visit else None,
            "sourceVisitId": source_visit_id or (visit.get("visitId") if visit else None),
            "draftText": trimmed,
            "rating": rating,
            "scheduledPostAt": scheduled_post_at,
            "passed": passed,
            "pass": passed,
            "decision": decision,
            "checks": {
                "groundedInLog": grounded,
                "timestampAndLocationMatch": loc_ok,
                "authenticLocalVoice": voice_ok,
                "noSpamAnomalies": spam_ok,
            },
            "reasons": reasons,
            "operatorStatus": "pending",
            "editedText": None,
            "reviewedBy": None,
            "reviewedAt": None,
            "reviewNote": None,
            "createdAt": now_ms,
        }
        self.presence_drafts.append(doc)
        return 200, {
            "ok": True,
            "draftId": draft_id,
            "pass": passed,
            "passed": passed,
            "decision": decision,
            "checks": doc["checks"],
            "reasons": reasons,
            "operatorStatus": "pending",
        }

    def _dispatch_admin(self, method: str, path: str, qs: dict[str, list[str]], body: dict[str, Any]) -> tuple[int, Any]:
        with self.lock:
            now_ms = int(time.time() * 1000)

            # ---- OVERVIEW ----
            if path == "/admin-api/overview" and method == "GET":
                total_chars = len(self.residents)
                esim_bound = {e["channelNumber"] for e in self.esims if e.get("status") in ("active", "provisioned")}
                gmail_bound = {g["channelNumber"] for g in self.gmails if g.get("warmupStatus") not in ("unassigned", "retired", "suspended")}
                full_set = esim_bound & gmail_bound
                by_hub: list[dict[str, Any]] = []
                hub_names = sorted({r["hubSlug"] for r in self.residents.values()})
                for h_slug in hub_names:
                    coords = HUB_COORDINATES.get(h_slug, (35.2, -80.8, h_slug.title(), h_slug.title(), "NC"))
                    h_chars = [r["channelNumber"] for r in self.residents.values() if r["hubSlug"] == h_slug]
                    h_esim = len([c for c in h_chars if c in esim_bound])
                    h_gmail = len([c for c in h_chars if c in gmail_bound])
                    h_full = len([c for c in h_chars if c in full_set])
                    by_hub.append(
                        {
                            "slug": h_slug,
                            "name": coords[2],
                            "city": coords[3],
                            "state": coords[4],
                            "total": len(h_chars),
                            "esimConnected": h_esim,
                            "gmailConnected": h_gmail,
                            "fullyConnected": h_full,
                            "locationHistoryConnected": len(h_chars),
                            "calendarConnected": len(h_chars),
                            "androidDevicesConnected": len([d for d in self.devices if d["hubSlug"] == h_slug]),
                        }
                    )
                open_alerts = [a for a in self.alerts if a["status"] == "open"]
                brake = self._evaluate_bounce_brake()
                telem = self._compute_llm_telemetry()
                deliv = self._compute_deliverability()
                pending_replies = [c for c in self.comms if c["status"] == "pending_approval"]
                mirror_pending = [
                    c for c in self.comms if c["direction"] == "inbound" and not c.get("mirroredAt")
                ]
                return 200, {
                    "ok": True,
                    # 15 Wave 2 keys
                    "totalCharacters": total_chars,
                    "esimConnected": len(esim_bound),
                    "gmailConnected": len(gmail_bound),
                    "fullyConnected": len(full_set),
                    "locationHistoryConnected": sum(h["locationHistoryConnected"] for h in by_hub),
                    "calendarConnected": sum(h["calendarConnected"] for h in by_hub),
                    "androidDevicesConnected": sum(h["androidDevicesConnected"] for h in by_hub),
                    "ipGeoLockedCount": sum(1 for d in self.devices if d.get("lockComplianceStatus") == "verified_locked"),
                    "blockedDevicesCount": sum(1 for d in self.devices if str(d.get("lockComplianceStatus", "")).startswith("blocked_")),
                    "pendingRepliesCount": len(pending_replies),
                    "esimPoolUnassigned": sum(1 for e in self.esims if e.get("status") == "unassigned"),
                    "gmailPoolUnassigned": sum(1 for g in self.gmails if g.get("warmupStatus") == "unassigned"),
                    "challengedGmails": sum(1 for g in self.gmails if g.get("warmupStatus") in ("challenged", "suspended") or g.get("challengeCount", 0) > 0),
                    "recycleRiskEsims": 0,
                    "byHub": by_hub,
                    # Wave 3 sub-objects
                    "alerts": {
                        "openCount": len(open_alerts),
                        "highSeverityCount": sum(1 for a in open_alerts if a.get("severity") == "high"),
                        "totalCount": len(self.alerts),
                    },
                    "computers": {
                        "provisioned": len(self.computers),
                        "activeJobs": self._active_job_count(),
                        "queuedJobs": sum(1 for j in self.computer_jobs if j["status"] == "queued"),
                        "completedJobs": sum(1 for j in self.computer_jobs if j["status"] == "completed"),
                        "failedJobs": sum(1 for j in self.computer_jobs if j["status"] == "failed"),
                        "quarantined": sum(1 for c in self.computers.values() if c["status"] == "quarantined"),
                        "maxConcurrent": 15,
                    },
                    "stalwart": {
                        "tripped": brake["tripped"],
                        "reason": brake["reason"],
                        "queued": sum(1 for m in self.stalwart_outbox if m["status"] == "queued"),
                        "sending": sum(1 for m in self.stalwart_outbox if m["status"] == "sending"),
                        "sent": sum(1 for m in self.stalwart_outbox if m["status"] == "sent"),
                        "bounced": sum(1 for m in self.stalwart_outbox if m["status"] == "bounced"),
                        "mirrorPendingCount": len(mirror_pending),
                    },
                    "groundedPresence": {
                        "totalDrafts": len(self.presence_drafts),
                        "pending": sum(1 for d in self.presence_drafts if d["operatorStatus"] == "pending"),
                        "approved": sum(1 for d in self.presence_drafts if d["operatorStatus"] == "approved"),
                        "rejected": sum(1 for d in self.presence_drafts if d["operatorStatus"] == "rejected"),
                    },
                    "deliverability": {
                        "hasData": deliv["hasData"],
                        "healthGrade": deliv["healthGrade"],
                        "totalMessages": deliv["totalMessages"],
                        "spfPassRate": deliv["spfPassRate"],
                        "dkimPassRate": deliv["dkimPassRate"],
                        "dmarcAlignedRate": deliv["dmarcAlignedRate"],
                        "tlsSuccessRate": deliv["tlsSuccessRate"],
                    },
                    "llmTelemetry": {
                        "totalCalls": telem["totalCalls"],
                        "errorCount": telem["errorCount"],
                        "fallbackCount": telem["fallbackCount"],
                        "fallbackRate": telem["fallbackRate"],
                        "avgLatencyMs": telem["avgLatencyMs"],
                        "p95LatencyMs": telem["p95LatencyMs"],
                    },
                }

            # ---- LLM TELEMETRY ----
            if path == "/admin-api/llm/telemetry" and method == "POST":
                source = str(body.get("source") or "").strip()
                tier = str(body.get("tier") or "").strip()
                model = str(body.get("model") or "").strip()
                if source not in ("convex", "computer_worker"):
                    return 400, {"ok": False, "error": f"Invalid telemetry source: {source!r}"}
                if tier not in ("fast", "hero", "bridge"):
                    return 400, {"ok": False, "error": f"Invalid telemetry tier: {tier!r}"}
                if not model:
                    return 400, {"ok": False, "error": "model is required"}
                try:
                    latency_ms = float(body.get("latencyMs"))
                except (TypeError, ValueError):
                    return 400, {"ok": False, "error": "latencyMs must be a number"}
                if not math.isfinite(latency_ms) or latency_ms < 0:
                    return 400, {"ok": False, "error": "latencyMs must be >= 0"}
                err_kind = body.get("errorKind")
                clean_err = None
                if err_kind is not None:
                    clean_err = redact_secrets(str(err_kind))[:200]
                row = {
                    "telemetryId": f"telem-{len(self.llm_telemetry) + 1:05d}",
                    "source": source,
                    "tier": tier,
                    "model": model[:120],
                    "latencyMs": latency_ms,
                    "fallbackUsed": bool(body.get("fallbackUsed", False)),
                    "ok": bool(body.get("ok", True)),
                    "errorKind": clean_err,
                    "channelNumber": int(body["channelNumber"]) if body.get("channelNumber") is not None else None,
                    "createdAt": int(body.get("createdAt") or now_ms),
                }
                self.llm_telemetry.append(row)
                return 200, {"ok": True, "telemetryId": row["telemetryId"], "row": row}

            if path == "/admin-api/llm/telemetry" and method == "GET":
                since_raw = (qs.get("sinceMs") or [None])[0]
                days_raw = (qs.get("days") or [None])[0]
                limit_raw = (qs.get("limit") or ["100"])[0]
                since_ms = None
                if since_raw is not None and since_raw != "":
                    try:
                        since_ms = int(float(since_raw))
                    except ValueError:
                        return 400, {"ok": False, "error": f"Invalid sinceMs: {since_raw!r}"}
                elif days_raw is not None and days_raw != "":
                    try:
                        since_ms = now_ms - int(float(days_raw) * 86_400_000)
                    except ValueError:
                        return 400, {"ok": False, "error": f"Invalid days: {days_raw!r}"}
                try:
                    limit = max(1, min(int(limit_raw), 500))
                except ValueError:
                    limit = 100
                return 200, self._compute_llm_telemetry(since_ms=since_ms, limit=limit)

            # ---- COMPUTER ORCHESTRATOR ----
            if path == "/admin-api/computer/status" and method == "GET":
                ch = int((qs.get("ch") or qs.get("channelNumber") or ["0"])[0])
                if ch not in self.residents:
                    return 404, {"ok": False, "error": f"Resident not found for channel {ch}"}
                comp = self._ensure_computer(ch, now_ms)
                return 200, {
                    "ok": True,
                    "channelNumber": ch,
                    "characterName": comp["characterName"],
                    "hubSlug": comp["hubSlug"],
                    "slug": comp["slug"],
                    "status": comp["status"],
                    "quarantined": comp["status"] == "quarantined",
                    "activeJobId": comp.get("activeJobId"),
                    "lastJobId": comp.get("lastJobId"),
                    "totalJobs": comp.get("totalJobs", 0),
                    "activeJobs": self._active_job_count(),
                    "queuedJobs": sum(1 for j in self.computer_jobs if j["status"] == "queued"),
                    "maxConcurrent": 15,
                    "workspace": {"slug": comp["slug"], "baseDir": comp["baseDir"]},
                }

            if path == "/admin-api/computer/jobs" and method == "GET":
                ch_raw = (qs.get("ch") or qs.get("channelNumber") or [None])[0]
                status_filter = (qs.get("status") or [None])[0]
                limit = max(1, min(int((qs.get("limit") or ["30"])[0]), 100))
                rows = list(reversed(self.computer_jobs))
                if ch_raw is not None and ch_raw != "":
                    rows = [j for j in rows if j["channelNumber"] == int(ch_raw)]
                if status_filter:
                    rows = [j for j in rows if j["status"] == status_filter]
                return 200, {"ok": True, "jobs": rows[:limit]}

            if path == "/admin-api/computer/run" and method == "POST":
                ch = int(body.get("channelNumber") or body.get("ch") or 0)
                if ch < 1 or ch > CHARACTER_COUNT or ch not in self.residents:
                    return 404 if ch > 0 else 400, {"ok": False, "error": f"Resident not found for channel {ch}"}
                prompt = str(body.get("prompt") or "").strip()
                if not prompt:
                    return 400, {"ok": False, "error": "prompt is required"}
                if len(prompt) > 4000:
                    return 400, {"ok": False, "error": "prompt exceeds 4000 characters"}
                mode = str(body.get("mode") or "task")
                if mode not in ("task", "shell", "browser"):
                    return 400, {"ok": False, "error": f"Invalid mode: {mode}"}
                memory_mb = int(body.get("memoryMb") or 512)
                if memory_mb < 128 or memory_mb > 512:
                    return 400, {"ok": False, "error": "memoryMb must be between 128 and 512"}
                timeout_sec = int(body.get("timeoutSec") or 300)
                if timeout_sec < 10 or timeout_sec > 1800:
                    return 400, {"ok": False, "error": "timeoutSec must be between 10 and 1800"}
                ip_class = str(body.get("ipClass") or "residential_home")
                if ip_class in ("datacenter", "vpn"):
                    return 400, {"ok": False, "error": f"Disallowed ipClass: {ip_class}"}
                comp = self._ensure_computer(ch, now_ms)
                if comp["status"] == "quarantined":
                    return 400, {"ok": False, "error": "Computer is quarantined"}
                max_conc = int(body.get("maxConcurrent") or 15)
                if self._active_job_count() >= max_conc:
                    return 400, {"ok": False, "error": "Concurrency limit reached"}
                job_id = f"{comp['slug']}-job-{len([j for j in self.computer_jobs if j['channelNumber'] == ch]) + 1:04d}"
                job = {
                    "jobId": job_id,
                    "hubSlug": comp["hubSlug"],
                    "idx": comp["idx"],
                    "channelNumber": ch,
                    "prompt": prompt,
                    "mode": mode,
                    "status": "queued",
                    "timeoutSec": timeout_sec,
                    "memoryMb": memory_mb,
                    "attempts": 0,
                    "createdAt": now_ms,
                    "updatedAt": now_ms,
                }
                self.computer_jobs.append(job)
                return 200, {"ok": True, "jobId": job_id, "channelNumber": ch, "status": "queued", "mode": mode, "job": job}

            if path == "/admin-api/computer/claim" and method == "POST":
                worker_id = str(body.get("workerId") or "orchestrator")
                ch_raw = body.get("channelNumber") if body.get("channelNumber") is not None else body.get("ch")
                max_conc = int(body.get("maxConcurrent") or 15)
                if self._active_job_count() >= max_conc:
                    return 200, {"ok": False, "job": None, "reason": "Concurrency limit reached"}
                candidates = [j for j in self.computer_jobs if j["status"] == "queued"]
                if ch_raw is not None:
                    candidates = [j for j in candidates if j["channelNumber"] == int(ch_raw)]
                if not candidates:
                    return 200, {"ok": False, "job": None, "reason": "No queued computer job available"}
                job = sorted(candidates, key=lambda j: j["createdAt"])[0]
                job["status"] = "claimed"
                job["workerId"] = worker_id
                job["claimedAt"] = now_ms
                job["attempts"] += 1
                job["updatedAt"] = now_ms
                comp = self._ensure_computer(job["channelNumber"], now_ms)
                comp["status"] = "running"
                comp["activeJobId"] = job["jobId"]
                comp["lastJobId"] = job["jobId"]
                comp["lastBootAt"] = now_ms
                comp["updatedAt"] = now_ms
                dev = next((d for d in self.devices if d["channelNumber"] == job["channelNumber"]), None)
                egress_hint = None
                if dev:
                    proxy_ref = re.sub(r"//[^/@]*@", "//", str(dev.get("proxyEndpoint") or ""))
                    egress_hint = {
                        "homeSignupExitIp": dev.get("homeSignupExitIp"),
                        "proxyRef": proxy_ref,
                        "egressMode": dev.get("egressMode"),
                    }
                return 200, {
                    "ok": True,
                    "job": {
                        "jobId": job["jobId"],
                        "channelNumber": job["channelNumber"],
                        "hubSlug": job["hubSlug"],
                        "idx": job["idx"],
                        "characterEmail": f"ch{job['channelNumber']:04d}@{INTERNAL_DOMAIN}",
                        "egressHint": egress_hint,
                        "prompt": job["prompt"],
                        "mode": job["mode"],
                        "status": job["status"],
                        "timeoutSec": job["timeoutSec"],
                        "memoryMb": job["memoryMb"],
                        "attempts": job["attempts"],
                        "workerId": worker_id,
                        "claimedAt": now_ms,
                        "identitySeed": self._build_identity_seed(job["channelNumber"]),
                    },
                }

            if path == "/admin-api/computer/complete" and method == "POST":
                ch = int(body.get("channelNumber") or body.get("ch") or 0)
                job_id = str(body.get("jobId") or "").strip()
                job = next((j for j in self.computer_jobs if j["jobId"] == job_id and j["channelNumber"] == ch), None)
                if not job:
                    return 404, {"ok": False, "error": f"Computer job not found: {job_id} for channel {ch}"}
                if job["status"] not in ("claimed", "running"):
                    return 409, {"ok": False, "error": f"Job {job_id} is already {job['status']}"}
                exit_code = body.get("exitCode")
                err_txt = body.get("error")
                failed = (exit_code is not None and int(exit_code) != 0) or bool(err_txt and str(err_txt).strip())
                job["status"] = "failed" if failed else "completed"
                job["finishedAt"] = now_ms
                job["exitCode"] = int(exit_code) if exit_code is not None else (1 if failed else 0)
                if body.get("output") is not None:
                    job["output"] = str(body["output"])[:8000]
                if err_txt is not None:
                    job["error"] = str(err_txt)[:2000]
                job["updatedAt"] = now_ms

                comp = self._ensure_computer(ch, now_ms)
                comp["status"] = "idle"
                comp["activeJobId"] = None
                comp["lastJobId"] = job_id
                comp["lastJobAt"] = now_ms
                comp["totalJobs"] += 1
                comp["updatedAt"] = now_ms

                memories_written = 0
                writebacks = body.get("memoryWritebacks")
                if isinstance(writebacks, list):
                    res = self.residents[ch]
                    for wb in writebacks[:20]:
                        if not isinstance(wb, dict):
                            continue
                        kind = str(wb.get("kind") or "observation").strip().lower()
                        if kind not in ("observation", "reflection", "event"):
                            kind = "observation"
                        clean_text = scrub_pii(str(wb.get("text") or ""), max_len=500)
                        if not clean_text:
                            continue
                        importance = max(1, min(10, int(wb.get("importance") or 5)))
                        place_name = wb.get("placeName")
                        self.geo_memories.append(
                            {
                                "memoryId": f"mem-{len(self.geo_memories) + 1:05d}",
                                "hubSlug": res["hubSlug"],
                                "idx": res["idx"],
                                "channelNumber": ch,
                                "kind": kind,
                                "text": clean_text,
                                "importance": importance,
                                "placeName": str(place_name)[:120] if place_name else None,
                                "createdAt": now_ms,
                            }
                        )
                        memories_written += 1

                return 200, {
                    "ok": True,
                    "jobId": job_id,
                    "channelNumber": ch,
                    "status": job["status"],
                    "exitCode": job["exitCode"],
                    "memoriesWritten": memories_written,
                }

            if path == "/admin-api/computer/reclaim-stale" and method == "POST":
                grace_sec = max(0, int(body.get("graceSec") or 60))
                max_attempts = max(1, int(body.get("maxAttempts") or 2))
                reclaimed = []
                for job in self.computer_jobs:
                    if job["status"] not in ("claimed", "running"):
                        continue
                    last_at = job.get("startedAt") or job.get("claimedAt") or job["createdAt"]
                    if (now_ms - last_at) > (job["timeoutSec"] + grace_sec) * 1000:
                        next_st = "queued" if job["attempts"] < max_attempts else "failed"
                        job["status"] = next_st
                        job["updatedAt"] = now_ms
                        comp = self._ensure_computer(job["channelNumber"], now_ms)
                        comp["status"] = "idle"
                        comp["activeJobId"] = None
                        reclaimed.append({"jobId": job["jobId"], "status": next_st})
                return 200, {"ok": True, "reclaimed": reclaimed, "reclaimedCount": len(reclaimed)}

            if path == "/admin-api/memories" and method == "GET":
                ch_raw = (qs.get("ch") or [None])[0]
                rows = list(reversed(self.geo_memories))
                if ch_raw is not None:
                    rows = [m for m in rows if m["channelNumber"] == int(ch_raw)]
                return 200, {"ok": True, "items": rows}

            # ---- GROUNDED PRESENCE ----
            if path == "/admin-api/presence/profile" and method == "GET":
                ch = int((qs.get("ch") or ["0"])[0])
                if ch not in self.residents:
                    return 404, {"ok": False, "error": f"Resident not found for channel {ch}"}
                res = self.residents[ch]
                voice = derive_voice_profile(ch, res["hubSlug"])
                recent = [d for d in self.presence_drafts if d["channelNumber"] == ch]
                return 200, {
                    "channelNumber": ch,
                    "characterName": res["name"],
                    "hubSlug": res["hubSlug"],
                    "homeLat": res["homeLat"],
                    "homeLng": res["homeLng"],
                    "voice": voice,
                    "recentDraftCount": len(recent),
                    "lastDraftAt": recent[-1]["createdAt"] if recent else None,
                }

            if path == "/admin-api/presence/drafts" and method == "GET":
                ch_raw = (qs.get("ch") or [None])[0]
                decision = (qs.get("decision") or [None])[0]
                limit = max(1, min(int((qs.get("limit") or ["30"])[0]), 100))
                rows = list(reversed(self.presence_drafts))
                if ch_raw is not None and ch_raw != "":
                    rows = [d for d in rows if d["channelNumber"] == int(ch_raw)]
                if decision:
                    rows = [d for d in rows if d["decision"] == decision]
                return 200, rows[:limit]

            if path == "/admin-api/presence/evaluate" and method == "POST":
                ch = int(body.get("channelNumber") or body.get("ch") or 0)
                res = self.residents.get(ch)
                loc = body.get("location") or {
                    "ipClass": "residential_home",
                    "originMode": "home",
                    "gpsLat": res["homeLat"] if res else 35.0527,
                    "gpsLng": res["homeLng"] if res else -80.8481,
                }
                voice = derive_voice_profile(ch, res["hubSlug"]) if res else {"activeHourStart": 9}
                return self._evaluate_presence(
                    ch=ch,
                    platform=str(body.get("platform") or "local_feed"),
                    draft_text=str(body.get("draftText") or ""),
                    location=loc,
                    visit=body.get("visit"),
                    local_hour=int(body.get("localHour", voice["activeHourStart"])),
                    scheduled_post_at=int(body.get("scheduledPostAt") or now_ms),
                    rating=body.get("rating"),
                    bypass_sampling=bool(body.get("bypassSamplingForTest", False)),
                )

            if path == "/admin-api/presence/extract" and method == "POST":
                ch_filter = body.get("ch") or body.get("channelNumber")
                limit = max(1, min(int(body.get("limit") or 10), 50))
                bypass = bool(body.get("bypassSamplingForTest", True))
                created: list[dict[str, Any]] = []
                skipped: list[dict[str, Any]] = []
                for visit in self.location_history:
                    if len(created) >= limit:
                        break
                    if ch_filter is not None and visit["channelNumber"] != int(ch_filter):
                        continue
                    if visit.get("extracted"):
                        continue
                    ch = visit["channelNumber"]
                    res = self.residents[ch]
                    voice = derive_voice_profile(ch, res["hubSlug"])
                    status, res_doc = self._evaluate_presence(
                        ch=ch,
                        platform="local_feed",
                        draft_text=visit["draftText"],
                        location={
                            "ipClass": "residential_home",
                            "originMode": "home",
                            "gpsLat": res["homeLat"],
                            "gpsLng": res["homeLng"],
                        },
                        visit=visit,
                        local_hour=voice["activeHourStart"],
                        scheduled_post_at=now_ms,
                        bypass_sampling=bypass,
                        source_visit_id=visit["visitId"],
                    )
                    visit["extracted"] = True
                    if status == 200 and res_doc.get("passed"):
                        created.append(res_doc)
                    else:
                        skipped.append(res_doc)
                return 200, {
                    "ok": True,
                    "extractedCount": len(created),
                    "skippedCount": len(skipped),
                    "created": created,
                    "skipped": skipped,
                }

            if path == "/admin-api/presence/drafts/approve" and method == "POST":
                draft_id = str(body.get("draftId") or "").strip()
                draft = next((d for d in self.presence_drafts if d["draftId"] == draft_id), None)
                if not draft:
                    return 404, {"ok": False, "error": f"Draft not found: {draft_id}"}
                if draft["operatorStatus"] == "rejected":
                    return 409, {"ok": False, "error": f"Draft {draft_id} was already rejected"}
                if "editedText" in body and body["editedText"] is not None:
                    edited = str(body["editedText"]).strip()
                    if not edited:
                        return 400, {"ok": False, "error": "editedText cannot be empty"}
                    draft["editedText"] = edited
                draft["operatorStatus"] = "approved"
                draft["reviewedBy"] = str(body.get("reviewedBy") or "operator")
                draft["reviewedAt"] = now_ms
                return 200, {"ok": True, "draft": draft}

            if path == "/admin-api/presence/drafts/reject" and method == "POST":
                draft_id = str(body.get("draftId") or "").strip()
                draft = next((d for d in self.presence_drafts if d["draftId"] == draft_id), None)
                if not draft:
                    return 404, {"ok": False, "error": f"Draft not found: {draft_id}"}
                if draft["operatorStatus"] == "approved":
                    return 409, {"ok": False, "error": f"Draft {draft_id} was already approved"}
                draft["operatorStatus"] = "rejected"
                draft["reviewNote"] = str(body.get("reviewNote") or "").strip() or None
                draft["reviewedBy"] = str(body.get("reviewedBy") or "operator")
                draft["reviewedAt"] = now_ms
                return 200, {"ok": True, "draft": draft}

            # ---- CAROLINAS LOCAL FEEDS ----
            if path == "/admin-api/feeds" and method == "GET":
                hub = (qs.get("hub") or [None])[0]
                src = (qs.get("source") or [None])[0]
                inc_exp = (qs.get("includeExpired") or ["0"])[0] in ("1", "true")
                try:
                    limit = max(1, min(int((qs.get("limit") or ["30"])[0]), 100))
                except ValueError:
                    limit = 30
                items = list(self.local_feed_items.values())
                if not inc_exp:
                    items = [i for i in items if not i.get("expiresAt") or i["expiresAt"] > now_ms]
                if hub:
                    items = [i for i in items if i["hubSlug"] == hub or i["hubSlug"] == "network"]
                if src:
                    items = [i for i in items if i["source"] == src]
                items.sort(key=lambda i: i["publishedAt"], reverse=True)
                return 200, {"ok": True, "items": items[:limit], "count": len(items[:limit]), "townEvents": list(self.town_events)}

            if path == "/admin-api/feeds/sync" and method == "POST":
                upstream = dict(self.feeds_upstream)
                if isinstance(body.get("upstreamUrls"), dict):
                    upstream.update({str(k): str(v) for k, v in body["upstreamUrls"].items()})
                sources = body.get("sources") or list(upstream.keys()) or ["nws", "ncdot", "scdot", "rss"]
                synced = 0
                deduped = 0
                source_statuses: dict[str, Any] = {}
                errors: list[str] = []

                for src in sources:
                    url = upstream.get(src)
                    if not url:
                        source_statuses[src] = {"ok": True, "skipped": True, "reason": "no_upstream_url"}
                        continue
                    try:
                        req = urllib.request.Request(url, method="GET")
                        with urllib.request.urlopen(req, timeout=5.0) as resp:
                            raw_bytes = resp.read()
                        raw_text = raw_bytes.decode("utf-8", errors="replace")
                        parsed_items: list[dict[str, Any]] = []
                        if src == "nws":
                            data = json.loads(raw_text)
                            for feat in data.get("features") or []:
                                props = feat.get("properties") or {}
                                parsed_items.append(
                                    {
                                        "externalId": str(props.get("id") or feat.get("id") or ""),
                                        "source": "nws",
                                        "hubSlug": str(props.get("hubSlug") or "ballantyne"),
                                        "title": strip_html_xss(props.get("headline") or props.get("event") or "NWS Alert", 180),
                                        "summary": strip_html_xss(props.get("description") or "", 400),
                                        "severity": str(props.get("severity") or "moderate").lower(),
                                        "url": str(props.get("uri") or url),
                                        "publishedAt": int(props.get("publishedAt") or now_ms),
                                        "expiresAt": int(props.get("expiresAt") or (now_ms + 3_600_000)),
                                    }
                                )
                        elif src in ("ncdot", "scdot"):
                            data = json.loads(raw_text)
                            for inc in data.get("incidents") or []:
                                parsed_items.append(
                                    {
                                        "externalId": str(inc.get("id") or ""),
                                        "source": src,
                                        "hubSlug": str(inc.get("hubSlug") or ("ballantyne" if src == "ncdot" else "greenville")),
                                        "title": strip_html_xss(inc.get("title") or "Traffic Incident", 180),
                                        "summary": strip_html_xss(inc.get("description") or "", 400),
                                        "severity": str(inc.get("severity") or "moderate").lower(),
                                        "url": str(inc.get("url") or url),
                                        "publishedAt": int(inc.get("publishedAt") or now_ms),
                                        "expiresAt": int(inc.get("expiresAt") or (now_ms + 3_600_000)),
                                    }
                                )
                        elif src == "rss":
                            for item_el in parse_rss_items(raw_text):
                                guid = (item_el["guid"] or item_el["link"] or item_el["title"] or "").strip()
                                cat = (item_el["category"] or "charlotte").strip().lower()
                                parsed_items.append(
                                    {
                                        "externalId": guid,
                                        "source": "rss",
                                        "hubSlug": cat if cat in HUB_COORDINATES else "charlotte",
                                        "title": strip_html_xss(item_el["title"] or "Local Story", 180),
                                        "summary": strip_html_xss(item_el["description"] or "", 400),
                                        "severity": "info",
                                        "url": str(item_el["link"] or url).strip(),
                                        "publishedAt": now_ms,
                                        "expiresAt": now_ms + 86_400_000,
                                    }
                                )
                        for item in parsed_items:
                            if not item["externalId"]:
                                continue
                            item["fetchedAt"] = now_ms
                            if item["externalId"] in self.local_feed_items:
                                deduped += 1
                            else:
                                synced += 1
                            self.local_feed_items[item["externalId"]] = item
                            if item["severity"] in ("severe", "extreme", "high"):
                                if not any(ev.get("externalId") == item["externalId"] for ev in self.town_events):
                                    self.town_events.append(
                                        {
                                            "eventId": f"ev-{len(self.town_events) + 1:04d}",
                                            "externalId": item["externalId"],
                                            "kind": "alert",
                                            "hubSlug": item["hubSlug"],
                                            "title": item["title"],
                                            "summary": item["summary"],
                                            "severity": item["severity"],
                                            "createdAt": now_ms,
                                        }
                                    )
                        source_statuses[src] = {"ok": True, "items": len(parsed_items)}
                    except Exception as exc:
                        msg = f"{src}: {type(exc).__name__}: {exc}"
                        errors.append(msg)
                        source_statuses[src] = {"ok": False, "error": msg}
                        if hasattr(exc, "close"):
                            try:
                                exc.close()
                            except Exception:
                                pass

                return 200, {
                    "ok": True,
                    "syncedCount": synced,
                    "deduplicatedCount": deduped,
                    "sourceStatuses": source_statuses,
                    "errors": errors,
                }

            # ---- COMMS / INBOUND / MIRROR / STALWART OUTBOX ----
            if path == "/admin-api/comms/inbound" and method == "POST":
                ch_raw = body.get("channelNumber") or body.get("ch")
                to_addr = str(body.get("toAddress") or "").strip().lower()
                ch = int(ch_raw) if ch_raw else None
                if not ch and to_addr.endswith(f"@{INTERNAL_DOMAIN}"):
                    m = re.match(r"^ch(\d{1,4})@", to_addr)
                    if m:
                        ch = int(m.group(1))
                if not ch or ch not in self.residents:
                    return 404, {"ok": False, "error": f"Unknown resident recipient: {to_addr or ch_raw}"}
                res = self.residents[ch]
                ext_id = str(body.get("externalId") or f"<ext-{len(self.comms) + 1}@{INTERNAL_DOMAIN}>").strip()
                existing = next((c for c in self.comms if c.get("externalId") == ext_id), None)
                if existing:
                    return 200, {"ok": True, "deduplicated": True, "comm": existing}
                from_addr = str(body.get("fromAddress") or "").strip().lower()
                subj = str(body.get("subject") or "(no subject)")[:180]
                text_body = str(body.get("body") or "")[:3000]
                sender_auth = bool(body.get("senderAuthenticated", False))
                comm_id = f"comm-{len(self.comms) + 1:05d}"
                comm = {
                    "_id": comm_id,
                    "commId": comm_id,
                    "channelNumber": ch,
                    "hubSlug": res["hubSlug"],
                    "idx": res["idx"],
                    "characterName": res["name"],
                    "direction": "inbound",
                    "channel": str(body.get("channel") or "gmail"),
                    "peerAddress": from_addr,
                    "toAddress": to_addr or f"ch{ch:04d}@{INTERNAL_DOMAIN}",
                    "subject": subj,
                    "body": text_body,
                    "externalId": ext_id,
                    "senderAuthenticated": sender_auth,
                    "status": "received",
                    "mirroredAt": None,
                    "imapUid": None,
                    "mailbox": None,
                    "createdAt": now_ms,
                }
                self.comms.append(comm)

                auto_draft = None
                if body.get("autoDraftReply"):
                    allowlist = self.reply_allowlists.get(ch, [])
                    auto_approved = sender_auth and (from_addr in allowlist)
                    draft_id = f"comm-{len(self.comms) + 1:05d}"
                    auto_draft = {
                        "_id": draft_id,
                        "commId": draft_id,
                        "channelNumber": ch,
                        "hubSlug": res["hubSlug"],
                        "idx": res["idx"],
                        "characterName": res["name"],
                        "direction": "outbound",
                        "channel": "gmail",
                        "peerAddress": from_addr,
                        "fromAddress": f"ch{ch:04d}@{INTERNAL_DOMAIN}",
                        "subject": subj if subj.lower().startswith("re:") else f"Re: {subj}",
                        "body": f"Thanks for reaching out regarding {subj}.",
                        "replyToCommId": comm_id,
                        "status": "approved" if auto_approved else "pending_approval",
                        "createdAt": now_ms,
                    }
                    self.comms.append(auto_draft)

                return 200, {"ok": True, "deduplicated": False, "comm": comm, "autoDraft": auto_draft}

            if path == "/admin-api/comms/history" and method == "GET":
                ch_raw = (qs.get("ch") or qs.get("channelNumber") or [None])[0]
                limit = max(1, min(int((qs.get("limit") or ["30"])[0]), 100))
                rows = list(reversed(self.comms))
                if ch_raw is not None and ch_raw != "":
                    rows = [c for c in rows if c["channelNumber"] == int(ch_raw)]
                sliced = rows[:limit]
                return 200, {"ok": True, "items": sliced, "comms": sliced, "messages": sliced}

            if path == "/admin-api/comms/reply-allowlist" and method == "POST":
                ch = int(body.get("channelNumber") or body.get("ch") or 0)
                if ch not in self.residents:
                    return 404, {"ok": False, "error": f"Resident not found for channel {ch}"}
                al = [str(x).strip().lower() for x in (body.get("allowlist") or []) if str(x).strip()]
                self.reply_allowlists[ch] = al
                return 200, {"ok": True, "channelNumber": ch, "allowlistCount": len(al)}

            if path == "/admin-api/comms/stalwart/mirror/pending" and method == "GET":
                ch_raw = (qs.get("ch") or [None])[0]
                limit = max(1, min(int((qs.get("limit") or ["30"])[0]), 100))
                pending = [
                    {
                        "commId": c["commId"],
                        "channelNumber": c["channelNumber"],
                        "toAddress": c.get("toAddress") or f"ch{c['channelNumber']:04d}@{INTERNAL_DOMAIN}",
                        "fromAddress": c["peerAddress"],
                        "subject": c.get("subject") or "",
                        "body": c.get("body") or "",
                        "externalId": c.get("externalId"),
                        "senderAuthenticated": bool(c.get("senderAuthenticated")),
                        "createdAt": c["createdAt"],
                    }
                    for c in self.comms
                    if c["direction"] == "inbound" and not c.get("mirroredAt")
                ]
                if ch_raw is not None and ch_raw != "":
                    pending = [p for p in pending if p["channelNumber"] == int(ch_raw)]
                return 200, {"ok": True, "items": pending[:limit], "count": len(pending[:limit])}

            if path == "/admin-api/comms/stalwart/mirror/ack" and method == "POST":
                comm_id = str(body.get("commId") or "").strip()
                comm = next((c for c in self.comms if c["commId"] == comm_id), None)
                if not comm:
                    return 404, {"ok": False, "error": f"Inbound comm not found: {comm_id}"}
                already = comm.get("mirroredAt") is not None
                if not already:
                    comm["mirroredAt"] = now_ms
                    comm["imapUid"] = int(body.get("imapUid") or 1)
                    comm["mailbox"] = str(body.get("mailbox") or "INBOX")
                return 200, {
                    "ok": True,
                    "commId": comm_id,
                    "alreadyMirrored": already,
                    "imapUid": comm["imapUid"],
                    "mailbox": comm["mailbox"],
                }

            if path == "/admin-api/comms/stalwart/enqueue" and method == "POST":
                ch = int(body.get("channelNumber") or body.get("ch") or 0)
                if ch not in self.residents:
                    return 404, {"ok": False, "error": f"Resident not found for channel {ch}"}
                to_raw = str(body.get("toAddress") or body.get("to") or "").strip().lower()
                if not to_raw:
                    return 400, {"ok": False, "error": "recipient address is required"}
                if "," in to_raw or ";" in to_raw:
                    return 400, {"ok": False, "error": "exactly one recipient address is allowed"}
                if re.search(r"[\s\x00-\x1f\x7f]", to_raw) or to_raw.count("@") != 1:
                    return 400, {"ok": False, "error": "recipient address contains whitespace or control characters"}
                subj = str(body.get("subject") or "")
                if re.search(r"[\r\n\x00]", subj):
                    return 400, {"ok": False, "error": "subject must not contain line breaks"}
                subj = subj.strip()
                if not subj:
                    return 400, {"ok": False, "error": "subject is required"}
                text_body = str(body.get("body") or body.get("text") or "").strip()
                if not text_body:
                    return 400, {"ok": False, "error": "body is required"}
                from_addr = str(body.get("fromAddress") or f"ch{ch:04d}@{INTERNAL_DOMAIN}").strip().lower()
                mail_id = f"ch{ch:04d}-mail-{len([m for m in self.stalwart_outbox if m['channelNumber'] == ch]) + 1:04d}"
                row = {
                    "mailId": mail_id,
                    "channelNumber": ch,
                    "hubSlug": self.residents[ch]["hubSlug"],
                    "fromAddress": from_addr,
                    "toAddress": to_raw,
                    "subject": subj[:200],
                    "body": text_body[:50_000],
                    "replyToCommId": body.get("replyToCommId"),
                    "inReplyTo": body.get("inReplyTo"),
                    "references": body.get("references"),
                    "status": "queued",
                    "attempts": 0,
                    "createdAt": now_ms,
                    "updatedAt": now_ms,
                }
                self.stalwart_outbox.append(row)
                self.comms.append(
                    {
                        "_id": f"comm-{len(self.comms) + 1:05d}",
                        "commId": f"comm-{len(self.comms) + 1:05d}",
                        "channelNumber": ch,
                        "hubSlug": self.residents[ch]["hubSlug"],
                        "idx": self.residents[ch]["idx"],
                        "characterName": self.residents[ch]["name"],
                        "direction": "outbound",
                        "channel": "gmail",
                        "peerAddress": to_raw,
                        "fromAddress": from_addr,
                        "subject": row["subject"],
                        "body": row["body"],
                        "replyToCommId": row["replyToCommId"],
                        "inReplyTo": row["inReplyTo"],
                        "references": row["references"],
                        "mailId": mail_id,
                        "status": "queued",
                        "createdAt": now_ms,
                    }
                )
                return 200, {"ok": True, **row}

            if path == "/admin-api/comms/stalwart/outbox" and method == "GET":
                ch_raw = (qs.get("ch") or qs.get("channelNumber") or [None])[0]
                status_filter = (qs.get("status") or [None])[0]
                limit = max(1, min(int((qs.get("limit") or ["30"])[0]), 100))
                rows = list(reversed(self.stalwart_outbox))
                if ch_raw is not None and ch_raw != "":
                    rows = [m for m in rows if m["channelNumber"] == int(ch_raw)]
                if status_filter:
                    rows = [m for m in rows if m["status"] == status_filter]
                return 200, {"ok": True, "items": rows[:limit]}

            if path == "/admin-api/comms/stalwart/claim" and method == "POST":
                brake = self._evaluate_bounce_brake()
                if brake["tripped"]:
                    alert_id = self._raise_brake_alert(brake, now_ms)
                    return 200, {
                        "ok": False,
                        "tripped": True,
                        "job": None,
                        "reason": f"Outbound brake engaged: {brake['reason']}",
                        "alertId": alert_id,
                        "brake": brake,
                    }
                ch_raw = body.get("channelNumber") if body.get("channelNumber") is not None else body.get("ch")
                candidates = [m for m in self.stalwart_outbox if m["status"] == "queued"]
                if ch_raw is not None:
                    candidates = [m for m in candidates if m["channelNumber"] == int(ch_raw)]
                if not candidates:
                    return 200, {"ok": False, "tripped": False, "job": None, "reason": "No queued Stalwart mail available", "brake": brake}
                mail = sorted(candidates, key=lambda m: m["createdAt"])[0]
                mail["status"] = "sending"
                mail["workerId"] = str(body.get("workerId") or "stalwart-outbox-daemon")
                mail["claimedAt"] = now_ms
                mail["attempts"] += 1
                mail["updatedAt"] = now_ms
                return 200, {"ok": True, "tripped": False, "job": dict(mail), "brake": brake}

            if path == "/admin-api/comms/stalwart/ack" and method == "POST":
                mail_id = str(body.get("mailId") or "").strip()
                mail = next((m for m in self.stalwart_outbox if m["mailId"] == mail_id), None)
                if not mail:
                    return 404, {"ok": False, "error": f"Stalwart mail not found: {mail_id}"}
                status = str(body.get("status") or "").strip().lower()
                if status not in ("sent", "bounced", "complained", "failed"):
                    return 400, {"ok": False, "error": f"Invalid ack status: {status!r}"}
                mail["status"] = status
                if status == "bounced":
                    bt = str(body.get("bounceType") or "").strip().lower()
                    if bt not in ("hard", "soft"):
                        return 400, {"ok": False, "error": "bounceType (hard|soft) required"}
                    mail["bounceType"] = bt
                mail["smtpCode"] = body.get("smtpCode")
                mail["smtpResponse"] = body.get("smtpResponse")
                mail["error"] = body.get("error")
                mail["updatedAt"] = now_ms
                brake = self._evaluate_bounce_brake()
                if brake["tripped"]:
                    self._raise_brake_alert(brake, now_ms)
                return 200, {"ok": True, "mailId": mail_id, "status": status, "brake": brake}

            if path == "/admin-api/comms/stalwart/health" and method == "GET":
                brake = self._evaluate_bounce_brake()
                return 200, {
                    "ok": True,
                    "tripped": brake["tripped"],
                    "reason": brake["reason"],
                    "brake": brake,
                    "queue": {
                        "queued": sum(1 for m in self.stalwart_outbox if m["status"] == "queued"),
                        "sending": sum(1 for m in self.stalwart_outbox if m["status"] == "sending"),
                        "sent": sum(1 for m in self.stalwart_outbox if m["status"] == "sent"),
                        "bounced": sum(1 for m in self.stalwart_outbox if m["status"] == "bounced"),
                        "complained": sum(1 for m in self.stalwart_outbox if m["status"] == "complained"),
                        "failed": sum(1 for m in self.stalwart_outbox if m["status"] == "failed"),
                    },
                    "deliverability": self._compute_deliverability(),
                }

            if path == "/admin-api/comms/stalwart/reclaim-stale" and method == "POST":
                stale_ms = int(body.get("staleAfterMs") or 600_000)
                reclaimed = 0
                for m in self.stalwart_outbox:
                    if m["status"] == "sending" and (now_ms - m.get("claimedAt", now_ms)) > stale_ms:
                        m["status"] = "queued"
                        m["updatedAt"] = now_ms
                        reclaimed += 1
                return 200, {"ok": True, "reclaimedCount": reclaimed}

            if path == "/admin-api/comms/stalwart/reset-brake" and method == "POST":
                self.stalwart_brake_reset_at = now_ms + 1
                for a in self.alerts:
                    if a["category"] == "stalwart_bounce_brake" and a["status"] == "open":
                        a["status"] = "resolved"
                        a["updatedAt"] = now_ms
                return 200, {"ok": True, "tripped": False, "resetAt": self.stalwart_brake_reset_at}

            if path == "/admin-api/email/deliverability/ingest" and method == "POST":
                rtype = str(body.get("reportType") or body.get("type") or "").strip().lower()
                if rtype not in ("dmarc", "tlsrpt"):
                    return 400, {"ok": False, "error": "reportType must be dmarc or tlsrpt"}
                for cf in ("totalMessages", "spfPassCount", "dkimPassCount", "dmarcAlignedCount", "tlsSuccessCount", "tlsFailureCount"):
                    if cf in body and body[cf] is not None and (not isinstance(body[cf], (int, float)) or body[cf] < 0):
                        return 400, {"ok": False, "error": f"{cf} must be non-negative"}
                rid = str(body.get("reportId") or f"{rtype}-{now_ms}")
                dup = rid in self.deliverability_reports
                doc = {
                    "reportId": rid,
                    "reportType": rtype,
                    "orgName": str(body.get("orgName") or ""),
                    "domain": str(body.get("domain") or INTERNAL_DOMAIN),
                    "totalMessages": int(body.get("totalMessages") or 0),
                    "spfPassCount": int(body.get("spfPassCount") or 0),
                    "dkimPassCount": int(body.get("dkimPassCount") or 0),
                    "dmarcAlignedCount": int(body.get("dmarcAlignedCount") or 0),
                    "tlsSuccessCount": int(body.get("tlsSuccessCount") or 0),
                    "tlsFailureCount": int(body.get("tlsFailureCount") or 0),
                    "receivedAt": int(body.get("receivedAt") or now_ms),
                }
                self.deliverability_reports[rid] = doc
                return 200, {"ok": True, "duplicate": dup, **doc}

            if path == "/admin-api/email/deliverability/summary" and method == "GET":
                since_raw = (qs.get("sinceMs") or [None])[0]
                days_raw = (qs.get("days") or [None])[0]
                since_ms = None
                if since_raw is not None:
                    since_ms = int(float(since_raw))
                elif days_raw is not None:
                    since_ms = now_ms - int(float(days_raw) * 86_400_000)
                return 200, self._compute_deliverability(since_ms=since_ms)

            # ---- PEER EMAIL GRAPH ----
            if (path == "/admin-api/comms/peers" and method == "GET") or (
                path == "/admin-api/comms/peers/suggest" and method == "POST"
            ):
                if method == "GET":
                    ch_raw = (qs.get("ch") or qs.get("channelNumber") or [None])[0]
                    limit_raw = (qs.get("limit") or ["10"])[0]
                    inc_cross = (qs.get("includeCrossHub") or ["1"])[0] not in ("0", "false")
                else:
                    ch_raw = body.get("channelNumber") if body.get("channelNumber") is not None else body.get("ch")
                    limit_raw = body.get("limit") if body.get("limit") is not None else 10
                    inc_cross = bool(body.get("includeCrossHub", True))
                try:
                    ch = int(ch_raw)  # type: ignore[arg-type]
                except (TypeError, ValueError):
                    return 400, {"ok": False, "error": "Invalid channel number"}
                if ch < 1 or ch > CHARACTER_COUNT:
                    return 400 if ch <= 0 else 404, {"ok": False, "error": f"Channel {ch} out of range or not found"}
                if ch not in self.residents:
                    return 404, {"ok": False, "error": f"Resident not found for channel {ch}"}
                try:
                    limit = max(1, min(int(limit_raw), 50))
                except (TypeError, ValueError):
                    limit = 10

                src_res = self.residents[ch]
                cooldown_ms = 24 * 3_600_000
                candidates: list[dict[str, Any]] = []
                blocked_cooldown: list[dict[str, Any]] = []

                for peer_ch, peer in self.residents.items():
                    if peer_ch == ch:
                        continue
                    if peer.get("status") in ("retired", "inactive"):
                        continue
                    comp = self.computers.get(peer_ch)
                    if comp and comp.get("status") == "quarantined":
                        continue
                    if not inc_cross and peer["hubSlug"] != src_res["hubSlug"]:
                        continue

                    peer_email = f"ch{peer_ch:04d}@{INTERNAL_DOMAIN}"
                    # Check pair cooldown from recent outbox or comms
                    pair_emails = [
                        m["createdAt"]
                        for m in self.stalwart_outbox
                        if (m["channelNumber"] == ch and m["toAddress"] == peer_email)
                        or (m["channelNumber"] == peer_ch and m["toAddress"] == f"ch{ch:04d}@{INTERNAL_DOMAIN}")
                    ] + [
                        c["createdAt"]
                        for c in self.comms
                        if (c["channelNumber"] == ch and c.get("peerAddress") == peer_email)
                        or (c["channelNumber"] == peer_ch and c.get("peerAddress") == f"ch{ch:04d}@{INTERNAL_DOMAIN}")
                    ]
                    if pair_emails:
                        last_touch = max(pair_emails)
                        rem = cooldown_ms - (now_ms - last_touch)
                        if rem > 0:
                            blocked_cooldown.append(
                                {
                                    "channelNumber": peer_ch,
                                    "email": peer_email,
                                    "cooldownRemainingMs": rem,
                                    "reason": "pair_cooldown_active",
                                }
                            )
                            continue

                    rel = next(
                        (
                            r
                            for r in self.relationships
                            if (r["fromChannel"] == ch and r["toChannel"] == peer_ch)
                            or (r["fromChannel"] == peer_ch and r["toChannel"] == ch)
                        ),
                        None,
                    )
                    same_hub = peer["hubSlug"] == src_res["hubSlug"]
                    score = (40 if same_hub else 5) + (rel["affinity"] if rel else 0) + (0.5 * rel["familiarity"] if rel else 0)
                    candidates.append(
                        {
                            "channelNumber": peer_ch,
                            "email": peer_email,
                            "name": peer["name"],
                            "hubSlug": peer["hubSlug"],
                            "sameHub": same_hub,
                            "score": round(score, 2),
                            "relationshipLabel": rel["label"] if rel else "resident",
                            "reason": "same_hub_relationship" if (same_hub and rel) else ("same_hub" if same_hub else "cross_hub"),
                            "cooldownRemainingMs": 0,
                        }
                    )

                candidates.sort(key=lambda c: (-c["score"], c["channelNumber"]))
                sliced = candidates[:limit]
                return 200, {
                    "ok": True,
                    "channelNumber": ch,
                    "peers": sliced,
                    "suggestions": sliced,
                    "blockedByCooldown": blocked_cooldown,
                    "count": len(sliced),
                }

            # ---- COHORT ONBOARDING ----
            if path == "/admin-api/cohort/status" and method == "GET":
                by_hub: dict[str, dict[str, int]] = {}
                missing: list[int] = []
                for ch, res in sorted(self.residents.items()):
                    h = res["hubSlug"]
                    bucket = by_hub.setdefault(h, {"residents": 0, "computers": 0, "mailboxes": 0})
                    bucket["residents"] += 1
                    if ch in self.computers:
                        bucket["computers"] += 1
                    else:
                        missing.append(ch)
                    if any(g["channelNumber"] == ch for g in self.gmails):
                        bucket["mailboxes"] += 1
                return 200, {
                    "ok": True,
                    "totalResidents": len(self.residents),
                    "computersProvisioned": len(self.computers),
                    "mailboxesReady": len({g["channelNumber"] for g in self.gmails}),
                    "activeComputers": sum(1 for c in self.computers.values() if c["status"] != "quarantined"),
                    "quarantinedComputers": sum(1 for c in self.computers.values() if c["status"] == "quarantined"),
                    "byHub": by_hub,
                    "missingChannels": missing,
                }

            if path == "/admin-api/cohort/onboard" and method == "POST":
                channels_raw = body.get("channels")
                if not isinstance(channels_raw, list) or len(channels_raw) == 0:
                    return 400, {"ok": False, "error": "channels must be a non-empty list"}
                dry_run = bool(body.get("dryRun", False))
                validated: list[int] = []
                for item in channels_raw:
                    if isinstance(item, bool) or not isinstance(item, int) or item < 1 or item > CHARACTER_COUNT:
                        return 400, {"ok": False, "error": f"Invalid channel number: {item!r}"}
                    validated.append(item)
                provisioned = 0
                already_ready = 0
                results = []
                for ch in validated:
                    if ch not in self.residents:
                        self.seed_resident(channel_number=ch, hub_slug=str(body.get("hub") or "ballantyne"), now_ms=now_ms)
                    existed = ch in self.computers
                    if not existed and not dry_run:
                        self._ensure_computer(ch, now_ms)
                        provisioned += 1
                    elif existed:
                        already_ready += 1
                    else:
                        provisioned += 1
                    results.append(
                        {
                            "channelNumber": ch,
                            "email": f"ch{ch:04d}@{INTERNAL_DOMAIN}",
                            "status": "already_ready" if existed else ("would_provision" if dry_run else "provisioned"),
                        }
                    )
                return 200, {
                    "ok": True,
                    "dryRun": dry_run,
                    "provisioned": provisioned,
                    "alreadyReady": already_ready,
                    "results": results,
                }

            # ---- ALERTS ----
            if path == "/admin-api/alerts" and method == "GET":
                st = (qs.get("status") or [None])[0]
                rows = list(reversed(self.alerts))
                if st:
                    rows = [a for a in rows if a["status"] == st]
                return 200, {"ok": True, "alerts": rows, "items": rows}

            if path == "/admin-api/alerts/resolve" and method == "POST":
                aid = str(body.get("alertId") or "").strip()
                alert = next((a for a in self.alerts if a["alertId"] == aid), None)
                if not alert:
                    return 404, {"ok": False, "error": f"Alert not found: {aid}"}
                alert["status"] = "resolved"
                alert["updatedAt"] = now_ms
                return 200, {"ok": True, "alert": alert}

            return 404, {"ok": False, "error": f"Unknown admin endpoint: {method} {path}"}


# ------------------------------------------------------------------ MockLlmServer


class MockLlmServer:
    """OpenAI-compatible loopback `/v1/chat/completions` & `/v1/models` server."""

    def __init__(self, fail_mode: str = "ok", reply_content: str = '{"draftText": "grabbed espresso in ballantyne"}') -> None:
        self.fail_mode = fail_mode
        self.reply_content = reply_content
        self.delay_sec = 0.0
        self.requests: list[dict[str, Any]] = []
        self._fail_once_consumed = False
        self._lock = threading.RLock()
        self._httpd: http.server.ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def set_fail_mode(self, mode: str, *, reply_content: str | None = None, delay_sec: float = 0.0) -> None:
        with self._lock:
            self.fail_mode = mode
            self._fail_once_consumed = False
            self.delay_sec = delay_sec
            if reply_content is not None:
                self.reply_content = reply_content

    def start(self) -> "MockLlmServer":
        if self._httpd is not None:
            return self
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def _send_json(self, status: int, data: Any) -> None:
                body = json.dumps(data).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:
                path = urllib.parse.urlsplit(self.path).path
                with parent._lock:
                    parent.requests.append(
                        {"method": "GET", "path": path, "headers": dict(self.headers), "body": None}
                    )
                if path in ("/v1/models", "/models"):
                    self._send_json(200, {"object": "list", "data": [{"id": "Qwen3.8-Flash-Next-NVFP4", "object": "model"}]})
                    return
                self._send_json(404, {"error": "not found"})

            def do_POST(self) -> None:
                path = urllib.parse.urlsplit(self.path).path
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length).decode("utf-8", errors="replace") if length > 0 else "{}"
                try:
                    parsed = json.loads(raw)
                except Exception:
                    parsed = {"raw": raw}

                with parent._lock:
                    parent.requests.append(
                        {"method": "POST", "path": path, "headers": dict(self.headers), "body": parsed}
                    )
                    mode = parent.fail_mode
                    delay = parent.delay_sec
                    content = parent.reply_content
                    if mode == "fail_once_then_ok":
                        if not parent._fail_once_consumed:
                            parent._fail_once_consumed = True
                            mode = "http_503"
                        else:
                            mode = "ok"

                if delay > 0:
                    time.sleep(delay)
                if path not in ("/v1/chat/completions", "/chat/completions"):
                    self._send_json(404, {"error": "not found"})
                    return
                if mode == "http_503":
                    self._send_json(503, {"error": {"message": "Upstream LLM unavailable"}})
                    return
                if mode == "invalid_json":
                    bad = b"{not-valid-json"
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(bad)))
                    self.end_headers()
                    self.wfile.write(bad)
                    return

                model = parsed.get("model", "Qwen3.8-Flash-Next-NVFP4") if isinstance(parsed, dict) else "aitown"
                self._send_json(
                    200,
                    {
                        "id": "chatcmpl-e2e-001",
                        "object": "chat.completion",
                        "model": model,
                        "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
                    },
                )

        self._httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    @property
    def port(self) -> int:
        if self._httpd is None:
            raise RuntimeError("MockLlmServer not started")
        return int(self._httpd.server_address[1])

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1"

    def __enter__(self) -> "MockLlmServer":
        return self.start()

    def __exit__(self, *_: Any) -> None:
        self.stop()


# ------------------------------------------------------------------ MockFeedsServer


class MockFeedsServer:
    """Loopback NWS, NCDOT, SCDOT, and Carolinas RSS server with per-source fault injection."""

    def __init__(self) -> None:
        self.source_modes: dict[str, str] = {"nws": "ok", "ncdot": "ok", "scdot": "ok", "rss": "ok"}
        self._lock = threading.RLock()
        self._httpd: http.server.ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def set_source_mode(self, source: str, mode: str) -> None:
        with self._lock:
            self.source_modes[source] = mode

    def start(self) -> "MockFeedsServer":
        if self._httpd is not None:
            return self
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def _send(self, status: int, body: str, ctype: str = "application/json") -> None:
                data = body.encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self) -> None:
                path = urllib.parse.urlsplit(self.path).path
                now_ms = int(time.time() * 1000)
                with parent._lock:
                    modes = dict(parent.source_modes)

                if path == "/nws/alerts":
                    mode = modes.get("nws", "ok")
                    if mode == "http_500":
                        self._send(500, '{"error":"NWS upstream 500"}')
                        return
                    if mode == "malformed":
                        self._send(200, "{broken-json")
                        return
                    desc = "Severe Thunderstorm Warning near Ballantyne until 6:00 PM."
                    if mode == "xss":
                        desc = '<script>alert(1)</script><b>Storm Watch</b> near Ballantyne'
                    exp = now_ms - 60_000 if mode == "expired" else now_ms + 3_600_000
                    self._send(
                        200,
                        json.dumps(
                            {
                                "type": "FeatureCollection",
                                "features": [
                                    {
                                        "id": "nws-clt-001",
                                        "properties": {
                                            "id": "nws-clt-001",
                                            "hubSlug": "ballantyne",
                                            "event": "Severe Thunderstorm Warning",
                                            "headline": "Severe Thunderstorm Warning for Mecklenburg County",
                                            "description": desc,
                                            "severity": "Severe",
                                            "publishedAt": now_ms,
                                            "expiresAt": exp,
                                        },
                                    }
                                ],
                            }
                        ),
                    )
                    return

                if path == "/ncdot/incidents":
                    mode = modes.get("ncdot", "ok")
                    if mode == "http_500":
                        self._send(500, '{"error":"NCDOT 500"}')
                        return
                    if mode == "malformed":
                        self._send(200, "not-json")
                        return
                    self._send(
                        200,
                        json.dumps(
                            {
                                "incidents": [
                                    {
                                        "id": "ncdot-i485-001",
                                        "hubSlug": "ballantyne",
                                        "title": "I-485 Outer Lane Closure at Johnston Rd",
                                        "description": "Right lane closed for utility repair.",
                                        "severity": "high",
                                        "publishedAt": now_ms,
                                        "expiresAt": now_ms + 7_200_000,
                                    }
                                ]
                            }
                        ),
                    )
                    return

                if path == "/scdot/incidents":
                    mode = modes.get("scdot", "ok")
                    if mode == "http_500":
                        self._send(500, '{"error":"SCDOT 500"}')
                        return
                    if mode == "malformed":
                        self._send(200, "<broken")
                        return
                    self._send(
                        200,
                        json.dumps(
                            {
                                "incidents": [
                                    {
                                        "id": "scdot-i85-001",
                                        "hubSlug": "greenville",
                                        "title": "I-85 Northbound Delay near Woodruff Rd",
                                        "description": "Slow traffic approaching exit 51.",
                                        "severity": "moderate",
                                        "publishedAt": now_ms,
                                        "expiresAt": now_ms + 7_200_000,
                                    }
                                ]
                            }
                        ),
                    )
                    return

                if path == "/rss/carolinas":
                    mode = modes.get("rss", "ok")
                    if mode == "http_500":
                        self._send(500, "RSS error", "text/plain")
                        return
                    if mode == "malformed":
                        self._send(200, "<rss><channel><item><title>Unclosed", "application/xml")
                        return
                    desc_xml = html.escape("Weekend farmers market expands hours in South End.")
                    if mode == "xss":
                        desc_xml = "<![CDATA[<script>window.pwn=1</script>Weekend market opens early]]>"
                    rss_xml = (
                        '<?xml version="1.0" encoding="UTF-8"?>'
                        "<rss version=\"2.0\"><channel><title>Carolinas Local</title>"
                        "<item><guid>rss-clt-001</guid><category>charlotte</category>"
                        "<title>South End Market Hours</title>"
                        f"<description>{desc_xml}</description>"
                        "<link>https://local.example.org/south-end-market</link></item>"
                        "</channel></rss>"
                    )
                    self._send(200, rss_xml, "application/xml; charset=utf-8")
                    return

                self._send(404, '{"error":"not found"}')

        self._httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    @property
    def port(self) -> int:
        if self._httpd is None:
            raise RuntimeError("MockFeedsServer not started")
        return int(self._httpd.server_address[1])

    def urls(self) -> dict[str, str]:
        base = f"http://127.0.0.1:{self.port}"
        return {
            "nws": f"{base}/nws/alerts",
            "ncdot": f"{base}/ncdot/incidents",
            "scdot": f"{base}/scdot/incidents",
            "rss": f"{base}/rss/carolinas",
        }

    def __enter__(self) -> "MockFeedsServer":
        return self.start()

    def __exit__(self, *_: Any) -> None:
        self.stop()


# ------------------------------------------------------------------ AitownServeProxyProcess


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class AitownServeProxyProcess:
    """Runs real `node deploy/aitown-serve.mjs` on 127.0.0.1:<free_port> backed by MockConvexServer."""

    def __init__(self, convex_http_url: str, *, port: int | None = None) -> None:
        self.convex_http_url = convex_http_url.rstrip("/")
        self.port = port or find_free_port()
        self._tmp_dir: tempfile.TemporaryDirectory[str] | None = None
        self._proc: subprocess.Popen[str] | None = None

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def start(self) -> "AitownServeProxyProcess":
        if self._proc is not None:
            return self
        self._tmp_dir = tempfile.TemporaryDirectory(prefix="aitown-dist-")
        dist = Path(self._tmp_dir.name)
        (dist / "assets").mkdir(parents=True, exist_ok=True)
        (dist / "index.html").write_text(
            "<!doctype html><html><head><title>AI Town</title></head>"
            "<body><div id='root'>AI Town E2E</div></body></html>\n",
            encoding="utf-8",
        )
        (dist / "assets" / "app.js").write_text("console.log('aitown');\n", encoding="utf-8")

        env = os.environ.copy()
        env["PORT"] = str(self.port)
        env["CONVEX_HTTP_URL"] = self.convex_http_url
        env["CONVEX_SITE_URL"] = self.convex_http_url

        serve_mjs = REPO_ROOT / "deploy" / "aitown-serve.mjs"
        self._proc = subprocess.Popen(
            ["node", str(serve_mjs), str(dist)],
            cwd=str(REPO_ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            deadline = time.monotonic() + 8.0
            while time.monotonic() < deadline:
                if self._proc.poll() is not None:
                    out, err = self._proc.communicate(timeout=1.0)
                    raise RuntimeError(f"aitown-serve.mjs exited early ({self._proc.returncode}): {out}\n{err}")
                try:
                    with urllib.request.urlopen(f"{self.base_url}/healthz", timeout=1.0) as resp:
                        if resp.status == 200:
                            return self
                except Exception:
                    time.sleep(0.08)
            raise TimeoutError("Timed out waiting for aitown-serve.mjs /healthz")
        except BaseException:
            self.stop()
            raise

    def stop(self) -> None:
        if self._proc is not None:
            if self._proc.poll() is None:
                self._proc.terminate()
                try:
                    self._proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    self._proc.kill()
                    self._proc.wait(timeout=2.0)
            for pipe in (self._proc.stdout, self._proc.stderr):
                if pipe is not None:
                    try:
                        pipe.close()
                    except Exception:
                        pass
            self._proc = None
        if self._tmp_dir is not None:
            self._tmp_dir.cleanup()
            self._tmp_dir = None

    def __enter__(self) -> "AitownServeProxyProcess":
        return self.start()

    def __exit__(self, *_: Any) -> None:
        self.stop()


# ------------------------------------------------------------------ TLS & MockStartTlsSmtpServer


@dataclasses.dataclass
class EphemeralTlsBundle:
    directory: Path
    ca_cert: Path
    trusted_cert: Path
    trusted_key: Path
    untrusted_cert: Path
    untrusted_key: Path


def openssl_available() -> bool:
    return shutil.which("openssl") is not None


def generate_ephemeral_tls_bundle(directory: str | Path) -> EphemeralTlsBundle:
    """Create ephemeral CA + CA-signed server cert + untrusted self-signed cert via `openssl`."""
    if not openssl_available():
        raise RuntimeError("openssl CLI is required for ephemeral TLS certificate generation")
    out_dir = Path(directory)
    out_dir.mkdir(parents=True, exist_ok=True)
    ca_key = out_dir / "ca.key"
    ca_cert = out_dir / "ca.crt"
    srv_key = out_dir / "trusted.key"
    srv_csr = out_dir / "trusted.csr"
    srv_cert = out_dir / "trusted.crt"
    srv_ext = out_dir / "trusted.ext"
    bad_key = out_dir / "untrusted.key"
    bad_cert = out_dir / "untrusted.crt"

    ca_ext = out_dir / "ca.ext"
    ca_ext.write_text(
        "[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n"
        "[dn]\nCN=AI Town E2E Test CA\n"
        "[v3_ca]\nbasicConstraints=critical,CA:TRUE\n"
        "keyUsage=critical,keyCertSign,cRLSign\n"
        "subjectKeyIdentifier=hash\n"
        "authorityKeyIdentifier=keyid:always,issuer\n",
        encoding="utf-8",
    )
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(ca_key),
         "-out", str(ca_cert), "-days", "2", "-config", str(ca_ext), "-extensions", "v3_ca"],
        check=True,
        capture_output=True,
        text=True,
    )
    subprocess.run(
        ["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", str(srv_key),
         "-out", str(srv_csr), "-subj", "/CN=localhost"],
        check=True,
        capture_output=True,
        text=True,
    )
    srv_ext.write_text(
        "basicConstraints=CA:FALSE\n"
        "keyUsage=critical,digitalSignature,keyEncipherment\n"
        "extendedKeyUsage=serverAuth\n"
        "subjectKeyIdentifier=hash\n"
        "authorityKeyIdentifier=keyid,issuer\n"
        "subjectAltName=DNS:localhost,DNS:mail.aitown.tv,IP:127.0.0.1\n",
        encoding="utf-8",
    )
    subprocess.run(
        ["openssl", "x509", "-req", "-in", str(srv_csr), "-CA", str(ca_cert), "-CAkey", str(ca_key),
         "-CAcreateserial", "-out", str(srv_cert), "-days", "2", "-extfile", str(srv_ext)],
        check=True,
        capture_output=True,
        text=True,
    )
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(bad_key),
         "-out", str(bad_cert), "-days", "2", "-subj", "/CN=untrusted.invalid"],
        check=True,
        capture_output=True,
        text=True,
    )
    for key_path in (ca_key, srv_key, bad_key):
        os.chmod(key_path, 0o600)

    return EphemeralTlsBundle(
        directory=out_dir,
        ca_cert=ca_cert,
        trusted_cert=srv_cert,
        trusted_key=srv_key,
        untrusted_cert=bad_cert,
        untrusted_key=bad_key,
    )


class MockStartTlsSmtpServer:
    """Loopback SMTP server supporting EHLO, STARTTLS, AUTH PLAIN/LOGIN, MAIL/RCPT/DATA."""

    def __init__(self, cert_file: str | Path, key_file: str | Path) -> None:
        self.cert_file = str(cert_file)
        self.key_file = str(key_file)
        self.received_messages: list[dict[str, Any]] = []
        self._lock = threading.RLock()
        self._server: socketserver.ThreadingTCPServer | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> "MockStartTlsSmtpServer":
        if self._server is not None:
            return self
        parent = self
        ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ssl_ctx.load_cert_chain(certfile=self.cert_file, keyfile=self.key_file)

        class SmtpTcpServer(socketserver.ThreadingTCPServer):
            allow_reuse_address = True
            daemon_threads = True

        class SmtpHandler(socketserver.BaseRequestHandler):
            def handle(self) -> None:
                sock: socket.socket = self.request
                sock.settimeout(5.0)
                tls_used = False
                auth_user: str | None = None
                mail_from = ""
                rcpt_to: list[str] = []

                def send_line(line: str) -> None:
                    sock.sendall((line + "\r\n").encode("utf-8"))

                def read_line(rfile: Any) -> str:
                    raw = rfile.readline(65536)
                    if not raw:
                        return ""
                    return raw.decode("utf-8", errors="replace").rstrip("\r\n")

                rfile = sock.makefile("rb")
                try:
                    send_line("220 mail.aitown.tv ESMTP MockStartTls")
                    while True:
                        line = read_line(rfile)
                        if not line:
                            break
                        upper = line.upper()
                        if upper.startswith("EHLO") or upper.startswith("HELO"):
                            send_line("250-mail.aitown.tv")
                            if not tls_used:
                                send_line("250-STARTTLS")
                            send_line("250 AUTH PLAIN LOGIN")
                        elif upper == "STARTTLS":
                            send_line("220 Ready to start TLS")
                            rfile.close()
                            sock = ssl_ctx.wrap_socket(sock, server_side=True)
                            rfile = sock.makefile("rb")
                            tls_used = True
                        elif upper.startswith("AUTH PLAIN"):
                            parts = line.split(" ", 2)
                            if len(parts) == 3:
                                decoded = base64.b64decode(parts[2]).split(b"\x00")
                                if len(decoded) >= 2:
                                    auth_user = decoded[1].decode("utf-8", errors="replace")
                            else:
                                send_line("334 ")
                                resp = read_line(rfile)
                                decoded = base64.b64decode(resp).split(b"\x00")
                                if len(decoded) >= 2:
                                    auth_user = decoded[1].decode("utf-8", errors="replace")
                            send_line("235 2.7.0 Authentication successful")
                        elif upper.startswith("AUTH LOGIN"):
                            send_line("334 VXNlcm5hbWU6")
                            u_b64 = read_line(rfile)
                            auth_user = base64.b64decode(u_b64).decode("utf-8", errors="replace")
                            send_line("334 UGFzc3dvcmQ6")
                            _ = read_line(rfile)
                            send_line("235 2.7.0 Authentication successful")
                        elif upper.startswith("MAIL FROM:"):
                            mail_from = line[10:].strip().strip("<>")
                            send_line("250 2.1.0 OK")
                        elif upper.startswith("RCPT TO:"):
                            rcpt_to.append(line[8:].strip().strip("<>"))
                            send_line("250 2.1.5 OK")
                        elif upper == "DATA":
                            send_line("354 End data with <CR><LF>.<CR><LF>")
                            data_lines: list[str] = []
                            while True:
                                dl = read_line(rfile)
                                if dl == ".":
                                    break
                                if dl.startswith(".."):
                                    dl = dl[1:]
                                data_lines.append(dl)
                            raw_msg = "\r\n".join(data_lines)
                            parsed = email.message_from_string(raw_msg, policy=email.policy.default)
                            with parent._lock:
                                parent.received_messages.append(
                                    {
                                        "mail_from": mail_from,
                                        "rcpt_to": list(rcpt_to),
                                        "raw": raw_msg,
                                        "headers": {k: str(v) for k, v in parsed.items()},
                                        "subject": str(parsed.get("Subject", "")),
                                        "in_reply_to": str(parsed.get("In-Reply-To", "")),
                                        "references": str(parsed.get("References", "")),
                                        "auth_user": auth_user,
                                        "tls_used": tls_used,
                                    }
                                )
                            rcpt_to = []
                            send_line("250 2.0.0 OK queued")
                        elif upper == "NOOP":
                            send_line("250 OK")
                        elif upper == "QUIT":
                            send_line("221 2.0.0 Bye")
                            break
                        else:
                            send_line("250 OK")
                except (ssl.SSLError, OSError):
                    pass
                finally:
                    try:
                        rfile.close()
                    except Exception:
                        pass
                    try:
                        sock.close()
                    except Exception:
                        pass

        self._server = SmtpTcpServer(("127.0.0.1", 0), SmtpHandler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    @property
    def port(self) -> int:
        if self._server is None:
            raise RuntimeError("MockStartTlsSmtpServer not started")
        return int(self._server.server_address[1])

    def __enter__(self) -> "MockStartTlsSmtpServer":
        return self.start()

    def __exit__(self, *_: Any) -> None:
        self.stop()


# ------------------------------------------------------------------ CLI & shim helpers


def make_fake_docker_shim(
    directory: str | Path,
    *,
    mode: str = "exec_task_runner",
    trace_file: str | Path | None = None,
    secret_to_echo: str = "",
) -> Path:
    """Create an executable `docker` shim in `directory` for testing `computer_orchestrator.py`."""
    bin_dir = Path(directory)
    bin_dir.mkdir(parents=True, exist_ok=True)
    shim = bin_dir / "docker"
    trace_path = str(trace_file or (bin_dir / "docker_trace.json"))

    script = f"""#!{sys.executable}
import json, os, subprocess, sys
from pathlib import Path

argv = sys.argv[1:]
mode = {mode!r}
trace_path = Path({trace_path!r})
secret_to_echo = {secret_to_echo!r}

if argv and argv[0] == "rm":
    existing = {{}}
    if trace_path.exists():
        try:
            existing = json.loads(trace_path.read_text(encoding="utf-8"))
        except Exception:
            existing = {{}}
    cleanups = list(existing.get("cleanup_invocations") or [])
    cleanups.append(argv)
    existing["cleanup_invocations"] = cleanups
    trace_path.write_text(json.dumps(existing), encoding="utf-8")
    raise SystemExit(0)

env_vars = {{}}
env_file_path = None
env_file_mode = None
inline_envs = {{}}
entrypoint = None
inline_script = None
mount_sources = {{}}

i = 0
while i < len(argv):
    tok = argv[i]
    if tok == "--env-file" and i + 1 < len(argv):
        env_file_path = argv[i + 1]
        p = Path(env_file_path)
        if p.exists():
            env_file_mode = oct(p.stat().st_mode & 0o777)
            for line in p.read_text(encoding="utf-8").splitlines():
                if "=" in line:
                    k, v = line.split("=", 1)
                    env_vars[k] = v
        i += 2
    elif tok == "-e" and i + 1 < len(argv):
        kv = argv[i + 1]
        if "=" in kv:
            k, v = kv.split("=", 1)
            inline_envs[k] = v
        i += 2
    elif tok == "--mount" and i + 1 < len(argv):
        spec = argv[i + 1]
        parts = dict(part.split("=", 1) for part in spec.split(",") if "=" in part)
        if "target" in parts and "source" in parts:
            mount_sources[parts["target"]] = parts["source"]
        i += 2
    elif tok == "--entrypoint" and i + 1 < len(argv):
        entrypoint = argv[i + 1]
        i += 2
    elif tok == "-c" and i + 1 < len(argv):
        inline_script = argv[i + 1]
        i += 2
    else:
        i += 1

trace = {{
    "argv": argv,
    "env_file_path": env_file_path,
    "env_file_mode": env_file_mode,
    "env_file_keys": sorted(env_vars.keys()),
    "env_vars": env_vars,
    "inline_envs": inline_envs,
    "mount_sources": mount_sources,
}}
trace_path.write_text(json.dumps(trace), encoding="utf-8")

if mode == "fail_with_secret":
    sys.stderr.write("container error echoing secret: " + secret_to_echo + "\\n")
    raise SystemExit(1)

if mode == "echo_args":
    print(json.dumps({{"ok": True, "argvCount": len(argv)}}))
    raise SystemExit(0)

if entrypoint == "python3" and inline_script is not None:
    child_env = os.environ.copy()
    child_env.update(env_vars)
    child_env.update(inline_envs)
    proc = subprocess.run([sys.executable, "-c", inline_script], env=child_env)
    raise SystemExit(proc.returncode)

print(json.dumps({{"ok": True, "mode": mode}}))
"""
    shim.write_text(script, encoding="utf-8")
    os.chmod(shim, 0o755)
    return shim


def make_fake_stalwart_send_shim(
    directory: str | Path,
    *,
    behavior: str = "ok",
    capture_file: str | Path | None = None,
) -> Path:
    """Create an executable `stalwart_send_shim.py` for testing `stalwart_outbox_daemon.py`."""
    out_dir = Path(directory)
    out_dir.mkdir(parents=True, exist_ok=True)
    shim = out_dir / "stalwart_send_shim.py"
    cap = str(capture_file or (out_dir / "stalwart_send_capture.json"))

    script = f"""#!{sys.executable}
import json, sys
from pathlib import Path

payload = json.load(sys.stdin)
Path({cap!r}).write_text(json.dumps(payload), encoding="utf-8")
behavior = {behavior!r}
if behavior == "hard_bounce":
    print(json.dumps({{"ok": False, "smtpCode": 550, "smtpResponse": "550 5.1.1 User unknown"}}))
    raise SystemExit(1)
if behavior == "soft_bounce":
    print(json.dumps({{"ok": False, "smtpCode": 451, "smtpResponse": "451 4.7.1 Try again later"}}))
    raise SystemExit(1)
print(json.dumps({{"ok": True, "smtpCode": 250, "smtpResponse": "250 2.0.0 OK queued"}}))
"""
    shim.write_text(script, encoding="utf-8")
    os.chmod(shim, 0o755)
    return shim


def run_python_script(
    script_rel_path: str | Path,
    args: Sequence[str] = (),
    *,
    env: Mapping[str, str] | None = None,
    stdin_text: str | None = None,
    path_prepend: str | Path | None = None,
    timeout: float = 30.0,
) -> CliResult:
    """Invoke a repo Python CLI script as a subprocess and return `CliResult`."""
    script_path = REPO_ROOT / script_rel_path
    if not script_path.exists():
        raise FileNotFoundError(f"Script not found: {script_path}")
    child_env = os.environ.copy()
    if env:
        child_env.update(env)
    if path_prepend:
        child_env["PATH"] = f"{path_prepend}:{child_env.get('PATH', '')}"
    cmd = [sys.executable, str(script_path), *[str(a) for a in args]]
    t0 = time.monotonic()
    proc = subprocess.run(
        cmd,
        cwd=str(REPO_ROOT),
        env=child_env,
        input=stdin_text,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    return CliResult(
        returncode=proc.returncode,
        stdout=proc.stdout,
        stderr=proc.stderr,
        duration_sec=time.monotonic() - t0,
        argv=cmd,
    )


# ------------------------------------------------------------------ Dual-mode Context / Harness


class E2EContext:
    """Dual-mode E2E context (`harness` loopback mode vs `live` integration mode)."""

    def __init__(
        self,
        *,
        mode: str | None = None,
        base_url: str | None = None,
        admin_token: str | None = None,
        start_feeds: bool = False,
        start_llm: bool = False,
        start_proxy: bool = False,
    ) -> None:
        env_base = (base_url if base_url is not None else os.environ.get("AITOWN_BASE_URL", "")).strip()
        forced_mode = (mode or os.environ.get("AITOWN_E2E_MODE", "")).strip().lower()
        if forced_mode == "harness":
            self.mode = "harness"
        elif forced_mode == "live" or env_base:
            self.mode = "live"
        else:
            self.mode = "harness"

        self.strict_repo = os.environ.get("AITOWN_E2E_STRICT_REPO", "").strip() in ("1", "true", "yes")
        self.allow_safe_mutations = os.environ.get("AITOWN_E2E_ALLOW_SAFE_MUTATIONS", "").strip() in (
            "1",
            "true",
            "yes",
        )
        self.repo_root = REPO_ROOT
        self.temp_dir_obj: tempfile.TemporaryDirectory[str] | None = None
        self.temp_dir: Path | None = None
        self.convex: MockConvexServer | None = None
        self.llm: MockLlmServer | None = None
        self.feeds: MockFeedsServer | None = None
        self.proxy: AitownServeProxyProcess | None = None
        self.token_file: Path | None = None
        self._start_feeds = start_feeds
        self._start_llm = start_llm
        self._start_proxy = start_proxy

        if self.mode == "live":
            if not env_base:
                raise RuntimeError("Live mode requires AITOWN_BASE_URL")
            self.base_url = validate_base_url(env_base)
            self.admin_token = admin_token or load_admin_token()
        else:
            self.admin_token = admin_token or f"e2e-harness-tok-{secrets.token_hex(8)}"
            self.base_url = ""

    def start(self) -> "E2EContext":
        self.temp_dir_obj = tempfile.TemporaryDirectory(prefix="aitown-e2e-")
        self.temp_dir = Path(self.temp_dir_obj.name)
        self.token_file = make_secret_file(self.temp_dir, "admin-token", self.admin_token + "\n", mode=0o600)

        if self.mode == "harness":
            self.convex = MockConvexServer(admin_token=self.admin_token).start()
            if self._start_feeds:
                self.feeds = MockFeedsServer().start()
                self.convex.set_feeds_upstream(self.feeds.urls())
            if self._start_llm:
                self.llm = MockLlmServer().start()
            if self._start_proxy:
                self.proxy = AitownServeProxyProcess(self.convex.base_url).start()
                self.base_url = self.proxy.base_url
            else:
                self.base_url = self.convex.base_url
        return self

    def stop(self) -> None:
        if self.proxy is not None:
            self.proxy.stop()
            self.proxy = None
        if self.feeds is not None:
            self.feeds.stop()
            self.feeds = None
        if self.llm is not None:
            self.llm.stop()
            self.llm = None
        if self.convex is not None:
            self.convex.stop()
            self.convex = None
        if self.temp_dir_obj is not None:
            self.temp_dir_obj.cleanup()
            self.temp_dir_obj = None
            self.temp_dir = None

    def __enter__(self) -> "E2EContext":
        return self.start()

    def __exit__(self, *_: Any) -> None:
        self.stop()

    def require_safe_mutations(self, test_case: unittest.TestCase) -> None:
        if self.mode == "live" and not self.allow_safe_mutations:
            test_case.skipTest("Live mutations gated by AITOWN_E2E_ALLOW_SAFE_MUTATIONS=1")

    def has_wave3_artifact(self, artifact_name: str) -> bool:
        """Check whether a Wave 3 codebase artifact has landed and satisfies basic contract."""
        if artifact_name == "cohort_onboard":
            return (self.repo_root / "scripts" / "cohort_onboard.py").exists()
        if artifact_name == "computer_orchestrator_interval":
            text = (self.repo_root / "scripts" / "computer_orchestrator.py").read_text(encoding="utf-8")
            return "--interval-sec" in text
        if artifact_name == "computer_orchestrator_identity_md":
            text = (self.repo_root / "scripts" / "computer_orchestrator.py").read_text(encoding="utf-8")
            return "IDENTITY.md" in text
        if artifact_name == "computer_orchestrator_proxy_map":
            text = (self.repo_root / "scripts" / "computer_orchestrator.py").read_text(encoding="utf-8")
            return "PROXY_MAP" in text or "proxy_map" in text
        if artifact_name == "stalwart_send_tls":
            text = (self.repo_root / "scripts" / "stalwart_send.py").read_text(encoding="utf-8")
            return "CERT_NONE" not in text
        if artifact_name == "worker_sender_authenticated":
            text = (self.repo_root / "workers" / "email-inbound" / "src" / "index.ts").read_text(encoding="utf-8")
            return bool(re.search(r"senderAuthenticated\s*[:,]", text.split("AITOWN_INBOUND_URL")[0] if "AITOWN_INBOUND_URL" in text else text)) and "senderAuthenticated" in text[text.find("fetch("):] if "fetch(" in text else False
        if artifact_name == "overview_wave3":
            text = (self.repo_root / "convex" / "geo" / "admin.ts").read_text(encoding="utf-8")
            return "llmTelemetry" in text and "groundedPresence" in text
        if artifact_name == "admin_http_wave3":
            text = (self.repo_root / "convex" / "geo" / "adminHttp.ts").read_text(encoding="utf-8")
            return "/admin-api/llm/telemetry" in text and "/admin-api/feeds" in text
        return False

    def enforce_strict_repo(self) -> list[str]:
        """Return list of missing/non-compliant Wave 3 repo artifacts; raises if strict_repo=True."""
        checks = [
            "cohort_onboard",
            "computer_orchestrator_interval",
            "computer_orchestrator_identity_md",
            "computer_orchestrator_proxy_map",
            "stalwart_send_tls",
            "overview_wave3",
            "admin_http_wave3",
        ]
        missing = [c for c in checks if not self.has_wave3_artifact(c)]
        if self.strict_repo and missing:
            raise AssertionError(f"AITOWN_E2E_STRICT_REPO=1 failed; missing Wave 3 artifacts: {missing}")
        return missing

    def request(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        raw_body: bytes | None = None,
        headers: Mapping[str, str] | None = None,
        auth_mode: str = "bearer",
        token: str | None = None,
        query_token: str | None = None,
        base_url: str | None = None,
        timeout: float = 15.0,
    ) -> HttpResult:
        target_base = (base_url or self.base_url).rstrip("/")
        full_url = f"{target_base}{path}"
        if query_token is not None:
            sep = "&" if "?" in full_url else "?"
            full_url = f"{full_url}{sep}token={urllib.parse.quote(query_token)}"

        req_headers: dict[str, str] = {"Accept": "application/json"}
        tok = self.admin_token if token is None else token
        if auth_mode == "bearer" and tok:
            req_headers["Authorization"] = f"Bearer {tok}"
        elif auth_mode == "x-admin-token" and tok:
            req_headers["X-Admin-Token"] = tok
        elif auth_mode == "none":
            pass
        if headers:
            req_headers.update(headers)

        data: bytes | None = raw_body
        if json_body is not None:
            data = json.dumps(json_body).encode("utf-8")
            req_headers.setdefault("Content-Type", "application/json")

        req = urllib.request.Request(full_url, data=data, method=method.upper(), headers=req_headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                resp_headers = dict(resp.headers.items())
                status = int(resp.status)
        except urllib.error.HTTPError as exc:
            try:
                raw = exc.read()
                resp_headers = dict(exc.headers.items()) if exc.headers else {}
                status = int(exc.code)
            finally:
                try:
                    exc.close()
                except Exception:
                    pass

        text = raw.decode("utf-8", errors="replace")
        try:
            parsed = json.loads(text) if text.strip() else None
        except ValueError:
            parsed = None
        return HttpResult(status=status, headers=resp_headers, body_bytes=raw, text=text, json_data=parsed)

    def get(self, path: str, **kwargs: Any) -> HttpResult:
        return self.request("GET", path, **kwargs)

    def post(self, path: str, json_body: Any = None, **kwargs: Any) -> HttpResult:
        return self.request("POST", path, json_body=json_body, **kwargs)

    def delete(self, path: str, **kwargs: Any) -> HttpResult:
        return self.request("DELETE", path, **kwargs)

    def assert_admin_headers(self, res: HttpResult) -> None:
        cc = res.header("Cache-Control").lower()
        xcto = res.header("X-Content-Type-Options").lower()
        if "no-store" not in cc:
            raise AssertionError(f"Expected Cache-Control: no-store, got {cc!r}")
        if xcto != "nosniff":
            raise AssertionError(f"Expected X-Content-Type-Options: nosniff, got {xcto!r}")

    def assert_auth_contract(self, method: str, path: str, json_body: Any = None) -> None:
        """Verify header-only auth, 401 on missing/bad token, 400 on query token, and security headers."""
        r_missing = self.request(method, path, json_body=json_body, auth_mode="none")
        if r_missing.status != 401:
            raise AssertionError(f"{method} {path} without auth returned {r_missing.status}, expected 401")
        self.assert_admin_headers(r_missing)

        r_wrong = self.request(method, path, json_body=json_body, token="wrong-token-xyz")
        if r_wrong.status != 401:
            raise AssertionError(f"{method} {path} with wrong token returned {r_wrong.status}, expected 401")
        self.assert_admin_headers(r_wrong)

        r_qs = self.request(method, path, json_body=json_body, query_token="leaked-in-url")
        if r_qs.status != 400:
            raise AssertionError(f"{method} {path} with ?token= returned {r_qs.status}, expected 400")
        self.assert_admin_headers(r_qs)


Wave3Harness = E2EContext

__all__ = [
    "AitownServeProxyProcess",
    "CliResult",
    "E2EContext",
    "EphemeralTlsBundle",
    "HttpResult",
    "MockConvexServer",
    "MockFeedsServer",
    "MockLlmServer",
    "MockStartTlsSmtpServer",
    "TestSafetyError",
    "WAVE2_OVERVIEW_KEYS",
    "WAVE3_OVERVIEW_KEYS",
    "Wave3Harness",
    "assert_internal_aitown_email",
    "assert_no_secrets_leaked",
    "derive_voice_profile",
    "find_free_port",
    "generate_ephemeral_tls_bundle",
    "load_admin_token",
    "make_fake_docker_shim",
    "make_fake_stalwart_send_shim",
    "make_secret_file",
    "openssl_available",
    "redact_secrets",
    "run_python_script",
    "scrub_pii",
    "strip_html_xss",
    "validate_base_url",
]
