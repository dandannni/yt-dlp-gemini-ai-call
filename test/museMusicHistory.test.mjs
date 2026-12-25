import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "voiceos-muse-music-test-"));
process.env.NODE_ENV = "test";
process.env.VOICEOS_SKIP_AUTOSTART = "1";
process.env.DOWNLOAD_DIR = tmpDir;
process.env.LOCAL_DB_FILE = path.join(tmpDir, "bot_database.json");
process.env.MONGODB_URI = "";
process.env.ADMIN_SECRET = "test-admin-secret";
process.env.MUSE_BRIEFING_SECRET = "test-muse-secret";
process.env.PUBLIC_URL = "http://127.0.0.1:0";

const { CONFIG } = await import("../src/config.js");
const db = await import("../src/db.js");
const serverMod = await import("../server.js");

await db.initDB();
const server = http.createServer(serverMod.app);
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
CONFIG.BASE_URL = baseUrl;
const caller = CONFIG.VERIFIED_CALLERS[0];

after(() => {
    server.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test("Muse music history requires admin secret and returns history", async () => {
    await db.saveMusicHistory(caller, "Test Song One");
    await db.saveMusicHistory(caller, "Test Song Two");
    await db.saveLikedSong(caller, "Liked Song");

    const denied = await fetch(`${baseUrl}/admin/muse-music-history`);
    assert.equal(denied.status, 401);

    const res = await fetch(`${baseUrl}/admin/muse-music-history`, {
        headers: { "x-admin-secret": "test-muse-secret" }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.users.length >= 1, true);
    const me = body.users.find(u => u.music_history.includes("Test Song Two"));
    assert.ok(me);
    assert.deepEqual(me.music_history.slice(0, 2), ["Test Song Two", "Test Song One"]);
    assert.ok(me.likes.includes("Liked Song"));
    assert.equal(me.phone, undefined);
});
