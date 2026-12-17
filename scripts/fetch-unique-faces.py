#!/usr/bin/env python3
"""
Fetch unique AI-generated faces from https://thispersondoesnotexist.com/random-person.jpeg
for all 1,620 AI Town TV · Carolinas residents into public/faces/{1..1620}.jpg.

- Preserves existing valid faces in public/faces/ (recording their SHA-256 hashes).
- Deduplicates every downloaded image by SHA-256 so all 1,620 faces are 100% unique.
- Resizes cleanly to 256x256 high-quality JPEG (~18-25 KB each) via Pillow.
- Writes directly to both public/faces/ and dist/faces/ so live site gets faces immediately.
"""
import concurrent.futures
import hashlib
import io
import os
import shutil
import sys
import threading
import time
import urllib.request
from pathlib import Path
from PIL import Image

ROOT = Path.home() / "ai-town"
PUB_DIR = ROOT / "public" / "faces"
DIST_DIR = ROOT / "dist" / "faces"
BACKUP_DIR = Path("/tmp/aitown-faces-backup")
TOTAL = 1620
URL = "https://thispersondoesnotexist.com/random-person.jpeg"
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"

PUB_DIR.mkdir(parents=True, exist_ok=True)
DIST_DIR.mkdir(parents=True, exist_ok=True)

# Seed public/faces from existing backup/dist faces if not already present
for src_dir in (BACKUP_DIR, DIST_DIR):
    if src_dir.exists():
        for p in src_dir.glob("*.jpg"):
            dst = PUB_DIR / p.name
            if not dst.exists() and p.stat().st_size > 4000:
                shutil.copy2(p, dst)

seen_hashes = set()
hash_lock = threading.Lock()
missing = []

for ch in range(1, TOTAL + 1):
    fp = PUB_DIR / f"{ch}.jpg"
    if fp.exists() and fp.stat().st_size > 4000:
        h = hashlib.sha256(fp.read_bytes()).hexdigest()
        if h not in seen_hashes:
            seen_hashes.add(h)
            dist_fp = DIST_DIR / f"{ch}.jpg"
            if not dist_fp.exists():
                shutil.copy2(fp, dist_fp)
            continue
    missing.append(ch)

print(f"Existing unique faces: {len(seen_hashes)}/{TOTAL} | Missing to fetch: {len(missing)}", flush=True)
if not missing:
    print("ALL 1620 UNIQUE FACES READY!", flush=True)
    sys.exit(0)

done_count = 0
fail_count = 0
t0 = time.time()


def fetch_one(ch: int) -> bool:
    global done_count, fail_count
    for attempt in range(8):
        try:
            req = urllib.request.Request(
                f"{URL}?ch={ch}&t={time.time_ns()}",
                headers={"User-Agent": UA, "Cache-Control": "no-cache"},
            )
            with urllib.request.urlopen(req, timeout=15) as resp:
                raw = resp.read()
            if len(raw) < 10000 or not raw.startswith(b"\xff\xd8"):
                time.sleep(0.5 + attempt * 0.4)
                continue

            raw_hash = hashlib.sha256(raw).hexdigest()
            img = Image.open(io.BytesIO(raw)).convert("RGB")
            img = img.resize((256, 256), Image.Resampling.LANCZOS)
            out = io.BytesIO()
            img.save(out, format="JPEG", quality=84, optimize=True, progressive=True)
            out_bytes = out.getvalue()
            out_hash = hashlib.sha256(out_bytes).hexdigest()

            with hash_lock:
                if raw_hash in seen_hashes or out_hash in seen_hashes:
                    # Rare duplicate from CDN cache — wait briefly and retry
                    time.sleep(0.6)
                    continue
                seen_hashes.add(raw_hash)
                seen_hashes.add(out_hash)
                (PUB_DIR / f"{ch}.jpg").write_bytes(out_bytes)
                (DIST_DIR / f"{ch}.jpg").write_bytes(out_bytes)
                done_count += 1
                if done_count % 50 == 0 or done_count == len(missing):
                    elapsed = time.time() - t0
                    rate = done_count / max(elapsed, 0.1)
                    eta = (len(missing) - done_count) / max(rate, 0.01)
                    print(
                        f"Progress: {done_count}/{len(missing)} fetched "
                        f"({TOTAL - len(missing) + done_count}/{TOTAL} total) | "
                        f"{rate:.1f}/s | ETA {eta:.0f}s",
                        flush=True,
                    )
            time.sleep(0.18)
            return True
        except Exception as e:
            time.sleep(0.8 + attempt * 0.6)
    with hash_lock:
        fail_count += 1
    return False


with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
    list(ex.map(fetch_one, missing))

final_count = len(list(PUB_DIR.glob("*.jpg")))
print(f"DONE! Total faces in public/faces: {final_count}/{TOTAL} | Failed: {fail_count} | Elapsed: {time.time() - t0:.1f}s", flush=True)
