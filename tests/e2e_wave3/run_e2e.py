#!/usr/bin/env python3
"""Pure-stdlib CLI test runner for AI Town Wave 3 E2E suites.

Usage:
  python3 tests/e2e_wave3/run_e2e.py --tier 1 -v
  python3 tests/e2e_wave3/run_e2e.py --tier all --mode harness --json-report report.json
  python3 tests/e2e_wave3/run_e2e.py --list
"""

from __future__ import annotations

import argparse
import importlib
import json
import os
import sys
import time
import unittest
from pathlib import Path
from typing import Any, Sequence

_E2E_ROOT = Path(__file__).resolve().parent
_REPO_ROOT = _E2E_ROOT.parent.parent
if str(_E2E_ROOT) not in sys.path:
    sys.path.insert(0, str(_E2E_ROOT))
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from harness import redact_secrets, validate_base_url  # noqa: E402

TIER_MODULES: dict[str, str] = {
    "1": "test_tier1_features",
    "2": "test_tier2_boundaries",
    "3": "test_tier3_pairwise",
    "4": "test_tier4_scenarios",
}


def _iter_test_cases(suite: unittest.TestSuite) -> list[unittest.TestCase]:
    cases: list[unittest.TestCase] = []
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            cases.extend(_iter_test_cases(item))
        else:
            cases.append(item)
    return cases


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run AI Town Wave 3 E2E tests (pure Python 3.14 stdlib unittest)",
    )
    parser.add_argument(
        "--tier",
        choices=("1", "2", "3", "4", "all"),
        default="all",
        help="Select test tier (1=features, 2=boundaries, 3=pairwise, 4=scenarios, all=1-4)",
    )
    parser.add_argument(
        "--mode",
        choices=("auto", "harness", "live"),
        default="auto",
        help="Execution mode: auto (live if AITOWN_BASE_URL set else harness), harness, or live",
    )
    parser.add_argument(
        "-v",
        "--verbose",
        action="store_true",
        help="Verbose unittest output",
    )
    parser.add_argument(
        "--json-report",
        default=None,
        help="Write a structured JSON summary report to this path",
    )
    parser.add_argument(
        "--list",
        action="store_true",
        help="List discovered tests for the selected tier(s) without executing them",
    )
    return parser


def resolve_mode(requested_mode: str) -> str:
    env_base = os.environ.get("AITOWN_BASE_URL", "").strip()
    if requested_mode == "auto":
        mode = "live" if env_base else "harness"
    else:
        mode = requested_mode

    if mode == "live":
        if not env_base:
            raise ValueError("--mode live requires AITOWN_BASE_URL to be set")
        validate_base_url(env_base)
    os.environ["AITOWN_E2E_MODE"] = mode
    return mode


def load_tier_suites(
    tier: str,
    *,
    allow_missing: bool = False,
) -> tuple[unittest.TestSuite, list[str]]:
    keys = ["1", "2", "3", "4"] if tier == "all" else [tier]
    loader = unittest.TestLoader()
    combined = unittest.TestSuite()
    missing: list[str] = []

    for k in keys:
        mod_name = TIER_MODULES[k]
        try:
            mod = importlib.import_module(mod_name)
        except ModuleNotFoundError as exc:
            if exc.name == mod_name or mod_name.startswith(f"{exc.name}."):
                missing.append(mod_name)
                if allow_missing:
                    continue
                raise
            raise
        combined.addTests(loader.loadTestsFromModule(mod))

    return combined, missing


def _secret_bag() -> list[str]:
    bag: list[str] = []
    for k in ("AITOWN_ADMIN_TOKEN", "ADMIN_TOKEN", "AITOWN_LLM_API_KEY"):
        val = os.environ.get(k, "").strip()
        if val:
            bag.append(val)
    return bag


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)
    try:
        mode = resolve_mode(args.mode)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    try:
        suite, missing = load_tier_suites(args.tier, allow_missing=bool(args.list))
    except ModuleNotFoundError as exc:
        print(f"error: test module not found: {exc.name}", file=sys.stderr)
        return 2

    cases = _iter_test_cases(suite)
    if args.list:
        print(f"mode={mode} tier={args.tier} discovered={len(cases)}")
        for mod_name in missing:
            print(f"  [pending] {mod_name} (not yet created)")
        for case in cases:
            print(f"  {case.id()}")
        return 0

    if len(cases) == 0:
        print(f"error: 0 tests discovered for tier={args.tier}", file=sys.stderr)
        return 2

    t0 = time.monotonic()
    runner = unittest.TextTestRunner(verbosity=2 if args.verbose else 1)
    result = runner.run(suite)
    duration = time.monotonic() - t0

    secrets_list = _secret_bag()
    report: dict[str, Any] = {
        "mode": mode,
        "tier": args.tier,
        "ok": result.wasSuccessful(),
        "total": result.testsRun,
        "passed": max(
            0,
            result.testsRun - len(result.failures) - len(result.errors) - len(result.skipped),
        ),
        "failed": len(result.failures),
        "errors": len(result.errors),
        "skipped": len(result.skipped),
        "durationSec": round(duration, 3),
        "failures": [
            {"test": tc.id(), "detail": redact_secrets(tb, secrets_list)}
            for tc, tb in result.failures
        ],
        "errorsDetail": [
            {"test": tc.id(), "detail": redact_secrets(tb, secrets_list)}
            for tc, tb in result.errors
        ],
    }

    if args.json_report:
        out_path = Path(args.json_report)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
