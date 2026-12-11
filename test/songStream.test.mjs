// Run: npm test   (needs ffmpeg on PATH)
// Converts a generated "song" served over local HTTP and checks that the pieces the player
// would ask Twilio to play join back into the whole song, with nothing lost or repeated.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "songstream-"));
process.env.DOWNLOAD_DIR = dir;
process.env.NODE_ENV = "test";
const { startSongRender, planSongPlayback, isPastSongEnd, makeSongChunkHandler, probePhoneMp3, byteAt, FRAME_BYTES } = await import("../src/services/songStream.js");

const SONG_SECONDS = 70;
const src = path.join(dir, "src.webm");
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=f=440:d=${SONG_SECONDS}`, "-c:a", "libopus", "-b:a", "96k", src]);

function serve(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler).listen(0, () => resolve(server));
    });
}

test("byteAt lands on 108-byte frame boundaries", () => {
    assert.equal(byteAt(0), 0);
    assert.equal(byteAt(15) % FRAME_BYTES, 0);
    assert.equal(byteAt(15), Math.floor(15 / 0.036) * 108);
    assert.equal(byteAt(10, 45) - 45, byteAt(10));
});

test("pieces of a converted song join back into the whole song", async () => {
    const source = await serve((req, res) => {
        const data = fs.readFileSync(src);
        res.writeHead(200, { "Content-Type": "audio/webm", "Content-Length": data.length });
        res.end(data);
    });
    const sourceUrl = `http://127.0.0.1:${source.address().port}/song.webm`;
    const cachePath = path.join(dir, "track_0123456789ab.mp3");
    const ended = new Promise((resolve) => startSongRender(sourceUrl, { title: "test", cachePath, onEnd: resolve }));

    const handler = makeSongChunkHandler({ verifyStreamToken: () => true, hasSession: () => true });
    const app = await serve((req, res) => {
        const u = new URL(req.url, "http://x");
        req.query = Object.fromEntries(u.searchParams);
        handler(req, Object.assign(res, { status(c) { res.statusCode = c; return res; }, send(b) { res.end(b); } }));
    });
    const base = `http://127.0.0.1:${app.address().port}`;

    // Play like Twilio with /player-continue: one piece, then the next from where it ended
    const parts = [];
    let offset = 0;
    for (let i = 0; i < 50; i++) {
        if (i > 0 && isPastSongEnd(sourceUrl, offset)) break; // what /player-continue checks
        const plan = await planSongPlayback({ fileUrl: sourceUrl, offset, volume: 1, callSid: "CA1", token: "t", baseUrl: base });
        assert.ok(plan, "a piece is planned");
        if (plan.finished) break;
        const r = await fetch(plan.url);
        assert.equal(r.status, 200);
        parts.push(Buffer.from(await r.arrayBuffer()));
        if (plan.continueAt === null) break;
        assert.ok(plan.continueAt > offset, "each piece moves forward");
        offset = plan.continueAt;
    }
    const job = await ended;
    assert.equal(job.ok, true);
    assert.equal(job.cached, true, "finished file moved into the song cache");
    assert.ok(probePhoneMp3(cachePath), "cache file is cuttable phone-format MP3");

    // Every piece except the silent ones past the end is a run of whole frames from the converted file
    const whole = fs.readFileSync(cachePath);
    const joined = Buffer.concat(parts);
    // (the last second is not worth another round trip, so up to 1s at the very end may be skipped)
    assert.ok(whole.subarray(0, joined.length).equals(joined), "pieces join seamlessly, nothing repeated or lost");
    assert.ok(whole.length - joined.length < 3000, `played ${joined.length} of ${whole.length} bytes`);
    assert.ok(Math.abs(whole.length / 3000 - SONG_SECONDS) < 1, "converted length matches the song");

    // A seek after the conversion is one piece from the new position
    const seek = await planSongPlayback({ fileUrl: sourceUrl, offset: 30, volume: 1, callSid: "CA1", token: "t", baseUrl: base });
    assert.equal(seek.continueAt, null);
    const tail = Buffer.from(await (await fetch(seek.url)).arrayBuffer());
    assert.ok(tail.equals(whole.subarray(byteAt(30))));

    // Volume changes go back to the old FFmpeg path
    assert.equal(await planSongPlayback({ fileUrl: sourceUrl, offset: 0, volume: 1.5, callSid: "CA1", token: "t", baseUrl: base }), null);
    source.close();
    app.close();
});

test("a source that never answers falls back to the old path", async () => {
    process.env.SONG_STREAM_HEAD_WAIT_MS = "1000";
    const source = await serve(() => {});
    const sourceUrl = `http://127.0.0.1:${source.address().port}/hang.webm`;
    startSongRender(sourceUrl, { title: "hang" });
    const t0 = Date.now();
    const plan = await planSongPlayback({ fileUrl: sourceUrl, offset: 0, volume: 1, callSid: "CA2", token: "t", baseUrl: "http://x" });
    assert.equal(plan, null);
    assert.ok(Date.now() - t0 < 8000);
    source.closeAllConnections?.();
    source.close();
});

test("SONG_STREAMING=off turns it all off", () => {
    process.env.SONG_STREAMING = "off";
    assert.equal(startSongRender("http://127.0.0.1:1/x.webm"), null);
    delete process.env.SONG_STREAMING;
});
