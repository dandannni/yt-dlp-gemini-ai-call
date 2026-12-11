// Run: npm test   (needs ffmpeg and openssl on PATH)
// Checks the WARP routing without a real tunnel: a local CONNECT proxy stands in for wireproxy and
// sends every host to a local HTTPS server, so we can see what goes through the proxy and what doesn't.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "warp-"));
process.env.DOWNLOAD_DIR = dir;
process.env.NODE_ENV = "test";
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // the local HTTPS server uses a self-signed certificate

// Self-signed HTTPS "googlevideo" server
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")], { stdio: "ignore" });
const SONG_SECONDS = 20;
const songFile = path.join(dir, "song.webm");
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=f=440:d=${SONG_SECONDS}`, "-c:a", "libopus", "-b:a", "64k", songFile]);
const httpsServer = https.createServer({ key: fs.readFileSync(path.join(dir, "key.pem")), cert: fs.readFileSync(path.join(dir, "cert.pem")) }, (req, res) => {
    if (req.url.startsWith("/cdn-cgi/trace")) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        return res.end("fl=1\nip=104.28.0.1\nwarp=on\n");
    }
    const data = fs.readFileSync(songFile);
    res.writeHead(200, { "Content-Type": "audio/webm", "Content-Length": data.length });
    res.end(data);
});
await new Promise((r) => httpsServer.listen(0, "127.0.0.1", r));

// Fake wireproxy: an HTTP CONNECT proxy that records the hosts it was asked for
const connected = [];
const proxy = http.createServer((req, res) => { res.writeHead(405); res.end(); });
proxy.on("connect", (req, client, head) => {
    connected.push(req.url);
    const upstream = net.connect(httpsServer.address().port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
process.env.WARP_PROXY_PORT = String(proxy.address().port);

const warp = await import("../src/services/warp.js");
const { youtubeArgs } = await import("../src/services/music.js");
const { startSongRender, probePhoneMp3 } = await import("../src/services/songStream.js");

after(() => { httpsServer.close(); proxy.close(); });

test("only YouTube hosts are sent through WARP", () => {
    assert.equal(warp.needsWarp("https://rr3---sn-abc.googlevideo.com/videoplayback?x=1"), true);
    assert.equal(warp.needsWarp("https://www.youtube.com/watch?v=1"), true);
    assert.equal(warp.needsWarp("https://cf-hls-media.sndcdn.com/media/x.m3u8"), false);
    assert.equal(warp.needsWarp("https://notyoutube.com/x"), false);
    assert.equal(warp.needsWarp("/tmp/track_abc.mp3"), false);
});

test("with the tunnel down, nothing changes (direct connection)", () => {
    warp._stateForTest.healthy = false;
    assert.equal(warp.getWarpProxyUrl(), null);
    assert.deepEqual(warp.ffmpegProxyArgs("https://x.googlevideo.com/a"), []);
    assert.deepEqual(warp.ytDlpProxyArgs(), []);
    const client = ["--extractor-args", "youtube:player_client=ios,android,tv"];
    assert.deepEqual(youtubeArgs(client, 0), client);
});

test("with the tunnel up, yt-dlp uses the proxy and the fast visionOS client, then default clients", () => {
    warp._stateForTest.healthy = true;
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    assert.equal(warp.getWarpProxyUrl(), proxyUrl);
    assert.deepEqual(youtubeArgs(["--extractor-args", "youtube:player_client=ios,android,tv"], 0),
        ["--proxy", proxyUrl, "--extractor-args", "youtube:player_client=visionos"]);
    assert.deepEqual(youtubeArgs(["--extractor-args", "youtube:player_client=tv_embedded,web_embedded"], 1), ["--proxy", proxyUrl]);
    assert.deepEqual(warp.ffmpegProxyArgs("https://x.googlevideo.com/a"), ["-http_proxy", proxyUrl]);
    assert.deepEqual(warp.ffmpegProxyArgs("https://cf-media.sndcdn.com/a.mp3"), []);
});

test("health check reads warp=on through the proxy", async () => {
    const result = await warp.checkProxy(warp.getWarpProxyUrl() || `http://127.0.0.1:${proxy.address().port}`, { host: "www.cloudflare.com" });
    assert.equal(result.ok, true);
    assert.equal(result.warp, "on");
    assert.equal(result.ip, "104.28.0.1");
    assert.ok(connected.includes("www.cloudflare.com:443"));
});

test("health check fails cleanly when the proxy is gone", async () => {
    const result = await warp.checkProxy("http://127.0.0.1:1", { timeoutMs: 2000 });
    assert.equal(result.ok, false);
});

test("a googlevideo song is converted through the proxy (FFmpeg -http_proxy over HTTPS)", async () => {
    warp._stateForTest.healthy = true;
    connected.length = 0;
    const url = "https://rr1---sn-test.googlevideo.com/videoplayback?id=1";
    const job = startSongRender(url, { hash: "warptest0001", title: "warp test", durationHint: SONG_SECONDS });
    await new Promise((resolve) => {
        const t = setInterval(() => { if (job.ended) { clearInterval(t); resolve(); } }, 100);
    });
    assert.equal(job.ok, true, `conversion failed: ${job.error}`);
    assert.ok(connected.includes("rr1---sn-test.googlevideo.com:443"), `proxy saw: ${connected.join(", ")}`);
    const info = probePhoneMp3(job.path);
    const seconds = (info.size - info.dataStart) / 3000;
    assert.ok(Math.abs(seconds - SONG_SECONDS) < 1, `duration ${seconds}`);
});

test("warpFetch sends YouTube URLs through the proxy and others direct", async () => {
    warp._stateForTest.healthy = true;
    connected.length = 0;
    const res = await warp.warpFetch("https://rr2---sn-test.googlevideo.com/videoplayback?id=2", { headers: { Range: "bytes=0-99" } });
    assert.equal(res.status, 200);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.ok(buf.length > 100);
    assert.ok(connected.includes("rr2---sn-test.googlevideo.com:443"));

    connected.length = 0;
    const direct = await warp.warpFetch(`https://127.0.0.1:${httpsServer.address().port}/cdn-cgi/trace`);
    assert.equal(direct.status, 200);
    assert.equal(connected.length, 0);
});
