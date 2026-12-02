"""AI Town (aitown.tv) Wave 3 pure-stdlib E2E test package."""

from __future__ import annotations

from pathlib import Path

E2E_ROOT = Path(__file__).resolve().parent
REPO_ROOT = E2E_ROOT.parent.parent

INTERNAL_DOMAIN = "aitown.tv"
CHARACTER_COUNT = 1620
DEFAULT_TEST_CHANNELS: tuple[int, ...] = (110, 111, 442, 500, 1100)

TIER_MODULES: dict[str, str] = {
    "1": "test_tier1_features",
    "2": "test_tier2_boundaries",
    "3": "test_tier3_pairwise",
    "4": "test_tier4_scenarios",
}

WAVE3_FEATURES: dict[str, str] = {
    "R1.1": "Live LLM Wiring (mikee-eq & Computer Worker)",
    "R1.2": "Unified Mind Sync (IDENTITY.md <-> Convex geoMemories)",
    "R1.3": "Auto-Grounded locationHistory -> # A Extractor & /admin UI",
    "R1.4": "Real Carolinas Local Feeds (NWS, NCDOT/SCDOT, Local RSS)",
    "R1.5": "Inbound @aitown.tv -> Stalwart IMAP Mirror & 1-Click Reply",
    "R1.6": "Neighbor/Hub-Aware Peer Email Graph",
    "R1.7": "Cohort Onboarding, Per-Character Proxy Resolver & mail.aitown.tv TLS",
    "R1.8": "Unified /admin-api/overview KPIs & LLM Latency/Fallback Telemetry",
}

__all__ = [
    "CHARACTER_COUNT",
    "DEFAULT_TEST_CHANNELS",
    "E2E_ROOT",
    "INTERNAL_DOMAIN",
    "REPO_ROOT",
    "TIER_MODULES",
    "WAVE3_FEATURES",
]
