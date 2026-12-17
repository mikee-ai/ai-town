#!/usr/bin/env python3
"""Cohort Readiness & Onboarding CLI for AI Town (`aitown.tv`).

Queries `/admin-api/cohort/status` or invokes `/admin-api/cohort/onboard` to
idempotently provision `characterComputers` for a cohort of resident channels.

Security invariants (shared with `computer_orchestrator`):
  - The admin token never comes from argv: `AITOWN_ADMIN_TOKEN`, `ADMIN_TOKEN`,
    or a `0600` token file (`--token-file` or `~/.aitown-admin-token`).
  - Non-loopback plain `http://` base URLs are refused (`https://` required).
  - Optional `--proxy-map-file` must be `0600`; proxy secrets never leave the host.
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Mapping, Sequence

sys.path.insert(0, str(Path(__file__).resolve().parent))

from computer_orchestrator import (  # noqa: E402
    CHARACTER_COUNT,
    DEFAULT_BASE_URL,
    OrchestratorError,
    _extract_proxy_credentials,
    load_admin_token,
    redact_secrets,
    validate_base_url,
)

COHORT_STATUS_PATH = "/admin-api/cohort/status"
COHORT_ONBOARD_PATH = "/admin-api/cohort/onboard"


class CohortError(OrchestratorError):
    """Raised when cohort CLI arguments, files, or payloads are invalid."""


def parse_channels_arg(raw: str | Sequence[Any]) -> list[int]:
    """Parse comma-separated channel numbers in 1..1620 (deduplicated, order-preserving)."""
    if isinstance(raw, str):
        parts = [p.strip() for p in raw.split(",") if p.strip()]
    else:
        parts = list(raw)
    if not parts:
        raise CohortError("channels list must not be empty")

    channels: list[int] = []
    for item in parts:
        if isinstance(item, bool):
            raise CohortError(f"invalid channel: {item!r}")
        try:
            ch = int(item)
        except (TypeError, ValueError):
            raise CohortError(f"invalid channel: {item!r}")
        if ch < 1 or ch > CHARACTER_COUNT:
            raise CohortError(f"channel must be in 1..{CHARACTER_COUNT} (received {ch})")
        if ch not in channels:
            channels.append(ch)
    return channels


def load_proxy_map_summary(
    proxy_map_file: str | Path,
) -> tuple[dict[str, Any], list[str]]:
    """Validate a `0600` proxy map file and return (parsed_map, secret_values_for_redaction)."""
    path = Path(proxy_map_file).expanduser()
    if not path.exists():
        raise CohortError(f"proxy map file not found: {path}")
    mode = path.stat().st_mode & 0o777
    if mode & 0o177:
        raise CohortError(f"proxy map file {path} must be 0600 (found {oct(mode)})")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise CohortError(f"failed to parse proxy map file {path}: {type(exc).__name__}")
    if not isinstance(data, Mapping):
        raise CohortError(f"proxy map file {path} must contain a JSON object")

    secrets: list[str] = []
    for val in data.values():
        raw_url = (
            val.get("url") or val.get("proxyUrl") or val.get("proxyEndpoint")
            if isinstance(val, Mapping)
            else val
        )
        if raw_url:
            secrets.extend(_extract_proxy_credentials(str(raw_url)))
    return dict(data), secrets


def _proxy_slot_present(proxy_map: Mapping[str, Any], ch: int) -> bool:
    for key in (str(ch), f"ch{ch:04d}", "default"):
        val = proxy_map.get(key)
        if isinstance(val, Mapping):
            if val.get("url") or val.get("proxyUrl") or val.get("proxyEndpoint"):
                return True
        elif isinstance(val, str) and val.strip():
            return True
    return False


class CohortClient:
    """HTTP client for `/admin-api/cohort/*` (token in `X-Admin-Token` header only)."""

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

    def _request(
        self, method: str, path: str, payload: Mapping[str, Any] | None = None
    ) -> dict[str, Any]:
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"X-Admin-Token": self._token}
        if payload is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            method=method,
            headers=headers,
        )
        with self._opener(request, timeout=self.timeout) as response:
            body = response.read().decode("utf-8")
        return json.loads(body) if body.strip() else {}

    def get_status(
        self,
        *,
        hub_slug: str | None = None,
        channels: Sequence[int] | None = None,
    ) -> dict[str, Any]:
        params: dict[str, str] = {}
        if hub_slug:
            params["hubSlug"] = str(hub_slug).strip()
        if channels:
            params["channels"] = ",".join(str(int(c)) for c in channels)
        qs = f"?{urllib.parse.urlencode(params)}" if params else ""
        return self._request("GET", f"{COHORT_STATUS_PATH}{qs}")

    def onboard(
        self,
        *,
        channels: Sequence[int] | None = None,
        hub_slug: str | None = None,
        count: int | None = None,
        dry_run: bool = False,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"dryRun": bool(dry_run)}
        if channels is not None:
            payload["channels"] = [int(c) for c in channels]
        if hub_slug:
            payload["hubSlug"] = str(hub_slug).strip()
        if count is not None:
            payload["count"] = int(count)
        return self._request("POST", COHORT_ONBOARD_PATH, payload)


def format_status_text(data: Mapping[str, Any]) -> str:
    lines = [
        (
            f"cohort status: residents={data.get('totalResidents', 0)} "
            f"computersProvisioned={data.get('computersProvisioned', 0)} "
            f"mailboxesReady={data.get('mailboxesReady', 0)} "
            f"active={data.get('activeComputers', 0)} "
            f"quarantined={data.get('quarantinedComputers', 0)}"
        )
    ]
    by_hub = data.get("byHub")
    if isinstance(by_hub, Mapping):
        for hub in sorted(by_hub):
            info = by_hub[hub]
            if isinstance(info, Mapping):
                lines.append(
                    f"  hub={hub}: total={info.get('total', 0)} "
                    f"computers={info.get('computersProvisioned', 0)} "
                    f"mailboxes={info.get('mailboxesReady', 0)}"
                )
    elif isinstance(by_hub, list):
        items = [item for item in by_hub if isinstance(item, Mapping)]
        for info in sorted(
            items,
            key=lambda item: str(
                item.get("slug") or item.get("hubSlug") or item.get("hub") or item.get("name") or ""
            ),
        ):
            hub = str(
                info.get("slug")
                or info.get("hubSlug")
                or info.get("hub")
                or info.get("name")
                or "unknown"
            )
            lines.append(
                f"  hub={hub}: total={info.get('total', 0)} "
                f"computers={info.get('computersProvisioned', 0)} "
                f"mailboxes={info.get('mailboxesReady', 0)}"
            )
    return "\n".join(lines)


def format_onboard_text(data: Mapping[str, Any]) -> str:
    dry = bool(data.get("dryRun"))
    prefix = "dry-run " if dry else ""
    lines = [
        (
            f"cohort onboard {prefix}complete: "
            f"provisioned={data.get('provisioned', 0)} "
            f"alreadyReady={data.get('alreadyReady', 0)}"
        )
    ]
    results = data.get("results")
    if isinstance(results, list):
        for item in results:
            if isinstance(item, Mapping):
                lines.append(
                    f"  ch{int(item.get('channelNumber', 0)):04d}: {item.get('status', 'unknown')}"
                )
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="AI Town cohort readiness status & computer onboarding CLI",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--channels", default=None, help="comma-separated channel numbers (1..1620)")
    parser.add_argument("--hub", default=None, help="target hub slug filter")
    parser.add_argument("--count", type=int, default=None, help="max residents to onboard")
    parser.add_argument("--dry-run", action="store_true", help="simulate onboarding with zero mutations")
    parser.add_argument("--status", action="store_true", help="query GET /admin-api/cohort/status")
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--token-file", default=None)
    parser.add_argument("--proxy-map-file", default=None, help="optional 0600 per-character proxy map JSON")
    parser.add_argument("--json", action="store_true", help="print JSON output")
    return parser


def main(
    argv: Sequence[str] | None = None,
    *,
    client: CohortClient | None = None,
    environ: Mapping[str, str] | None = None,
) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)
    secrets: list[str] = []

    try:
        base_url = validate_base_url(args.base_url)
        channels = parse_channels_arg(args.channels) if args.channels is not None else None
        hub_slug = str(args.hub).strip() if args.hub is not None else None
        if args.hub is not None and not hub_slug:
            raise CohortError("--hub must not be empty")
        if args.count is not None and int(args.count) <= 0:
            raise CohortError("--count must be a positive integer")

        proxy_map: dict[str, Any] | None = None
        if args.proxy_map_file:
            proxy_map, proxy_secrets = load_proxy_map_summary(args.proxy_map_file)
            secrets.extend(proxy_secrets)

        if not args.status and channels is None and not hub_slug and args.count is None:
            raise CohortError("pass --status, --channels, --hub, or --count")

        if client is None:
            token = load_admin_token(args.token_file, environ=environ)
            secrets.append(token)
            client = CohortClient(base_url, token)

        if args.status:
            response = client.get_status(hub_slug=hub_slug, channels=channels)
        else:
            response = client.onboard(
                channels=channels,
                hub_slug=hub_slug,
                count=args.count,
                dry_run=bool(args.dry_run),
            )

        if proxy_map is not None and isinstance(response, dict):
            target_channels = channels
            if target_channels is None and isinstance(response.get("results"), list):
                target_channels = [
                    int(item["channelNumber"])
                    for item in response["results"]
                    if isinstance(item, Mapping) and item.get("channelNumber") is not None
                ]
            if target_channels is not None:
                covered = [ch for ch in target_channels if _proxy_slot_present(proxy_map, ch)]
                missing = [ch for ch in target_channels if ch not in covered]
                response = {
                    **response,
                    "localProxyMap": {
                        "coveredChannels": covered,
                        "missingChannels": missing,
                    },
                }

        if isinstance(response, Mapping) and response.get("ok") is False:
            err_msg = redact_secrets(
                str(response.get("error") or json.dumps(response, default=str)),
                secrets,
            )
            print(f"error: {err_msg}", file=sys.stderr)
            return 1

        if args.json:
            print(redact_secrets(json.dumps(response, indent=2, default=str), secrets))
        elif args.status:
            print(redact_secrets(format_status_text(response), secrets))
        else:
            print(redact_secrets(format_onboard_text(response), secrets))
        return 0
    except OrchestratorError as exc:
        print(f"error: {redact_secrets(str(exc), secrets)}", file=sys.stderr)
        return 2
    except urllib.error.HTTPError as exc:
        body = ""
        try:
            body = exc.read().decode("utf-8", errors="replace")
        except Exception:
            body = ""
        finally:
            try:
                exc.close()
            except Exception:
                pass
        detail = redact_secrets(body.strip(), secrets)
        suffix = f": {detail}" if detail else ""
        print(f"error: Convex HTTP {exc.code}{suffix}", file=sys.stderr)
        return 1
    except urllib.error.URLError as exc:
        print(
            f"error: cannot reach Convex: {redact_secrets(str(exc.reason), secrets)}",
            file=sys.stderr,
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
