// ==============================================================================
// Cleo Abram's "Huge If True" newest videos, as audio
//
// YouTube blocks Render (and GitHub Actions, even through WARP), so new videos have to be
// downloaded elsewhere, e.g. a home PC, as MP3 into the "huge-audio" release of this repo,
// with an episodes.json list ({ episodes: [{ id, title, description, published, file }] }).
// Nothing fills that release yet. Here we read
// that release's episodes.json, and serve each MP3 from a local disk copy so Twilio and
// FFmpeg can seek in it.
//
// The repo is private, so this needs a GitHub token with read access to its contents:
//   HUGE_AUDIO_TOKEN (or GITHUB_TOKEN)
//   HUGE_AUDIO_REPO   optional, default dandannni/yt-dlp-gemini-ai-call
// Without a token, getHugeAudioEpisodes() returns [] and the show uses only the
// official podcast feed, exactly as before.
// ==============================================================================
import fs from "fs";
import path from "path";
import { CONFIG } from "../config.js";
import { recordFailure } from "./logger.js";

const REPO = process.env.HUGE_AUDIO_REPO || "dandannni/yt-dlp-gemini-ai-call";
const TAG = "huge-audio";
const LIST_TTL_MS = 20 * 60 * 1000;
const KEEP_ON_DISK = 8;
const FILE_RX = /^[A-Za-z0-9_-]{11}\.mp3$/;
export const HUGE_AUDIO_ROUTE = "/huge-episode";

let listCache = { at: 0, episodes: [], assets: new Map() };
const inFlightDownloads = new Map();

function token() {
    return process.env.HUGE_AUDIO_TOKEN || process.env.GITHUB_TOKEN || "";
}

function ghHeaders(accept = "application/vnd.github+json") {
    return {
        "Accept": accept,
        "Authorization": `Bearer ${token()}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "VoiceOS-huge-audio"
    };
}

async function fetchRelease() {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/tags/${TAG}`, {
        headers: ghHeaders(),
        signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) throw new Error(`GitHub release HTTP ${res.status}`);
    return res.json();
}

function openAsset(assetId, timeoutMs) {
    // GitHub answers with a redirect to a short-lived signed URL; fetch drops the token on that hop.
    return fetch(`https://api.github.com/repos/${REPO}/releases/assets/${assetId}`, {
        headers: ghHeaders("application/octet-stream"),
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs)
    });
}

/** Map episodes.json entries to the podcast episode shape the menus use. */
export function mapHugeEpisodes(list, baseUrl, available) {
    return (list || [])
        .filter(e => e && FILE_RX.test(e.file || "") && (!available || available.has(e.file)))
        .map((e, idx) => ({
            index: idx,
            guid: `huge_${e.id}`,
            title: e.title || "Episode",
            description: e.description || "",
            pubDate: e.published || "",
            audioUrl: `${baseUrl}${HUGE_AUDIO_ROUTE}/${e.file}`
        }));
}

/** Newest Huge If True videos saved by the GitHub job, newest first. [] when unavailable. */
export async function getHugeAudioEpisodes() {
    if (!token()) return [];
    if (Date.now() - listCache.at < LIST_TTL_MS && listCache.episodes.length) {
        return mapHugeEpisodes(listCache.episodes, CONFIG.BASE_URL);
    }
    try {
        const release = await fetchRelease();
        const assets = new Map((release.assets || []).map(a => [a.name, a.id]));
        const listId = assets.get("episodes.json");
        if (!listId) throw new Error("episodes.json not in release yet");
        const res = await openAsset(listId, 8000);
        if (!res.ok) throw new Error(`episodes.json HTTP ${res.status}`);
        const data = await res.json();
        const episodes = (data.episodes || []).filter(e => assets.has(e.file));
        listCache = { at: Date.now(), episodes, assets };
        console.log(`[Huge] 📡 ${episodes.length} saved episodes (list updated ${data.updatedAt || "?"})`);
        return mapHugeEpisodes(episodes, CONFIG.BASE_URL);
    } catch (err) {
        console.warn(`[Huge] ⚠️ Could not read the huge-audio release:`, err.message);
        recordFailure("HUGE_AUDIO_LIST", err.message, { detail: REPO });
        return mapHugeEpisodes(listCache.episodes, CONFIG.BASE_URL);
    }
}

function diskPath(file) {
    return path.resolve(CONFIG.DOWNLOAD_DIR, `podcast_huge_${file}`);
}

function pruneDisk() {
    try {
        const files = fs.readdirSync(CONFIG.DOWNLOAD_DIR)
            .filter(n => n.startsWith("podcast_huge_") && n.endsWith(".mp3"))
            .map(n => ({ n, t: fs.statSync(path.resolve(CONFIG.DOWNLOAD_DIR, n)).mtimeMs }))
            .sort((a, b) => b.t - a.t);
        for (const f of files.slice(KEEP_ON_DISK)) fs.unlinkSync(path.resolve(CONFIG.DOWNLOAD_DIR, f.n));
    } catch (_) {}
}

async function ensureOnDisk(file) {
    const target = diskPath(file);
    if (fs.existsSync(target) && fs.statSync(target).size > 50000) return target;
    if (inFlightDownloads.has(file)) return inFlightDownloads.get(file);

    const job = (async () => {
        if (!listCache.assets.has(file)) await getHugeAudioEpisodes();
        const assetId = listCache.assets.get(file);
        if (!assetId) throw new Error("not in release");
        const t0 = Date.now();
        const res = await openAsset(assetId, 60000);
        if (!res.ok) throw new Error(`asset HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const tmp = `${target}.part`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, target);
        console.log(`[Huge] 💾 Saved ${file} (${Math.round(buf.length / 1024)} KB) in ${Date.now() - t0}ms`);
        pruneDisk();
        return target;
    })();
    inFlightDownloads.set(file, job);
    try {
        return await job;
    } finally {
        inFlightDownloads.delete(file);
    }
}

/** Express handler: GET /huge-episode/:file */
export async function serveHugeEpisode(req, res) {
    const file = String(req.params.file || "");
    if (!FILE_RX.test(file)) return res.status(400).send("Bad file");
    try {
        const p = await ensureOnDisk(file);
        fs.utimesSync(p, new Date(), new Date());
        res.type("audio/mpeg");
        return res.sendFile(p);
    } catch (err) {
        console.warn(`[Huge] ❌ Could not serve ${file}:`, err.message);
        recordFailure("HUGE_AUDIO_FILE", err.message, { path: req.originalUrl });
        return res.status(404).send("Not found");
    }
}
