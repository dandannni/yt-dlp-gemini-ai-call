#!/usr/bin/env python3
"""Save Cleo Abram's newest YouTube videos as audio, for the phone app.

Render's IP is blocked by YouTube, so this runs on GitHub Actions instead. It keeps
a GitHub release (tag "huge-audio") with:
  - <videoId>.mp3        one small mono MP3 per video
  - episodes.json        the list the call app reads, newest first
  - last-run.json        what the last run did (for debugging)

Needs: yt-dlp, ffmpeg, the gh CLI with GH_TOKEN, and GITHUB_REPOSITORY.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone

CHANNEL_URL = os.environ.get("HUGE_CHANNEL_URL", "https://www.youtube.com/@CleoAbram/videos")
TAG = os.environ.get("HUGE_RELEASE_TAG", "huge-audio")
KEEP = int(os.environ.get("HUGE_KEEP", "25"))          # episodes kept in the release
SCAN = int(os.environ.get("HUGE_SCAN", "15"))          # newest videos checked each run
MAX_NEW = int(os.environ.get("HUGE_MAX_NEW", "6"))     # downloads per run
MIN_SECONDS = 120                                      # skip Shorts and teasers
REPO = os.environ["GITHUB_REPOSITORY"]

log = {"startedAt": datetime.now(timezone.utc).isoformat(), "added": [], "errors": []}


def run(cmd, check=True, capture=True):
    print("+", " ".join(cmd), flush=True)
    res = subprocess.run(cmd, text=True, capture_output=capture)
    if check and res.returncode != 0:
        raise RuntimeError(f"{cmd[0]} exit {res.returncode}: {(res.stderr or '')[-800:]}")
    return res


def gh(*args, check=True):
    return run(["gh", *args], check=check)


def ensure_release():
    if gh("release", "view", TAG, "-R", REPO, check=False).returncode != 0:
        gh("release", "create", TAG, "-R", REPO, "--title", "Huge If True audio (auto)",
           "--notes", "Audio of Cleo Abram's newest videos, refreshed by the huge-audio workflow. Do not edit by hand.",
           "--latest=false")


def release_assets():
    out = gh("release", "view", TAG, "-R", REPO, "--json", "assets").stdout
    return {a["name"] for a in json.loads(out).get("assets", [])}


def load_episodes(workdir, assets):
    if "episodes.json" not in assets:
        return []
    gh("release", "download", TAG, "-R", REPO, "-p", "episodes.json", "-D", workdir, "--clobber")
    with open(os.path.join(workdir, "episodes.json"), encoding="utf-8") as f:
        return json.load(f).get("episodes", [])


def upload(path):
    gh("release", "upload", TAG, path, "-R", REPO, "--clobber")


YTDLP_BASE = ["yt-dlp", "--no-warnings", "--js-runtimes", "node"]
PROXY = os.environ.get("HUGE_PROXY", "")
log["proxy"] = bool(PROXY)


def ytdlp(args):
    """Through WARP when it is up; on a block, once more on the other route."""
    routes = [["--proxy", PROXY], []] if PROXY else [[]]
    last = None
    for route in routes:
        try:
            return run(YTDLP_BASE + route + args)
        except RuntimeError as err:
            last = err
            if "not a bot" not in str(err) and "403" not in str(err):
                raise
    raise last


def list_channel():
    out = ytdlp(["--flat-playlist", "-J", "--playlist-end", str(SCAN), CHANNEL_URL]).stdout
    return json.loads(out).get("entries", []) or []


def video_info(video_id):
    out = ytdlp(["-J", "--skip-download", f"https://www.youtube.com/watch?v={video_id}"]).stdout
    return json.loads(out)


def download_audio(video_id, workdir):
    target = os.path.join(workdir, f"{video_id}.%(ext)s")
    ytdlp([
        "-f", "bestaudio/best", "-x", "--audio-format", "mp3",
        "--postprocessor-args", "ExtractAudio:-ac 1 -b:a 64k",
        "-o", target, f"https://www.youtube.com/watch?v={video_id}",
    ])
    path = os.path.join(workdir, f"{video_id}.mp3")
    if not os.path.exists(path) or os.path.getsize(path) < 50_000:
        raise RuntimeError("audio file missing or too small")
    return path


def main():
    workdir = tempfile.mkdtemp(prefix="huge-")
    ensure_release()
    assets = release_assets()
    episodes = load_episodes(workdir, assets)
    known = {e["id"] for e in episodes}

    entries = list_channel()
    log["seen"] = [e.get("id") for e in entries]
    new_count = 0
    for entry in entries:
        vid = entry.get("id")
        if not vid or vid in known:
            continue
        if entry.get("duration") and entry["duration"] < MIN_SECONDS:
            continue
        if new_count >= MAX_NEW:
            break
        try:
            info = video_info(vid)
            if (info.get("duration") or 0) < MIN_SECONDS or info.get("live_status") in ("is_live", "is_upcoming"):
                continue
            path = download_audio(vid, workdir)
            upload(path)
            ts = info.get("timestamp") or info.get("release_timestamp")
            if ts:
                published = datetime.fromtimestamp(ts, timezone.utc).isoformat()
            elif info.get("upload_date"):
                published = datetime.strptime(info["upload_date"], "%Y%m%d").replace(tzinfo=timezone.utc).isoformat()
            else:
                published = datetime.now(timezone.utc).isoformat()
            episodes.append({
                "id": vid,
                "title": info.get("title") or entry.get("title") or "Episode",
                "description": (info.get("description") or "")[:1500],
                "published": published,
                "duration": info.get("duration"),
                "file": f"{vid}.mp3",
            })
            known.add(vid)
            new_count += 1
            log["added"].append(vid)
            time.sleep(5)  # be gentle with YouTube
        except Exception as err:  # keep going with the next video
            print(f"!! {vid}: {err}", file=sys.stderr, flush=True)
            log["errors"].append({"id": vid, "error": str(err)[-500:]})

    episodes.sort(key=lambda e: e.get("published") or "", reverse=True)
    dropped, episodes = episodes[KEEP:], episodes[:KEEP]

    ep_path = os.path.join(workdir, "episodes.json")
    with open(ep_path, "w", encoding="utf-8") as f:
        json.dump({"updatedAt": datetime.now(timezone.utc).isoformat(), "channel": CHANNEL_URL,
                   "episodes": episodes}, f, ensure_ascii=False, indent=1)
    upload(ep_path)

    for e in dropped:
        if e.get("file"):
            gh("release", "delete-asset", TAG, e["file"], "-R", REPO, "-y", check=False)

    log["finishedAt"] = datetime.now(timezone.utc).isoformat()
    log["total"] = len(episodes)
    log_path = os.path.join(workdir, "last-run.json")
    with open(log_path, "w", encoding="utf-8") as f:
        json.dump(log, f, indent=1)
    upload(log_path)
    print(json.dumps(log, indent=1))
    # Fail the run (so it shows red) only when YouTube refused everything we tried.
    if log["errors"] and not log["added"]:
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except Exception as err:
        log["errors"].append({"fatal": str(err)[-800:]})
        try:
            path = os.path.join(tempfile.gettempdir(), "last-run.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump(log, f, indent=1)
            upload(path)
        except Exception:
            pass
        raise
