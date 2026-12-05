import { spawn } from "child_process";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { CONFIG } from "../config.js";
import { findMatchingTrackInGridFS } from "../db.js";
import { recordFailure } from "./logger.js";

export const musicQueue = new Map();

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
                    ...clientArgs,
                    "-f", "bestaudio/ba/b/best",
                    "-g",
                    videoUrl
                ];
                const child = spawn(getYtDlpBinary(), args);
                let out = "";
                let err = "";
                const timer = setTimeout(() => {
                    try { child.kill("SIGKILL"); } catch (_) {}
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
        const res = await fetch("https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download/yt-dlp", {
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

export function normalizeMusicQuery(raw) {
    if (!raw) return "";
    let q = raw.trim();
    // Strip common English voice prefixes
    q = q.replace(/^(can you |please )?(play|stream|listen to|hear|find|search for)\s+(the song\s+|the track\s+|song\s+)?/i, "");
    // Strip common Hebrew voice prefixes
    q = q.replace(/^(אפשר לשמוע את|תשמיע לי את|תשמיע את|נגן את|שים לי את|שים את|אני רוצה לשמוע את|שיר של|שיר)\s+/i, "");
    // Strip trailing punctuation
    q = q.replace(/[.,!?;:]+$/, "");
    return q.trim() || raw.trim();
}

function getTrackHash(query) {
    const clean = normalizeMusicQuery(query);
    return crypto.createHash("md5").update(clean.toLowerCase()).digest("hex").slice(0, 12);
}

/**
 * Tier 1 & 2: Extract direct streaming URL from YouTube without downloading whole file
 * Uses iOS and Android player clients to bypass datacenter IP bot verification
 */
function extractStreamUrl(searchQuery, clientArgs = ["--extractor-args", "youtube:player_client=ios,android,tv"]) {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const searchArg = `ytsearch1:${searchQuery}`;

        const args = [
            "--no-playlist",
            "--no-check-certificates",
            "--force-ipv4",
            "--socket-timeout", "10",
            ...clientArgs,
            "-f", "bestaudio/ba/b/best",
            "-g",               // Direct stream URL
            "--print", "title", // Video title
            searchArg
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
            if (code === 0 && stdout.trim()) {
                const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
                const title = lines[0] || searchQuery;
                const directUrl = lines.find(l => l.startsWith("http://") || l.startsWith("https://"));

                if (directUrl) {
                    resolve({ title, url: directUrl, elapsed });
                    return;
                }
            }
            const cleanErr = (stderr || "").split(/\r?\n/).filter(l => l.includes("ERROR:")).join(" ") || `Exit code ${code}`;
            reject(new Error(cleanErr.slice(0, 120)));
        });

        child.on("error", (err) => reject(err));
    });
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
            "--extractor-args", "youtube:player_client=android,web",
            "-x",
            "--audio-format", "mp3",
            "--audio-quality", "5",
            "--no-simulate",
            "--print", "title",
            "-o", outputTemplate,
            `ytsearch1:${searchQuery}`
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
            if (code === 0 && fs.existsSync(finalMp3Path)) {
                const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
                const title = lines[0] || searchQuery;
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
 * Uses scsearch6 to fetch candidates, ignores DRM tracks, and skips 30s previews
 */
export function extractSoundCloudStream(searchQuery) {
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
            "--print", "%(title)s",
            `scsearch6:${searchQuery}`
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
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (line.startsWith("http://") || line.startsWith("https://")) {
                    const title = (i > 0 && !lines[i - 1].startsWith("http")) ? lines[i - 1] : searchQuery;
                    candidates.push({ title, url: line });
                }
            }

            // Prefer non-preview full tracks
            const fullTrack = candidates.find(c => !c.url.includes("/preview/"));
            const chosen = fullTrack || candidates[0];

            if (chosen && chosen.url) {
                const elapsed = ((Date.now() - start) / 1000).toFixed(1);
                resolve({ title: chosen.title, url: chosen.url, elapsed });
            } else {
                reject(new Error("No playable SoundCloud stream found"));
            }
        });

        child.on("error", (err) => reject(err));
    });
}

function formatDurationSeconds(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (!s) return "";
    const mins = Math.floor(s / 60);
    const rem = (s % 60).toString().padStart(2, "0");
    return `${mins}:${rem}`;
}

/**
 * Searches SoundCloud via yt-dlp scsearchN and returns structured track candidates
 */
export function searchSoundCloudTracks(searchQuery, limit = 6) {
    const clean = normalizeMusicQuery(searchQuery);
    if (!clean) return Promise.resolve([]);
    const maxItems = Math.min(Math.max(1, Number(limit) || 6), 10);

    return new Promise((resolve, reject) => {
        const args = [
            "--flat-playlist",
            "--dump-json",
            "--no-check-certificates",
            "--force-ipv4",
            "--no-warnings",
            "--ignore-errors",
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

/**
 * Resolves a SoundCloud track webpage URL (or search query) into a playable audio stream URL + format metadata
 */
export function resolveSoundCloudAudio(trackUrlOrQuery) {
    const raw = String(trackUrlOrQuery || "").trim();
    if (!raw) return Promise.reject(new Error("Missing SoundCloud URL or query"));
    const target = /^https?:\/\//i.test(raw) ? raw : `scsearch1:${normalizeMusicQuery(raw)}`;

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
                            isPreview: streamUrl.includes("/preview/"),
                            webpageUrl: obj.webpage_url || target,
                            streamUrl
                        });
                    }
                } catch (_) {}
            }
            const errMsg = stderr.split(/\r?\n/).find(l => l.includes("ERROR:")) || `yt-dlp exit ${code}`;
            reject(new Error(errMsg.slice(0, 150)));
        });
    });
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

    // 1. Check local file on disk (CONFIG.DOWNLOAD_DIR or public/tracks)
    const localMp3Path = path.resolve(CONFIG.DOWNLOAD_DIR, `track_${trackHash}.mp3`);
    if (fs.existsSync(localMp3Path) && fs.statSync(localMp3Path).size > 100000) {
        console.log(`[Music] ⚡ [Call: ${callSid}] Instant disk cache HIT: "${cleanQuery}"`);
        musicQueue.set(callSid, {
            status: "done",
            url: `${CONFIG.BASE_URL}/audio/track_${trackHash}.mp3`,
            query: cleanQuery,
            keepPlaylist: Boolean(options.keepPlaylist)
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
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
        console.log(`[Music] ⚡ [Call: ${callSid}] Instant stream cache HIT: "${cached.title}"`);
        musicQueue.set(callSid, {
            status: "done",
            url: cached.url,
            query: cached.title,
            keepPlaylist: Boolean(options.keepPlaylist)
        });
        return;
    }

    // 3. Multi-tier resolution: SoundCloud Tier 1 (Immune to bot blocks)
    let resolved = null;

    try {
        console.log(`[Music] 🔍 [Call: ${callSid}] Searching SoundCloud for "${cleanQuery}"...`);
        resolved = await extractSoundCloudStream(cleanQuery);
    } catch (e1) {
        console.warn(`[Music] ⚠️ Tier 1 (SoundCloud) failed: ${e1.message}`);
    }

    if (!resolved) {
        try {
            console.log(`[Music] 🔄 [Call: ${callSid}] Retrying SoundCloud for "${cleanQuery} audio"...`);
            resolved = await extractSoundCloudStream(`${cleanQuery} audio`);
        } catch (e1b) {
            console.warn(`[Music] ⚠️ Tier 1b (SoundCloud retry) failed: ${e1b.message}`);
        }
    }

    // Tier 2: YouTube Direct Stream URL (iOS / Android / TV)
    if (!resolved) {
        try {
            console.log(`[Music] 🔄 [Call: ${callSid}] Trying YouTube iOS/Android client for "${cleanQuery}"...`);
            resolved = await extractStreamUrl(cleanQuery, ["--extractor-args", "youtube:player_client=ios,android,tv"]);
        } catch (e2) {
            console.warn(`[Music] ⚠️ Tier 2 (YouTube iOS/Android) failed: ${e2.message}`);
        }
    }

    // Tier 3: YouTube Search with audio keyword & TV/embedded client
    if (!resolved) {
        try {
            resolved = await extractStreamUrl(`${cleanQuery} audio`, ["--extractor-args", "youtube:player_client=tv_embedded,web_embedded"]);
        } catch (e3) {
            console.warn(`[Music] ⚠️ Tier 3 (YouTube TV/Embedded) failed: ${e3.message}`);
        }
    }

    // Tier 4: Direct local audio download to disk
    if (!resolved) {
        try {
            console.log(`[Music] 📥 [Call: ${callSid}] Direct disk download for "${cleanQuery}"...`);
            resolved = await downloadAudioToDisk(cleanQuery, trackHash);
        } catch (e4) {
            console.error(`[Music] ❌ Tier 4 failed: ${e4.message}`);
        }
    }

    // Result handling
    if (resolved && resolved.url) {
        console.log(`[Music] 🚀 [Call: ${callSid}] Ready to stream in ${resolved.elapsed}s -> "${resolved.title}"`);

        // Cache stream URL if remote
        if (!resolved.isLocal) {
            streamUrlCache.set(trackHash, {
                title: resolved.title,
                url: resolved.url,
                timestamp: Date.now()
            });
        }

        musicQueue.set(callSid, {
            status: "done",
            url: resolved.url,
            query: resolved.title,
            keepPlaylist: Boolean(options.keepPlaylist)
        });
    } else {
        console.error(`[Music] ❌ [Call: ${callSid}] Could not resolve song: "${cleanQuery}"`);
        recordFailure("MUSIC_SEARCH", `All 4 tiers failed to resolve song`, { callSid, detail: cleanQuery });
        musicQueue.set(callSid, { status: "error", query: cleanQuery, keepPlaylist: Boolean(options.keepPlaylist) });
    }
}
