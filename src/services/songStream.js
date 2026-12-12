/**
 * Progressive song playback ("streaming") for phone calls.
 *
 * Why: Twilio's <Play> downloads the whole response before it starts playing. The old music path
 * transcoded the entire song through FFmpeg inside that one response, so the caller heard nothing
 * until the full song was converted (7-23s on Render's free CPU, on top of the lookup).
 *
 * How: as soon as a song's audio URL is known, one background FFmpeg converts it to the phone
 * format (24 kbps mono 16 kHz CBR MP3) into a file. Because every MP3 frame of that format is
 * exactly 108 bytes / 36 ms, any time range maps to an exact byte range. The player asks Twilio
 * to <Play> everything converted so far (at least 10s) as one piece, served from disk with a
 * Content-Length so Twilio starts playing at once. When that piece ends, Twilio follows a
 * <Redirect> to /player-continue, which plays the next piece from exactly where the last one
 * ended. By then the conversion is usually done, so a song is normally 2-3 pieces.
 * (Twilio fetches all <Play>s of one response at the same time, with a ~30s timeout, so the
 * pieces must come one response at a time.)
 *
 * Safety nets:
 *   - SONG_STREAMING=off turns all of this off (old path everywhere).
 *   - If a piece is not ready within a few seconds, the player uses the old path from that point.
 *   - Volume changes still use the old FFmpeg path.
 *   - The finished file becomes the song cache's disk copy (track_<hash>.mp3), so replays,
 *     seeks and the MongoDB cache upload don't download the song again.
 */
import { spawn } from "child_process";
import { ffmpegProxyArgs } from "./warp.js";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { CONFIG, resolveSafeFilePath } from "../config.js";
import { recordFailure, trackOutboundBytes } from "./logger.js";
import { looksLikePreviewAudio } from "./songFilter.js";

export const FRAME_BYTES = 108;          // MPEG-2 Layer III, 24 kbps, 16 kHz, no padding
export const FRAME_SECONDS = 0.036;      // 576 samples / 16000 Hz
export const BYTES_PER_SECOND = 3000;

// A piece is played once at least this much audio past its start is converted
export const MIN_PIECE_SECONDS = 10;
// How long the player waits for the first piece before using the old path, and how long a later
// piece may wait for the conversion (Twilio gives up on a media fetch after roughly 30s)
const headWaitMs = () => Math.max(1000, Number(process.env.SONG_STREAM_HEAD_WAIT_MS) || 6000);
const PIECE_WAIT_MS = Math.max(1000, Number(process.env.SONG_STREAM_PIECE_WAIT_MS) || 20000);
const IDLE_CLEANUP_MS = 60 * 60 * 1000;
const MIN_PARTIAL_BYTES = 2 * BYTES_PER_SECOND;
const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const jobs = new Map();          // id -> job
const jobsBySource = new Map();  // source URL -> id
let silentBufferPromise = null;
let sweepTimer = null;

export function isSongStreamingEnabled() {
    return String(process.env.SONG_STREAMING || "on").toLowerCase() !== "off";
}

/** Byte position of time t (seconds) in a phone-format file, rounded down to a frame boundary. */
export function byteAt(seconds, dataStart = 0) {
    const frames = Math.floor(Math.max(0, Number(seconds) || 0) / FRAME_SECONDS + 1e-6);
    return dataStart + frames * FRAME_BYTES;
}

function alignDown(bytes, dataStart = 0) {
    return dataStart + Math.floor(Math.max(0, bytes - dataStart) / FRAME_BYTES) * FRAME_BYTES;
}

function durationHintFromUrl(url) {
    const m = String(url || "").match(/[?&]dur=(\d+(?:\.\d+)?)/);
    return m ? Number(m[1]) : 0;
}

function ensureSweep() {
    if (sweepTimer) return;
    sweepTimer = setInterval(() => {
        const now = Date.now();
        for (const job of jobs.values()) {
            if (!job.ended || now - job.lastUsed < IDLE_CLEANUP_MS) continue;
            jobs.delete(job.id);
            if (jobsBySource.get(job.sourceUrl) === job.id) jobsBySource.delete(job.sourceUrl);
            if (!job.cached) {
                try { fs.unlinkSync(job.path); } catch (_) {}
            }
        }
    }, 10 * 60 * 1000);
    sweepTimer.unref?.();
}

function notify(job) {
    for (const fn of [...job.waiters]) fn();
}

/**
 * Starts converting a song to the phone format in the background (or returns the job that is
 * already converting the same URL). Returns null when streaming is off or the URL is not remote.
 *
 * options.cachePath: where to keep the finished file as the song cache's disk copy.
 * options.onEnd(job): called once when the conversion ends (job.ok says if it succeeded).
 */
export function startSongRender(sourceUrl, { hash = "", title = "", durationHint = 0, cachePath = null, maxCacheSeconds = 900, onEnd = null } = {}) {
    if (!isSongStreamingEnabled()) return null;
    if (!/^https?:\/\//i.test(String(sourceUrl || ""))) return null;

    const existingId = jobsBySource.get(sourceUrl);
    const existing = existingId && jobs.get(existingId);
    if (existing && !(existing.ended && !existing.ok)) {
        existing.lastUsed = Date.now();
        if (onEnd) {
            if (existing.ended) setImmediate(() => { try { onEnd(existing); } catch (_) {} });
            else existing.endCallbacks.push(onEnd);
        }
        return existing;
    }

    ensureSweep();
    const id = crypto.randomBytes(8).toString("hex");
    const job = {
        id,
        hash,
        title,
        sourceUrl,
        path: path.resolve(CONFIG.DOWNLOAD_DIR, `stream_${id}.mp3`),
        dataStart: 0,
        durationHint: Number(durationHint) || durationHintFromUrl(sourceUrl),
        flushed: 0,
        ended: false,
        ok: false,
        cached: false,
        error: null,
        startedAt: Date.now(),
        firstBytesMs: null,
        lastUsed: Date.now(),
        waiters: new Set(),
        endCallbacks: onEnd ? [onEnd] : []
    };
    jobs.set(id, job);
    jobsBySource.set(sourceUrl, id);

    const ffArgs = [
        "-hide_banner", "-loglevel", "error", "-nostdin",
        "-user_agent", CHROME_UA,
        "-rw_timeout", "15000000",
        "-reconnect", "1",
        "-reconnect_streamed", "1",
        "-reconnect_delay_max", "5",
        // Small probe: a 512 KB probe made SoundCloud's HLS wait ~3.6s before the first audio
        "-probesize", "131072",
        "-analyzeduration", "500000",
        // YouTube audio URLs only work from the IP that looked them up, so they go through WARP too
        ...ffmpegProxyArgs(sourceUrl),
        "-i", sourceUrl,
        "-vn", "-map", "0:a:0",
        "-c:a", "libmp3lame", "-b:a", "24k", "-ac", "1", "-ar", "16000",
        // No bit reservoir, Xing frame or ID3 tag: every frame stands alone, so any frame
        // boundary is a clean place to cut the file into pieces.
        "-reservoir", "0", "-write_xing", "0", "-id3v2_version", "0",
        "-f", "mp3", "pipe:1"
    ];

    let out;
    let child;
    try {
        out = fs.createWriteStream(job.path);
        child = spawn("ffmpeg", ffArgs);
    } catch (err) {
        finish(false, err.message);
        return job;
    }
    job.child = child;
    let stderr = "";
    let finished = false;

    function finish(ok, error = null) {
        if (finished) return;
        finished = true;
        job.ended = true;
        job.ok = ok;
        job.error = error;
        job.child = null;
        const secs = ((Date.now() - job.startedAt) / 1000).toFixed(1);
        const audioSecs = Math.round(job.flushed / BYTES_PER_SECOND);
        if (ok) {
            console.log(`[SongStream] ✅ Converted "${title || hash}" (${audioSecs}s of audio, ${(job.flushed / 1024).toFixed(0)} KB) in ${secs}s, first audio after ${job.firstBytesMs ?? "?"}ms`);
            // A 30s preview of a longer track must never become the cached copy of the song
            if (cachePath && audioSecs <= maxCacheSeconds && !looksLikePreviewAudio(audioSecs, job.durationHint)) {
                try {
                    if (!fs.existsSync(cachePath)) {
                        fs.renameSync(job.path, cachePath);
                        job.path = cachePath;
                        job.cached = true;
                    }
                } catch (err) {
                    console.warn(`[SongStream] ⚠️ Could not keep "${title || hash}" in the song cache: ${err.message}`);
                }
            }
        } else {
            console.warn(`[SongStream] ⚠️ Conversion of "${title || hash}" failed after ${secs}s (${audioSecs}s of audio ready): ${error || "unknown error"}`);
            recordFailure("SONG_STREAM", "Background song conversion failed", { detail: `${title || hash}: ${String(error || "").slice(0, 140)}` });
        }
        notify(job);
        for (const cb of job.endCallbacks.splice(0)) {
            try { cb(job); } catch (_) {}
        }
    }

    child.stdout.on("data", (chunk) => {
        const len = chunk.length;
        out.write(chunk, () => {
            if (job.firstBytesMs === null) job.firstBytesMs = Date.now() - job.startedAt;
            job.flushed += len;
            notify(job);
        });
    });
    child.stderr.on("data", (d) => { if (stderr.length < 2000) stderr += d.toString(); });
    child.on("error", (err) => {
        out.end();
        finish(false, `FFmpeg could not start: ${err.message}`);
    });
    child.on("close", (code) => {
        out.end(() => {
            const okBytes = job.flushed >= 5 * BYTES_PER_SECOND;
            if (code === 0 && okBytes) finish(true);
            else finish(false, (stderr.trim().split(/\r?\n/).pop() || `FFmpeg exit ${code}`) + (okBytes ? "" : " (no audio)"));
        });
    });

    console.log(`[SongStream] ▶️ Converting "${title || hash}" in the background (job ${id})`);
    return job;
}

/** Waits until the job has `bytes` bytes on disk, or the conversion ended, or the timeout passes. */
export function waitForBytes(job, bytes, timeoutMs) {
    return new Promise((resolve) => {
        const check = () => {
            if (job.flushed >= bytes || job.ended) {
                cleanup();
                resolve(true);
                return true;
            }
            return false;
        };
        const timer = setTimeout(() => { cleanup(); resolve(job.flushed >= bytes || job.ended); }, timeoutMs);
        const cleanup = () => { clearTimeout(timer); job.waiters.delete(check); };
        if (check()) return;
        job.waiters.add(check);
    });
}

/**
 * Checks that a local MP3 is in the phone format (24 kbps mono 16 kHz MPEG-2 Layer III) so it can be
 * cut by byte position. Returns the byte where audio frames start, or null.
 */
export function probePhoneMp3(filePath) {
    let fd;
    try {
        fd = fs.openSync(filePath, "r");
        const size = fs.fstatSync(fd).size;
        const head = Buffer.alloc(10);
        if (fs.readSync(fd, head, 0, 10, 0) < 10) return null;
        let start = 0;
        if (head.toString("latin1", 0, 3) === "ID3") {
            start = 10 + (((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f));
        }
        const isFrame = (pos) => {
            const b = Buffer.alloc(4);
            if (fs.readSync(fd, b, 0, 4, pos) < 4) return false;
            // FF F3 = MPEG-2 Layer III without CRC; 0x38 = 24 kbps, 16 kHz, no padding; 0xC0 = mono
            return b[0] === 0xff && b[1] === 0xf3 && (b[2] & 0xfe) === 0x38 && (b[3] & 0xc0) === 0xc0;
        };
        if (!isFrame(start)) return null;
        // Spot-check frames further in: a VBR or other-format file fails here
        const frames = Math.floor((size - start) / FRAME_BYTES);
        for (const f of [1, Math.floor(frames / 2), frames - 1]) {
            if (f > 0 && !isFrame(start + f * FRAME_BYTES)) return null;
        }
        return { dataStart: start, size };
    } catch (_) {
        return null;
    } finally {
        if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {}
    }
}

function localFileFromUrl(fileUrl) {
    const m = String(fileUrl || "").match(/\/(?:audio|tracks|music)\/(track_[a-f0-9]{12}\.mp3)(?:\?|$)/);
    if (!m) return null;
    const p = resolveSafeFilePath(CONFIG.DOWNLOAD_DIR, m[1]);
    return p && fs.existsSync(p) ? { name: m[1], path: p } : null;
}

function staticJobForFile(name, filePath) {
    const probe = probePhoneMp3(filePath);
    if (!probe) return null;
    return {
        id: `f_${name}`,
        title: name,
        sourceUrl: null,
        path: filePath,
        dataStart: probe.dataStart,
        flushed: probe.size,
        ended: true,
        ok: true,
        cached: true,
        isStatic: true,
        lastUsed: Date.now(),
        waiters: new Set()
    };
}

function getJob(id) {
    const s = String(id || "");
    if (s.startsWith("f_")) {
        const name = s.slice(2);
        if (!/^track_[a-f0-9]{12}\.mp3$/.test(name)) return null;
        const p = resolveSafeFilePath(CONFIG.DOWNLOAD_DIR, name);
        return p && fs.existsSync(p) ? staticJobForFile(name, p) : null;
    }
    return jobs.get(s) || null;
}

/** The background conversion (or the cached phone-format file) for a player URL, if any. */
export function findJobForUrl(fileUrl) {
    if (!isSongStreamingEnabled() || !fileUrl) return null;
    const id = jobsBySource.get(fileUrl);
    if (id && jobs.has(id)) return jobs.get(id);
    const local = localFileFromUrl(fileUrl);
    if (local) return staticJobForFile(local.name, local.path);
    return null;
}

function knownDurationSeconds(job) {
    if (job.ended) return Math.max(0, (job.flushed - job.dataStart) / BYTES_PER_SECOND);
    return job.durationHint || 0;
}

/** True when the song behind this player URL is fully converted and `seconds` is at (or past) its end. */
export function isPastSongEnd(fileUrl, seconds) {
    const job = findJobForUrl(fileUrl);
    return Boolean(job && job.ended && job.ok && Number(seconds) >= knownDurationSeconds(job) - 1);
}

/**
 * Builds the list of URLs for Twilio to <Play> back to back, starting at `offset` seconds.
 * Returns null when the old /stream-audio path should be used instead.
 */
export async function planSongPlayback({ fileUrl, offset = 0, volume = 1.0, callSid, token, baseUrl }) {
    if (Math.abs((Number(volume) || 1) - 1.0) >= 0.05) return null; // volume changes need FFmpeg
    const job = findJobForUrl(fileUrl);
    if (!job) return null;
    job.lastUsed = Date.now();
    const start = Math.max(0, Number(offset) || 0);

    if (!job.ended) {
        const t0 = Date.now();
        const need = byteAt(start + MIN_PIECE_SECONDS, job.dataStart);
        await waitForBytes(job, need, headWaitMs());
        if (job.flushed < need && !job.ended) {
            console.warn(`[SongStream] ⏱️ Piece from ${Math.round(start)}s of "${job.title}" not ready after ${Date.now() - t0}ms; using the old stream path for this play`);
            recordFailure("SONG_STREAM_SLOW", "Song piece not ready in time; used the old path", { callSid, detail: job.title });
            return null;
        }
    }
    if (job.ended && !job.ok) return null; // conversion failed: the old path streams straight from the source

    const dur = knownDurationSeconds(job);
    if (job.ended && start >= dur - 1) return { finished: true }; // nothing left of the song to play

    const q = `callSid=${encodeURIComponent(callSid)}&token=${encodeURIComponent(token)}`;
    const cb = Date.now();
    const pieceUrl = (from, to) => `${baseUrl}/song-chunk?id=${encodeURIComponent(job.id)}&from=${from}${to !== null ? `&to=${to}` : ""}&${q}&_cb=${cb}`;

    if (job.ended) {
        return { url: pieceUrl(start, null), continueAt: null, jobId: job.id, mode: job.isStatic ? "cached-file" : "converted" };
    }

    // Still converting: play everything converted so far, and continue from where it ends.
    // (Twilio fetches every <Play> of a response at once, so the next piece must come in a
    // later response, after this one has played.)
    const frames = Math.floor((alignDown(job.flushed, job.dataStart) - job.dataStart) / FRAME_BYTES);
    const to = Number((frames * FRAME_SECONDS).toFixed(3));
    return { url: pieceUrl(start, to), continueAt: to, jobId: job.id, mode: "progressive" };
}

function getSilentBuffer() {
    if (!silentBufferPromise) {
        silentBufferPromise = new Promise((resolve) => {
            const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "0.3",
                "-c:a", "libmp3lame", "-b:a", "24k", "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3", "pipe:1"]);
            const parts = [];
            child.stdout.on("data", (d) => parts.push(d));
            child.on("error", () => resolve(Buffer.alloc(0)));
            child.on("close", () => resolve(Buffer.concat(parts)));
        });
    }
    return silentBufferPromise;
}

async function sendSilence(res) {
    const buf = await getSilentBuffer();
    res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": buf.length, "Cache-Control": "no-store" });
    res.end(buf);
}

/** Old-style fallback for one piece: transcode it live from the source URL. */
function streamPieceLive(req, res, job, from, to) {
    const args = [
        "-hide_banner", "-loglevel", "error", "-nostdin",
        "-user_agent", CHROME_UA, "-rw_timeout", "10000000",
        "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
        ...ffmpegProxyArgs(job.sourceUrl),
        "-ss", String(from), "-i", job.sourceUrl
    ];
    if (to !== null) args.push("-t", String(Math.max(1, to - from)));
    args.push("-vn", "-map", "0:a:0", "-c:a", "libmp3lame", "-b:a", "24k", "-ac", "1", "-ar", "16000", "-f", "mp3", "pipe:1");
    res.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "no-store", "Transfer-Encoding": "chunked" });
    const child = spawn("ffmpeg", args);
    child.stdout.on("data", (c) => trackOutboundBytes(c.length));
    child.stdout.pipe(res);
    child.on("error", () => { try { res.end(); } catch (_) {} });
    child.on("close", () => { try { res.end(); } catch (_) {} });
    req.on("close", () => { try { child.kill("SIGKILL"); } catch (_) {} });
}

function sendFileRange(req, res, job, startByte, endByteExclusive) {
    const total = endByteExclusive - startByte;
    let s = startByte;
    let e = endByteExclusive - 1;
    let status = 200;
    const headers = { "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
    const range = req.headers.range;
    if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        if (m) {
            const rs = m[1] === "" ? null : parseInt(m[1], 10);
            const re = m[2] === "" ? null : parseInt(m[2], 10);
            let a = rs !== null ? rs : Math.max(0, total - (re || 0));
            let b = rs !== null ? (re !== null ? Math.min(re, total - 1) : total - 1) : total - 1;
            if (a >= total || b < a) {
                res.writeHead(416, { "Content-Range": `bytes */${total}` });
                return res.end();
            }
            headers["Content-Range"] = `bytes ${a}-${b}/${total}`;
            s = startByte + a;
            e = startByte + b;
            status = 206;
        }
    }
    headers["Content-Length"] = e - s + 1;
    const open = (retry) => {
        const stream = fs.createReadStream(job.path, { start: s, end: e });
        stream.once("error", (err) => {
            // The finished file may have just been moved into the song cache: try its new path once
            if (retry && err.code === "ENOENT") return open(false);
            if (!res.headersSent) res.writeHead(500);
            res.end();
        });
        stream.once("open", () => {
            res.writeHead(status, headers);
            trackOutboundBytes(e - s + 1);
            stream.pipe(res);
        });
        req.on("close", () => stream.destroy());
    };
    open(true);
}

/** GET /song-chunk?id=&from=&to=&callSid=&token= : serves one piece of a song. */
export function makeSongChunkHandler({ verifyStreamToken, hasSession }) {
    return async function handleSongChunk(req, res) {
        const reqStart = Date.now();
        const { id, callSid, token } = req.query;
        if (!verifyStreamToken(callSid, token) || !hasSession(callSid)) {
            recordFailure("STREAM_403", "Unauthorized song piece request", { callSid, path: req.path, status: 403 });
            return res.status(403).send("403 Forbidden");
        }
        const from = Math.max(0, parseFloat(req.query.from) || 0);
        const to = req.query.to !== undefined ? Math.max(from, parseFloat(req.query.to) || 0) : null;
        const job = getJob(id);
        const label = `piece ${from}-${to ?? "end"}s`;
        if (!job) {
            console.warn(`[SongStream] ⚠️ ${label}: conversion ${id} is gone; playing silence (call=${callSid})`);
            recordFailure("SONG_STREAM_GONE", "Song piece requested for a conversion that no longer exists", { callSid, detail: String(id) });
            return sendSilence(res);
        }
        job.lastUsed = Date.now();

        const startByte = byteAt(from, job.dataStart);
        const wantEnd = to !== null ? byteAt(to, job.dataStart) : Infinity;
        if (!job.ended && job.flushed < wantEnd) {
            await waitForBytes(job, wantEnd, PIECE_WAIT_MS);
        }
        if (req.destroyed) return;
        const available = alignDown(job.flushed, job.dataStart);
        const endByte = Math.min(wantEnd, available);
        const waited = Date.now() - reqStart;

        const failed = job.ended && !job.ok;
        const covered = endByte >= wantEnd || (job.ended && job.ok);
        if (endByte - startByte >= FRAME_BYTES && (covered || (!failed && endByte - startByte >= MIN_PARTIAL_BYTES))) {
            const short = !covered;
            const msg = `[SongStream] 🎵 ${label} of "${job.title}": ${((endByte - startByte) / 1024).toFixed(0)} KB${waited > 50 ? `, waited ${waited}ms` : ""}${short ? " (cut short: conversion too slow)" : ""} (call=${callSid})`;
            if (short) {
                console.warn(msg);
                recordFailure("SONG_STREAM_SHORT", "Song piece cut short because the conversion fell behind", { callSid, detail: job.title });
            } else {
                console.log(msg);
            }
            return sendFileRange(req, res, job, startByte, endByte);
        }
        if (job.ended && job.ok && startByte >= available) {
            return sendSilence(res); // past the end of the song
        }
        if (job.sourceUrl) {
            console.warn(`[SongStream] 🔁 ${label} of "${job.title}" not ready after ${waited}ms; transcoding it live like before (call=${callSid})`);
            recordFailure("SONG_STREAM_FALLBACK", "Song piece not ready; transcoded live", { callSid, detail: job.title });
            return streamPieceLive(req, res, job, from, to);
        }
        return sendSilence(res);
    };
}

// For tests
export function _jobsForTest() {
    return { jobs, jobsBySource };
}
