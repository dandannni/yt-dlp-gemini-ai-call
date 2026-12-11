/**
 * Song cache: keeps songs you play often as small phone-quality MP3s so they
 * start instantly and keep playing even when yt-dlp, YouTube or SoundCloud break.
 *
 * Two tiers:
 *   1. Local disk (CONFIG.DOWNLOAD_DIR): fastest, but Render's free plan wipes it
 *      on every restart / spin-down. Capped at SONG_CACHE_DISK_MB, oldest-played evicted first.
 *   2. MongoDB Atlas GridFS ("tracks" bucket, metadata.songCache = true): survives
 *      restarts and redeploys. Capped at SONG_CACHE_GRIDFS_MB, least recently played
 *      evicted first. Tracks you uploaded yourself are never touched.
 *
 * A song is cached after it has been requested SONG_CACHE_MIN_PLAYS times (default 2).
 * Files are encoded at the same quality the phone stream already uses
 * (24 kbps mono, 16 kHz), about 0.18 MB per minute.
 */
import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import { GridFSBucket } from "mongodb";
import { CONFIG } from "../config.js";
import { getMongoDb, ensureTrackCachedOnDisk, invalidateGridFSCache } from "../db.js";
import { recordFailure } from "./logger.js";
import { ffmpegProxyArgs } from "./warp.js";

const MIN_VALID_BYTES = 100 * 1024;
const ENCODE_TIMEOUT_MS = 4 * 60 * 1000;
const START_DELAY_MS = 15 * 1000; // let the call's own stream warm up first on Render's tiny CPU
const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const STATS_COLLECTION = "song_cache";
const LOCAL_STATS_FILE = () => path.resolve(CONFIG.DOWNLOAD_DIR, "song_cache_stats.json");

const localStats = new Map(); // hash -> { query, title, plays, lastPlayedAt } when MongoDB is not connected
let localStatsLoaded = false;
const queue = [];
const queued = new Set();
let working = false;

export function songCacheFilename(hash) {
    return `track_${hash}.mp3`;
}

function diskPathFor(hash) {
    return path.resolve(CONFIG.DOWNLOAD_DIR, songCacheFilename(hash));
}

function isValidFile(p) {
    try {
        return fs.statSync(p).size >= MIN_VALID_BYTES;
    } catch (_) {
        return false;
    }
}

function bucket(db) {
    return new GridFSBucket(db, { bucketName: "tracks" });
}

/**
 * Returns the cached file name for this song if we have it on disk or in GridFS,
 * pulling it from GridFS onto local disk so playback starts without a round trip.
 */
export async function findCachedSong(hash) {
    if (!CONFIG.SONG_CACHE.ENABLED) return null;
    const filename = songCacheFilename(hash);
    const diskPath = diskPathFor(hash);

    if (isValidFile(diskPath)) {
        touchDiskFile(diskPath);
        touchGridFS(filename);
        return filename;
    }

    const db = getMongoDb();
    if (!db) return null;
    try {
        const docs = await bucket(db).find({ filename }).limit(1).toArray();
        if (docs.length === 0) return null;
        const localPath = await ensureTrackCachedOnDisk(filename);
        if (!localPath || !isValidFile(localPath)) return null;
        touchGridFS(filename);
        enforceDiskLimit();
        return filename;
    } catch (err) {
        console.warn(`[SongCache] ⚠️ GridFS lookup failed for ${filename}: ${err.message}`);
        return null;
    }
}

/**
 * Counts a play and, once a song has been requested often enough, saves it in
 * the background. `source` is the resolved stream URL or a local file path.
 */
export async function recordSongPlay(hash, { query = "", title = "", source = null } = {}) {
    if (!CONFIG.SONG_CACHE.ENABLED || !hash) return;
    try {
        const plays = await incrementPlays(hash, query, title);
        if (!source || plays < CONFIG.SONG_CACHE.MIN_PLAYS) return;
        if (isValidFile(diskPathFor(hash))) {
            // Already on local disk: only make sure the durable MongoDB copy exists.
            if (await needsGridFSCopy(songCacheFilename(hash))) {
                enqueue({ hash, query, title: title || query, uploadOnly: true });
            }
            return;
        }
        enqueue({ hash, query, title: title || query, source });
    } catch (err) {
        console.warn(`[SongCache] ⚠️ Could not record play for ${hash}: ${err.message}`);
    }
}

async function needsGridFSCopy(filename) {
    const db = getMongoDb();
    if (!db || CONFIG.SONG_CACHE.GRIDFS_MB <= 0) return false;
    const count = await db.collection("tracks.files").countDocuments({ filename }, { limit: 1 });
    return count === 0;
}

async function incrementPlays(hash, query, title) {
    const now = new Date();
    const db = getMongoDb();
    if (db) {
        const res = await db.collection(STATS_COLLECTION).findOneAndUpdate(
            { _id: hash },
            {
                $inc: { plays: 1 },
                $set: { lastPlayedAt: now, query, ...(title ? { title } : {}) }
            },
            { upsert: true, returnDocument: "after" }
        );
        const doc = res && Object.prototype.hasOwnProperty.call(res, "value") ? res.value : res;
        return doc?.plays || 1;
    }

    loadLocalStats();
    const entry = localStats.get(hash) || { query, title, plays: 0 };
    entry.plays += 1;
    entry.query = query;
    if (title) entry.title = title;
    entry.lastPlayedAt = now.toISOString();
    localStats.set(hash, entry);
    saveLocalStats();
    return entry.plays;
}

function loadLocalStats() {
    if (localStatsLoaded) return;
    localStatsLoaded = true;
    try {
        const raw = JSON.parse(fs.readFileSync(LOCAL_STATS_FILE(), "utf8"));
        for (const [k, v] of Object.entries(raw || {})) localStats.set(k, v);
    } catch (_) {}
}

function saveLocalStats() {
    try {
        fs.writeFileSync(LOCAL_STATS_FILE(), JSON.stringify(Object.fromEntries(localStats)));
    } catch (_) {}
}

function enqueue(job) {
    if (queued.has(job.hash)) return;
    queued.add(job.hash);
    queue.push(job);
    if (!working) {
        working = true;
        setTimeout(drainQueue, START_DELAY_MS).unref?.();
    }
}

async function drainQueue() {
    while (queue.length > 0) {
        const job = queue.shift();
        try {
            await cacheSong(job);
        } catch (err) {
            console.warn(`[SongCache] ⚠️ Caching "${job.title}" failed: ${err.message}`);
            recordFailure("SONG_CACHE", "Failed to cache song", { detail: `${job.title}: ${err.message}`.slice(0, 160) });
        } finally {
            queued.delete(job.hash);
        }
    }
    working = false;
}

async function cacheSong({ hash, query, title, source, uploadOnly = false }) {
    const filename = songCacheFilename(hash);
    const finalPath = diskPathFor(hash);
    const partPath = `${finalPath}.part`;
    const started = Date.now();

    if (uploadOnly) {
        if (!isValidFile(finalPath)) return;
        await uploadToGridFS(filename, finalPath, { query, title, bytes: fs.statSync(finalPath).size });
        return;
    }

    await encodeToPhoneMp3(source, partPath);
    if (!isValidFile(partPath)) {
        try { fs.unlinkSync(partPath); } catch (_) {}
        throw new Error("Encoded file too small");
    }
    fs.renameSync(partPath, finalPath);
    const bytes = fs.statSync(finalPath).size;
    console.log(`[SongCache] 💾 Cached "${title}" as ${filename} (${(bytes / 1024 / 1024).toFixed(2)} MB) in ${((Date.now() - started) / 1000).toFixed(1)}s`);

    enforceDiskLimit();
    await uploadToGridFS(filename, finalPath, { query, title, bytes });
}

function encodeToPhoneMp3(source, outPath) {
    return new Promise((resolve, reject) => {
        const isRemote = /^https?:\/\//i.test(String(source));
        const ffArgs = ["-hide_banner", "-loglevel", "error", "-y"];
        if (isRemote) {
            ffArgs.push(
                "-user_agent", CHROME_UA,
                "-rw_timeout", "15000000",
                "-reconnect", "1",
                "-reconnect_streamed", "1",
                "-reconnect_delay_max", "5",
                ...ffmpegProxyArgs(source)
            );
        }
        ffArgs.push(
            "-i", String(source),
            "-t", String(CONFIG.SONG_CACHE.MAX_SECONDS),
            "-vn", "-map", "0:a:0",
            "-c:a", "libmp3lame", "-b:a", "24k", "-ac", "1", "-ar", "16000",
            "-f", "mp3", outPath
        );

        // Lowest CPU priority so a live call's stream never stutters while we encode.
        const useNice = process.platform === "linux";
        const child = useNice ? spawn("nice", ["-n", "19", "ffmpeg", ...ffArgs]) : spawn("ffmpeg", ffArgs);
        let stderr = "";
        let settled = false;
        const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) {
                try { fs.unlinkSync(outPath); } catch (_) {}
                reject(err);
            } else {
                resolve();
            }
        };
        const timer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch (_) {}
            finish(new Error("ffmpeg timed out"));
        }, ENCODE_TIMEOUT_MS);
        child.stderr.on("data", (d) => { stderr = (stderr + d.toString()).slice(-400); });
        child.on("error", (e) => finish(e));
        child.on("close", (code) => finish(code === 0 ? null : new Error(stderr.trim().split(/\r?\n/).pop() || `ffmpeg exit ${code}`)));
    });
}

async function uploadToGridFS(filename, filePath, { query, title, bytes }) {
    const db = getMongoDb();
    if (!db || CONFIG.SONG_CACHE.GRIDFS_MB <= 0) return;
    if (bytes > CONFIG.SONG_CACHE.GRIDFS_MB * 1024 * 1024) return;

    const b = bucket(db);
    const existing = await b.find({ filename }).toArray();
    if (existing.some(d => !d.metadata?.songCache)) {
        // You uploaded a file with this name yourself: never overwrite it.
        return;
    }

    await new Promise((resolve, reject) => {
        const up = b.openUploadStream(filename, {
            metadata: { songCache: true, query, title, lastPlayedAt: new Date() }
        });
        fs.createReadStream(filePath).pipe(up).on("finish", resolve).on("error", reject);
    });
    for (const doc of existing) {
        try { await b.delete(doc._id); } catch (_) {}
    }
    invalidateGridFSCache();
    console.log(`[SongCache] ☁️ Saved ${filename} to MongoDB so it survives restarts`);
    await enforceGridFSLimit(db);
}

/** Deletes the least recently played cached songs from local disk until under the cap. */
export function enforceDiskLimit() {
    try {
        const dir = path.resolve(CONFIG.DOWNLOAD_DIR);
        const files = fs.readdirSync(dir)
            .filter(f => /^track_[a-f0-9]{12}\.mp3$/.test(f))
            .map(f => {
                const p = path.resolve(dir, f);
                const st = fs.statSync(p);
                return { p, size: st.size, mtime: st.mtimeMs };
            })
            .sort((a, b) => a.mtime - b.mtime);
        let total = files.reduce((s, f) => s + f.size, 0);
        const cap = CONFIG.SONG_CACHE.DISK_MB * 1024 * 1024;
        for (const f of files) {
            if (total <= cap) break;
            try {
                fs.unlinkSync(f.p);
                total -= f.size;
                console.log(`[SongCache] 🧹 Evicted ${path.basename(f.p)} from disk (cap ${CONFIG.SONG_CACHE.DISK_MB} MB)`);
            } catch (_) {}
        }
    } catch (_) {}
}

/** Deletes the least recently played auto-cached songs from GridFS until under the cap. */
export async function enforceGridFSLimit(db = getMongoDb()) {
    if (!db) return;
    const files = await db.collection("tracks.files")
        .find({ "metadata.songCache": true })
        .project({ _id: 1, filename: 1, length: 1, "metadata.lastPlayedAt": 1, uploadDate: 1 })
        .toArray();
    files.sort((a, b) => new Date(a.metadata?.lastPlayedAt || a.uploadDate) - new Date(b.metadata?.lastPlayedAt || b.uploadDate));
    let total = files.reduce((s, f) => s + (f.length || 0), 0);
    const cap = CONFIG.SONG_CACHE.GRIDFS_MB * 1024 * 1024;
    const b = bucket(db);
    let evicted = 0;
    for (const f of files) {
        if (total <= cap) break;
        try {
            await b.delete(f._id);
            total -= f.length || 0;
            evicted++;
            console.log(`[SongCache] 🧹 Evicted ${f.filename} from MongoDB (cap ${CONFIG.SONG_CACHE.GRIDFS_MB} MB)`);
        } catch (_) {}
    }
    if (evicted) invalidateGridFSCache();
}

function touchDiskFile(p) {
    try {
        const now = new Date();
        fs.utimesSync(p, now, now);
    } catch (_) {}
}

function touchGridFS(filename) {
    const db = getMongoDb();
    if (!db) return;
    db.collection("tracks.files")
        .updateOne({ filename, "metadata.songCache": true }, { $set: { "metadata.lastPlayedAt": new Date() } })
        .catch(() => {});
}
