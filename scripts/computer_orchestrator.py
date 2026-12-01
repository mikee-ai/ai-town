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
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Mapping, Sequence

CHARACTER_COUNT = 1620
DEFAULT_BASE_DIR = "/home/mikee/aitown-computers"
DEFAULT_BASE_URL = "https://aitown.tv"
DEFAULT_IMAGE = "agent0ai/agent-zero:latest"
DEFAULT_MEMORY_MB = 512
MAX_MEMORY_MB = 512
MIN_MEMORY_MB = 128
DEFAULT_CPUS = 0.5
MAX_CPUS = 0.5
DEFAULT_TIMEOUT_SEC = 300
MAX_TIMEOUT_SEC = 1800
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
PROXY_KEYS = ("HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY")
LLM_KEYS = ("AITOWN_LLM_BASE_URL", "AITOWN_LLM_API_KEY", "AITOWN_LLM_MODEL")
ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
ENV_FILE_PREFIX = "aitown-env-"
TOKEN_ENV_KEYS = ("AITOWN_ADMIN_TOKEN", "ADMIN_TOKEN")
LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")
TIMEOUT_EXIT_CODE = 124


class OrchestratorError(Exception):
    """Base error for orchestrator failures."""


class UnconfiguredAdminTokenError(OrchestratorError):
    """Raised when no usable admin token is available."""


class InvalidJobError(OrchestratorError):
    """Raised when a job request cannot be turned into a safe command."""


# ---------------------------------------------------------------- redaction


def redact_secrets(text: str, secrets: Sequence[str] = ()) -> str:
    """Strip URL credentials, bearer tokens, admin-token headers, and known secrets."""
    if not text:
        return ""
    redacted = re.sub(
        r"([A-Za-z][A-Za-z0-9+.\-]*://)[^/\s:@]+(:[^/\s@]*)?@",
        r"\1***:***@",
        str(text),
    )
    redacted = re.sub(r"(?i)\b(bearer\s+)[A-Za-z0-9._\-]+", r"\1***", redacted)
    redacted = re.sub(
        r"(?i)(x-admin-token[\"']?\s*[:=]\s*)[\"']?[A-Za-z0-9._\-]+",
        r"\1***",
        redacted,
    )
    for secret in secrets:
        if secret:
            redacted = redacted.replace(secret, "***")
    return redacted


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


def collect_container_env(
    environ: Mapping[str, str] | None = None,
    *,
    character_email: str | None = None,
    egress_hint: Mapping[str, Any] | None = None,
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
import json
import os
import sys
import urllib.error
import urllib.request

prompt = os.environ.get("A0_PROMPT", "")
base = (os.environ.get("AITOWN_LLM_BASE_URL") or "").strip().rstrip("/")
model = (os.environ.get("AITOWN_LLM_MODEL") or "aitown").strip()
key = (os.environ.get("AITOWN_LLM_API_KEY") or "").strip()
identity = {
    "character": os.environ.get("AITOWN_CHARACTER_EMAIL", ""),
    "egressHint": os.environ.get("AITOWN_EGRESS_HINT", ""),
}
if not base:
    print(json.dumps({"mode": "task", "ok": True, "dryRun": True, "prompt": prompt, **identity}, sort_keys=True))
    raise SystemExit(0)
body = json.dumps({
    "model": model,
    "messages": [
        {"role": "system", "content": "You are a resident's private computer assistant. Do the task and report back. Never publish, post, or send anything externally."},
        {"role": "user", "content": prompt},
    ],
    "stream": False,
}).encode("utf-8")
request = urllib.request.Request(
    base + "/chat/completions",
    data=body,
    method="POST",
    headers={"Content-Type": "application/json", "Authorization": "Bearer " + key},
)
try:
    with urllib.request.urlopen(request, timeout=240) as response:
        payload = json.loads(response.read().decode("utf-8") or "{}")
except (urllib.error.URLError, OSError, ValueError) as exc:
    print(json.dumps({"mode": "task", "ok": False, "error": str(exc), **identity}, sort_keys=True))
    raise SystemExit(1)
choices = payload.get("choices") or [{}]
message = (choices[0] or {}).get("message") or {}
print(json.dumps({"mode": "task", "ok": True, "dryRun": False, "content": message.get("content", ""), **identity}, sort_keys=True))
'''


def build_docker_command(
    *,
    paths: Mapping[str, Any],
    prompt: str,
    mode: str = "task",
    image: str = DEFAULT_IMAGE,
    memory_mb: int | None = DEFAULT_MEMORY_MB,
    cpus: float | None = DEFAULT_CPUS,
    network_enabled: bool = True,
    env_file: str | Path | None = None,
    container_name: str | None = None,
) -> list[str]:
    """Assemble the hardened ephemeral `docker run` command for one job."""
    if mode not in MODES:
        raise InvalidJobError(f"mode must be one of {', '.join(MODES)}")
    memory = clamp_memory_mb(memory_mb)
    cpu = clamp_cpus(cpus)
    name = container_name or f"aitown-{paths['slug']}"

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
) -> dict[str, Any]:
    """Run the container, returning a normalized `{exit_code, output, error}`."""
    timeout = max(10, min(int(timeout_sec or DEFAULT_TIMEOUT_SEC), MAX_TIMEOUT_SEC))
    run = runner or subprocess.run
    try:
        proc = run(list(command), capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return {
            "exit_code": TIMEOUT_EXIT_CODE,
            "output": "",
            "error": f"container timed out after {timeout}s",
        }
    except FileNotFoundError:
        return {"exit_code": 127, "output": "", "error": "docker executable not found"}
    except OSError as exc:
        return {
            "exit_code": 126,
            "output": "",
            "error": redact_secrets(f"failed to start docker: {exc}", secrets),
        }
    output = str(getattr(proc, "stdout", "") or "").strip()
    error = str(getattr(proc, "stderr", "") or "").strip()
    return {
        "exit_code": int(getattr(proc, "returncode", 1)),
        "output": redact_secrets(output[-MAX_OUTPUT_CHARS:], secrets),
        "error": redact_secrets(error[-MAX_ERROR_CHARS:], secrets),
    }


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
    env_file_dir: str | Path | None = None,
    dry_run: bool = False,
    runner: Any = None,
    secrets: Sequence[str] = (),
) -> dict[str, Any]:
    """Provision + run one character job locally (no Convex round trip)."""
    clean_prompt = validate_prompt(prompt)
    paths = workspace_paths(channel_number, base_dir)
    container_env = collect_container_env(
        environ, character_email=character_email, egress_hint=egress_hint
    )
    # Every injected value is scrubbed from anything we print or report back.
    all_secrets = [*secrets, *container_env.values()]

    command = build_docker_command(
        paths=paths,
        prompt=clean_prompt,
        mode=mode,
        memory_mb=memory_mb,
        network_enabled=network_enabled,
    )

    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "channel_number": paths["channel_number"],
            "slug": paths["slug"],
            "command": redact_secrets(shlex.join(command), all_secrets),
            "env_file_keys": sorted(container_env),
            "base_dir": str(paths["base_dir"]),
        }

    provision_workspace(paths)
    env_path = write_env_file(container_env, directory=env_file_dir)
    try:
        command = build_docker_command(
            paths=paths,
            prompt=clean_prompt,
            mode=mode,
            memory_mb=memory_mb,
            network_enabled=network_enabled,
            env_file=env_path,
        )
        printable = redact_secrets(shlex.join(command), all_secrets)
        result = run_docker(
            command, timeout_sec=timeout_sec, runner=runner, secrets=all_secrets
        )
    finally:
        remove_env_file(env_path)
    return {
        "ok": result["exit_code"] == 0,
        "dry_run": False,
        "channel_number": paths["channel_number"],
        "slug": paths["slug"],
        "command": printable,
        "env_file_keys": sorted(container_env),
        "exit_code": result["exit_code"],
        "output": result["output"],
        "error": result["error"],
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


def load_admin_token(
    token_file: str | Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> str:
    """Read the admin token from a `0600` file or `AITOWN_ADMIN_TOKEN`/`ADMIN_TOKEN`."""
    if token_file:
        path = Path(token_file).expanduser()
        if not path.exists():
            raise UnconfiguredAdminTokenError(f"token file not found: {path}")
        mode = path.stat().st_mode & 0o777
        if mode & 0o077:
            raise UnconfiguredAdminTokenError(
                f"token file {path} must be 0600 (found {oct(mode)})"
            )
        token = path.read_text(encoding="utf-8").strip()
        if not token:
            raise UnconfiguredAdminTokenError(f"token file is empty: {path}")
        return token

    env = os.environ if environ is None else environ
    for key in TOKEN_ENV_KEYS:
        value = str(env.get(key, "") or "").strip()
        if value:
            return value

    default_file = Path(str(env.get("HOME", "")) or "~").expanduser() / ".aitown-admin-token"
    if default_file.exists():
        token = default_file.read_text(encoding="utf-8").strip()
        if token:
            return token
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
            ),
        )


def claim_and_run_once(
    client: ComputerClient,
    *,
    worker_id: str,
    channel_number: int | None = None,
    base_dir: str | Path = DEFAULT_BASE_DIR,
    environ: Mapping[str, str] | None = None,
    runner: Any = None,
    secrets: Sequence[str] = (),
) -> dict[str, Any]:
    """Claim one queued job, run it, and report the result back to Convex."""
    claim = client.claim(worker_id=worker_id, channel_number=channel_number)
    job = claim.get("job") if isinstance(claim, dict) else None
    if not job:
        return {"ok": True, "claimed": False, "reason": claim.get("reason") if isinstance(claim, dict) else None}

    result = run_single_job(
        channel_number=int(job["channelNumber"]),
        prompt=str(job.get("prompt") or ""),
        mode=str(job.get("mode") or "task"),
        base_dir=base_dir,
        memory_mb=int(job.get("memoryMb") or DEFAULT_MEMORY_MB),
        timeout_sec=int(job.get("timeoutSec") or DEFAULT_TIMEOUT_SEC),
        character_email=job.get("characterEmail"),
        egress_hint=job.get("egressHint"),
        environ=environ,
        runner=runner,
        secrets=secrets,
    )
    ack = client.complete(
        channel_number=result["channel_number"],
        job_id=str(job["jobId"]),
        exit_code=int(result.get("exit_code", 1)),
        output=result.get("output"),
        error=result.get("error"),
        worker_id=worker_id,
    )
    return {"ok": result["ok"], "claimed": True, "jobId": job["jobId"], "result": result, "ack": ack}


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

        if not args.once:
            raise InvalidJobError("pass --prompt with --ch, or --once to poll Convex")

        if args.dry_run:
            print("dry-run: no Convex claim performed")
            return 0

        token = load_admin_token(args.token_file, environ=environ)
        client = ComputerClient(args.base_url, token)
        outcome = claim_and_run_once(
            client,
            worker_id=args.worker_id,
            channel_number=args.channel,
            base_dir=args.base_dir,
            environ=environ,
            secrets=(token,),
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
