import { spawn } from "child_process";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { CONFIG } from "../config.js";
import { findMatchingTrackInGridFS, listGridFSTracks, getUser } from "../db.js";
import { recordFailure } from "./logger.js";
import { findCachedSong, recordSongPlay, songCacheFilename, enforceDiskLimit } from "./songCache.js";
import { startSongRender } from "./songStream.js";
import { getWarpProxyUrl, ytDlpProxyArgs } from "./warp.js";
import { rankSongCandidates, scoreSongCandidate, isSoundCloudPreviewUrl, looksLikePreviewAudio } from "./songFilter.js";

export const musicQueue = new Map();

// ==============================================================================
// Optional YouTube cookies (gets past "Sign in to confirm you're not a bot" on Render's IPs)
// Set ONE of:
//   - a Render Secret File named youtube_cookies.txt (read from /etc/secrets/youtube_cookies.txt)
//   - YOUTUBE_COOKIES_FILE = path to a Netscape cookies.txt
//   - YOUTUBE_COOKIES = the cookies.txt text itself, or that text base64-encoded
// With no cookies set, nothing changes.
// ==============================================================================
const YT_COOKIE_RUNTIME_PATH = path.join("/tmp", "yt_cookies_runtime.txt");
let ytCookiePathCache;

function readYouTubeCookieText() {
    const candidates = [process.env.YOUTUBE_COOKIES_FILE, "/etc/secrets/youtube_cookies.txt"].filter(Boolean);
    for (const file of candidates) {
        try {
            if (fs.existsSync(file)) {
                const text = fs.readFileSync(file, "utf8");
                if (text.trim()) return text;
            }
        } catch (_) {}
    }
    const raw = (process.env.YOUTUBE_COOKIES || "").trim();
    if (!raw) return "";
    if (/\t/.test(raw) || raw.startsWith("#")) return raw.replace(/\\n/g, "\n");
    try {
        const decoded = Buffer.from(raw, "base64").toString("utf8");
        if (/\t/.test(decoded)) return decoded;
    } catch (_) {}
    return raw;
}

/**
 * Returns a writable cookies.txt path, or null when no cookies are configured.
 * yt-dlp rewrites the cookie file it is given, so it gets a copy in /tmp
 * (Render secret files are read-only).
 */
export function getYouTubeCookiePath() {
    if (ytCookiePathCache !== undefined) return ytCookiePathCache;
    ytCookiePathCache = null;
    try {
        let text = readYouTubeCookieText();
        if (text && text.includes("youtube.com")) {
            if (!text.startsWith("# Netscape HTTP Cookie File") && !text.startsWith("# HTTP Cookie File")) {
                text = "# Netscape HTTP Cookie File\n" + text;
            }
            fs.writeFileSync(YT_COOKIE_RUNTIME_PATH, text.endsWith("\n") ? text : text + "\n", { mode: 0o600 });
            ytCookiePathCache = YT_COOKIE_RUNTIME_PATH;
            console.log("[Music] 🍪 YouTube cookies loaded: YouTube requests will be signed in.");
        } else if (text) {
            console.warn("[Music] ⚠️ YouTube cookies are set but contain no youtube.com cookies; ignoring them.");
        }
    } catch (e) {
        console.warn(`[Music] ⚠️ Could not load YouTube cookies: ${e.message}`);
    }
    return ytCookiePathCache;
}

/**
 * yt-dlp args for a YouTube request. Without cookies, the given player-client args are used as before.
 * With cookies, the iOS/Android clients are dropped (they can't use cookies): the first attempt uses
 * yt-dlp's default clients and later attempts use tv + mweb.
 */
// Signed-in default clients are tv_downgraded + web, and each needs its own JS-challenge solve
// (21s + 14s on the free plan's CPU). tv_downgraded alone gives the audio formats, so one solve.
const YT_SIGNED_IN_CLIENT = process.env.YOUTUBE_PLAYER_CLIENT || "tv_downgraded";

// Through Cloudflare WARP (see warp.js) YouTube doesn't ask for sign-in, so no cookies are needed
// (the old ones got flagged). The first attempt uses the visionOS client: it needs no JS-challenge
// solve and no PO token, so a lookup takes seconds instead of 20+. The retry uses yt-dlp's own
// default clients. Set WARP_WITH_COOKIES=on to keep sending the cookies through WARP too.
const YT_WARP_FAST_CLIENT = process.env.YOUTUBE_WARP_CLIENT || "visionos";

/** True when YouTube lookups send the cookie file. */
export function youtubeUsesCookies() {
    if (!getYouTubeCookiePath()) return false;
    return !getWarpProxyUrl() || String(process.env.WARP_WITH_COOKIES || "").toLowerCase() === "on";
}

export function youtubeArgs(clientArgs = [], attempt = 0) {
    const proxyArgs = ytDlpProxyArgs();
    if (youtubeUsesCookies()) {
        const cookiePath = getYouTubeCookiePath();
        return attempt === 0
            ? [...proxyArgs, "--cookies", cookiePath, "--extractor-args", `youtube:player_client=${YT_SIGNED_IN_CLIENT}`]
            : [...proxyArgs, "--cookies", cookiePath, "--extractor-args", "youtube:player_client=tv,mweb"];
    }
    if (proxyArgs.length) {
        return attempt === 0
            ? [...proxyArgs, "--extractor-args", `youtube:player_client=${YT_WARP_FAST_CLIENT}`]
            : proxyArgs; // yt-dlp's default clients
    }
    return clientArgs;
}

/** Short label for the logs: how YouTube is being reached. */
function youtubeModeLabel() {
    const warp = getWarpProxyUrl() ? "via WARP" : "direct";
    return youtubeUsesCookies() ? `signed in with cookies, ${warp}` : getWarpProxyUrl() ? `${YT_WARP_FAST_CLIENT} client, via WARP` : "iOS/Android client, direct";
}

// yt-dlp starts a node child to solve YouTube's JS challenge. Killing only yt-dlp leaves that
// node process eating the tiny Render CPU, which made the SoundCloud fallback take 24s.
// So YouTube lookups run in their own process group and the whole group is killed.
// ytdlp_fast.py (next to this file) = yt-dlp with the preprocessed-player cache on, so YouTube's JS
// challenge doesn't re-parse the 2.5 MB player script on every lookup (most of the time on a small CPU).
const YTDLP_FAST_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "ytdlp_fast.py");
const HAS_YTDLP_FAST = fs.existsSync(YTDLP_FAST_SCRIPT);

function youtubeCommand(args) {
    return HAS_YTDLP_FAST ? ["python3", [YTDLP_FAST_SCRIPT, ...args]] : [getYtDlpBinary(), args];
}

function spawnYtDlpGroup(args, { lowPriority = false } = {}) {
    const [cmd, cmdArgs] = youtubeCommand(args);
    // Low priority (nice 19): a slow YouTube JS-challenge solve must not starve the
    // SoundCloud backup or the FFmpeg stream the caller is listening to.
    if (lowPriority && process.platform === "linux") {
        return spawn("nice", ["-n", "19", cmd, ...cmdArgs], { detached: true });
    }
    return spawn(cmd, cmdArgs, { detached: true });
}

/**
 * Warm YouTube's solver cache so a caller's first song doesn't pay for parsing the player:
 * once shortly after boot (cold, then warm, both timed in the logs) and again every 3 hours,
 * since YouTube changes its player every few days. Only runs when YouTube cookies are set.
 */
const YT_WARMUP_URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
let ytWarmupRunning = false;

function runYouTubeWarmupOnce(label) {
    return new Promise((resolve) => {
        if (!youtubeUsesCookies()) return resolve(null);
        const start = Date.now();
        const warmArgs = [
            "--no-playlist", "--force-ipv4", "--socket-timeout", "15", "--verbose",
            ...youtubeArgs([], 0), "-f", "bestaudio/ba/b/best", "-g", YT_WARMUP_URL
        ];
        console.log(`[Music] 🔥 YouTube warm-up (${label}) starting: ${youtubeCommand(warmArgs)[0]} ${HAS_YTDLP_FAST ? YTDLP_FAST_SCRIPT : "(plain yt-dlp, fast script missing)"}`);
        const child = spawnYtDlpGroup(warmArgs, { lowPriority: true });
        let stderr = "";
        let stdout = "";
        const timeline = []; // [seconds since start, yt-dlp line] to see where the time goes
        let partial = "";
        child.stdout.on("data", d => { stdout += d.toString(); });
        child.stderr.on("data", d => {
            const text = d.toString();
            if (stderr.length < 200000) stderr += text;
            partial += text;
            const parts = partial.split(/\r?\n/);
            partial = parts.pop();
            const t = ((Date.now() - start) / 1000).toFixed(1);
            for (const line of parts) if (line.trim() && timeline.length < 120) timeline.push(`${t}s ${line.slice(0, 150)}`);
        });
        const timer = setTimeout(() => killProcessGroup(child), 240000);
        child.on("close", (code) => {
            clearTimeout(timer);
            const secs = ((Date.now() - start) / 1000).toFixed(1);
            const ok = code === 0 && /https?:\/\//.test(stdout);
            const usedCache = /preprocessed/i.test(stderr) ? " (log mentions preprocessed player)" : "";
            console.log(`[Music] 🔥 YouTube warm-up (${label}) ${ok ? "OK" : `failed, exit ${code}`} in ${secs}s${usedCache}${ok ? "" : `. Last yt-dlp lines:\n${ytDlpTail(stderr)}`}`);
            console.log(`[Music] 🔥 Warm-up (${label}) timeline:\n    ${timeline.filter(l => !/\[debug\] (Proxy map|Request Handlers|Plugin directories|Loaded \d+ extractors|Optional libraries|Python |exe versions|Encodings|yt-dlp version|Lazy loading)/.test(l)).join("\n    ")}`);
            resolve(ok ? Number(secs) : null);
        });
        child.on("error", () => { clearTimeout(timer); resolve(null); });
    });
}

async function runYouTubeWarmup() {
    if (ytWarmupRunning || !youtubeUsesCookies()) return;
    ytWarmupRunning = true;
    try {
        await runYouTubeWarmupOnce("cold");
        await runYouTubeWarmupOnce("warm");
    } finally {
        ytWarmupRunning = false;
    }
}

export function startYouTubeWarmup() {
    if (process.env.NODE_ENV === "test") return;
    setTimeout(() => { runYouTubeWarmup().catch(() => {}); }, 45000).unref?.();
    setInterval(() => { runYouTubeWarmup().catch(() => {}); }, 3 * 60 * 60 * 1000).unref?.();
}

// Signed-in lookups that miss the call's deadline keep running in the background (one at a time)
// so the result is cached for the next request and yt-dlp's solver cache gets warm.
const YOUTUBE_BACKGROUND_MAX_MS = 180000;
let backgroundYouTubeChild = null;

function killProcessGroup(child) {
    try { process.kill(-child.pid, "SIGKILL"); } catch (_) {
        try { child.kill("SIGKILL"); } catch (_) {}
    }
}

// Last few yt-dlp stderr lines, trimmed, with cookie values and long URLs shortened
function ytDlpTail(stderr, count = 8) {
    const lines = (stderr || "").trim().split(/\r?\n/).filter(Boolean);
    if (!lines.length) return "    (no output)";
    return lines.slice(-count)
        .map(l => "    " + l.replace(/https?:\/\/\S{60,}/g, m => m.slice(0, 60) + "...").slice(0, 220))
        .join("\n");
}

function isFallbackClient(clientArgs = []) {
    return clientArgs.some(a => typeof a === "string" && a.includes("embedded"));
}

// In-memory stream URL cache (avoids re-resolving popular songs)
const streamUrlCache = new Map();
const ytVideoStreamCache = new Map();
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Extracts direct playable audio URL for a specific YouTube video URL (for Audio YouTube feeds)
 */
export async function resolveYouTubeAudioStream(videoUrl) {
    if (!videoUrl) return videoUrl;
    const cached = ytVideoStreamCache.get(videoUrl);
    if (cached && (Date.now() - cached.timestamp < 30 * 60 * 1000)) {
        return cached.streamUrl;
    }

    const clientsToTry = [
        ["--extractor-args", "youtube:player_client=ios,android,tv"],
        ["--extractor-args", "youtube:player_client=tv_embedded,web_embedded"]
    ];

    for (const clientArgs of clientsToTry) {
        try {
            const directUrl = await new Promise((resolve, reject) => {
                const args = [
                    "--no-playlist",
                    "--no-check-certificates",
                    "--force-ipv4",
                    "--socket-timeout", "10",
                    ...youtubeArgs(clientArgs, isFallbackClient(clientArgs) ? 1 : 0),
                    "-f", "bestaudio/ba/b/best",
                    "-g",
                    videoUrl
                ];
                const child = spawnYtDlpGroup(args);
                let out = "";
                let err = "";
                const timer = setTimeout(() => {
                    killProcessGroup(child);
                    reject(new Error("yt-dlp timeout"));
                }, 14000);
                child.stdout.on("data", d => { out += d.toString(); });
                child.stderr.on("data", d => { err += d.toString(); });
                child.on("close", (code) => {
                    clearTimeout(timer);
                    const lines = out.trim().split(/\r?\n/).filter(Boolean);
                    const url = lines.find(l => l.startsWith("http://") || l.startsWith("https://"));
                    if (code === 0 && url) resolve(url);
                    else reject(new Error((err || "").slice(-120) || `yt-dlp exit ${code}`));
                });
                child.on("error", (e) => { clearTimeout(timer); reject(e); });
            });
            if (directUrl) {
                ytVideoStreamCache.set(videoUrl, { streamUrl: directUrl, timestamp: Date.now() });
                return directUrl;
            }
        } catch (e) {
            console.warn(`[Music/YouTube] ⚠️ yt-dlp client failed for ${videoUrl}:`, e.message);
        }
    }

    recordFailure("YOUTUBE_YTDLP", `Failed resolving audio stream for YouTube video`, { detail: videoUrl });
    return videoUrl;
}

let resolvedYtDlpPath = "yt-dlp";

export function getYtDlpBinary() {
    const candidates = [
        path.resolve("bin/yt-dlp"),
        path.resolve("bin/yt-dlp.exe"),
        resolvedYtDlpPath,
        "yt-dlp"
    ];
    for (const c of candidates) {
        if (c !== "yt-dlp" && fs.existsSync(c)) return c;
    }
    return resolvedYtDlpPath || "yt-dlp";
}

export async function ensureYtDlpBinary() {
    if (process.platform !== "linux") return getYtDlpBinary();
    const localBinDir = path.resolve("bin");
    const localBinPath = path.resolve(localBinDir, "yt-dlp");
    if (fs.existsSync(localBinPath)) {
        resolvedYtDlpPath = localBinPath;
        return localBinPath;
    }

    try {
        const { execSync } = await import("child_process");
        execSync("which yt-dlp", { stdio: "ignore" });
        return "yt-dlp";
    } catch (_) {}

    try {
        if (!fs.existsSync(localBinDir)) fs.mkdirSync(localBinDir, { recursive: true });
        console.log("[Music] 📥 Downloading standalone yt-dlp binary for pure Node environment...");
        // Same pinned version as requirements.txt, never a moving "latest nightly"
        const version = getPinnedYtDlpVersion();
        console.log(`[Music] 📥 Pinned yt-dlp version: ${version}`);
        const res = await fetch(`https://github.com/yt-dlp/yt-dlp/releases/download/${version}/yt-dlp`, {
            headers: { "User-Agent": "Mozilla/5.0" },
            redirect: "follow",
            signal: AbortSignal.timeout(30000)
        });
        if (res.ok) {
            const buf = Buffer.from(await res.arrayBuffer());
            fs.writeFileSync(localBinPath, buf, { mode: 0o755 });
            console.log(`[Music] ✅ yt-dlp binary ready at ${localBinPath} (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);
            resolvedYtDlpPath = localBinPath;
            return localBinPath;
        }
    } catch (e) {
        console.warn("[Music] ⚠️ Could not download yt-dlp binary:", e.message);
    }
    return "yt-dlp";
}

/** yt-dlp version pinned in requirements.txt, in GitHub release tag form (e.g. "2026.12.06"). */
function getPinnedYtDlpVersion() {
    try {
        const reqs = fs.readFileSync(path.resolve("requirements.txt"), "utf8");
        const m = reqs.match(/^yt-dlp==(\d{4})\.(\d{1,2})\.(\d{1,2})(\.\d+)?\s*$/m);
        if (m) return `${m[1]}.${m[2].padStart(2, "0")}.${m[3].padStart(2, "0")}${m[4] || ""}`;
    } catch (_) {}
    return "2026.12.06";
}

export function normalizeMusicQuery(raw) {
    if (!raw) return "";
    // Hebrew vowel points (niqqud) and cantillation marks: YouTube's search finds nothing for
    // pointed text ("שוֹלוֹם" instead of "שולום"), so they are removed before searching.
    let q = raw.normalize("NFC").replace(/[\u0591-\u05BD\u05BF\u05C1\u05C2\u05C4\u05C5\u05C7]/g, "").trim();
    // "<song> על ידי <artist>" ("by"): people search "<song> <artist>"
    q = q.replace(/\s+על ידי\s+/g, " ");
    // Strip common English voice prefixes
    q = q.replace(/^(can you |please )?(play|stream|listen to|hear|find|search for)\s+(the song\s+|the track\s+|song\s+)?/i, "");
    // Strip common Hebrew voice prefixes
    q = q.replace(/^(אפשר לשמוע את|תשמיע לי את|תשמיע את|נגן את|שים לי את|שים את|אני רוצה לשמוע את|שיר של|שיר)\s+/i, "");
    // Strip trailing punctuation
    q = q.replace(/[.,!?;:]+$/, "");
    return q.replace(/\s{2,}/g, " ").trim() || raw.trim();
}

function getTrackHash(query) {
    const clean = normalizeMusicQuery(query);
    return crypto.createHash("md5").update(clean.toLowerCase()).digest("hex").slice(0, 12);
}

/**
 * Tier 1 & 2: Extract direct streaming URL from YouTube without downloading whole file
 * Uses iOS and Android player clients to bypass datacenter IP bot verification
 */
const YT_SEARCH_CANDIDATES = 3;
const YT_SEARCH_FALLBACK_ARGS = ["--ignore-errors", "--max-downloads", "1"];

function extractStreamUrl(searchQuery, clientArgs = ["--extractor-args", "youtube:player_client=ios,android,tv"]) {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        // Top 3 results, stopping at the first one that works: YouTube sometimes blocks one video
        // ("Sign in to confirm you're not a bot") while others play fine. With --max-downloads 1 the
        // later results are only looked at if the earlier ones fail, so a normal lookup costs the same.
        const searchArg = `ytsearch${YT_SEARCH_CANDIDATES}:${searchQuery}`;

        const args = [
            ...YT_SEARCH_FALLBACK_ARGS,
            "--no-playlist",
            "--no-check-certificates",
            "--force-ipv4",
            "--socket-timeout", "10",
            "--verbose",        // debug lines on stderr, so a slow or failed lookup says what it was doing
            ...youtubeArgs(clientArgs, isFallbackClient(clientArgs) ? 1 : 0),
            "-f", "bestaudio/ba/b/best",
            "-g",               // Direct stream URL
            "--print", "title", // Video title
            searchArg
        ];

        const signedIn = youtubeUsesCookies();
        const child = spawnYtDlpGroup(args, { lowPriority: signedIn });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let hardKillTimer = null;
        // A blocked YouTube can hang on retries; give up so the SoundCloud fallback still has time
        const killTimer = setTimeout(() => {
            timedOut = true;
            const secs = Math.round(youtubeLookupTimeoutMs() / 1000);
            if (signedIn && !backgroundYouTubeChild) {
                // Not blocked, just slow (JS challenge on a small CPU): let it finish in the background
                backgroundYouTubeChild = child;
                hardKillTimer = setTimeout(() => {
                    killProcessGroup(child);
                    console.warn(`[Music] ⏱️ Background YouTube lookup for "${searchQuery}" killed after ${Math.round(YOUTUBE_BACKGROUND_MAX_MS / 1000)}s. Last yt-dlp lines:\n${ytDlpTail(stderr)}`);
                }, YOUTUBE_BACKGROUND_MAX_MS - youtubeLookupTimeoutMs());
                console.warn(`[Music] ⏱️ YouTube lookup for "${searchQuery}" passed ${secs}s; using the backup for this call and letting YouTube finish in the background. Last yt-dlp lines:\n${ytDlpTail(stderr)}`);
            } else {
                killProcessGroup(child);
                console.warn(`[Music] ⏱️ YouTube lookup killed after ${secs}s. Last yt-dlp lines:\n${ytDlpTail(stderr)}`);
            }
            reject(new Error(YOUTUBE_TIMEOUT_MESSAGE));
        }, youtubeLookupTimeoutMs());

        child.stdout.on("data", (chunk) => {
            stdout += chunk.toString();
        });

        child.stderr.on("data", (chunk) => {
            stderr += chunk.toString();
        });

        child.on("close", (code) => {
            clearTimeout(killTimer);
            if (hardKillTimer) clearTimeout(hardKillTimer);
            if (backgroundYouTubeChild === child) backgroundYouTubeChild = null;
            const elapsed = ((Date.now() - start) / 1000).toFixed(1);
            // Exit 101 = stopped after the first working result (--max-downloads 1); 1 = a result failed
            if (stdout.trim()) {
                const { title: foundTitle, url: directUrl } = parseTitleAndUrl(stdout);
                const title = foundTitle || searchQuery;
                if (directUrl && code !== 0 && code !== 101) {
                    console.log(`[Music] 🔁 YouTube blocked an earlier result; using "${title}" (exit ${code})`);
                }

                if (directUrl) {
                    if (timedOut) {
                        // Finished after the call moved on: cache it so asking again plays from YouTube at once
                        streamUrlCache.set(getTrackHash(searchQuery), { title, url: directUrl, timestamp: Date.now() });
                        console.log(`[Music] ✅ Background YouTube lookup finished in ${elapsed}s: "${title}" (cached for the next request)`);
                    }
                    resolve({ title, url: directUrl, elapsed });
                    return;
                }
            }
            if (timedOut && code === null) return; // killed on purpose, already logged
            const cleanErr = (stderr || "").split(/\r?\n/).filter(l => l.includes("ERROR:")).join(" ") || `Exit code ${code}`;
            console.warn(`[Music] 🔎 YouTube lookup failed after ${elapsed}s (exit ${code}). Last yt-dlp lines:\n${ytDlpTail(stderr)}`);
            reject(new Error(cleanErr.slice(0, 120)));
        });

        child.on("error", (err) => reject(err));
    });
}

/** First "title, url" pair printed by yt-dlp (--print title then -g), skipping results that failed. */
export function parseTitleAndUrl(stdout) {
    const lines = String(stdout || "").trim().split(/\r?\n/).filter(Boolean);
    const i = lines.findIndex(l => l.startsWith("http://") || l.startsWith("https://"));
    if (i < 0) return { title: null, url: null };
    const prev = i > 0 ? lines[i - 1] : null;
    const title = prev && !/^https?:\/\//.test(prev) ? prev : null;
    return { title, url: lines[i] };
}

/**
 * Tier 3: Direct audio download fallback directly to local disk
 */
function downloadAudioToDisk(searchQuery, trackHash) {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const outputTemplate = path.resolve(CONFIG.DOWNLOAD_DIR, `track_${trackHash}.%(ext)s`);
        const finalMp3Path = path.resolve(CONFIG.DOWNLOAD_DIR, `track_${trackHash}.mp3`);

        const args = [
            "--no-playlist",
            "--no-check-certificates",
            "--force-ipv4",
            ...youtubeArgs(["--extractor-args", "youtube:player_client=android,web"]),
            "-x",
            "--audio-format", "mp3",
            "--audio-quality", "5",
            "--no-simulate",
            "--print", "title",
            "-o", outputTemplate,
            ...YT_SEARCH_FALLBACK_ARGS,
            `ytsearch${YT_SEARCH_CANDIDATES}:${searchQuery}`
        ];

        const child = spawn(getYtDlpBinary(), args);
        let stdout = "";
        let stderr = "";

        child.stdout.on("data", (chunk) => {
            stdout += chunk.toString();
        });

        child.stderr.on("data", (chunk) => {
            stderr += chunk.toString();
        });

        child.on("close", (code) => {
            const elapsed = ((Date.now() - start) / 1000).toFixed(1);
            if ((code === 0 || code === 101 || code === 1) && fs.existsSync(finalMp3Path)) {
                const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
                const title = lines[lines.length - 1] || searchQuery;
                const localUrl = `${CONFIG.BASE_URL}/audio/track_${trackHash}.mp3`;
                resolve({ title, url: localUrl, elapsed, isLocal: true });
                return;
            }
            const cleanErr = (stderr || "").split(/\r?\n/).filter(l => l.includes("ERROR:")).join(" ") || `Exit code ${code}`;
            reject(new Error(cleanErr.slice(0, 120)));
        });

        child.on("error", (err) => reject(err));
    });
}

/**
 * Tier 1: SoundCloud Stream (Fast, reliable & immune to YouTube datacenter bot checks)
 * Uses scsearch to fetch candidates, ignores DRM tracks, skips 30s previews, and ranks the
 * results with songFilter.js so the original recording wins over remixes, covers and live versions.
 */
const SC_SEARCH_COUNT = Math.max(3, Math.min(10, Number(process.env.SC_SEARCH_COUNT) || 6));

/** Kept for older callers: same ranking as songFilter.js. */
export function scoreSoundCloudCandidate(query, candidate) {
    return scoreSongCandidate(query, candidate);
}

// sc_fast.py (next to this file): search once, rank, resolve only the best match (one Python process)
const SC_FAST_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "sc_fast.py");
const HAS_SC_FAST = fs.existsSync(SC_FAST_SCRIPT);
const SC_FAST_TIMEOUT_MS = 20000;

function extractSoundCloudFast(searchQuery, scoreQuery = searchQuery) {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const child = spawn("python3", [SC_FAST_SCRIPT, searchQuery, String(SC_SEARCH_COUNT), scoreQuery]);
        let stdout = "";
        let stderr = "";
        let settled = false;
        const done = (err, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            err ? reject(err) : resolve(value);
        };
        const timer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch (_) {}
            const steps = (stderr.match(/\[sc_fast\][^\n]*/g) || []).join(" | ") || "no output";
            done(new Error(`fast SoundCloud pick timed out after ${SC_FAST_TIMEOUT_MS / 1000}s (got to: ${steps})`));
        }, SC_FAST_TIMEOUT_MS);
        child.stdout.on("data", (d) => { stdout += d.toString(); });
        child.stderr.on("data", (d) => { stderr = (stderr + d.toString()).slice(-600); });
        child.on("error", (e) => done(e));
        child.on("close", (code) => {
            const line = stdout.split(/\r?\n/).reverse().find(l => l.trim().startsWith("{"));
            let obj = null;
            try { obj = line ? JSON.parse(line) : null; } catch (_) {}
            const elapsed = ((Date.now() - start) / 1000).toFixed(1);
            if (obj?.picks?.length) {
                console.log(`[Music] 🎚️ SoundCloud picks for "${searchQuery}" (fast, ${elapsed}s): ${obj.picks.map(p => `${p[0]}:${p[1]}`).join(" | ")}${obj.timings ? ` [${obj.timings.join(", ")}]` : ""}`);
            }
            if (code === 0 && obj?.url && /^https?:\/\//.test(obj.url) && !obj.preview && !isSoundCloudPreviewUrl(obj.url)) {
                return done(null, { title: obj.title || searchQuery, url: obj.url, duration: Number(obj.duration) || 0, elapsed });
            }
            done(new Error(obj?.error || stderr.trim().split(/\r?\n/).pop() || `sc_fast exit ${code}`));
        });
    });
}

/**
 * Finds a SoundCloud stream for a song with the original resolve-all-6 search. The fast
 * one-result pick (sc_fast.py) is tried first only when SC_FAST_PICK=on.
 */
export async function extractSoundCloudStream(searchQuery, scoreQuery = searchQuery) {
    // Off unless SC_FAST_PICK=on: on Render it timed out or found nothing on every real call so far
    // (while the full search below did find tracks), which only added time before the fallback.
    if (HAS_SC_FAST && process.env.SC_FAST_PICK === "on") {
        try {
            return await extractSoundCloudFast(searchQuery, scoreQuery);
        } catch (err) {
            console.warn(`[Music] ⚠️ Fast SoundCloud pick failed (${String(err.message).slice(0, 140)}); using the full search`);
        }
    }
    return extractSoundCloudStreamAll(searchQuery, scoreQuery);
}

function extractSoundCloudStreamAll(searchQuery, scoreQuery = searchQuery) {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const args = [
            "--no-playlist",
            "--no-check-certificates",
            "--force-ipv4",
            "--socket-timeout", "10",
            "--ignore-errors",
            "--no-abort-on-error",
            "-f", "bestaudio/best",
            "-g",
            // Title last: it is the only field that may contain a tab
            "--print", "SCMETA\t%(duration)s\t%(view_count)s\t%(uploader)s\t%(title)s",
            `scsearch${SC_SEARCH_COUNT}:${searchQuery}`
        ];

        const child = spawn(getYtDlpBinary(), args);
        let stdout = "";
        let stderr = "";

        child.stdout.on("data", (chunk) => {
            stdout += chunk.toString();
        });

        child.stderr.on("data", (chunk) => {
            stderr += chunk.toString();
        });

        child.on("close", () => {
            const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
            const candidates = [];
            let meta = null;
            for (const line of lines) {
                if (line.startsWith("SCMETA")) {
                    meta = parseSoundCloudMeta(line, searchQuery);
                } else if (line.startsWith("http://") || line.startsWith("https://")) {
                    candidates.push({ ...(meta || { title: searchQuery, duration: 0 }), url: line, order: candidates.length });
                    meta = null;
                }
            }

            // Pick the original song, not a DJ remix, cover or 30s preview
            // 30-second previews are never played: drop them before ranking
            const previews = candidates.filter(c => isSoundCloudPreviewUrl(c.url)).length;
            if (previews) console.log(`[Music] ✂️ Dropped ${previews} SoundCloud 30s preview(s) for "${searchQuery}"`);
            const ranked = rankSongCandidates(scoreQuery, candidates.filter(c => !isSoundCloudPreviewUrl(c.url)));
            const chosen = ranked[0];
            if (ranked.length > 1) {
                console.log(`[Music] 🎚️ SoundCloud picks for "${searchQuery}": ${ranked.slice(0, 4).map(c => `${c.score}:${c.title.slice(0, 40)}${c.uploader ? ` (${c.uploader.slice(0, 20)})` : ""}`).join(" | ")}`);
            }

            if (chosen && chosen.url) {
                const elapsed = ((Date.now() - start) / 1000).toFixed(1);
                resolve({ title: chosen.title, url: chosen.url, duration: chosen.duration || 0, elapsed });
            } else {
                reject(new Error("No playable SoundCloud stream found"));
            }
        });

        child.on("error", (err) => reject(err));
    });
}

/** Parses one "SCMETA<tab>duration<tab>plays<tab>uploader<tab>title" line printed by yt-dlp. */
export function parseSoundCloudMeta(line, fallbackTitle = "") {
    const [, dur, plays, uploader, ...rest] = String(line).split("\t");
    const clean = (v) => (v === undefined || v === "NA" ? "" : v);
    return {
        duration: Number(clean(dur)) || 0,
        plays: Number(clean(plays)) || 0,
        uploader: clean(uploader),
        title: clean(rest.join("\t")) || fallbackTitle
    };
}

function formatDurationSeconds(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (!s) return "";
    const mins = Math.floor(s / 60);
    const rem = (s % 60).toString().padStart(2, "0");
    return `${mins}:${rem}`;
}

/**
 * Find matching pre-packaged or GridFS tracks (DRM-free & instant) for web dashboard search/fallback
 */
export async function findVaultMatches(query, limit = 5) {
    const clean = normalizeMusicQuery(query);
    const tokens = clean.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(t => t.length >= 2);
    if (tokens.length === 0) return [];

    const seen = new Set();
    const matches = [];

    const tryAdd = (filename, size = 0, source = "vault") => {
        if (!filename || seen.has(filename)) return;
        const norm = filename.toLowerCase().replace(/_/g, " ").replace(".mp3", "");
        if (tokens.every(tok => norm.includes(tok))) {
            seen.add(filename);
            const displayTitle = filename
                .replace(/\.mp3$/i, "")
                .replace(/_/g, " ")
                .replace(/\b\w/g, c => c.toUpperCase());
            matches.push({
                filename,
                title: displayTitle,
                length: size,
                source
            });
        }
    };

    try {
        const gridTracks = await listGridFSTracks();
        for (const t of gridTracks) {
            tryAdd(t.filename, t.length, t.source || "gridfs");
            if (matches.length >= limit) return matches;
        }
    } catch (_) {}

    const publicTracksDir = path.resolve("public/tracks");
    if (fs.existsSync(publicTracksDir)) {
        try {
            for (const f of fs.readdirSync(publicTracksDir)) {
                if (!f.endsWith(".mp3")) continue;
                const stat = fs.statSync(path.resolve(publicTracksDir, f));
                tryAdd(f, stat.size, "local_vault");
                if (matches.length >= limit) break;
            }
        } catch (_) {}
    }

    return matches;
}

/**
 * Searches SoundCloud via yt-dlp scsearchN and returns structured track candidates
 */
export function searchSoundCloudTracks(searchQuery, limit = 8) {
    const clean = normalizeMusicQuery(searchQuery);
    if (!clean) return Promise.resolve([]);
    const maxItems = Math.min(Math.max(1, Number(limit) || 8), 10);

    return new Promise((resolve, reject) => {
        const args = [
            "--flat-playlist",
            "--dump-json",
            "--no-check-certificates",
            "--force-ipv4",
            "--no-warnings",
            "--ignore-errors",
            "--no-abort-on-error",
            "--socket-timeout", "10",
            `scsearch${maxItems}:${clean}`
        ];
        const child = spawn(getYtDlpBinary(), args);
        let stdout = "";
        let stderr = "";
        let settled = false;

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill("SIGKILL"); } catch (_) {}
            reject(new Error("SoundCloud search timed out"));
        }, 16000);

        child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
        child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-1024); });
        child.on("error", (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
        });
        child.on("close", () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const tracks = [];
            for (const line of stdout.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("{")) continue;
                try {
                    const obj = JSON.parse(trimmed);
                    const url = obj.webpage_url || obj.url || "";
                    if (!url) continue;
                    const duration = Number(obj.duration) || 0;
                    tracks.push({
                        id: String(obj.id || url),
                        title: String(obj.title || clean).trim(),
                        uploader: String(obj.uploader || obj.channel || "SoundCloud").trim(),
                        duration,
                        durationText: formatDurationSeconds(duration),
                        isLikelyPreview: duration > 0 && duration <= 31,
                        webpageUrl: url,
                        thumbnail: obj.thumbnail || null,
                        viewCount: Number(obj.view_count) || 0
                    });
                } catch (_) {}
            }
            if (tracks.length === 0 && stderr.includes("ERROR:")) {
                return reject(new Error(stderr.split(/\r?\n/).find(l => l.includes("ERROR:"))?.slice(0, 140) || "SoundCloud search failed"));
            }
            resolve(tracks);
        });
    });
}

function runSingleSoundCloudExtract(target) {
    return new Promise((resolve, reject) => {
        const args = [
            "--no-playlist",
            "--dump-json",
            "--no-check-certificates",
            "--force-ipv4",
            "--no-warnings",
            "--socket-timeout", "10",
            "-f", "bestaudio[protocol^=http][protocol!*=m3u8]/bestaudio[ext=mp3]/bestaudio/best",
            target
        ];
        const child = spawn(getYtDlpBinary(), args);
        let stdout = "";
        let stderr = "";
        let settled = false;

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill("SIGKILL"); } catch (_) {}
            reject(new Error("SoundCloud resolve timed out"));
        }, 16000);

        child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
        child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-1024); });
        child.on("error", (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
        });
        child.on("close", (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const jsonLine = stdout.split(/\r?\n/).find(l => l.trim().startsWith("{"));
            if (jsonLine) {
                try {
                    const obj = JSON.parse(jsonLine);
                    const streamUrl = obj.url || "";
                    if (streamUrl.startsWith("http")) {
                        const protocol = String(obj.protocol || "");
                        const isHls = protocol.includes("m3u8") || streamUrl.includes(".m3u8");
                        return resolve({
                            title: String(obj.title || "SoundCloud Track").trim(),
                            uploader: String(obj.uploader || "SoundCloud").trim(),
                            duration: Number(obj.duration) || 0,
                            durationText: formatDurationSeconds(obj.duration),
                            ext: String(obj.ext || "mp3"),
                            abr: obj.abr ? Math.round(Number(obj.abr)) : null,
                            protocol,
                            isHls,
                            isPreview: isSoundCloudPreviewUrl(streamUrl) || String(obj.format_id || "").includes("preview"),
                            webpageUrl: obj.webpage_url || target,
                            streamUrl,
                            source: "soundcloud"
                        });
                    }
                } catch (_) {}
            }
            const errMsg = stderr.split(/\r?\n/).find(l => l.includes("ERROR:")) || `yt-dlp exit ${code}`;
            reject(new Error(errMsg.slice(0, 160)));
        });
    });
}

function guessTitleFromUrl(rawUrl) {
    try {
        const u = new URL(rawUrl);
        return u.pathname
            .split("/")
            .filter(Boolean)
            .slice(-2)
            .join(" ")
            .replace(/[-_]+/g, " ")
            .trim();
    } catch (_) {
        return "";
    }
}

/**
 * Resolves a SoundCloud track (or falls back automatically when DRM-protected!)
 * Fallback chain:
 *   1) Requested SoundCloud URL
 *   2) Vault / GridFS / public/tracks exact match
 *   3) Non-DRM SoundCloud alternate upload (scsearch8 skipping DRM & 30s previews)
 *   4) YouTube audio extraction (via server FFmpeg stream proxy)
 */
export async function resolveSoundCloudAudio(trackUrlOrQuery, fallbackTitle = "") {
    const raw = String(trackUrlOrQuery || "").trim();
    const isUrl = /^https?:\/\//i.test(raw);
    const searchTitle = normalizeMusicQuery(fallbackTitle || (isUrl ? guessTitleFromUrl(raw) : raw));

    if (!raw && !searchTitle) {
        throw new Error("Missing SoundCloud URL or query");
    }

    let firstErr = null;
    if (isUrl) {
        try {
            const direct = await runSingleSoundCloudExtract(raw);
            if (!direct.isPreview) return direct;
            // Only a 30s preview: never play it, look for a full version instead
            firstErr = new Error("SoundCloud only offers a 30s preview of this track");
            return await findPlayableFallback(searchTitle, null, firstErr);
        } catch (err) {
            firstErr = err;
            console.warn(`[Music/Web] ⚠️ Direct SoundCloud extract failed (${err.message}). Trying DRM-free fallbacks for "${searchTitle}"...`);
        }
    }

    return findPlayableFallback(searchTitle, null, firstErr);
}

async function findPlayableFallback(searchTitle, previewCandidate = null, firstErr = null) {
    if (searchTitle) {
        // 1. Vault / GridFS / public/tracks (DRM-free, instant)
        const vaultHits = await findVaultMatches(searchTitle, 1);
        if (vaultHits.length > 0) {
            return {
                title: vaultHits[0].title,
                uploader: "Voice OS Vault",
                duration: 0,
                durationText: "",
                ext: "mp3",
                abr: 64,
                protocol: "https",
                isHls: false,
                isPreview: false,
                source: "vault",
                vaultFilename: vaultHits[0].filename,
                fallbackNotice: firstErr ? "DRM-free Vault match" : null
            };
        }

        // 2. Non-DRM SoundCloud alternate upload (skips DRM tracks via --ignore-errors)
        try {
            const scAlt = await extractSoundCloudStream(searchTitle);
            if (scAlt && scAlt.url && !isSoundCloudPreviewUrl(scAlt.url)) {
                const isHls = scAlt.url.includes(".m3u8");
                return {
                    title: scAlt.title || searchTitle,
                    uploader: "SoundCloud (Non-DRM Alternate)",
                    duration: 0,
                    durationText: "",
                    ext: "mp3",
                    abr: null,
                    protocol: isHls ? "m3u8" : "https",
                    isHls,
                    isPreview: false,
                    webpageUrl: scAlt.url,
                    streamUrl: scAlt.url,
                    source: "soundcloud_alt",
                    fallbackNotice: firstErr ? "Auto-switched to non-DRM SoundCloud upload" : null
                };
            }
        } catch (_) {}

        // 3. YouTube audio fallback (streamed via server FFmpeg proxy to bypass IP lock)
        for (const [qTry, clientArgs] of [
            [searchTitle, ["--extractor-args", "youtube:player_client=ios,android,tv"]],
            [`${searchTitle} audio`, ["--extractor-args", "youtube:player_client=tv_embedded,web_embedded"]]
        ]) {
            try {
                const yt = await extractStreamUrl(qTry, clientArgs);
                if (yt && yt.url) {
                    return {
                        title: yt.title || searchTitle,
                        uploader: "YouTube Audio Fallback",
                        duration: 0,
                        durationText: "",
                        ext: "mp3",
                        abr: 64,
                        protocol: "https",
                        isHls: true, // Always proxy YouTube through server FFmpeg (avoids googlevideo IP-lock 403!)
                        isPreview: false,
                        webpageUrl: yt.url,
                        streamUrl: yt.url,
                        source: "youtube",
                        fallbackNotice: firstErr ? "SoundCloud track was DRM-protected; switched to YouTube audio" : null
                    };
                }
            } catch (_) {}
        }
    }

    // A 30s preview is never returned as a song (previewCandidate is ignored on purpose)
    throw firstErr || new Error("No playable non-DRM stream found");
}

/**
 * Song search source chosen by the caller ("youtube" or "soundcloud").
 * Stored in settings.search_engine as a yt-dlp prefix (ytsearch1: / scsearch6:).
 */
export function searchSourceFromSettings(settings) {
    return String(settings?.search_engine || "").startsWith("ytsearch") ? "youtube" : "soundcloud";
}

/**
 * SoundCloud is the main song source for everyone: YouTube blocks the server's IP and flags its
 * cookies, so calls that started on YouTube kept waiting for it to fail. MUSIC_PRIMARY_SOURCE=caller
 * brings back each caller's own choice (Music menu, key 5). YOUTUBE_FALLBACK=off skips YouTube
 * entirely when SoundCloud has no match.
 */
export function callerChoosesSource() {
    return String(process.env.MUSIC_PRIMARY_SOURCE || "soundcloud").toLowerCase() === "caller";
}

export function youtubeFallbackEnabled() {
    return String(process.env.YOUTUBE_FALLBACK || "on").toLowerCase() !== "off";
}

// When YouTube fails (often bot-blocked on cloud servers), callers who chose it get SoundCloud first
// for a while, so each song doesn't wait on YouTube timing out again.
const YOUTUBE_RETRY_AFTER_MS = 10 * 60 * 1000;
const YOUTUBE_LOOKUP_TIMEOUT_MS = 10000;
// Signed-in (cookie) lookups must solve YouTube's JS challenge, which is slow on a small CPU
const YOUTUBE_COOKIE_LOOKUP_TIMEOUT_MS = 25000;
// Through WARP: the fast client normally answers in a few seconds; the default-client retry needs a JS solve
const YOUTUBE_WARP_LOOKUP_TIMEOUT_MS = 15000;
function youtubeLookupTimeoutMs() {
    return youtubeUsesCookies() ? YOUTUBE_COOKIE_LOOKUP_TIMEOUT_MS
        : getWarpProxyUrl() ? YOUTUBE_WARP_LOOKUP_TIMEOUT_MS : YOUTUBE_LOOKUP_TIMEOUT_MS;
}
const YOUTUBE_TIMEOUT_MESSAGE = "YouTube lookup timed out";
let youtubeDownUntil = 0;

async function getUserSearchSource(phone) {
    try {
        const user = await getUser(phone);
        return searchSourceFromSettings(user?.settings);
    } catch (_) {
        return "soundcloud";
    }
}

/**
 * Starts the background phone-format conversion the player streams from (src/services/songStream.js)
 * and counts the play once it ends: the finished file is the song cache's disk copy, so the cache
 * never downloads the song a second time. With streaming off it counts the play right away, as before.
 */
function startSongConversion(trackHash, cleanQuery, title, url, durationHint = 0) {
    const cachePath = CONFIG.SONG_CACHE.ENABLED ? path.resolve(CONFIG.DOWNLOAD_DIR, songCacheFilename(trackHash)) : null;
    const job = startSongRender(url, {
        hash: trackHash,
        title,
        durationHint,
        cachePath,
        maxCacheSeconds: CONFIG.SONG_CACHE.MAX_SECONDS,
        onEnd: (j) => {
            const audioSecs = j.ok ? (j.flushed - (j.dataStart || 0)) / 3000 : 0;
            if (looksLikePreviewAudio(audioSecs, durationHint)) {
                // A 30s preview slipped through: don't remember it, so the next request searches again
                console.warn(`[Music] ✂️ "${title}" converted to only ${Math.round(audioSecs)}s of a ${Math.round(durationHint)}s track (a preview); not caching it`);
                recordFailure("MUSIC_PREVIEW", "Song stream was a 30s preview", { detail: title });
                streamUrlCache.delete(trackHash);
                return;
            }
            if (j.cached) enforceDiskLimit();
            recordSongPlay(trackHash, { query: cleanQuery, title, source: j.ok && j.cached ? j.path : url });
        }
    });
    if (!job) recordSongPlay(trackHash, { query: cleanQuery, title, source: url });
}

/**
 * Main Search & Prepare Music Flow
 */
export async function searchAndDownloadMusic(callSid, query, options = {}) {
    const cleanQuery = normalizeMusicQuery(query);
    const trackHash = getTrackHash(cleanQuery);

    musicQueue.set(callSid, {
        status: "pending",
        startTime: Date.now(),
        query: cleanQuery,
        keepPlaylist: Boolean(options.keepPlaylist)
    });

    console.log(`[Music] 🔍 [Call: ${callSid}] Resolving song: "${cleanQuery}"`);

    // 1. Song cache: local disk first, then the durable MongoDB copy (no yt-dlp needed at all)
    const cachedFile = await findCachedSong(trackHash);
    if (cachedFile) {
        console.log(`[Music] ⚡ [Call: ${callSid}] Song cache HIT: "${cleanQuery}" -> ${cachedFile}`);
        musicQueue.set(callSid, {
            status: "done",
            url: `${CONFIG.BASE_URL}/audio/${cachedFile}`,
            query: cleanQuery,
            keepPlaylist: Boolean(options.keepPlaylist)
        });
        recordSongPlay(trackHash, {
            query: cleanQuery,
            source: path.resolve(CONFIG.DOWNLOAD_DIR, cachedFile)
        });
        return;
    }

    // Check pre-packaged local tracks & MongoDB GridFS pre-uploaded library
    const publicTracksDir = path.resolve("public/tracks");
    if (fs.existsSync(publicTracksDir)) {
        try {
            const files = fs.readdirSync(publicTracksDir);
            const tokens = cleanQuery.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(t => t.length >= 2);
            const matchedFile = tokens.length > 0 && files.find(f => {
                const fLower = f.toLowerCase().replace(/_/g, " ").replace(".mp3", "");
                return tokens.every(tok => fLower.includes(tok));
            });
            if (matchedFile) {
                console.log(`[Music] ⚡ [Call: ${callSid}] Matched local pre-downloaded track: "${matchedFile}"`);
                musicQueue.set(callSid, {
                    status: "done",
                    url: `${CONFIG.BASE_URL}/tracks/${matchedFile}`,
                    query: cleanQuery,
                    keepPlaylist: Boolean(options.keepPlaylist)
                });
                return;
            }
        } catch (e) {}
    }

    const gridFsMatch = await findMatchingTrackInGridFS(cleanQuery);
    if (gridFsMatch) {
        console.log(`[Music] ⚡ [Call: ${callSid}] Matched MongoDB GridFS library track: "${gridFsMatch}"`);
        musicQueue.set(callSid, {
            status: "done",
            url: `${CONFIG.BASE_URL}/audio/${gridFsMatch}`,
            query: cleanQuery,
            keepPlaylist: Boolean(options.keepPlaylist)
        });
        return;
    }

    // 2. Check in-memory URL stream cache
    const cached = streamUrlCache.get(trackHash);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS) && !isSoundCloudPreviewUrl(cached.url)) {
        console.log(`[Music] ⚡ [Call: ${callSid}] Instant stream cache HIT: "${cached.title}"`);
        musicQueue.set(callSid, {
            status: "done",
            url: cached.url,
            query: cached.title,
            keepPlaylist: Boolean(options.keepPlaylist)
        });
        startSongConversion(trackHash, cleanQuery, cached.title, cached.url, cached.duration);
        return;
    }

    // 3. Multi-tier resolution. The caller's chosen source (Music menu, key 5) is tried first,
    //    and the other source is the fallback so a song still plays when one of them is blocked.
    let resolved = null;
    const source = options.source || (callerChoosesSource() && options.phone ? await getUserSearchSource(options.phone) : "soundcloud");

    const trySoundCloud = async () => {
        if (resolved) return;
        try {
            console.log(`[Music] 🔍 [Call: ${callSid}] Searching SoundCloud for "${cleanQuery}"...`);
            resolved = await extractSoundCloudStream(cleanQuery);
        } catch (e1) {
            console.warn(`[Music] ⚠️ SoundCloud failed: ${e1.message}`);
        }
        if (resolved) return;
        try {
            console.log(`[Music] 🔄 [Call: ${callSid}] Retrying SoundCloud for "${cleanQuery} audio"...`);
            resolved = await extractSoundCloudStream(`${cleanQuery} audio`, cleanQuery);
        } catch (e1b) {
            console.warn(`[Music] ⚠️ SoundCloud retry failed: ${e1b.message}`);
        }
    };

    const tryYouTube = async () => {
        if (resolved) return;
        const ok = await tryYouTubeTiers();
        if (ok) youtubeDownUntil = 0;
        else youtubeDownUntil = Date.now() + YOUTUBE_RETRY_AFTER_MS;
    };

    let soundCloudBackup = null;
    const tryYouTubeTiers = async () => {
        try {
            console.log(`[Music] 🔄 [Call: ${callSid}] Trying YouTube (${youtubeModeLabel()}) for "${cleanQuery}"...`);
            resolved = await extractStreamUrl(cleanQuery, ["--extractor-args", "youtube:player_client=ios,android,tv"]);
        } catch (e2) {
            console.warn(`[Music] ⚠️ YouTube (${youtubeModeLabel()}) failed: ${e2.message}`);
            // A hanging YouTube will hang again; leave the time for the other source
            if (e2.message === YOUTUBE_TIMEOUT_MESSAGE) return false;
            // Blocked ("not a bot"): a second YouTube try is blocked too and costs ~12s more.
            // Use the SoundCloud backup that has been searching in parallel, if it found the song.
            if (soundCloudBackup && /not a bot/i.test(e2.message)) {
                const backup = await soundCloudBackup;
                if (backup) {
                    resolved = backup;
                    console.log(`[Music] 🔁 [Call: ${callSid}] YouTube blocked; using SoundCloud backup for "${cleanQuery}" right away`);
                    return false;
                }
            }
        }
        if (resolved) return true;
        try {
            resolved = await extractStreamUrl(`${cleanQuery} audio`, ["--extractor-args", "youtube:player_client=tv_embedded,web_embedded"]);
        } catch (e3) {
            console.warn(`[Music] ⚠️ YouTube (TV/Embedded) failed: ${e3.message}`);
        }
        return Boolean(resolved);
    };

    if (source === "youtube" && Date.now() < youtubeDownUntil) {
        // YouTube failed for a recent song: don't make every caller wait on it again, use it as the fallback
        console.log(`[Music] ⏭️ [Call: ${callSid}] YouTube failed recently, trying SoundCloud first`);
        await trySoundCloud();
        await tryYouTube();
    } else if (source === "youtube") {
        // Signed-in YouTube can take up to 25s, so SoundCloud is fetched at the same time as a
        // backup: the caller never waits for YouTube to fail and then for SoundCloud on top.
        soundCloudBackup = (youtubeUsesCookies() || getWarpProxyUrl())
            ? extractSoundCloudStream(cleanQuery).catch(() => null)
            : null;
        await tryYouTube();
        if (!resolved && soundCloudBackup) {
            resolved = await soundCloudBackup;
            if (resolved) console.log(`[Music] 🔁 [Call: ${callSid}] Using SoundCloud backup for "${cleanQuery}"`);
        }
        await trySoundCloud();
        // Not found anywhere: the song is probably missing, not YouTube being blocked
        if (!resolved) youtubeDownUntil = 0;
    } else {
        await trySoundCloud();
        // YouTube is only a fallback here, and skipped while it is known to be blocked, so a
        // song missing from SoundCloud doesn't keep the caller waiting on a YouTube timeout.
        if (!resolved && youtubeFallbackEnabled() && Date.now() >= youtubeDownUntil) await tryYouTube();
        else if (!resolved) console.log(`[Music] ⏭️ [Call: ${callSid}] SoundCloud found nothing; YouTube ${youtubeFallbackEnabled() ? "failed recently" : "fallback is off"}, skipping it`);
    }

    // Tier 4: Direct local audio download to disk (from YouTube, so skipped when YouTube is off or blocked)
    if (!resolved && (source === "youtube" || (youtubeFallbackEnabled() && Date.now() >= youtubeDownUntil))) {
        try {
            console.log(`[Music] 📥 [Call: ${callSid}] Direct disk download for "${cleanQuery}"...`);
            resolved = await downloadAudioToDisk(cleanQuery, trackHash);
        } catch (e4) {
            console.error(`[Music] ❌ Tier 4 failed: ${e4.message}`);
        }
    }

    // Never hand a 30-second preview to the caller
    if (resolved?.url && isSoundCloudPreviewUrl(resolved.url)) {
        console.warn(`[Music] ✂️ [Call: ${callSid}] Rejected a 30s preview for "${cleanQuery}"`);
        resolved = null;
    }

    // Result handling
    if (resolved && resolved.url) {
        console.log(`[Music] 🚀 [Call: ${callSid}] Ready to stream in ${resolved.elapsed}s -> "${resolved.title}"`);

        // Cache stream URL if remote
        if (!resolved.isLocal) {
            streamUrlCache.set(trackHash, {
                title: resolved.title,
                url: resolved.url,
                duration: resolved.duration || 0,
                timestamp: Date.now()
            });
        }

        musicQueue.set(callSid, {
            status: "done",
            url: resolved.url,
            query: resolved.title,
            keepPlaylist: Boolean(options.keepPlaylist)
        });

        // Count the play; songs requested often get saved so they survive yt-dlp breakages.
        // Remote songs start converting now, so the first piece is ready when the caller is handed over.
        if (resolved.isLocal) {
            recordSongPlay(trackHash, {
                query: cleanQuery,
                title: resolved.title,
                source: path.resolve(CONFIG.DOWNLOAD_DIR, `track_${trackHash}.mp3`)
            });
        } else {
            startSongConversion(trackHash, cleanQuery, resolved.title, resolved.url, resolved.duration);
        }
    } else {
        console.error(`[Music] ❌ [Call: ${callSid}] Could not resolve song: "${cleanQuery}"`);
        recordFailure("MUSIC_SEARCH", `All 4 tiers failed to resolve song`, { callSid, detail: cleanQuery });
        musicQueue.set(callSid, { status: "error", query: cleanQuery, keepPlaylist: Boolean(options.keepPlaylist) });
    }
}
