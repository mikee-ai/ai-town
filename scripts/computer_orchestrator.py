#!/usr/bin/env python3
"""Per-Character Agent Zero Computer Orchestrator (US-006).

Runs on `mikee-eq` as the worker for the `characterComputerJobs` queue. For each
character it:

  1. Provisions the persistent workspace under `/home/mikee/aitown-computers/chXXXX`
     (`work_dir`, `memory`, `browser-profile`, `knowledge`), each `0700` so browser
     cookies, Agent Zero memory, and knowledge files stay isolated per character.
  2. Assembles a hardened, ephemeral `docker run` command: `--rm`, `--memory=512m`,
     `--cpus=0.5`, `--pids-limit`, `--security-opt=no-new-privileges`, `--cap-drop=ALL`,
     bind mounts onto `/a0/...`, and per-character proxy/LLM secrets injected through a
     `0600` temporary `--env-file` deleted in a `finally` block — never through argv.
  3. Task mode (`mode="task"`) runs a headless Python runner inside the image: one
     OpenAI-compatible turn against `AITOWN_LLM_BASE_URL` (dry-run summary when unset),
     JSON on stdout, clean exit code, no interactive TUI.
  3. Runs the container under the job timeout and reports `exitCode`/`output`/`error`
     back to Convex (`/admin-api/computer/complete`).

Modes:
  python3 scripts/computer_orchestrator.py --ch 110 --prompt "..." [--dry-run]
  python3 scripts/computer_orchestrator.py --once [--dry-run]

Security invariants:
  - The admin token never comes from argv: set `AITOWN_ADMIN_TOKEN` (or `ADMIN_TOKEN`)
    or keep `~/.aitown-admin-token` at `0600`. Token files must be `0600`.
  - Non-loopback plain `http://` base URLs are refused; use `https://`.
  - Proxy credentials and bearer/token values are redacted from every printed
    command, log line, and error string.
  - Proxy/LLM secrets reach the container only through a `0600` temp `--env-file`
    that is deleted in a `finally` block; argv never carries a secret value.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Mapping, Sequence

CHARACTER_COUNT = 1620
DEFAULT_BASE_DIR = "/home/mikee/aitown-computers"
DEFAULT_BASE_URL = "https://aitown.tv"
DEFAULT_IMAGE = "agent0ai/agent-zero:latest"
DEFAULT_LLM_MODEL = "RadixArk/Qwen3.8-Flash-Next-NVFP4"
DEFAULT_SPARK_PRIORITY = "batch"
DEFAULT_MEMORY_MB = 512
MAX_MEMORY_MB = 512
MIN_MEMORY_MB = 128
DEFAULT_CPUS = 0.5
MAX_CPUS = 0.5
DEFAULT_TIMEOUT_SEC = 300
MAX_TIMEOUT_SEC = 1800
DEFAULT_INTERVAL_SEC = 15
MIN_CONCURRENT_COMPUTERS = 2
MAX_CONCURRENT_COMPUTERS = 4
DEFAULT_MAX_CONCURRENT = 2
MIN_MEM_AVAILABLE_BYTES = 4 * 1024 * 1024 * 1024
DEFAULT_MEMINFO_PATH = "/proc/meminfo"
MAX_PROMPT_CHARS = 4000
MAX_OUTPUT_CHARS = 8000
MAX_ERROR_CHARS = 2000
CONTAINER_ROOT = "/a0"
MODES = ("task", "shell", "browser")
WORKSPACE_SUBDIRS = {
    "work_dir": "work_dir",
    "memory": "memory",
    "browser_profile": "browser-profile",
    "knowledge": "knowledge",
}
PROXY_KEYS = (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
)
LLM_KEYS = (
    "AITOWN_LLM_BASE_URL",
    "AITOWN_LLM_API_KEY",
    "AITOWN_LLM_MODEL",
    "AITOWN_LLM_SPARK_PRIORITY",
    "AITOWN_LLM_FALLBACK_BASE_URL",
    "AITOWN_LLM_FALLBACK_API_KEY",
    "AITOWN_LLM_FALLBACK_MODEL",
    "AITOWN_REQUIRE_LLM",
    "AITOWN_LLM_TIMEOUT_SEC",
)
ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
ENV_FILE_PREFIX = "aitown-env-"
TOKEN_ENV_KEYS = ("AITOWN_ADMIN_TOKEN", "ADMIN_TOKEN")
LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")
VALID_PROXY_SCHEMES = ("http", "https", "socks4", "socks4a", "socks5", "socks5h")
ALLOWED_RESIDENTIAL_IP_CLASSES = frozenset({"residential_home", "mobile_carrier"})
CAROLINAS_HUB_AREAS: dict[str, dict[str, Any]] = {
    "asheville": {"city": "Asheville", "state": "NC", "lat": 35.5951, "lng": -82.5515},
    "ballantyne": {"city": "Charlotte", "state": "NC", "lat": 35.0527, "lng": -80.8481},
    "beaufort": {"city": "Beaufort", "state": "SC", "lat": 32.4316, "lng": -80.6698},
    "bluffton": {"city": "Bluffton", "state": "SC", "lat": 32.2371, "lng": -80.8604},
    "charleston": {"city": "Charleston", "state": "SC", "lat": 32.7765, "lng": -79.9311},
    "dilworth": {"city": "Charlotte", "state": "NC", "lat": 35.2032, "lng": -80.8517},
    "columbia": {"city": "Columbia", "state": "SC", "lat": 34.0007, "lng": -81.0348},
    "fort-mill": {"city": "Fort Mill", "state": "SC", "lat": 35.0074, "lng": -80.9451},
    "greenville": {"city": "Greenville", "state": "SC", "lat": 34.8526, "lng": -82.3940},
    "lake-norman": {"city": "Cornelius", "state": "NC", "lat": 35.4868, "lng": -80.8601},
    "monroe": {"city": "Monroe", "state": "NC", "lat": 34.9854, "lng": -80.5495},
    "mount-pleasant": {"city": "Mount Pleasant", "state": "SC", "lat": 32.8323, "lng": -79.8284},
    "spartanburg": {"city": "Spartanburg", "state": "SC", "lat": 34.9496, "lng": -81.9320},
    "summerville": {"city": "Summerville", "state": "SC", "lat": 33.0185, "lng": -80.1756},
    "weddington": {"city": "Weddington", "state": "NC", "lat": 35.0190, "lng": -80.7420},
}
FORBIDDEN_IDENTITY_SECRET_KEYS = frozenset({
    "password",
    "apppassword",
    "totpsecret",
    "oauthrefreshtoken",
    "iccid",
    "lpauri",
    "imei",
    "confirmationcode",
    "matchingid",
    "proxypassword",
    "secrets",
})
MAX_IDENTITY_MD_CHARS = 4000
MAX_WRITEBACKS = 20
MAX_WRITEBACK_TEXT_CHARS = 500
VALID_WRITEBACK_KINDS = ("observation", "reflection", "event")
TIMEOUT_EXIT_CODE = 124
_UNSET = object()


class OrchestratorError(Exception):
    """Base error for orchestrator failures."""


class UnconfiguredAdminTokenError(OrchestratorError):
    """Raised when no usable admin token is available."""


class InvalidJobError(OrchestratorError):
    """Raised when a job request cannot be turned into a safe command."""


# ---------------------------------------------------------------- redaction


def redact_secrets(text: str, secrets: Sequence[str] = ()) -> str:
    """Strip URL credentials, known secrets (longest-first), bearer tokens, and admin headers."""
    if not text:
        return ""
    redacted = str(text)
    redacted = re.sub(
        r"([A-Za-z][A-Za-z0-9+.\-]*://)[^/\s:@]+(:[^/\s@]*)?@",
        r"\1***:***@",
        redacted,
    )
    for secret in sorted(
        (str(s) for s in secrets if s and len(str(s)) >= 4),
        key=len,
        reverse=True,
    ):
        redacted = redacted.replace(secret, "***")
    redacted = re.sub(r"(?i)\b(bearer\s+)[A-Za-z0-9._+/=\-]+", r"\1***", redacted)
    redacted = re.sub(
        r"(?i)(x-admin-token[\"']?\s*[:=]\s*[\"']?)[A-Za-z0-9._+/=\-]+",
        r"\1***",
        redacted,
    )
    return redacted


def _extract_proxy_credentials(proxy_url: str) -> list[str]:
    """Extract only parsed username/password from a proxy URL (never the full URL)."""
    creds: list[str] = []
    try:
        parsed = urllib.parse.urlsplit(str(proxy_url or ""))
    except ValueError:
        return creds
    if parsed.password:
        creds.append(parsed.password)
        unquoted = urllib.parse.unquote(parsed.password)
        if unquoted != parsed.password:
            creds.append(unquoted)
    if parsed.username and len(parsed.username) >= 4:
        creds.append(parsed.username)
    return creds


# ---------------------------------------------------------------- workspace


def validate_channel_number(channel_number: int) -> int:
    """Accept only integer channels 1..1620 (mirrors `characterWorkspacePaths`)."""
    if isinstance(channel_number, bool) or not isinstance(channel_number, int):
        raise InvalidJobError(f"channel number must be an integer (received {channel_number!r})")
    if channel_number < 1 or channel_number > CHARACTER_COUNT:
        raise InvalidJobError(
            f"channel number must be in 1..{CHARACTER_COUNT} (received {channel_number})"
        )
    return channel_number


def workspace_paths(
    channel_number: int, base_dir: str | Path = DEFAULT_BASE_DIR
) -> dict[str, Any]:
    """Deterministic `chXXXX` workspace layout for a character."""
    ch_num = validate_channel_number(channel_number)
    slug = f"ch{ch_num:04d}"
    root = Path(base_dir).expanduser() / slug
    return {
        "channel_number": ch_num,
        "slug": slug,
        "base_dir": root,
        "work_dir": root / WORKSPACE_SUBDIRS["work_dir"],
        "memory": root / WORKSPACE_SUBDIRS["memory"],
        "browser_profile": root / WORKSPACE_SUBDIRS["browser_profile"],
        "knowledge": root / WORKSPACE_SUBDIRS["knowledge"],
    }


def provision_workspace(
    paths: Mapping[str, Any], *, dry_run: bool = False
) -> dict[str, Path]:
    """Create the four persistent subdirectories `0700` (no-op when dry-run)."""
    root = Path(paths["base_dir"])
    created: dict[str, Path] = {}
    for key in WORKSPACE_SUBDIRS:
        created[key] = Path(paths[key])
    if dry_run:
        return created
    for directory in [root, *created.values()]:
        directory.mkdir(parents=True, exist_ok=True)
        os.chmod(directory, 0o700)
    return created


def _scrub_identity_value(value: Any) -> Any:
    """Recursively drop any forbidden vault/secret keys from an identitySeed subtree."""
    if isinstance(value, Mapping):
        cleaned: dict[str, Any] = {}
        for k, v in value.items():
            if str(k).strip().lower() in FORBIDDEN_IDENTITY_SECRET_KEYS:
                continue
            cleaned[str(k)] = _scrub_identity_value(v)
        return cleaned
    if isinstance(value, list):
        return [_scrub_identity_value(item) for item in value]
    return value


def _strip_markdown_secrets_section(markdown: str) -> str:
    """Remove any `## Secrets` or `### Secrets` section from personaMarkdown."""
    text = str(markdown or "")
    if not text:
        return ""
    cleaned = re.sub(r"(?ims)^##\s+Secrets\b.*?(?=^##\s+|\Z)", "", text)
    cleaned = re.sub(r"(?ims)^###\s+Secrets\b.*?(?=^#{2,3}\s+|\Z)", "", cleaned)
    return cleaned.strip()


def render_identity_markdown(seed: Mapping[str, Any]) -> str:
    """Render a resident's sanitized `IDENTITY.md` boot seed (never includes secrets)."""
    safe_seed = _scrub_identity_value(seed) if isinstance(seed, Mapping) else {}
    ch_num = safe_seed.get("channelNumber")
    ch_id = str(safe_seed.get("chId") or (f"ch{int(ch_num):04d}" if ch_num is not None else "ch0000"))
    name = str(safe_seed.get("name") or ch_id).strip() or ch_id
    hub_slug = str(safe_seed.get("hubSlug") or "").strip()
    role = str(safe_seed.get("role") or "").strip()
    current_goal = str(safe_seed.get("currentGoal") or "").strip()

    lines: list[str] = [f"# {name} ({ch_id})"]
    meta_lines: list[str] = []
    if hub_slug:
        meta_lines.append(f"- Hub: {hub_slug}")
    if role:
        meta_lines.append(f"- Role: {role}")
    if ch_num is not None:
        meta_lines.append(f"- Channel: {ch_num}")
    if meta_lines:
        lines.append("")
        lines.extend(meta_lines)

    if current_goal:
        lines.extend(["", "## Current Goal", current_goal])

    voice = safe_seed.get("voiceProfile")
    if isinstance(voice, Mapping) and voice:
        lines.extend(["", "## Voice Profile"])
        for vk in sorted(voice):
            vv = voice[vk]
            if vv is None or vv == "" or vv == []:
                continue
            if isinstance(vv, list):
                lines.append(f"- {vk}: {', '.join(str(x) for x in vv)}")
            else:
                lines.append(f"- {vk}: {vv}")

    persona_md = _strip_markdown_secrets_section(str(safe_seed.get("personaMarkdown") or ""))
    if persona_md:
        lines.extend(["", "## Persona", persona_md])

    cf = safe_seed.get("characterfile")
    if isinstance(cf, Mapping) and cf:
        cf_lines: list[str] = []
        for field in ("bio", "lore", "knowledge"):
            val = cf.get(field)
            if isinstance(val, list) and val:
                cf_lines.append(f"### {field.title()}")
                for item in val:
                    text = str(item or "").strip()
                    if text:
                        cf_lines.append(f"- {text}")
            elif isinstance(val, str) and val.strip():
                cf_lines.append(f"### {field.title()}")
                cf_lines.append(val.strip())
        style = cf.get("style")
        if isinstance(style, Mapping) and style:
            style_entries: list[str] = []
            for sk, sv in style.items():
                if isinstance(sv, list) and sv:
                    style_entries.append(f"- {sk}: {'; '.join(str(x) for x in sv if str(x or '').strip())}")
                elif isinstance(sv, str) and sv.strip():
                    style_entries.append(f"- {sk}: {sv.strip()}")
            if style_entries:
                cf_lines.append("### Style")
                cf_lines.extend(style_entries)
        if cf_lines:
            lines.extend(["", "## Characterfile", *cf_lines])

    memories = safe_seed.get("recentMemories")
    if isinstance(memories, list) and memories:
        mem_lines: list[str] = []
        for mem in memories[:10]:
            if not isinstance(mem, Mapping):
                continue
            text = str(mem.get("text") or "").strip()
            if not text:
                continue
            kind = str(mem.get("kind") or "observation").strip()
            imp = mem.get("importance")
            place = str(mem.get("placeName") or "").strip()
            prefix = f"[{kind}"
            if imp is not None:
                prefix += f" imp={imp}"
            if place:
                prefix += f" @ {place}"
            prefix += "]"
            mem_lines.append(f"- {prefix} {text}")
        if mem_lines:
            lines.extend(["", "## Recent Memories", *mem_lines])

    relationships = safe_seed.get("relationships")
    if isinstance(relationships, list) and relationships:
        def _fmt_channel(val: Any) -> str:
            if val is None or isinstance(val, bool):
                return ""
            if isinstance(val, int):
                return f"ch{val:04d}"
            text = str(val).strip()
            if text.isdigit():
                return f"ch{int(text):04d}"
            return text

        rel_lines: list[str] = []
        for rel in relationships[:10]:
            if not isinstance(rel, Mapping):
                continue
            target = (
                str(rel.get("otherName") or "").strip()
                or str(rel.get("targetName") or "").strip()
                or str(rel.get("name") or "").strip()
                or str(rel.get("bName") or "").strip()
                or _fmt_channel(rel.get("targetChannel"))
                or _fmt_channel(rel.get("otherChannel"))
                or (f"idx:{rel['otherIdx']}" if rel.get("otherIdx") is not None else "")
                or "neighbor"
            )
            label = str(rel.get("label") or "").strip()
            affinity = rel.get("affinity")
            familiarity = rel.get("familiarity")
            summary = str(rel.get("summary") or "").strip()
            parts = [str(target)]
            if label:
                parts.append(f"({label})")
            stats: list[str] = []
            if affinity is not None:
                stats.append(f"affinity={affinity}")
            if familiarity is not None:
                stats.append(f"familiarity={familiarity}")
            if stats:
                parts.append(" ".join(stats))
            line = f"- {' '.join(parts)}"
            if summary:
                line += f": {summary}"
            rel_lines.append(line)
        if rel_lines:
            lines.extend(["", "## Relationships", *rel_lines])

    return "\n".join(lines).strip() + "\n"


def write_identity_file(knowledge_dir: str | Path, seed: Mapping[str, Any]) -> Path:
    """Write sanitized `IDENTITY.md` (`0600`) inside the character's knowledge directory."""
    target_dir = Path(knowledge_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(target_dir, 0o700)
    id_path = target_dir / "IDENTITY.md"
    content = render_identity_markdown(seed)
    id_path.write_text(content, encoding="utf-8")
    os.chmod(id_path, 0o600)
    return id_path


# ---------------------------------------------------------------- docker


def clamp_memory_mb(memory_mb: int | float | None) -> int:
    """Clamp the per-container memory budget into 128..512 MiB."""
    try:
        value = int(memory_mb if memory_mb is not None else DEFAULT_MEMORY_MB)
    except (TypeError, ValueError):
        value = DEFAULT_MEMORY_MB
    return max(MIN_MEMORY_MB, min(value, MAX_MEMORY_MB))


def clamp_cpus(cpus: float | None) -> float:
    """Clamp the per-container CPU budget to at most 0.5 cores."""
    try:
        value = float(cpus if cpus is not None else DEFAULT_CPUS)
    except (TypeError, ValueError):
        value = DEFAULT_CPUS
    return max(0.1, min(value, MAX_CPUS))


def validate_prompt(prompt: str) -> str:
    trimmed = (prompt or "").strip()
    if not trimmed:
        raise InvalidJobError("prompt is required")
    if len(trimmed) > MAX_PROMPT_CHARS:
        raise InvalidJobError(f"prompt exceeds {MAX_PROMPT_CHARS} characters")
    return trimmed


def is_truthy(value: Any) -> bool:
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def _strip_ipv6_brackets(host: str) -> str:
    item = str(host or "").strip()
    if item.startswith("[") and item.endswith("]"):
        return item[1:-1].strip()
    return item


def extract_url_hostname(url: str | None) -> str:
    """Extract lowercase hostname (bracket-stripped for IPv6) from an HTTP(S) URL or host:port string."""
    raw = str(url or "").strip()
    if not raw:
        return ""
    parsed = urllib.parse.urlsplit(raw if "://" in raw else f"//{raw}")
    host = _strip_ipv6_brackets((parsed.hostname or "").strip().lower())
    return host


def build_no_proxy_value(
    env: Mapping[str, str], urls: Sequence[str] = ()
) -> str:
    """Merge pre-existing NO_PROXY/no_proxy entries, LLM hosts, and loopback without duplicates."""
    ordered: list[str] = []
    seen: set[str] = set()

    def add_host(raw: str) -> None:
        item = _strip_ipv6_brackets(raw)
        if not item:
            return
        key = item.lower()
        if key not in seen:
            seen.add(key)
            ordered.append(item)

    for key in ("NO_PROXY", "no_proxy"):
        raw = str(env.get(key, "") or "")
        for part in raw.split(","):
            add_host(part)

    for url in urls:
        host = extract_url_hostname(url)
        if host:
            add_host(host)

    for loopback in LOOPBACK_HOSTS:
        add_host(loopback)

    return ",".join(ordered)


def compute_llm_timeout_sec(
    timeout_sec: int | None, *, has_fallback: bool = False
) -> int:
    """Compute per-request LLM timeout so urllib finishes before Docker kills the container."""
    container_timeout = max(
        10, min(int(timeout_sec or DEFAULT_TIMEOUT_SEC), MAX_TIMEOUT_SEC)
    )
    if has_fallback:
        return max(5, (container_timeout - 20) // 2)
    return max(5, container_timeout - 15)


def _expand_proxy_template(raw_url: str, *, ch_num: int, hub_slug: str | None) -> str:
    """Substitute per-character sticky-session placeholders in a hub residential proxy template."""
    slug = f"ch{ch_num:04d}"
    clean_hub = (hub_slug or "").strip().lower()
    area = CAROLINAS_HUB_AREAS.get(clean_hub) or {}
    city_slug = re.sub(r"[^a-z0-9]+", "-", str(area.get("city") or "").lower()).strip("-")
    state_lower = str(area.get("state") or "").lower()
    replacements = {
        "{slug}": slug,
        "{channel}": str(ch_num),
        "{session}": f"aitown_{slug}",
        "{hub}": clean_hub,
        "{city}": city_slug,
        "{state}": state_lower,
    }
    url = str(raw_url or "").strip()
    for token, value in replacements.items():
        if token in url:
            url = url.replace(token, value)
    return url


def resolve_character_proxy(
    channel_number: int,
    environ: Mapping[str, str] | None = None,
    *,
    egress_hint: Mapping[str, Any] | None = None,
    hub_slug: str | None = None,
    require_area_match: bool = False,
) -> str | None:
    """Resolve area-matched residential proxy URL from `0600` `AITOWN_PROXY_MAP_FILE`."""
    ch_num = validate_channel_number(int(channel_number))
    env = os.environ if environ is None else environ
    raw_path = str(env.get("AITOWN_PROXY_MAP_FILE") or "").strip()
    if not raw_path:
        return None
    path = Path(raw_path).expanduser()
    if not path.exists():
        raise OrchestratorError(f"proxy map file not found: {path}")
    mode = path.stat().st_mode & 0o777
    if mode & 0o177:
        raise OrchestratorError(
            f"proxy map file {path} must be 0600 (found {oct(mode)})"
        )
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise OrchestratorError(f"failed to parse proxy map file {path}: {type(exc).__name__}")
    if not isinstance(data, Mapping):
        raise OrchestratorError(f"proxy map file {path} must contain a JSON object")

    effective_hub = (
        str(hub_slug or "").strip().lower()
        or (str(egress_hint.get("hubSlug") or "").strip().lower() if isinstance(egress_hint, Mapping) else "")
    )
    area = CAROLINAS_HUB_AREAS.get(effective_hub)

    lookup_keys: list[str] = [str(ch_num), f"ch{ch_num:04d}"]
    if isinstance(egress_hint, Mapping):
        proxy_ref = str(egress_hint.get("proxyRef") or "").strip()
        if proxy_ref:
            lookup_keys.append(proxy_ref)
    if effective_hub:
        lookup_keys.append(f"hub:{effective_hub}")
    if area:
        city_slug = re.sub(r"[^a-z0-9]+", "-", str(area["city"]).lower()).strip("-")
        lookup_keys.append(f"city:{city_slug}-{str(area['state']).lower()}")
    if not require_area_match:
        lookup_keys.append("default")

    entry: Any = None
    matched_key: str | None = None
    for key in lookup_keys:
        if key in data and data[key] is not None:
            entry = data[key]
            matched_key = key
            break
    if entry is None:
        return None

    if isinstance(entry, Mapping):
        ip_class = str(entry.get("ipClass") or "").strip().lower()
        if ip_class and ip_class not in ALLOWED_RESIDENTIAL_IP_CLASSES:
            raise OrchestratorError(
                f"proxy entry {matched_key} for ch{ch_num:04d} has non-residential ipClass '{ip_class}'"
            )
        if area:
            entry_state = str(entry.get("state") or "").strip().upper()
            if entry_state and entry_state != area["state"]:
                raise OrchestratorError(
                    f"proxy entry {matched_key} state '{entry_state}' does not match ch{ch_num:04d} hub '{effective_hub}' ({area['state']})"
                )
            entry_hub = str(entry.get("hubSlug") or "").strip().lower()
            if entry_hub and entry_hub != effective_hub:
                raise OrchestratorError(
                    f"proxy entry {matched_key} hubSlug '{entry_hub}' does not match ch{ch_num:04d} hub '{effective_hub}'"
                )
        raw_url = (
            entry.get("url")
            or entry.get("proxyUrl")
            or entry.get("proxyEndpoint")
            or ""
        )
    else:
        raw_url = entry
    proxy_url = _expand_proxy_template(str(raw_url or ""), ch_num=ch_num, hub_slug=effective_hub)
    if not proxy_url:
        return None
    if "\n" in proxy_url or "\r" in proxy_url:
        raise InvalidJobError(f"proxy URL for ch{ch_num:04d} must not contain newlines")
    parsed = urllib.parse.urlsplit(proxy_url)
    if parsed.scheme.lower() not in VALID_PROXY_SCHEMES or not (parsed.hostname or "").strip():
        raise OrchestratorError(f"invalid proxy URL for ch{ch_num:04d}")
    return proxy_url


def collect_container_env(
    environ: Mapping[str, str] | None = None,
    *,
    character_email: str | None = None,
    egress_hint: Mapping[str, Any] | None = None,
    timeout_sec: int | None = None,
    require_llm: bool = False,
    channel_number: int | None = None,
    hub_slug: str | None = None,
    require_area_proxy: bool = False,
) -> dict[str, str]:
    """The per-character proxy/LLM variables that go into the container env file.

    These values must reach the container through `--env-file`, never through the
    `docker run` argv (which is visible to every local process via `ps`).
    """
    env = os.environ if environ is None else environ
    collected: dict[str, str] = {}
    for key in (*PROXY_KEYS, *LLM_KEYS):
        value = str(env.get(key, "") or "").strip()
        if value:
            collected[key] = value

    if channel_number is not None:
        resolved_proxy = resolve_character_proxy(
            channel_number,
            env,
            egress_hint=egress_hint,
            hub_slug=hub_slug,
            require_area_match=require_area_proxy,
        )
        if resolved_proxy:
            for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
                collected[key] = resolved_proxy
            if urllib.parse.urlsplit(resolved_proxy).scheme.lower().startswith("socks"):
                collected["ALL_PROXY"] = resolved_proxy
                collected["all_proxy"] = resolved_proxy

    llm_urls = [
        collected.get("AITOWN_LLM_BASE_URL", ""),
        collected.get("AITOWN_LLM_FALLBACK_BASE_URL", ""),
    ]
    has_proxy_or_llm_url = any(llm_urls) or any(
        key in collected for key in PROXY_KEYS
    )
    if has_proxy_or_llm_url:
        no_proxy_val = build_no_proxy_value(env, llm_urls)
        collected["NO_PROXY"] = no_proxy_val
        collected["no_proxy"] = no_proxy_val

    if collected.get("AITOWN_LLM_BASE_URL") and "AITOWN_LLM_TIMEOUT_SEC" not in collected:
        if timeout_sec is not None:
            collected["AITOWN_LLM_TIMEOUT_SEC"] = str(
                compute_llm_timeout_sec(
                    timeout_sec,
                    has_fallback=bool(collected.get("AITOWN_LLM_FALLBACK_BASE_URL")),
                )
            )

    if require_llm or is_truthy(collected.get("AITOWN_REQUIRE_LLM")):
        collected["AITOWN_REQUIRE_LLM"] = "1"

    email = str(character_email or "").strip()
    if email:
        collected["AITOWN_CHARACTER_EMAIL"] = email
    if egress_hint:
        collected["AITOWN_EGRESS_HINT"] = json.dumps(dict(egress_hint), sort_keys=True)
    return collected


def build_env_file_text(env: Mapping[str, str] | None) -> str:
    """Render `docker --env-file` lines, rejecting anything that could inject a key."""
    lines: list[str] = []
    for key in sorted(env or {}):
        name = str(key).strip()
        if not ENV_KEY_RE.match(name):
            raise InvalidJobError(f"invalid env key: {key!r}")
        value = str(env[key])  # type: ignore[index]
        if "\n" in value or "\r" in value:
            raise InvalidJobError(f"env value for {name} must not contain newlines")
        lines.append(f"{name}={value}")
    return "\n".join(lines) + ("\n" if lines else "")


def write_env_file(env: Mapping[str, str] | None, directory: str | Path | None = None) -> Path:
    """Write a `0600` temp env file; the caller must delete it (see `remove_env_file`)."""
    fd, raw_path = tempfile.mkstemp(
        prefix=ENV_FILE_PREFIX,
        suffix=".env",
        dir=None if directory is None else str(directory),
    )
    path = Path(raw_path)
    try:
        os.chmod(path, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            fd = -1
            handle.write(build_env_file_text(env))
    except BaseException:
        if fd != -1:
            try:
                os.close(fd)
            except OSError:
                pass
        path.unlink(missing_ok=True)
        raise
    return path


def remove_env_file(path: str | Path | None) -> None:
    """Best-effort unlink of a temp env file (safe to call twice)."""
    if not path:
        return
    try:
        Path(path).unlink(missing_ok=True)
    except OSError:
        pass


TASK_RUNNER_SCRIPT = r'''
import http.client
import ipaddress
import json
import os
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

prompt = os.environ.get("A0_PROMPT", "")
base = (os.environ.get("AITOWN_LLM_BASE_URL") or "").strip().rstrip("/")
model = (os.environ.get("AITOWN_LLM_MODEL") or "RadixArk/Qwen3.8-Flash-Next-NVFP4").strip()
key = (os.environ.get("AITOWN_LLM_API_KEY") or "").strip()
spark_priority = (os.environ.get("AITOWN_LLM_SPARK_PRIORITY") or "batch").strip() or "batch"
fallback_base = (os.environ.get("AITOWN_LLM_FALLBACK_BASE_URL") or "").strip().rstrip("/")
fallback_model = (os.environ.get("AITOWN_LLM_FALLBACK_MODEL") or model).strip() or model
fallback_key = (os.environ.get("AITOWN_LLM_FALLBACK_API_KEY") or key).strip()
require_llm = (os.environ.get("AITOWN_REQUIRE_LLM") or "").strip().lower() in ("1", "true", "yes", "on")
try:
    llm_timeout = max(5, int(float(os.environ.get("AITOWN_LLM_TIMEOUT_SEC") or "120")))
except (TypeError, ValueError):
    llm_timeout = 120

identity = {
    "character": os.environ.get("AITOWN_CHARACTER_EMAIL", ""),
    "egressHint": os.environ.get("AITOWN_EGRESS_HINT", ""),
}

if not base:
    if require_llm:
        print(json.dumps({
            "mode": "task",
            "ok": False,
            "dryRun": False,
            "model": model,
            "latencyMs": 0,
            "fallbackUsed": False,
            "errorKind": "not_configured",
            "error": "AITOWN_LLM_BASE_URL is required",
            **identity,
        }, sort_keys=True))
        raise SystemExit(1)
    print(json.dumps({
        "mode": "task",
        "ok": True,
        "dryRun": True,
        "model": model,
        "latencyMs": 0,
        "fallbackUsed": False,
        "errorKind": None,
        "prompt": prompt,
        **identity,
    }, sort_keys=True))
    raise SystemExit(0)

def _strip_brackets(host):
    h = str(host or "").strip()
    if h.startswith("[") and h.endswith("]"):
        return h[1:-1].strip()
    return h

def _parse_no_proxy_entry(raw_entry):
    token = str(raw_entry or "").strip().lower()
    if not token:
        return None, None
    if token == "*":
        return "*", None
    if token.startswith("["):
        end_idx = token.find("]")
        if end_idx != -1:
            host_part = token[1:end_idx].strip()
            rest = token[end_idx + 1:].strip()
            if rest.startswith(":") and rest[1:].isdigit():
                return host_part, int(rest[1:])
            return host_part, None
    if token.count(":") == 1 and "/" not in token:
        host_part, port_part = token.split(":", 1)
        if port_part.isdigit():
            return host_part.strip(), int(port_part)
    return token, None

def should_bypass_proxy(target_url):
    parsed = urllib.parse.urlsplit(target_url)
    host = _strip_brackets((parsed.hostname or "").strip().lower())
    if not host:
        return False
    host_no_zone = host.split("%", 1)[0]
    if host_no_zone in ("localhost", "127.0.0.1", "::1") or host_no_zone.endswith(".localhost"):
        return True
    target_ip = None
    try:
        target_ip = ipaddress.ip_address(host_no_zone)
        if target_ip.is_loopback:
            return True
    except ValueError:
        target_ip = None

    target_port = parsed.port
    if target_port is None:
        if parsed.scheme == "http":
            target_port = 80
        elif parsed.scheme == "https":
            target_port = 443

    raw_no_proxy = ",".join(
        part for part in (os.environ.get("NO_PROXY", ""), os.environ.get("no_proxy", "")) if part
    )
    for raw_entry in raw_no_proxy.split(","):
        tok_host, tok_port = _parse_no_proxy_entry(raw_entry)
        if not tok_host:
            continue
        if tok_host == "*":
            return True
        if tok_port is not None and target_port is not None and tok_port != target_port:
            continue
        tok_no_zone = tok_host.split("%", 1)[0]
        if "/" in tok_no_zone and target_ip is not None:
            try:
                if target_ip in ipaddress.ip_network(tok_no_zone, strict=False):
                    return True
            except ValueError:
                pass
            continue
        if target_ip is not None:
            try:
                if target_ip == ipaddress.ip_address(tok_no_zone):
                    return True
            except ValueError:
                pass
        if host == tok_host or host_no_zone == tok_no_zone:
            return True
        if tok_host.startswith("."):
            bare = tok_host[1:]
            if host == bare or host.endswith(tok_host):
                return True
        elif host.endswith("." + tok_host):
            return True
    return False

def classify_error(exc):
    if isinstance(exc, urllib.error.HTTPError):
        code = int(getattr(exc, "code", 500) or 500)
        if 400 <= code < 500:
            return "http_4xx"
        return "http_5xx"
    msg = str(exc or "").lower()
    if isinstance(exc, (TimeoutError, socket.timeout)) or "timed out" in msg or "timeout" in msg:
        return "timeout"
    if "empty reply" in msg:
        return "empty_reply"
    if isinstance(exc, (urllib.error.URLError, http.client.HTTPException, OSError)):
        return "network"
    if isinstance(exc, (ValueError, TypeError, AttributeError, KeyError, IndexError)):
        return "invalid_response"
    return "unknown"

identity_context = ""
_identity_path = (os.environ.get("AITOWN_IDENTITY_PATH") or "/a0/knowledge/IDENTITY.md").strip()
if _identity_path:
    try:
        with open(_identity_path, "r", encoding="utf-8") as _id_file:
            identity_context = _id_file.read(4000).strip()
    except OSError:
        identity_context = ""

def call_one(target_base, target_model, target_key):
    system_content = "You are a resident's private computer assistant. Do the task and report back. Never publish, post, or send anything externally."
    if identity_context:
        system_content = system_content + "\n\n## Resident Identity\n" + identity_context
    body = json.dumps({
        "model": target_model,
        "messages": [
            {"role": "system", "content": system_content},
            {"role": "user", "content": prompt},
        ],
        "stream": False,
    }).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "X-Spark-Priority": spark_priority,
    }
    if target_key:
        headers["Authorization"] = "Bearer " + target_key
    target_url = target_base + "/chat/completions"
    request = urllib.request.Request(
        target_url,
        data=body,
        method="POST",
        headers=headers,
    )
    open_fn = (
        urllib.request.build_opener(urllib.request.ProxyHandler({})).open
        if should_bypass_proxy(target_url)
        else urllib.request.urlopen
    )
    with open_fn(request, timeout=llm_timeout) as response:
        payload = json.loads(response.read().decode("utf-8") or "{}")
    if not isinstance(payload, dict):
        raise ValueError("malformed_response: response JSON must be an object")
    choices = payload.get("choices")
    if not isinstance(choices, list) or not choices:
        raise ValueError("malformed_response: missing choices list")
    choice = choices[0]
    if not isinstance(choice, dict):
        raise ValueError("malformed_response: choice must be an object")
    msg_obj = choice.get("message")
    if not isinstance(msg_obj, dict):
        raise ValueError("malformed_response: message must be an object")
    content = msg_obj.get("content", "")
    if content is None:
        raise ValueError("LLM returned an empty reply")
    if not isinstance(content, str):
        raise ValueError("malformed_response: message content must be a string")
    if not content.strip():
        raise ValueError("LLM returned an empty reply")
    return content

started = time.monotonic()
RUNNER_ERRORS = (
    urllib.error.URLError,
    http.client.HTTPException,
    OSError,
    ValueError,
    TypeError,
    AttributeError,
    KeyError,
    IndexError,
)
try:
    content = call_one(base, model, key)
    elapsed_ms = max(0, int(round((time.monotonic() - started) * 1000)))
    print(json.dumps({
        "mode": "task",
        "ok": True,
        "dryRun": False,
        "model": model,
        "latencyMs": elapsed_ms,
        "fallbackUsed": False,
        "errorKind": None,
        "content": content,
        **identity,
    }, sort_keys=True))
except RUNNER_ERRORS as exc1:
    if fallback_base:
        try:
            content = call_one(fallback_base, fallback_model, fallback_key)
            elapsed_ms = max(0, int(round((time.monotonic() - started) * 1000)))
            print(json.dumps({
                "mode": "task",
                "ok": True,
                "dryRun": False,
                "model": fallback_model,
                "latencyMs": elapsed_ms,
                "fallbackUsed": True,
                "errorKind": None,
                "content": content,
                **identity,
            }, sort_keys=True))
            raise SystemExit(0)
        except RUNNER_ERRORS as exc2:
            elapsed_ms = max(0, int(round((time.monotonic() - started) * 1000)))
            print(json.dumps({
                "mode": "task",
                "ok": False,
                "dryRun": False,
                "model": fallback_model,
                "latencyMs": elapsed_ms,
                "fallbackUsed": True,
                "errorKind": classify_error(exc2),
                "error": str(exc2),
                **identity,
            }, sort_keys=True))
            raise SystemExit(1)
    elapsed_ms = max(0, int(round((time.monotonic() - started) * 1000)))
    print(json.dumps({
        "mode": "task",
        "ok": False,
        "dryRun": False,
        "model": model,
        "latencyMs": elapsed_ms,
        "fallbackUsed": False,
        "errorKind": classify_error(exc1),
        "error": str(exc1),
        **identity,
    }, sort_keys=True))
    raise SystemExit(1)
'''


def make_container_name(slug: str, job_id: str | None = None) -> str:
    """Return a unique, Docker-safe per-job container name."""
    suffix = uuid.uuid4().hex[:8]
    if job_id:
        clean_job = re.sub(r"[^A-Za-z0-9_.-]+", "-", str(job_id)).strip("-.")
        if clean_job:
            prefix = f"aitown-{slug}-{clean_job}"[:54].rstrip("-.")
            return f"{prefix}-{suffix}"
    return f"aitown-{slug}-{suffix}"


def _extract_container_name(command: Sequence[str]) -> str | None:
    parts = list(command)
    for idx, part in enumerate(parts[:-1]):
        if part == "--name":
            val = str(parts[idx + 1] or "").strip()
            return val or None
    return None


def cleanup_container(container_name: str | None, *, runner: Any = None) -> None:
    """Force-remove a container so timed-out or failed runs never linger."""
    name = str(container_name or "").strip()
    if not name:
        return
    run = runner or subprocess.run
    try:
        run(
            ["docker", "rm", "-f", name],
            capture_output=True,
            text=True,
            timeout=15,
        )
    except Exception:
        pass


def normalize_memory_writebacks(raw_items: Any) -> list[dict[str, Any]]:
    """Normalize up to 20 memoryWritebacks entries `{kind, text, importance, placeName?}`."""
    if not isinstance(raw_items, list):
        return []
    normalized: list[dict[str, Any]] = []
    for item in raw_items:
        if len(normalized) >= MAX_WRITEBACKS:
            break
        if not isinstance(item, Mapping):
            continue
        text = str(item.get("text") or "").strip()
        if not text:
            continue
        text = text[:MAX_WRITEBACK_TEXT_CHARS]
        kind = str(item.get("kind") or "observation").strip().lower()
        if kind not in VALID_WRITEBACK_KINDS:
            kind = "observation"
        raw_imp = item.get("importance")
        try:
            imp = int(round(float(raw_imp))) if raw_imp is not None else 5
        except (TypeError, ValueError):
            imp = 5
        imp = max(1, min(10, imp))
        entry: dict[str, Any] = {
            "kind": kind,
            "text": text,
            "importance": imp,
        }
        place_name = str(item.get("placeName") or "").strip()
        if place_name:
            entry["placeName"] = place_name[:120]
        normalized.append(entry)
    return normalized


def _parse_writebacks_from_text(text: str) -> list[Any]:
    raw = str(text or "").strip()
    if not raw:
        return []
    candidates: list[str] = []
    for block in re.findall(r"```(?:json)?\s*\n?(.*?)```", raw, flags=re.DOTALL | re.IGNORECASE):
        if block.strip():
            candidates.append(block.strip())
    candidates.append(raw)
    for cand in candidates:
        try:
            parsed = json.loads(cand)
        except ValueError:
            continue
        if isinstance(parsed, Mapping) and isinstance(parsed.get("memoryWritebacks"), list):
            return list(parsed["memoryWritebacks"])
    decoder = json.JSONDecoder()
    search_start = 0
    while True:
        idx = raw.find('"memoryWritebacks"', search_start)
        if idx == -1:
            break
        pos = idx
        while True:
            pos = raw.rfind("{", 0, pos)
            if pos == -1:
                break
            try:
                parsed, end = decoder.raw_decode(raw[pos:])
            except ValueError:
                continue
            if (
                pos + end > idx
                and isinstance(parsed, Mapping)
                and isinstance(parsed.get("memoryWritebacks"), list)
            ):
                return list(parsed["memoryWritebacks"])
        search_start = idx + len('"memoryWritebacks"')
    return []


def extract_memory_writebacks(
    result: Mapping[str, Any] | str | None,
    memory_dir: str | Path | None = None,
    *,
    consume: bool = False,
) -> list[dict[str, Any]]:
    """Extract & normalize up to 20 memoryWritebacks from task_meta/output and/or writebacks.json."""
    collected: list[Any] = []
    if isinstance(result, str):
        collected.extend(_parse_writebacks_from_text(result))
    elif isinstance(result, Mapping):
        meta = result.get("task_meta")
        content = ""
        if isinstance(meta, Mapping):
            content = str(meta.get("content") or "")
        if content:
            collected.extend(_parse_writebacks_from_text(content))
        else:
            output = str(result.get("output") or "")
            if output:
                collected.extend(_parse_writebacks_from_text(output))

    if memory_dir is not None:
        wb_file = Path(memory_dir) / "writebacks.json"
        if wb_file.is_file():
            try:
                parsed_file = json.loads(wb_file.read_text(encoding="utf-8"))
                if isinstance(parsed_file, Mapping) and isinstance(parsed_file.get("memoryWritebacks"), list):
                    collected.extend(parsed_file["memoryWritebacks"])
                elif isinstance(parsed_file, list):
                    collected.extend(parsed_file)
            except (OSError, ValueError):
                pass
            finally:
                if consume:
                    try:
                        wb_file.unlink(missing_ok=True)
                    except OSError:
                        pass

    return normalize_memory_writebacks(collected)


def parse_task_runner_output(output: str | None) -> dict[str, Any] | None:
    """Parse the JSON line emitted by `TASK_RUNNER_SCRIPT`."""
    raw = str(output or "").strip()
    if not raw:
        return None
    for candidate in (raw, *[line.strip() for line in reversed(raw.splitlines()) if line.strip()]):
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            continue
    return None


def read_mem_available_bytes(meminfo_path: str | Path = DEFAULT_MEMINFO_PATH) -> int | None:
    """Read Linux `/proc/meminfo` MemAvailable in bytes, or `None` when unavailable (e.g. macOS)."""
    try:
        text = Path(meminfo_path).read_text(encoding="utf-8")
    except OSError:
        return None
    match = re.search(r"^MemAvailable:\s+(\d+)\s+kB\b", text, re.MULTILINE | re.IGNORECASE)
    if not match:
        return None
    return int(match.group(1)) * 1024


def effective_concurrency(
    requested: int | None = None,
    *,
    mem_available_bytes: int | None | object = _UNSET,
    meminfo_path: str | Path = DEFAULT_MEMINFO_PATH,
) -> tuple[int, str | None]:
    """Clamp concurrency to 2..4 when MemAvailable > 4 GiB; defer (0) when <= 4 GiB."""
    avail = (
        read_mem_available_bytes(meminfo_path)
        if mem_available_bytes is _UNSET
        else mem_available_bytes
    )
    if avail is not None and int(avail) <= MIN_MEM_AVAILABLE_BYTES:
        avail_mib = int(avail) // (1024 * 1024)
        return (
            0,
            f"MemAvailable {avail_mib} MiB <= {MIN_MEM_AVAILABLE_BYTES // (1024 * 1024)} MiB; deferring job claim",
        )
    raw = DEFAULT_MAX_CONCURRENT if requested is None else int(requested)
    clamped = max(MIN_CONCURRENT_COMPUTERS, min(raw, MAX_CONCURRENT_COMPUTERS))
    return clamped, None


def build_docker_command(
    *,
    paths: Mapping[str, Any],
    prompt: str,
    mode: str = "task",
    image: str = DEFAULT_IMAGE,
    memory_mb: int | None = DEFAULT_MEMORY_MB,
    cpus: float | None = DEFAULT_CPUS,
    network_enabled: bool = True,
    add_host_gateway: bool = False,
    env_file: str | Path | None = None,
    job_id: str | None = None,
    container_name: str | None = None,
) -> list[str]:
    """Assemble the hardened ephemeral `docker run` command for one job."""
    if mode not in MODES:
        raise InvalidJobError(f"mode must be one of {', '.join(MODES)}")
    memory = clamp_memory_mb(memory_mb)
    cpu = clamp_cpus(cpus)
    name = container_name or make_container_name(paths["slug"], job_id)

    command: list[str] = [
        "docker",
        "run",
        "--rm",
        "--name",
        name,
        f"--user={os.getuid()}:{os.getgid()}",
        f"--memory={memory}m",
        f"--memory-swap={memory}m",
        f"--cpus={cpu:g}",
        "--pids-limit=256",
        "--security-opt=no-new-privileges",
        "--cap-drop=ALL",
    ]
    if not network_enabled:
        command.append("--network=none")
    elif add_host_gateway:
        command += ["--add-host", "host.docker.internal:host-gateway"]

    for key, container_dir in WORKSPACE_SUBDIRS.items():
        command += [
            "--mount",
            f"type=bind,source={Path(paths[key])},target={CONTAINER_ROOT}/{container_dir}",
        ]

    command += ["-w", f"{CONTAINER_ROOT}/{WORKSPACE_SUBDIRS['work_dir']}"]

    if env_file:
        command += ["--env-file", str(env_file)]

    command += [
        "-e",
        f"A0_PROMPT={prompt}",
        "-e",
        f"A0_MODE={mode}",
    ]
    if mode == "shell":
        command += ["--entrypoint", "/bin/bash", image, "-c", prompt]
    elif mode == "task":
        # Headless: no TUI, no interactive stdin — one LLM turn, JSON on stdout, exit 0/1.
        command += ["--entrypoint", "python3", image, "-c", TASK_RUNNER_SCRIPT]
    else:
        command.append(image)
    return command


def run_docker(
    command: Sequence[str],
    *,
    timeout_sec: int = DEFAULT_TIMEOUT_SEC,
    runner: Any = None,
    secrets: Sequence[str] = (),
    container_name: str | None = None,
) -> dict[str, Any]:
    """Run the container, cleaning up timed-out/failed containers via `docker rm -f`."""
    timeout = max(10, min(int(timeout_sec or DEFAULT_TIMEOUT_SEC), MAX_TIMEOUT_SEC))
    run = runner or subprocess.run
    name = container_name or _extract_container_name(command)
    needs_cleanup = bool(name)
    try:
        proc = run(list(command), capture_output=True, text=True, timeout=timeout)
        exit_code = int(getattr(proc, "returncode", 1))
        if exit_code == 0:
            needs_cleanup = False
        output = str(getattr(proc, "stdout", "") or "").strip()
        error = str(getattr(proc, "stderr", "") or "").strip()
        return {
            "exit_code": exit_code,
            "output": redact_secrets(output[-MAX_OUTPUT_CHARS:], secrets),
            "error": redact_secrets(error[-MAX_ERROR_CHARS:], secrets),
        }
    except subprocess.TimeoutExpired:
        return {
            "exit_code": TIMEOUT_EXIT_CODE,
            "output": "",
            "error": f"container timed out after {timeout}s",
        }
    except FileNotFoundError:
        needs_cleanup = False
        return {"exit_code": 127, "output": "", "error": "docker executable not found"}
    except OSError as exc:
        return {
            "exit_code": 126,
            "output": "",
            "error": redact_secrets(f"failed to start docker: {exc}", secrets),
        }
    finally:
        if needs_cleanup and name:
            cleanup_container(name, runner=run)


def run_single_job(
    *,
    channel_number: int,
    prompt: str,
    mode: str = "task",
    base_dir: str | Path = DEFAULT_BASE_DIR,
    memory_mb: int = DEFAULT_MEMORY_MB,
    timeout_sec: int = DEFAULT_TIMEOUT_SEC,
    network_enabled: bool = True,
    environ: Mapping[str, str] | None = None,
    character_email: str | None = None,
    egress_hint: Mapping[str, Any] | None = None,
    identity_seed: Mapping[str, Any] | None = None,
    env_file_dir: str | Path | None = None,
    dry_run: bool = False,
    runner: Any = None,
    secrets: Sequence[str] = (),
    job_id: str | None = None,
    container_name: str | None = None,
    require_llm: bool = False,
    add_host_gateway: bool = False,
    hub_slug: str | None = None,
    require_area_proxy: bool = False,
) -> dict[str, Any]:
    """Provision + run one character job locally (no Convex round trip)."""
    clean_prompt = validate_prompt(prompt)
    paths = workspace_paths(channel_number, base_dir)
    env = os.environ if environ is None else environ
    effective_require_llm = bool(require_llm or is_truthy(env.get("AITOWN_REQUIRE_LLM")))
    effective_require_area_proxy = bool(
        require_area_proxy or is_truthy(env.get("AITOWN_REQUIRE_AREA_PROXY"))
    )
    effective_hub = (
        str(hub_slug or "").strip().lower()
        or (str(identity_seed.get("hubSlug") or "").strip().lower() if isinstance(identity_seed, Mapping) else "")
        or (str(egress_hint.get("hubSlug") or "").strip().lower() if isinstance(egress_hint, Mapping) else "")
    )
    container_env = collect_container_env(
        env,
        character_email=character_email,
        egress_hint=egress_hint,
        timeout_sec=timeout_sec,
        require_llm=effective_require_llm,
        channel_number=paths["channel_number"],
        hub_slug=effective_hub or None,
        require_area_proxy=effective_require_area_proxy,
    )
    llm_urls_text = (
        f"{container_env.get('AITOWN_LLM_BASE_URL', '')} "
        f"{container_env.get('AITOWN_LLM_FALLBACK_BASE_URL', '')}"
    )
    effective_host_gateway = bool(
        add_host_gateway
        or is_truthy(env.get("AITOWN_DOCKER_ADD_HOST_GATEWAY"))
        or (network_enabled and "host.docker.internal" in llm_urls_text)
    )
    # Only credential-bearing env values are treated as secrets for output redaction;
    # redacting non-secret flags like AITOWN_REQUIRE_LLM="1" would corrupt JSON output.
    proxy_secret_keys = (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    )
    api_secret_keys = (
        "AITOWN_LLM_API_KEY",
        "AITOWN_LLM_FALLBACK_API_KEY",
    )
    proxy_secrets: list[str] = []
    for k in proxy_secret_keys:
        if container_env.get(k):
            proxy_secrets.extend(_extract_proxy_credentials(container_env[k]))
    all_secrets = [
        *secrets,
        *proxy_secrets,
        *(container_env[k] for k in api_secret_keys if container_env.get(k)),
    ]
    resolved_name = container_name or make_container_name(paths["slug"], job_id)

    command = build_docker_command(
        paths=paths,
        prompt=clean_prompt,
        mode=mode,
        memory_mb=memory_mb,
        network_enabled=network_enabled,
        add_host_gateway=effective_host_gateway,
        job_id=job_id,
        container_name=resolved_name,
    )

    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "channel_number": paths["channel_number"],
            "slug": paths["slug"],
            "container_name": resolved_name,
            "command": redact_secrets(shlex.join(command), all_secrets),
            "env_file_keys": sorted(container_env),
            "base_dir": str(paths["base_dir"]),
        }

    if network_enabled and effective_require_area_proxy:
        has_proxy = any(container_env.get(k) for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"))
        if not has_proxy:
            hub_label = effective_hub or "unknown-hub"
            err_msg = (
                f"missing area-matched residential proxy for {paths['slug']} ({hub_label}); "
                "refusing to launch networked container on host IP"
            )
            return {
                "ok": False,
                "dry_run": False,
                "channel_number": paths["channel_number"],
                "slug": paths["slug"],
                "container_name": resolved_name,
                "command": redact_secrets(shlex.join(command), all_secrets),
                "env_file_keys": sorted(container_env),
                "exit_code": 1,
                "output": "",
                "error": err_msg,
                "task_meta": None,
            }

    if mode == "task" and effective_require_llm and not container_env.get("AITOWN_LLM_BASE_URL"):
        err_msg = "AITOWN_LLM_BASE_URL is required when --require-llm is set"
        return {
            "ok": False,
            "dry_run": False,
            "channel_number": paths["channel_number"],
            "slug": paths["slug"],
            "container_name": resolved_name,
            "command": redact_secrets(shlex.join(command), all_secrets),
            "env_file_keys": sorted(container_env),
            "exit_code": 1,
            "output": "",
            "error": err_msg,
            "task_meta": {
                "mode": "task",
                "ok": False,
                "dryRun": False,
                "model": container_env.get("AITOWN_LLM_MODEL") or DEFAULT_LLM_MODEL,
                "latencyMs": 0,
                "fallbackUsed": False,
                "errorKind": "not_configured",
                "error": err_msg,
            },
        }

    provision_workspace(paths)
    try:
        (Path(paths["memory"]) / "writebacks.json").unlink(missing_ok=True)
    except OSError:
        pass
    if identity_seed:
        write_identity_file(paths["knowledge"], identity_seed)
    env_path = write_env_file(container_env, directory=env_file_dir)
    try:
        command = build_docker_command(
            paths=paths,
            prompt=clean_prompt,
            mode=mode,
            memory_mb=memory_mb,
            network_enabled=network_enabled,
            add_host_gateway=effective_host_gateway,
            env_file=env_path,
            job_id=job_id,
            container_name=resolved_name,
        )
        printable = redact_secrets(shlex.join(command), all_secrets)
        result = run_docker(
            command,
            timeout_sec=timeout_sec,
            runner=runner,
            secrets=all_secrets,
            container_name=resolved_name,
        )
    finally:
        remove_env_file(env_path)

    exit_code = int(result["exit_code"])
    error_text = str(result["error"] or "")
    parsed_task = parse_task_runner_output(result.get("output")) if mode == "task" else None
    if mode == "task" and effective_require_llm and parsed_task and parsed_task.get("dryRun") is True:
        exit_code = 1
        dry_msg = "unexpected dryRun=true in task output when --require-llm is enabled"
        error_text = f"{error_text}; {dry_msg}".strip("; ")

    return {
        "ok": exit_code == 0,
        "dry_run": False,
        "channel_number": paths["channel_number"],
        "slug": paths["slug"],
        "container_name": resolved_name,
        "command": printable,
        "env_file_keys": sorted(container_env),
        "exit_code": exit_code,
        "output": result["output"],
        "error": error_text,
        "task_meta": parsed_task,
    }


# ---------------------------------------------------------------- convex


def validate_base_url(base_url: str) -> str:
    """Refuse non-loopback plain HTTP so the admin token never travels in clear text."""
    parsed = urllib.parse.urlsplit(str(base_url or ""))
    if parsed.scheme not in ("http", "https"):
        raise OrchestratorError(f"base URL must be http(s): {base_url}")
    if parsed.scheme == "http" and (parsed.hostname or "") not in LOOPBACK_HOSTS:
        raise OrchestratorError("base URL must use https outside loopback")
    return str(base_url).rstrip("/")


def _read_token_file(path: Path) -> str:
    """Read an admin token file after verifying it is `0600` (no group/other bits)."""
    mode = path.stat().st_mode & 0o777
    if mode & 0o077:
        raise UnconfiguredAdminTokenError(
            f"token file {path} must be 0600 (found {oct(mode)})"
        )
    token = path.read_text(encoding="utf-8").strip()
    if not token:
        raise UnconfiguredAdminTokenError(f"token file is empty: {path}")
    return token


def load_admin_token(
    token_file: str | Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> str:
    """Read the admin token from a `0600` file or `AITOWN_ADMIN_TOKEN`/`ADMIN_TOKEN`."""
    if token_file:
        path = Path(token_file).expanduser()
        if not path.exists():
            raise UnconfiguredAdminTokenError(f"token file not found: {path}")
        return _read_token_file(path)

    env = os.environ if environ is None else environ
    for key in TOKEN_ENV_KEYS:
        value = str(env.get(key, "") or "").strip()
        if value:
            return value

    default_file = Path(str(env.get("HOME", "")) or "~").expanduser() / ".aitown-admin-token"
    if default_file.exists():
        return _read_token_file(default_file)
    raise UnconfiguredAdminTokenError(
        "Missing admin token: set AITOWN_ADMIN_TOKEN or create ~/.aitown-admin-token (0600)"
    )


def claim_payload(
    *, worker_id: str, channel_number: int | None = None, max_concurrent: int | None = None
) -> dict[str, Any]:
    payload: dict[str, Any] = {"workerId": worker_id}
    if channel_number is not None:
        payload["channelNumber"] = validate_channel_number(int(channel_number))
    if max_concurrent is not None:
        payload["maxConcurrent"] = int(max_concurrent)
    return payload


def complete_payload(
    *,
    channel_number: int,
    job_id: str,
    exit_code: int,
    output: str | None = None,
    error: str | None = None,
    worker_id: str | None = None,
    memory_writebacks: Sequence[Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    if not str(job_id or "").strip():
        raise InvalidJobError("jobId is required to complete a job")
    payload: dict[str, Any] = {
        "channelNumber": validate_channel_number(int(channel_number)),
        "jobId": str(job_id).strip(),
        "exitCode": int(exit_code),
    }
    if output:
        payload["output"] = output[:MAX_OUTPUT_CHARS]
    if error:
        payload["error"] = error[:MAX_ERROR_CHARS]
    if worker_id:
        payload["workerId"] = worker_id
    if memory_writebacks:
        normalized_wb = normalize_memory_writebacks(list(memory_writebacks))
        if normalized_wb:
            payload["memoryWritebacks"] = normalized_wb
    return payload


class ComputerClient:
    """Minimal Convex `/admin-api/computer/*` client (token in a header, never a URL)."""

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

    def _post(self, path: str, payload: Mapping[str, Any]) -> dict[str, Any]:
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=json.dumps(payload).encode("utf-8"),
            method="POST",
            headers={
                "Content-Type": "application/json",
                "X-Admin-Token": self._token,
            },
        )
        with self._opener(request, timeout=self.timeout) as response:
            body = response.read().decode("utf-8")
        return json.loads(body) if body.strip() else {}

    def claim(
        self,
        *,
        worker_id: str,
        channel_number: int | None = None,
        max_concurrent: int | None = None,
    ) -> dict[str, Any]:
        return self._post(
            "/admin-api/computer/claim",
            claim_payload(
                worker_id=worker_id,
                channel_number=channel_number,
                max_concurrent=max_concurrent,
            ),
        )

    def complete(
        self,
        *,
        channel_number: int,
        job_id: str,
        exit_code: int,
        output: str | None = None,
        error: str | None = None,
        worker_id: str | None = None,
        memory_writebacks: Sequence[Mapping[str, Any]] | None = None,
    ) -> dict[str, Any]:
        return self._post(
            "/admin-api/computer/complete",
            complete_payload(
                channel_number=channel_number,
                job_id=job_id,
                exit_code=exit_code,
                output=output,
                error=error,
                worker_id=worker_id,
                memory_writebacks=memory_writebacks,
            ),
        )

    def record_llm_telemetry(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        """Post worker LLM latency/fallback telemetry to `/admin-api/llm/telemetry`."""
        ok = bool(payload.get("ok"))
        body: dict[str, Any] = {
            "source": str(payload.get("source") or "computer_worker"),
            "tier": str(payload.get("tier") or "bridge"),
            "model": str(payload.get("model") or DEFAULT_LLM_MODEL),
            "latencyMs": max(0, int(round(float(payload.get("latencyMs") or 0)))),
            "fallbackUsed": bool(payload.get("fallbackUsed", False)),
            "ok": ok,
        }
        error_kind = payload.get("errorKind")
        if not ok and error_kind:
            body["errorKind"] = str(error_kind)
        channel_number = payload.get("channelNumber")
        if channel_number is not None:
            body["channelNumber"] = int(channel_number)
        operation = payload.get("operation")
        if operation:
            body["operation"] = str(operation)
        return self._post("/admin-api/llm/telemetry", body)


def _build_worker_telemetry_payload(
    result: Mapping[str, Any],
    *,
    environ: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    env = os.environ if environ is None else environ
    meta = result.get("task_meta")
    task_meta = meta if isinstance(meta, Mapping) else {}
    default_model = str(env.get("AITOWN_LLM_MODEL") or DEFAULT_LLM_MODEL).strip() or DEFAULT_LLM_MODEL
    ok = bool(result.get("ok"))
    error_kind = task_meta.get("errorKind")
    if not ok and not error_kind:
        if int(result.get("exit_code") or 0) == TIMEOUT_EXIT_CODE:
            error_kind = "timeout"
        else:
            error_kind = "unknown"
    payload: dict[str, Any] = {
        "source": "computer_worker",
        "tier": "bridge",
        "model": str(task_meta.get("model") or default_model),
        "latencyMs": max(0, int(round(float(task_meta.get("latencyMs") or 0)))),
        "fallbackUsed": bool(task_meta.get("fallbackUsed", False)),
        "ok": ok,
        "channelNumber": int(result["channel_number"]),
        "operation": "computer_task",
    }
    if not ok and error_kind:
        payload["errorKind"] = str(error_kind)
    return payload


def claim_and_run_once(
    client: ComputerClient,
    *,
    worker_id: str,
    channel_number: int | None = None,
    base_dir: str | Path = DEFAULT_BASE_DIR,
    environ: Mapping[str, str] | None = None,
    runner: Any = None,
    secrets: Sequence[str] = (),
    require_llm: bool = False,
    add_host_gateway: bool = False,
    max_concurrent: int | None = None,
    mem_available_bytes: int | None | object = _UNSET,
    meminfo_path: str | Path = DEFAULT_MEMINFO_PATH,
) -> dict[str, Any]:
    """Claim one queued job (respecting MemAvailable > 4 GiB & cap 2-4), run it, and report."""
    allowed_concurrency, mem_reason = effective_concurrency(
        max_concurrent,
        mem_available_bytes=mem_available_bytes,
        meminfo_path=meminfo_path,
    )
    if allowed_concurrency <= 0:
        return {"ok": True, "claimed": False, "deferred": True, "reason": mem_reason}

    claim = client.claim(
        worker_id=worker_id,
        channel_number=channel_number,
        max_concurrent=allowed_concurrency,
    )
    job = claim.get("job") if isinstance(claim, dict) else None
    if not job:
        return {"ok": True, "claimed": False, "reason": claim.get("reason") if isinstance(claim, dict) else None}

    mode = str(job.get("mode") or "task")
    identity_seed = job.get("identitySeed") if isinstance(job.get("identitySeed"), Mapping) else None
    job_network_enabled = bool(job.get("networkEnabled", True))
    job_hub = (
        str(identity_seed.get("hubSlug") or "").strip() if isinstance(identity_seed, Mapping) else ""
    ) or (
        str((job.get("egressHint") or {}).get("hubSlug") or "").strip()
        if isinstance(job.get("egressHint"), Mapping)
        else ""
    )
    result = run_single_job(
        channel_number=int(job["channelNumber"]),
        prompt=str(job.get("prompt") or ""),
        mode=mode,
        base_dir=base_dir,
        memory_mb=int(job.get("memoryMb") or DEFAULT_MEMORY_MB),
        timeout_sec=int(job.get("timeoutSec") or DEFAULT_TIMEOUT_SEC),
        network_enabled=job_network_enabled,
        character_email=job.get("characterEmail"),
        egress_hint=job.get("egressHint"),
        identity_seed=identity_seed,
        hub_slug=job_hub or None,
        environ=environ,
        runner=runner,
        secrets=secrets,
        job_id=str(job["jobId"]),
        require_llm=require_llm,
        add_host_gateway=add_host_gateway,
    )
    paths = workspace_paths(result["channel_number"], base_dir)
    writebacks = extract_memory_writebacks(result, memory_dir=paths["memory"], consume=True)
    complete_kwargs: dict[str, Any] = {
        "channel_number": result["channel_number"],
        "job_id": str(job["jobId"]),
        "exit_code": int(result.get("exit_code", 1)),
        "output": result.get("output"),
        "error": result.get("error"),
        "worker_id": worker_id,
    }
    if writebacks:
        complete_kwargs["memory_writebacks"] = writebacks
    ack = client.complete(**complete_kwargs)
    if mode == "task":
        try:
            client.record_llm_telemetry(
                _build_worker_telemetry_payload(result, environ=environ)
            )
        except Exception:
            pass
    return {"ok": result["ok"], "claimed": True, "jobId": job["jobId"], "result": result, "ack": ack}


def run_daemon_loop(
    client: ComputerClient,
    *,
    worker_id: str,
    channel_number: int | None = None,
    base_dir: str | Path = DEFAULT_BASE_DIR,
    environ: Mapping[str, str] | None = None,
    runner: Any = None,
    secrets: Sequence[str] = (),
    interval_sec: int = DEFAULT_INTERVAL_SEC,
    require_llm: bool = False,
    add_host_gateway: bool = False,
    max_concurrent: int | None = None,
    stop_event: threading.Event | None = None,
    max_iterations: int | None = None,
    mem_available_bytes: int | None | object = _UNSET,
    meminfo_path: str | Path = DEFAULT_MEMINFO_PATH,
) -> int:
    """Poll Convex continuously, draining claimed jobs immediately and sleeping when idle."""
    event = stop_event or threading.Event()
    interval = max(1, int(interval_sec or DEFAULT_INTERVAL_SEC))
    iterations = 0
    while not event.is_set():
        claimed = False
        try:
            outcome = claim_and_run_once(
                client,
                worker_id=worker_id,
                channel_number=channel_number,
                base_dir=base_dir,
                environ=environ,
                runner=runner,
                secrets=secrets,
                require_llm=require_llm,
                add_host_gateway=add_host_gateway,
                max_concurrent=max_concurrent,
                mem_available_bytes=mem_available_bytes,
                meminfo_path=meminfo_path,
            )
            claimed = bool(outcome.get("claimed"))
            print(redact_secrets(json.dumps(outcome, indent=2, default=str), secrets), flush=True)
        except urllib.error.HTTPError as exc:
            print(f"warn: Convex HTTP {exc.code}", file=sys.stderr, flush=True)
        except urllib.error.URLError as exc:
            print(f"warn: cannot reach Convex: {exc.reason}", file=sys.stderr, flush=True)
        except (OSError, OrchestratorError) as exc:
            print(
                f"warn: daemon cycle error: {redact_secrets(str(exc), secrets)}",
                file=sys.stderr,
                flush=True,
            )

        iterations += 1
        if max_iterations is not None and iterations >= max_iterations:
            break
        if not claimed and not event.is_set():
            event.wait(interval)
    return 0


# ---------------------------------------------------------------- cli


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Per-character Agent Zero computer orchestrator",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--ch", "--channel", dest="channel", type=int, default=None)
    parser.add_argument("--prompt", default=None)
    parser.add_argument("--mode", choices=list(MODES), default="task")
    parser.add_argument("--base-dir", default=DEFAULT_BASE_DIR)
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--token-file", default=None)
    parser.add_argument("--worker-id", default=os.uname().nodename if hasattr(os, "uname") else "orchestrator")
    parser.add_argument("--memory-mb", type=int, default=DEFAULT_MEMORY_MB)
    parser.add_argument("--timeout-sec", type=int, default=DEFAULT_TIMEOUT_SEC)
    parser.add_argument("--no-network", action="store_true")
    parser.add_argument("--dry-run", action="store_true", help="print the command, touch nothing")
    parser.add_argument("--once", action="store_true", help="claim one queued job from Convex")
    parser.add_argument("--daemon", action="store_true", help="continuously poll Convex until SIGINT/SIGTERM")
    parser.add_argument("--interval-sec", type=int, default=DEFAULT_INTERVAL_SEC, help="idle poll interval seconds")
    parser.add_argument("--max-concurrent", type=int, default=DEFAULT_MAX_CONCURRENT, help="max concurrent computers (clamped 2..4)")
    parser.add_argument("--require-llm", action="store_true", help="fail closed when AITOWN_LLM_BASE_URL is unset or dryRun occurs")
    parser.add_argument("--add-host-gateway", action="store_true", help="add --add-host=host.docker.internal:host-gateway")
    return parser


def main(argv: Sequence[str] | None = None, environ: Mapping[str, str] | None = None) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)

    try:
        if args.prompt is not None:
            if args.channel is None:
                raise InvalidJobError("--ch is required with --prompt")
            result = run_single_job(
                channel_number=args.channel,
                prompt=args.prompt,
                mode=args.mode,
                base_dir=args.base_dir,
                memory_mb=args.memory_mb,
                timeout_sec=args.timeout_sec,
                network_enabled=not args.no_network,
                environ=environ,
                dry_run=args.dry_run,
                require_llm=args.require_llm,
                add_host_gateway=args.add_host_gateway,
            )
            print(redact_secrets(f"[{result['slug']}] {result['command']}"))
            if result["dry_run"]:
                print(redact_secrets(f"[{result['slug']}] dry-run: workspace not provisioned, container not run"))
                return 0
            print(f"[{result['slug']}] exit={result['exit_code']}")
            if result["output"]:
                print(result["output"])
            if result["error"]:
                print(result["error"], file=sys.stderr)
            return 0 if result["ok"] else 1

        if not args.once and not args.daemon:
            raise InvalidJobError("pass --prompt with --ch, --once, or --daemon")

        if args.dry_run:
            print("dry-run: no Convex claim performed")
            return 0

        token = load_admin_token(args.token_file, environ=environ)
        client = ComputerClient(args.base_url, token)

        if args.daemon:
            stop_event = threading.Event()
            prev_handlers: dict[int, Any] = {}
            on_main_thread = threading.current_thread() is threading.main_thread()
            if on_main_thread:
                def _handle_stop(_signum: int, _frame: Any) -> None:
                    stop_event.set()

                for sig in (signal.SIGINT, signal.SIGTERM):
                    try:
                        prev_handlers[sig] = signal.getsignal(sig)
                        signal.signal(sig, _handle_stop)
                    except (ValueError, OSError):
                        pass
            try:
                return run_daemon_loop(
                    client,
                    worker_id=args.worker_id,
                    channel_number=args.channel,
                    base_dir=args.base_dir,
                    environ=environ,
                    secrets=(token,),
                    interval_sec=args.interval_sec,
                    require_llm=args.require_llm,
                    add_host_gateway=args.add_host_gateway,
                    max_concurrent=args.max_concurrent,
                    stop_event=stop_event,
                )
            finally:
                for sig, prev in prev_handlers.items():
                    try:
                        signal.signal(sig, prev)
                    except (ValueError, OSError):
                        pass

        outcome = claim_and_run_once(
            client,
            worker_id=args.worker_id,
            channel_number=args.channel,
            base_dir=args.base_dir,
            environ=environ,
            secrets=(token,),
            require_llm=args.require_llm,
            add_host_gateway=args.add_host_gateway,
            max_concurrent=args.max_concurrent,
        )
        print(redact_secrets(json.dumps(outcome, indent=2, default=str), (token,)))
        return 0 if outcome.get("ok") else 1
    except OrchestratorError as exc:
        print(f"error: {redact_secrets(str(exc), ())}", file=sys.stderr)
        return 2
    except urllib.error.HTTPError as exc:
        print(f"error: Convex HTTP {exc.code}", file=sys.stderr)
        return 1
    except urllib.error.URLError as exc:
        print(f"error: cannot reach Convex: {exc.reason}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
