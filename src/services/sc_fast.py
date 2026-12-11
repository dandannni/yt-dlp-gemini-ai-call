"""Fast SoundCloud song pick: search, rank, and resolve only the best match.

`yt-dlp -g scsearch6:<query>` resolves the stream of all 6 results (one track lookup plus up to
6 format lookups each, about 40 API calls) before the server can rank them. This script asks
SoundCloud for the 6 results once, ranks them by title and length with the same rules as
scoreSoundCloudCandidate() in music.js, and resolves only the winner (falling back to the next
one if the winner is DRM-protected or only a 30s preview). It runs in one Python process, so
yt-dlp's slow start-up on the small server is paid once.

Usage: python3 src/services/sc_fast.py "<query>" [count]
Prints one JSON line: {"title", "duration", "url", "webpage_url", "picks"} or {"error"}.
"""
import json
import re
import sys
import time
import unicodedata

T0 = time.monotonic()
TIMINGS = []


def mark(label):
    """Record how long each step took (the server logs it, to see where a slow pick spends its time)."""
    t = round(time.monotonic() - T0, 1)
    TIMINGS.append(f"{label} {t}s")
    print(f"[sc_fast] {t}s {label}", file=sys.stderr, flush=True)

VARIANT_WORDS = ["remix", "dj", "cover", "edit", "mashup", "bootleg", "nightcore", "sped up", "speed up",
                 "slowed", "reverb", "8d", "karaoke", "instrumental", "breakbeat", "flip", "rework", "live", "acoustic", "piano",
                 "lofi", "lo-fi", "tiktok", "mix", "version", "original by", "type beat", "bass boosted"]
STOP_WORDS = {"by", "the", "and", "ft", "feat"}
MAX_RESOLVE_TRIES = 3


def norm(text):
    t = unicodedata.normalize("NFD", str(text or ""))
    t = "".join(c for c in t if not unicodedata.combining(c)).lower()
    t = re.sub(r"[^a-z0-9֐-׿\s-]", " ", t)
    t = re.sub(r"\s+", " ", t).strip()
    return f" {t} "


def score(query, title, duration, url=""):
    """Same rules as scoreSoundCloudCandidate() in music.js."""
    q = norm(query)
    t = norm(title)
    words = [w for w in q.strip().split(" ") if len(w) >= 2 and w not in STOP_WORDS]
    s = 0
    for w in words:
        if f" {w} " in t or w in t:
            s += 10
    for v in VARIANT_WORDS:
        if f" {v} " in t and f" {v} " not in q:
            s -= 15
    if "/preview/" in str(url or ""):
        s -= 40
    d = float(duration or 0)
    if d:
        if d < 60:
            s -= 30
        elif d > 600:
            s -= 15
        elif 120 <= d <= 330:
            s += 5
    return s


def is_preview(info):
    url = str(info.get("url") or "")
    fmt = str(info.get("format_id") or "")
    return "preview" in fmt or "/preview/" in url or re.search(r"/(?:preview|playlist)/0/30/", url) is not None


def main():
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        print(json.dumps({"error": "missing query"}))
        return 2
    query = sys.argv[1].strip()
    count = max(1, min(10, int(sys.argv[2]) if len(sys.argv) > 2 else 6))

    mark("python started")
    import yt_dlp
    mark("yt-dlp loaded")

    base = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "skip_download": True,
        "nocheckcertificate": True,
        "socket_timeout": 10,
        "source_address": "0.0.0.0",  # --force-ipv4
    }
    try:
        with yt_dlp.YoutubeDL({**base, "extract_flat": "in_playlist"}) as ydl:
            result = ydl.extract_info(f"scsearch{count}:{query}", download=False)
    except Exception as exc:
        print(json.dumps({"error": f"search failed: {str(exc)[:160]}"}))
        return 1
    mark("searched")
    entries = [e for e in (result or {}).get("entries") or [] if e and e.get("url")]
    if not entries:
        print(json.dumps({"error": "no SoundCloud results"}))
        return 1

    ranked = sorted(
        ({"title": e.get("title") or query, "duration": e.get("duration") or 0, "url": e["url"], "order": i}
         for i, e in enumerate(entries)),
        key=lambda c: (-score(query, c["title"], c["duration"]), c["order"]),
    )
    picks = [[score(query, c["title"], c["duration"]), c["title"][:40]] for c in ranked[:4]]

    preview = None
    errors = []
    with yt_dlp.YoutubeDL({**base, "format": "bestaudio/best", "noplaylist": True}) as ydl:
        for cand in ranked[:MAX_RESOLVE_TRIES]:
            try:
                info = ydl.extract_info(cand["url"], download=False)
                mark("resolved a track")
            except Exception as exc:  # DRM-protected, geo-blocked, removed...
                mark("track failed")
                errors.append(str(exc)[:120])
                continue
            url = info.get("url")
            if not url:
                continue
            found = {
                "title": info.get("title") or cand["title"],
                "duration": info.get("duration") or cand["duration"] or 0,
                "url": url,
                "webpage_url": info.get("webpage_url") or cand["url"],
                "picks": picks,
                "timings": TIMINGS,
            }
            if is_preview(info):
                preview = preview or found
                continue
            print(json.dumps(found))
            return 0

    if preview:
        print(json.dumps({**preview, "preview": True}))
        return 0
    print(json.dumps({"error": "; ".join(errors) or "no playable SoundCloud stream", "picks": picks, "timings": TIMINGS}))
    return 1


if __name__ == "__main__":
    sys.exit(main())
