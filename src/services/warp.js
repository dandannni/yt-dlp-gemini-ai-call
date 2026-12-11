// ==============================================================================
// Cloudflare WARP for YouTube
//
// YouTube answers Render's datacenter IP with "Sign in to confirm you're not a bot".
// Cloudflare WARP gives us a different, much less flagged IP for free:
//   - wgcf registers a free WARP device and writes a WireGuard profile
//   - wireproxy runs that WireGuard tunnel in user space (no root, no kernel module)
//     and exposes it as a local HTTP proxy on 127.0.0.1
// Only YouTube traffic goes through it: yt-dlp gets --proxy, and FFmpeg / fetch get the
// proxy for googlevideo.com audio (those URLs only work from the IP that looked them up).
// Everything else (Twilio, SoundCloud, Gemini, MongoDB) stays on the normal connection.
//
// If anything here fails (binaries missing, UDP blocked, Cloudflare down), getWarpProxyUrl()
// returns null and every caller falls back to the direct connection, exactly as before.
//
// Env:
//   WARP=off              turn it off
//   WARP_PROFILE          optional fixed WireGuard profile (wgcf-profile.conf text, or base64 of it)
//   WARP_PROXY_PORT       local proxy port (default 40000)
// ==============================================================================
import { spawn, execFile } from "child_process";
import fs from "fs";
import path from "path";
import http from "http";
import tls from "tls";
import { getMongoDb } from "../db.js";

const WARP_DIR = path.join("/tmp", "warp");
const ACCOUNT_FILE = path.join(WARP_DIR, "wgcf-account.toml");
const PROFILE_FILE = path.join(WARP_DIR, "wgcf-profile.conf");
const WIREPROXY_CONF = path.join(WARP_DIR, "wireproxy.conf");
const PORT = parseInt(process.env.WARP_PROXY_PORT || "40000", 10);
const PROXY_URL = `http://127.0.0.1:${PORT}`;
const HEALTH_EVERY_MS = 60 * 1000;
const DB_DOC_ID = "warp_account";

const state = {
    healthy: false,
    child: null,
    starting: false,
    restarts: 0,
    lastCheck: null,
    lastError: null,
    exitIp: null,
    failedChecks: 0
};

function findBinary(name) {
    const candidates = [process.env[`${name.toUpperCase()}_BIN`], `/usr/local/bin/${name}`, path.resolve("bin", name)].filter(Boolean);
    return candidates.find((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }) || null;
}

export function isWarpEnabled() {
    return String(process.env.WARP || "").toLowerCase() !== "off" && process.env.NODE_ENV !== "test";
}

/** The local proxy URL while the WARP tunnel is up and working, otherwise null (use the direct connection). */
export function getWarpProxyUrl() {
    return state.healthy ? PROXY_URL : null;
}

export function getWarpStatus() {
    return {
        enabled: isWarpEnabled(),
        healthy: state.healthy,
        exitIp: state.exitIp,
        restarts: state.restarts,
        lastCheck: state.lastCheck,
        lastError: state.lastError
    };
}

const YOUTUBE_HOST = /(^|\.)(googlevideo\.com|youtube\.com|youtu\.be|ytimg\.com|youtube-nocookie\.com)$/i;

/** True for URLs whose host has to be reached through WARP (YouTube and its media servers). */
export function needsWarp(url) {
    try {
        return YOUTUBE_HOST.test(new URL(String(url)).hostname);
    } catch (_) {
        return false;
    }
}

/** FFmpeg input args that route a YouTube media URL through WARP. Put them before -i. */
export function ffmpegProxyArgs(url) {
    const proxy = getWarpProxyUrl();
    return proxy && needsWarp(url) ? ["-http_proxy", proxy] : [];
}

/** yt-dlp args that send a YouTube lookup through WARP. */
export function ytDlpProxyArgs() {
    const proxy = getWarpProxyUrl();
    return proxy ? ["--proxy", proxy] : [];
}

let undiciModule;
async function loadUndici() {
    if (undiciModule === undefined) {
        try { undiciModule = await import("undici"); } catch (_) { undiciModule = null; }
    }
    return undiciModule;
}
let proxyAgent = null;

/** fetch() that goes through WARP for YouTube URLs while WARP is up, and is plain fetch() otherwise. */
export async function warpFetch(url, options = {}) {
    const proxy = getWarpProxyUrl();
    if (proxy && needsWarp(url)) {
        const undici = await loadUndici();
        if (undici) {
            if (!proxyAgent) proxyAgent = new undici.ProxyAgent(proxy);
            return undici.fetch(url, { ...options, dispatcher: proxyAgent });
        }
    }
    return fetch(url, options);
}

// ------------------------------------------------------------------------------
// Account: kept in MongoDB so every deploy reuses the same WARP device instead of registering a new one
// ------------------------------------------------------------------------------
function decodeProfile(raw) {
    const text = String(raw || "").trim();
    if (!text) return "";
    if (text.includes("[Interface]")) return text.replace(/\\n/g, "\n");
    try {
        const decoded = Buffer.from(text, "base64").toString("utf8");
        if (decoded.includes("[Interface]")) return decoded;
    } catch (_) {}
    return "";
}

async function loadSavedAccount() {
    const db = getMongoDb();
    if (!db) return null;
    try {
        return await db.collection("system_config").findOne({ _id: DB_DOC_ID });
    } catch (_) {
        return null;
    }
}

async function saveAccount(account, profile) {
    const db = getMongoDb();
    if (!db) return;
    try {
        await db.collection("system_config").updateOne(
            { _id: DB_DOC_ID },
            { $set: { account, profile, savedAt: new Date() } },
            { upsert: true }
        );
    } catch (e) {
        console.warn(`[WARP] Could not save the WARP account: ${e.message}`);
    }
}

function run(bin, args, timeoutMs) {
    return new Promise((resolve, reject) => {
        execFile(bin, args, { cwd: WARP_DIR, timeout: timeoutMs }, (err, stdout, stderr) => {
            if (err) {
                const tail = `${stderr || ""}${stdout || ""}`.trim().split(/\r?\n/).slice(-3).join(" | ");
                return reject(new Error(`${path.basename(bin)} ${args[0]} failed: ${tail || err.message}`));
            }
            resolve(stdout);
        });
    });
}

async function ensureProfile() {
    fs.mkdirSync(WARP_DIR, { recursive: true, mode: 0o700 });

    const fixed = decodeProfile(process.env.WARP_PROFILE);
    if (fixed) {
        fs.writeFileSync(PROFILE_FILE, fixed, { mode: 0o600 });
        return "WARP_PROFILE";
    }

    const saved = await loadSavedAccount();
    if (saved && saved.profile && saved.profile.includes("[Interface]")) {
        fs.writeFileSync(PROFILE_FILE, saved.profile, { mode: 0o600 });
        if (saved.account) fs.writeFileSync(ACCOUNT_FILE, saved.account, { mode: 0o600 });
        return "saved account";
    }

    const wgcf = findBinary("wgcf");
    if (!wgcf) throw new Error("wgcf is not installed");
    if (!fs.existsSync(ACCOUNT_FILE)) {
        await run(wgcf, ["register", "--accept-tos", "--config", ACCOUNT_FILE], 30000);
    }
    await run(wgcf, ["generate", "--config", ACCOUNT_FILE, "--profile", PROFILE_FILE], 30000);
    const profile = fs.readFileSync(PROFILE_FILE, "utf8");
    const account = fs.existsSync(ACCOUNT_FILE) ? fs.readFileSync(ACCOUNT_FILE, "utf8") : "";
    await saveAccount(account, profile);
    return "new account";
}

// ------------------------------------------------------------------------------
// Health check: ask Cloudflare's trace page through the proxy, expect warp=on
// ------------------------------------------------------------------------------
export function checkProxy(proxyUrl = PROXY_URL, { host = "www.cloudflare.com", pathName = "/cdn-cgi/trace", timeoutMs = 8000 } = {}) {
    return new Promise((resolve) => {
        const { hostname, port } = new URL(proxyUrl);
        let done = false;
        const finish = (result) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { req.destroy(); } catch (_) {}
            resolve(result);
        };
        const timer = setTimeout(() => finish({ ok: false, error: "timeout" }), timeoutMs);
        const req = http.request({ host: hostname, port, method: "CONNECT", path: `${host}:443` });
        req.on("error", (e) => finish({ ok: false, error: e.message }));
        req.on("connect", (res, socket) => {
            if (res.statusCode !== 200) return finish({ ok: false, error: `proxy CONNECT ${res.statusCode}` });
            const secure = tls.connect({ socket, servername: host }, () => {
                secure.write(`GET ${pathName} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: curl/8\r\nConnection: close\r\n\r\n`);
            });
            let body = "";
            secure.on("data", (d) => { body += d.toString(); });
            secure.on("end", () => {
                const ip = (/^ip=(.+)$/m.exec(body) || [])[1] || null;
                const warp = (/^warp=(.+)$/m.exec(body) || [])[1] || null;
                finish({ ok: /^HTTP\/1\.[01] 200/.test(body), ip, warp, error: null });
            });
            secure.on("error", (e) => finish({ ok: false, error: e.message }));
        });
        req.end();
    });
}

async function healthCheck(timeoutMs = 8000) {
    const result = await checkProxy(PROXY_URL, { timeoutMs });
    state.lastCheck = new Date().toISOString();
    const wasHealthy = state.healthy;
    if (result.ok) {
        state.healthy = true;
        state.exitIp = result.ip;
        state.lastError = null;
        state.failedChecks = 0;
        if (!wasHealthy) console.log(`[WARP] ✅ Tunnel up: YouTube now goes through Cloudflare WARP (exit IP ${result.ip}, warp=${result.warp}).`);
    } else {
        state.lastError = result.error;
        state.failedChecks += 1;
        // One missed check (a slow Cloudflare page) doesn't drop a working tunnel; two in a row do
        state.healthy = wasHealthy && state.failedChecks < 2;
        if (wasHealthy && !state.healthy) console.warn(`[WARP] ⚠️ Tunnel check failed (${result.error}): YouTube is back on the direct connection until it recovers.`);
    }
    return state.healthy;
}

/** Periodic check: after 5 failed minutes in a row, restart wireproxy (the exit handler relaunches it). */
async function periodicCheck() {
    if (!state.child) return;
    await healthCheck();
    if (!state.healthy && state.failedChecks >= 5 && state.child) {
        state.failedChecks = 0;
        try { state.child.kill("SIGTERM"); } catch (_) {}
    }
    return state.healthy;
}

function launchWireproxy(bin) {
    fs.writeFileSync(WIREPROXY_CONF, `WGConfig = ${PROFILE_FILE}\n\n[http]\nBindAddress = 127.0.0.1:${PORT}\n`, { mode: 0o600 });
    const child = spawn(bin, ["-s", "-c", WIREPROXY_CONF], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr = (stderr + d.toString()).slice(-2000); });
    child.on("exit", (code, signal) => {
        if (state.child !== child) return;
        state.child = null;
        state.healthy = false;
        state.lastError = `wireproxy exited (${signal || code}): ${stderr.trim().split(/\r?\n/).slice(-2).join(" | ")}`;
        console.warn(`[WARP] ⚠️ ${state.lastError}`);
        // Restart with backoff, at most every 5 minutes after a few failures
        const delay = Math.min(5 * 60 * 1000, 5000 * 2 ** Math.min(state.restarts, 6));
        state.restarts += 1;
        setTimeout(() => { startWarp().catch(() => {}); }, delay).unref?.();
    });
    state.child = child;
    return child;
}

let healthTimer = null;

/** Starts the WARP tunnel in the background. Safe to call more than once. */
export async function startWarp() {
    if (!isWarpEnabled() || state.starting || state.child) return getWarpStatus();
    state.starting = true;
    const t0 = Date.now();
    try {
        const bin = findBinary("wireproxy");
        if (!bin) throw new Error("wireproxy is not installed");
        const source = await ensureProfile();
        launchWireproxy(bin);
        // The tunnel needs a moment for its first handshake; give it up to ~30s, then keep checking every minute
        const deadline = Date.now() + 30000;
        await new Promise((r) => setTimeout(r, 1000));
        while (state.child && Date.now() < deadline) {
            if (await healthCheck(5000)) break;
            await new Promise((r) => setTimeout(r, 1500));
        }
        if (!state.healthy) {
            console.warn(`[WARP] ⚠️ Tunnel did not come up after ${Math.round((Date.now() - t0) / 1000)}s (${state.lastError}). YouTube stays on the direct connection; retrying every minute.`);
        } else {
            console.log(`[WARP] Ready in ${Date.now() - t0}ms using the ${source}.`);
        }
        if (!healthTimer) {
            healthTimer = setInterval(() => { periodicCheck().catch(() => {}); }, HEALTH_EVERY_MS);
            healthTimer.unref?.();
        }
    } catch (e) {
        state.healthy = false;
        state.lastError = e.message;
        console.warn(`[WARP] ⚠️ Not started: ${e.message}. YouTube stays on the direct connection.`);
    } finally {
        state.starting = false;
    }
    return getWarpStatus();
}

/** Waits up to maxMs for the tunnel (used right after boot so the first song can already use it). */
export async function waitForWarp(maxMs = 0) {
    const deadline = Date.now() + maxMs;
    while (!state.healthy && state.starting && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
    }
    return state.healthy;
}

export function stopWarp() {
    const child = state.child;
    state.child = null;
    state.healthy = false;
    if (child) { try { child.kill("SIGTERM"); } catch (_) {} }
}

export const _stateForTest = state;
