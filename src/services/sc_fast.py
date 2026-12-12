"""Fast SoundCloud song pick: search, rank, and resolve only the best match.

`yt-dlp -g scsearch6:<query>` resolves the stream of all 6 results (one track lookup plus up to
6 format lookups each, about 40 API calls) before the server can rank them. This script asks
SoundCloud for the 6 results once, ranks them by title, uploader, length and plays with the same
rules as scoreSongCandidate() in songFilter.js, and resolves only the winner (falling back to the
next one if the winner is DRM-protected or only a 30s preview: previews are never returned). It
runs in one Python process, so yt-dlp's slow start-up on the small server is paid once.

Usage: python3 src/services/sc_fast.py "<query>" [count] [query to rank by]
Ranking rules: song_filter_rules.json (shared with songFilter.js).
Prints one JSON line: {"title", "duration", "url", "webpage_url", "picks"} or {"error"}.
"""
import json
import math
import os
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

RULES_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "song_filter_rules.json")
with open(RULES_PATH, encoding="utf-8") as fh:
    RULES = json.load(fh)
MAX_RESOLVE_TRIES = 3


def norm(text):
    """Same as normalizeForMatch() in songFilter.js."""
    t = unicodedata.normalize("NFD", str(text or ""))
    t = "".join(c for c in t if not unicodedata.category(c).startswith("M")).lower()
    t = re.sub(r"[^a-z0-9\u05d0-\u05ea\s]", " ", t)
    t = re.sub(r"\s+", " ", t).strip()
    return f" {t} "


def has_term(text, term):
    t = norm(term).strip()
    if not t:
        return False
    if f" {t} " in text:
        return True
    if re.search(r"[\u0590-\u05ff]", t):
        return re.search(f" [{RULES['hebrewPrefixes']}]{{1,2}}{re.escape(t)} ", text) is not None
    return False


def variant_groups(text, groups=None):
    t = norm(text)
    for phrase in RULES["neutralPhrases"]:
        p = norm(phrase).strip()
        if p:
            t = t.replace(f" {p} ", " ")
    names = groups if groups is not None else list(RULES["variantGroups"].keys())
    return [g for g in names if any(has_term(t, term) for term in RULES["variantGroups"][g])]


def word_in(text, w):
    return f" {w} " in text or (len(w) >= 3 and w in text)


def score(query, title, duration, url="", uploader="", plays=0):
    """Same rules as scoreSongCandidate() in songFilter.js."""
    P = RULES["points"]
    q = norm(query)
    t = norm(title)
    up = norm(uploader)
    stop = set(RULES["stopWords"])
    words = [w for w in q.strip().split(" ") if len(w) >= 2 and w not in stop]
    asked = set(variant_groups(query))

    s = 0
    found = 0
    uploader_hit = False
    for w in words:
        if word_in(t, w):
            s += P["titleWord"]
            found += 1
        elif up.strip() and word_in(up, w):
            uploader_hit = True
            found += 1
    if uploader_hit:
        s += P["uploaderMatch"]
    if words and found == len(words):
        s += P["allWordsFound"]

    for g in variant_groups(title):
        if g not in asked:
            s += P["variantTitle"]
    for g in variant_groups(uploader, RULES["uploaderGroups"]):
        if g not in asked:
            s += P["variantUploader"]
    if any(has_term(t, b) and not has_term(q, b) for b in RULES["bonusWords"]):
        s += P["bonus"]

    if is_preview({"url": url}):
        s += P["preview"]

    d = float(duration or 0)
    if d:
        if d < 60:
            s += P["durationUnder60"]
        elif d < 90:
            s += P["durationUnder90"]
        elif d > 900:
            s += P["durationOver900"]
        elif d > 600:
            s += P["durationOver600"]
        elif d <= 480:
            s += P["durationNormal"]

    n = float(plays or 0)
    if n > 0:
        s += min(P["playsMax"], math.floor(math.log10(n + 1) * P["playsPerTenfold"] + 0.5))
    return s


def is_preview(info):
    """Same as isSoundCloudPreviewUrl() in songFilter.js, plus yt-dlp's preview format ids."""
    url = str(info.get("url") or "")
    fmt = str(info.get("format_id") or "")
    return ("preview" in fmt
            or re.match(r"https?://[^/?#]*preview[^/?#]*/", url, re.I) is not None
            or re.search(r"/preview/", url, re.I) is not None
            or re.search(r"/(?:preview|playlist)/0/30/", url) is not None)


def main():
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        print(json.dumps({"error": "missing query"}))
        return 2
    query = sys.argv[1].strip()
    count = max(1, min(10, int(sys.argv[2]) if len(sys.argv) > 2 else 6))
    rank_query = sys.argv[3].strip() if len(sys.argv) > 3 and sys.argv[3].strip() else query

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

    cands = []
    for i, e in enumerate(entries):
        c = {"title": e.get("title") or query, "duration": e.get("duration") or 0, "url": e["url"], "order": i,
             "uploader": e.get("uploader") or "", "plays": e.get("view_count") or 0}
        c["score"] = score(rank_query, c["title"], c["duration"], c["url"], c["uploader"], c["plays"])
        cands.append(c)
    ranked = sorted(cands, key=lambda c: (-c["score"], c["order"]))
    picks = [[c["score"], c["title"][:40]] for c in ranked[:4]]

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
                preview = True
                mark("skipped a 30s preview")
                continue
            print(json.dumps(found))
            return 0

    # A 30-second preview is never played as the song
    if preview:
        errors.append("only 30s previews found")
    print(json.dumps({"error": "; ".join(errors) or "no playable SoundCloud stream", "picks": picks, "timings": TIMINGS}))
    return 1


if __name__ == "__main__":
    sys.exit(main())
