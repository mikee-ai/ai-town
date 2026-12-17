#!/usr/bin/env python3
"""AI Town health watch.

Runs every two minutes from the web host (mikee-eq). It checks the three
pieces that serve aitown.tv:

  backend   http://192.168.0.111:3210/version   (Convex, on spark)
  frontend  http://127.0.0.1:8808/              (static site)
  tunnel    http://127.0.0.1:20241/ready        (cloudflared connector)

The origin host cannot probe https://aitown.tv itself: Cloudflare times out or
returns 403 for the hop that leaves and re-enters the same network. Checking
the parts avoids those false alarms.

When a piece is down the watch restarts it, waits for it to answer, and posts
the outcome to the local ntfy topic `aitown-alerts`. Alerts are incident based:
one when the incident opens, one when it closes. Restarts are rate limited per
piece so a long outage cannot loop.

It also alerts when the backend's memory passes 85 % of its container limit,
which is the failure mode that took the site down before.

Exit code 0 when everything is healthy or was repaired, 1 when still broken.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.request

BACKEND_URL = "http://192.168.0.111:3210/version"
FRONTEND_URL = "http://127.0.0.1:8808/"
TUNNEL_READY_URL = "http://127.0.0.1:20241/ready"
NTFY_URL = "http://127.0.0.1:8486/aitown-alerts"
STATE_PATH = os.path.expanduser("~/.aitown-healthwatch.json")
RESTART_COOLDOWN_SEC = 600
MEMORY_WARN_RATIO = 0.85
MEMORY_CLEAR_RATIO = 0.75
SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "spark"]
COMPOSE = [
    "docker",
    "compose",
    "-f",
    "/home/mikeshattuck/aitown-convex/docker-compose.yml",
]
BACKEND_NAME = "aitown-convex-backend"


def notify(title: str, body: str, priority: str = "high") -> None:
    try:
        req = urllib.request.Request(
            NTFY_URL,
            data=body.encode("utf-8"),
            headers={"Title": title, "Priority": priority, "Tags": "rotating_light"},
            method="POST",
        )
        urllib.request.urlopen(req, timeout=5).read()
    except Exception as exc:  # noqa: BLE001 - alerting must never crash the watch
        print(f"notify-failed: {exc}")


def probe(url: str, attempts: int = 3, gap_sec: float = 3.0) -> bool:
    for i in range(attempts):
        try:
            with urllib.request.urlopen(url, timeout=8) as resp:
                if 200 <= resp.status < 300:
                    return True
        except Exception:  # noqa: BLE001 - any failure means "not healthy"
            pass
        if i + 1 < attempts:
            time.sleep(gap_sec)
    return False


def run(cmd: list[str], timeout: int = 180) -> subprocess.CompletedProcess[str] | None:
    try:
        return subprocess.run(
            cmd, capture_output=True, text=True, timeout=timeout, check=False
        )
    except Exception as exc:  # noqa: BLE001
        print(f"command-failed: {' '.join(cmd)}: {exc}")
        return None


def load_state() -> dict:
    try:
        with open(STATE_PATH) as fh:
            return json.load(fh)
    except Exception:  # noqa: BLE001
        return {}


def save_state(state: dict) -> None:
    try:
        with open(STATE_PATH, "w") as fh:
            json.dump(state, fh)
    except Exception as exc:  # noqa: BLE001
        print(f"state-save-failed: {exc}")


def wait_until(check, seconds: int) -> bool:
    end = time.time() + seconds
    while time.time() < end:
        if check():
            return True
        time.sleep(5)
    return False


def tunnel_active() -> bool:
    result = run(["systemctl", "--user", "is-active", "aitown-tunnel"], timeout=15)
    return bool(result and result.stdout.strip() == "active")


def tunnel_ready() -> bool:
    return tunnel_active() and probe(TUNNEL_READY_URL, attempts=1)


def restart_via_ssh() -> tuple[bool, str]:
    result = run(SSH + COMPOSE + ["restart", "backend"], timeout=180)
    detail = (result.stderr or result.stdout or "").strip()[-300:] if result else "ssh failed"
    if wait_until(lambda: probe(BACKEND_URL, attempts=1), 300):
        return True, "backend restarted and answering"
    return False, f"backend restarted but not answering: {detail}"


def restart_via_systemd(unit: str) -> tuple[bool, str]:
    result = run(["systemctl", "--user", "restart", unit], timeout=60)
    detail = (result.stderr or result.stdout or "").strip()[-300:] if result else "systemctl failed"
    check = tunnel_ready if unit == "aitown-tunnel" else (lambda: probe(FRONTEND_URL, attempts=1))
    if wait_until(check, 120):
        return True, f"{unit} restarted and answering"
    return False, f"{unit} restarted but not answering: {detail}"


def ensure(state: dict, name: str, healthy, restart, wait_sec: int = 300):
    """Return None when healthy, else (ok, detail)."""
    if healthy():
        return None
    if not cooldown_ok(state, name):
        return False, f"{name} down; restart skipped (cooldown)"
    mark_restart(state, name)
    ok, detail = restart()
    return ok, detail


def cooldown_ok(state: dict, target: str) -> bool:
    return (time.time() - float(state.get(f"last_restart_{target}", 0))) >= RESTART_COOLDOWN_SEC


def mark_restart(state: dict, target: str) -> None:
    state[f"last_restart_{target}"] = time.time()
    save_state(state)


def backend_memory_ratio() -> float | None:
    # One string: ssh joins its arguments and the remote shell must keep `sh -c` together.
    result = run(
        SSH + [
            f"docker exec {BACKEND_NAME} sh -c "
            "'cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.max'"
        ],
        timeout=20,
    )
    if not result or result.returncode != 0:
        return None
    try:
        used, cap = (int(x) for x in result.stdout.split())
        return used / cap if cap else None
    except Exception:  # noqa: BLE001
        return None


def main() -> int:
    state = load_state()
    problems: list[str] = []
    repairs: list[str] = []

    checks = (
        ("backend", lambda: probe(BACKEND_URL), restart_via_ssh),
        ("frontend", lambda: probe(FRONTEND_URL), lambda: restart_via_systemd("aitown-web")),
        ("tunnel", tunnel_ready, lambda: restart_via_systemd("aitown-tunnel")),
    )
    for name, healthy, restart in checks:
        outcome = ensure(state, name, healthy, restart)
        if outcome is None:
            continue
        ok, detail = outcome
        repairs.append(detail)
        if not ok:
            problems.append(detail)

    ratio = backend_memory_ratio()
    if ratio is not None and ratio >= MEMORY_WARN_RATIO:
        if not state.get("memory_alert"):
            notify(
                "aitown.tv backend memory high",
                f"Backend is using {ratio:.0%} of its container limit.",
                priority="high",
            )
            state["memory_alert"] = True
            save_state(state)
    elif ratio is not None and ratio <= MEMORY_CLEAR_RATIO and state.get("memory_alert"):
        notify("aitown.tv backend memory back to normal", f"{ratio:.0%} of limit.", priority="default")
        state["memory_alert"] = False
        save_state(state)

    if problems:
        if not state.get("failing"):
            notify("aitown.tv is DOWN", "; ".join(problems), priority="urgent")
            state["failing"] = True
            state["opened_at"] = time.time()
            save_state(state)
        print("HEALTHWATCH_DOWN " + "; ".join(problems))
        return 1

    if repairs:
        notify("aitown.tv repaired", "; ".join(repairs), priority="high")
        state["failing"] = False
        save_state(state)
        print("HEALTHWATCH_REPAIRED " + "; ".join(repairs))
        return 0

    if state.get("failing"):
        notify("aitown.tv recovered", "Backend, frontend and tunnel all answer.", priority="default")
        state["failing"] = False
        save_state(state)

    mem = f"{ratio:.0%}" if ratio is not None else "n/a"
    print(f"HEALTHWATCH_OK backend=200 frontend=200 tunnel=ready mem={mem}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
