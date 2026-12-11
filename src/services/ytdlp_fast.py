"""yt-dlp with YouTube's preprocessed-player cache turned on.

Solving YouTube's JS challenge means parsing a ~2.5 MB player script in node.
yt-dlp can cache the parsed ("preprocessed") player, but ships with that cache
off because the files are large and never cleaned up. On a tiny CPU the parse is
most of the lookup time, so this wrapper turns the cache on and keeps only the
newest few cached players.

Usage: python3 src/services/ytdlp_fast.py <normal yt-dlp arguments>
"""
import os
import sys

KEEP_NEWEST = 2


def prune_player_cache():
    root = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    folder = os.path.join(root, "yt-dlp", "challenge-solver")
    try:
        files = [os.path.join(folder, f) for f in os.listdir(folder)]
    except OSError:
        return
    files = [f for f in files if os.path.isfile(f)]
    files.sort(key=os.path.getmtime, reverse=True)
    for old in files[KEEP_NEWEST:]:
        try:
            os.remove(old)
        except OSError:
            pass


def main():
    prune_player_cache()
    try:
        from yt_dlp.extractor.youtube.jsc._builtin.ejs import EJSBaseJCP
        EJSBaseJCP._ENABLE_PREPROCESSED_PLAYER_CACHE = True
        print("[ytdlp_fast] preprocessed player cache ON", file=sys.stderr, flush=True)
    except Exception as exc:  # yt-dlp moved things: still work, just without the cache
        print(f"[ytdlp_fast] preprocessed player cache unavailable: {exc}", file=sys.stderr)
    import yt_dlp
    yt_dlp.main()


if __name__ == "__main__":
    main()
