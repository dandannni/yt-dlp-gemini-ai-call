import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { WebSocket } from "ws";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "voiceos-upgrade-test-"));
process.env.NODE_ENV = "test";
process.env.VOICEOS_SKIP_AUTOSTART = "1";
process.env.DOWNLOAD_DIR = tmpDir;
process.env.MONGODB_URI = "";
process.env.GEMINI_API_KEYS = "test-key-1,test-key-2";
process.env.ADMIN_SECRET = "unit-test-admin-secret";
process.env.TWILIO_AUTH_TOKEN = "unit-test-twilio-secret";
process.env.APP_SESSION_SECRET = "unit-test-app-session-secret";
process.env.ADMIN_PIN = "2468";
process.env.PUBLIC_URL = "http://127.0.0.1:0";

const db = await import("../src/db.js");
const tts = await import("../src/services/tts.js");
const gemini = await import("../src/services/gemini.js");
const liveCall = await import("../src/services/liveCall.js");
const topHits = await import("../src/services/topHits.js");
const news = await import("../src/services/news.js");
const albumRoutes = await import("../src/routes/albumRoutes.js");
const serverMod = await import("../server.js");

await db.initDB();

const server = http.createServer(serverMod.app);
liveCall.attachMediaStreamServer(server);
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;
const { CONFIG } = await import("../src/config.js");
CONFIG.BASE_URL = baseUrl;

const originalFetch = globalThis.fetch;

after(() => {
    globalThis.fetch = originalFetch;
    gemini.setGeminiSdkFactoryForTests(null);
    server.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test("news EN primary feed starts with working ynetnews URL", () => {
    assert.equal(news.NEWS_CHANNELS[1].urls.en[0], "https://www.ynetnews.com/Integration/StoryRss3082.xml");
});

test("public /health is trimmed and /admin/fail-logs requires header secret (not query param)", async () => {
    const healthRes = await originalFetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, "ok");
    assert.equal(health.baseUrl, undefined);
    assert.equal(health.recentFailures, undefined);
    assert.equal(health.youtubeWarp, undefined);
    assert.ok(health.startedAt);

    const queryLeakRes = await originalFetch(`${baseUrl}/admin/fail-logs?secret=${CONFIG.ADMIN_SECRET}`);
    assert.equal(queryLeakRes.status, 401);

    const headerRes = await originalFetch(`${baseUrl}/admin/fail-logs`, {
        headers: { "x-admin-secret": CONFIG.ADMIN_SECRET }
    });
    assert.equal(headerRes.status, 200);
});

test("/media-stream WebSocket enforces valid HMAC tokens", async () => {
    const callSid = "CA_TEST_123";
    const caller = "+972554402506";
    const now = Date.now();
    const validTok = liveCall.signMediaStreamToken(callSid, caller, now);

    assert.equal(
        liveCall.verifyMediaStreamUpgrade(`/media-stream?callSid=${callSid}&caller=${encodeURIComponent(caller)}&ts=${now}&token=${validTok}`),
        true
    );
    assert.equal(
        liveCall.verifyMediaStreamUpgrade(`/media-stream?callSid=${callSid}&caller=${encodeURIComponent(caller)}&ts=${now}&token=deadbeef`),
        false
    );
    assert.equal(
        liveCall.verifyMediaStreamUpgrade(`/media-stream?callSid=${callSid}&caller=${encodeURIComponent(caller)}&ts=${now - 300_000}&token=${liveCall.signMediaStreamToken(callSid, caller, now - 300_000)}`),
        false
    );

    await assert.rejects(
        () => new Promise((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/media-stream?callSid=${callSid}`);
            ws.on("open", () => { ws.close(); resolve("opened"); });
            ws.on("error", reject);
            ws.on("unexpected-response", (_req, res) => reject(new Error(`HTTP_${res.statusCode}`)));
        }),
        /HTTP_403|ECONNRESET|socket hang up/i
    );
});

test("Menu 7 hide toggle removes 7 from /twiml and loops Digit 7 back to /twiml", async () => {
    const caller = "+972548498889";
    await db.updateUserSettings(caller, { hide_albums_menu: false, whats_new_enabled: false });
    await db.setWhatsNewEnabled(false);

    const shownPrompt = "Welcome to Voice OS. Press 1 for AI Assistant, 2 for Music, 3 for Podcasts, 4 for News, 6 for AI DJ by mood, 7 for Featured Albums, 0 for Settings, or Pound anytime for voice commands.";
    const hiddenPrompt = "Welcome to Voice OS. Press 1 for AI Assistant, 2 for Music, 3 for Podcasts, 4 for News, 6 for AI DJ by mood, 0 for Settings, or Pound anytime for voice commands.";
    const shownFile = await tts.generateTTS(shownPrompt, { isDynamic: false, voice: tts.VOICES.ENGLISH.Jenny });
    const hiddenFile = await tts.generateTTS(hiddenPrompt, { isDynamic: false, voice: tts.VOICES.ENGLISH.Jenny });
    if (shownFile && hiddenFile) assert.notEqual(shownFile, hiddenFile);

    let r = await originalFetch(`${baseUrl}/twiml`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ CallSid: "CA_MENU_1", From: caller }).toString()
    });
    let xml = await r.text();
    if (shownFile) assert.ok(xml.includes(shownFile));
    else assert.match(xml, /7 for Featured Albums/);

    r = await originalFetch(`${baseUrl}/main-menu-router`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ CallSid: "CA_MENU_1", From: caller, Digits: "7" }).toString()
    });
    xml = await r.text();
    assert.match(xml, /\/albums\/menu/);

    // Toggle hide_albums_menu on via /chat/settings-more-action digit 2
    r = await originalFetch(`${baseUrl}/chat/settings-more-action`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ CallSid: "CA_MENU_1", From: caller, Digits: "2" }).toString()
    });
    assert.equal(r.status, 200);
    const updatedUser = await db.getUser(caller);
    assert.equal(updatedUser.settings.hide_albums_menu, true);

    r = await originalFetch(`${baseUrl}/twiml`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ CallSid: "CA_MENU_1", From: caller }).toString()
    });
    xml = await r.text();
    if (hiddenFile) {
        assert.ok(xml.includes(hiddenFile));
        assert.equal(xml.includes(shownFile), false);
    } else {
        assert.doesNotMatch(xml, /7 for Featured Albums/);
    }

    r = await originalFetch(`${baseUrl}/main-menu-router`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ CallSid: "CA_MENU_1", From: caller, Digits: "7" }).toString()
    });
    xml = await r.text();
    assert.match(xml, /\/twiml<\/Redirect>/);
    assert.doesNotMatch(xml, /\/albums\/menu/);
});

test("auto-updating Spotify Top Hits refreshes from charts and links cached MP3s", async () => {
    globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes("api.deezer.com")) {
            return new Response(JSON.stringify({
                data: [
                    { title_short: "I'm Good (Blue)", artist: { name: "David Guetta & Bebe Rexha" } },
                    { title_short: "Apt.", artist: { name: "ROSE & Bruno Mars" } },
                    { title_short: "Die With A Smile", artist: { name: "Lady Gaga & Bruno Mars" } },
                    { title_short: "Espresso", artist: { name: "Sabrina Carpenter" } },
                    { title_short: "Birds of a Feather", artist: { name: "Billie Eilish" } }
                ]
            }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ feed: { entry: [] } }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    const chart = await topHits.refreshSpotifyTopHits(true);
    assert.equal(chart.source, "live-charts");
    assert.ok(chart.tracks.length >= 5);
    assert.equal(chart.tracks[0].title, "David Guetta & Bebe Rexha - I'm Good (Blue)");

    const album5 = albumRoutes.FEATURED_ALBUMS.find(a => a.id === 5);
    const resolved = await albumRoutes.resolveAlbumTracks(album5);
    assert.equal(resolved[0].title, "David Guetta & Bebe Rexha - I'm Good (Blue)");
    globalThis.fetch = originalFetch;
});

test("chatWithGemini uses free web fallback when native Google Search hits 429 quota", async () => {
    globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes("api.duckduckgo.com")) {
            return new Response(JSON.stringify({
                Heading: "Tel Aviv Weather",
                AbstractText: "Tel Aviv is sunny at 24C today.",
                AbstractURL: "https://example.org/weather",
                Answer: "24C and clear"
            }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("news.google.com")) {
            return new Response("<rss><channel><item><title>Israel Sunny Weekend</title><link>https://example.org/news</link></item></channel></rss>", { status: 200 });
        }
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    };

    let sawWebContext = false;
    gemini.resetGeminiRuntimeStateForTests?.();
    gemini.setGeminiSdkFactoryForTests(() => ({
        getGenerativeModel: (cfg) => ({
            startChat: () => ({
                sendMessage: async (text) => {
                    if (cfg.tools?.some(t => t.googleSearch)) {
                        throw new Error("429 RESOURCE_EXHAUSTED Search quota exceeded");
                    }
                    sawWebContext = String(text).includes("LIVE WEB SEARCH RESULTS");
                    return {
                        response: {
                            candidates: [{
                                content: { parts: [{ text: "It is 24C and sunny in Tel Aviv today." }] },
                                groundingMetadata: {}
                            }]
                        }
                    };
                }
            })
        })
    }));

    const out = await gemini.chatWithGemini("+972548498889", "tel aviv weather today", null, {
        webMode: true,
        searchMode: "force"
    });
    gemini.setGeminiSdkFactoryForTests(null);
    globalThis.fetch = originalFetch;

    assert.equal(out.error, false);
    assert.equal(sawWebContext, true);
    assert.equal(out.searchUsed, "web_fallback");
    assert.equal(out.searched, true);
    assert.ok(out.groundingSources.some(s => s.uri === "https://example.org/weather"));

    // Verify searchMode: "off" skips search completely
    gemini.setGeminiSdkFactoryForTests(() => ({
        getGenerativeModel: (cfg) => ({
            startChat: () => ({
                sendMessage: async () => {
                    assert.equal(Boolean(cfg.tools), false);
                    return { response: { candidates: [{ content: { parts: [{ text: "Offline reply." }] } }] } };
                }
            })
        })
    }));
    const offOut = await gemini.chatWithGemini("+972548498889", "hello offline", null, {
        webMode: true,
        searchMode: "off"
    });
    gemini.setGeminiSdkFactoryForTests(null);
    assert.equal(offOut.searchUsed, "none");
});

test("/app authenticated endpoints support settings parity, custom playlist create, AI DJ, and top hits", async () => {
    const loginRes = await originalFetch(`${baseUrl}/app/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "+972554402506", pin: "2468" })
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
    assert.ok(cookie.includes("="));

    const patchRes = await originalFetch(`${baseUrl}/app/api/settings/ai`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({
            hide_albums_menu: true,
            search_engine: "ytsearch1:",
            whats_new_enabled: false
        })
    });
    assert.equal(patchRes.status, 200);
    const patchBody = await patchRes.json();
    assert.equal(patchBody.settings.hide_albums_menu, true);
    assert.equal(patchBody.settings.search_engine, "ytsearch1:");
    assert.equal(patchBody.settings.whats_new_enabled, false);

    const plRes = await originalFetch(`${baseUrl}/app/api/music/playlists/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ name: "Roadtrip" })
    });
    assert.equal(plRes.status, 200);
    const plBody = await plRes.json();
    assert.ok(Array.isArray(plBody.playlists.Roadtrip));

    const djRes = await originalFetch(`${baseUrl}/app/api/music/dj`, {
        headers: { Cookie: cookie }
    });
    assert.equal(djRes.status, 200);
    const djBody = await djRes.json();
    assert.equal(djBody.moods.length, 8);

    const hitsRes = await originalFetch(`${baseUrl}/app/api/music/top-hits`, {
        headers: { Cookie: cookie }
    });
    assert.equal(hitsRes.status, 200);
    const hitsBody = await hitsRes.json();
    assert.ok(Array.isArray(hitsBody.tracks) && hitsBody.tracks.length > 0);

    // Also test POST /app/api/transit with mocked Gemini response
    gemini.setGeminiSdkFactoryForTests(() => ({
        getGenerativeModel: () => ({
            generateContent: async () => ({
                response: {
                    candidates: [{ content: { parts: [{ text: '["Take train 102 from HaShalom", "Arrive Haifa Hof HaCarmel in 50 minutes"]' }] } }]
                }
            })
        })
    }));
    const trRes = await originalFetch(`${baseUrl}/app/api/transit`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ query: "HaShalom to Haifa" })
    });
    gemini.setGeminiSdkFactoryForTests(null);
    assert.equal(trRes.status, 200);
    const trBody = await trRes.json();
    assert.equal(trBody.steps.length, 2);
});
