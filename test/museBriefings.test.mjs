import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "voiceos-muse-briefings-test-"));
process.env.NODE_ENV = "test";
process.env.VOICEOS_SKIP_AUTOSTART = "1";
process.env.DOWNLOAD_DIR = tmpDir;
process.env.LOCAL_DB_FILE = path.join(tmpDir, "bot_database.json");
process.env.MONGODB_URI = "";
process.env.ADMIN_SECRET = "test-muse-briefing-secret";
process.env.PUBLIC_URL = "http://127.0.0.1:0";

const {
    buildMuseBriefingSegments,
    createMuseBriefingStore,
    normalizeMuseBriefingInput
} = await import("../src/services/museBriefings.js");
const db = await import("../src/db.js");
const serverMod = await import("../server.js");

await db.initDB();
const server = http.createServer(serverMod.app);
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

after(() => {
    server.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

function memoryStore(start = new Date("2026-12-25T00:00:00.000Z")) {
    let doc = { items: [] };
    let current = start;
    return {
        store: createMuseBriefingStore({
            load: async () => structuredClone(doc),
            save: async next => { doc = structuredClone(next); },
            now: () => current
        }),
        setNow(next) { current = next; },
        doc: () => structuredClone(doc)
    };
}

test("briefing input is validated, cleaned, categorized, and given an expiry", () => {
    const briefing = normalizeMuseBriefingInput({
        title: "  New   Cleo video ",
        text: "  A   short update. ",
        category: "cleo",
        priority: 99,
        ttlHours: 24
    }, new Date("2026-12-25T00:00:00.000Z"));

    assert.equal(briefing.title, "New Cleo video");
    assert.equal(briefing.text, "A short update.");
    assert.equal(briefing.priority, 10);
    assert.equal(briefing.expiresAt, "2026-12-26T00:00:00.000Z");
    assert.throws(
        () => normalizeMuseBriefingInput({ title: "x", text: "y", category: "nope" }),
        /Unsupported briefing category/
    );
    assert.throws(
        () => normalizeMuseBriefingInput({ title: "x" }),
        /text or textHe is required/
    );
});

test("briefings dedupe, sort by priority, expire, and play only once", async () => {
    const { store, setNow } = memoryStore();

    const first = await store.add({
        title: "MCU update",
        text: "Something happened.",
        category: "mcu",
        priority: 1,
        dedupeKey: "mcu:1"
    });
    const duplicate = await store.add({
        title: "MCU update again",
        text: "Same item.",
        category: "mcu",
        dedupeKey: "mcu:1"
    });
    assert.equal(first.duplicate, false);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.briefing.id, first.briefing.id);

    await store.add({
        title: "System warning",
        text: "Check the server.",
        category: "system",
        priority: 10,
        ttlHours: 1
    });
    await store.add({
        title: "Old idea",
        text: "This should expire.",
        category: "idea",
        priority: 9,
        ttlHours: 1
    });

    setNow(new Date("2026-12-25T00:30:00.000Z"));
    const claimed = await store.claimForCall("CA_TEST_MUSE_1", { limit: 2 });
    assert.deepEqual(claimed.map(item => item.title), ["System warning", "Old idea"]);
    assert.ok(claimed.every(item => item.deliveredAt));
    assert.deepEqual(await store.claimForCall("CA_TEST_MUSE_1"), []);

    const nextCall = await store.claimForCall("CA_TEST_MUSE_2");
    assert.deepEqual(nextCall.map(item => item.title), ["MCU update"]);
    assert.deepEqual(await store.list(), []);
    assert.equal((await store.list({ includeDelivered: true })).length, 3);
});

test("expired briefings are not claimed", async () => {
    const { store, setNow } = memoryStore();
    await store.add({ title: "Short lived", text: "Gone soon.", ttlHours: 1 });
    setNow(new Date("2026-12-25T02:00:00.000Z"));
    assert.deepEqual(await store.claimForCall("CA_TEST_MUSE_EXPIRED"), []);
    assert.deepEqual(await store.list(), []);
    assert.equal((await store.list({ includeExpired: true })).length, 1);
});

test("segments use the caller's language and voices", () => {
    const user = {
        settings: {
            english_voice: "en-test",
            hebrew_voice: "he-test"
        }
    };
    const briefings = [{
        title: "עדכון",
        text: "English body.",
        textHe: "גוף בעברית."
    }];

    assert.deepEqual(buildMuseBriefingSegments(briefings, user, true), [
        { text: "Muse has an update for you.", voice: "en-test" },
        { text: "עדכון. English body.", voice: "en-test" }
    ]);
    assert.deepEqual(buildMuseBriefingSegments(briefings, user, false), [
        { text: "יש עדכון ממיוז בשבילך.", voice: "he-test" },
        { text: "עדכון. גוף בעברית.", voice: "he-test" }
    ]);
});

test("admin briefing API requires the header secret and stores briefings", async () => {
    const payload = {
        title: "Prototype works",
        text: "Muse can leave a briefing for the next call.",
        category: "idea",
        dedupeKey: "prototype:test"
    };

    const unauthorized = await fetch(`${baseUrl}/admin/muse-briefings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
    });
    assert.equal(unauthorized.status, 401);

    const querySecret = await fetch(`${baseUrl}/admin/muse-briefings?secret=${process.env.ADMIN_SECRET}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
    });
    assert.equal(querySecret.status, 401);

    const created = await fetch(`${baseUrl}/admin/muse-briefings`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "x-admin-secret": process.env.ADMIN_SECRET
        },
        body: JSON.stringify(payload)
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    assert.equal(createdBody.briefing.title, "Prototype works");

    const listed = await fetch(`${baseUrl}/admin/muse-briefings`, {
        headers: { "x-admin-secret": process.env.ADMIN_SECRET }
    });
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    assert.equal(listedBody.enabled, true);
    assert.ok(listedBody.briefings.some(item => item.id === createdBody.briefing.id));

    const removed = await fetch(`${baseUrl}/admin/muse-briefings/${createdBody.briefing.id}`, {
        method: "DELETE",
        headers: { "x-admin-secret": process.env.ADMIN_SECRET }
    });
    assert.equal(removed.status, 200);
});
