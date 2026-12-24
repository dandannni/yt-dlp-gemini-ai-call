import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "voiceos-muse-chat-test-"));
process.env.NODE_ENV = "test";
process.env.VOICEOS_SKIP_AUTOSTART = "1";
process.env.DOWNLOAD_DIR = tmpDir;
process.env.LOCAL_DB_FILE = path.join(tmpDir, "bot_database.json");
process.env.MONGODB_URI = "";
process.env.ADMIN_SECRET = "test-admin-secret";
process.env.MUSE_BRIEFING_SECRET = "test-muse-secret";
process.env.PUBLIC_URL = "http://127.0.0.1:0";

const { createMuseChatStore, normalizeMuseChatTaskInput } = await import("../src/services/museChat.js");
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

async function postForm(pathname, fields) {
    const res = await fetch(`${baseUrl}${pathname}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString()
    });
    return { res, text: await res.text() };
}

test("Muse chat tasks validate, list pending, and mark answered once", async () => {
    assert.throws(() => normalizeMuseChatTaskInput({ text: " " }), /text is required/);

    let doc = { items: [] };
    const store = createMuseChatStore({
        load: async () => structuredClone(doc),
        save: async next => { doc = structuredClone(next); },
        now: () => new Date("2026-12-25T00:00:00.000Z")
    });

    const task = await store.add({
        caller: "+10000000000",
        callSid: "CA_UNIT",
        language: "en",
        text: "  Remind   me about this. "
    });
    assert.equal(task.text, "Remind me about this.");
    assert.equal(task.status, "pending");
    assert.deepEqual((await store.list()).map(item => item.id), [task.id]);

    const answered = await store.markAnswered(task.id, "briefing-1");
    assert.equal(answered.status, "answered");
    assert.equal(answered.replyBriefingId, "briefing-1");
    assert.deepEqual(await store.list(), []);
    assert.equal((await store.markAnswered(task.id, "briefing-2")).replyBriefingId, "briefing-1");
});

test("menu 1 option 7 records an async Muse message and admin reply becomes a briefing", async () => {
    await db.updateUserSettings(caller, { language: "en" });

    const menu = await postForm("/chat/menu", { CallSid: "CA_MUSE_MENU", From: caller });
    assert.equal(menu.res.status, 200);
    assert.match(menu.text, /7 to leave a message for Muse|prompt_[a-f0-9]+\.mp3/);

    const action = await postForm("/chat/menu-action", {
        CallSid: "CA_MUSE_MENU",
        From: caller,
        Digits: "7"
    });
    assert.equal(action.res.status, 200);
    assert.match(action.text, /<Record[^>]+action="[^"]*\/chat\/muse-process-speech"/);

    const processSpeech = await postForm("/chat/muse-process-speech", {
        CallSid: "CA_MUSE_MENU",
        From: caller,
        SpeechResult: "Muse, remind me to test the new system tomorrow."
    });
    assert.equal(processSpeech.res.status, 200);
    assert.match(processSpeech.text, /\/chat\/muse-wait-loop/);

    const wait = await postForm("/chat/muse-wait-loop", {
        CallSid: "CA_MUSE_MENU",
        From: caller
    });
    assert.equal(wait.res.status, 200);
    assert.match(wait.text, /saved your message for Muse|tts_[a-f0-9]+\.mp3|prompt_[a-f0-9]+\.mp3/);
    assert.match(wait.text, /\/chat\/muse-after-action/);

    const unauthorized = await fetch(`${baseUrl}/admin/muse-chat/tasks`, {
        headers: { "x-admin-secret": process.env.ADMIN_SECRET }
    });
    assert.equal(unauthorized.status, 401, "dedicated Muse secret replaces admin secret when set");

    const listed = await fetch(`${baseUrl}/admin/muse-chat/tasks?status=pending`, {
        headers: { "x-admin-secret": process.env.MUSE_BRIEFING_SECRET }
    });
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    const task = listedBody.tasks.find(item => item.text.includes("remind me to test"));
    assert.ok(task, "pending Muse task should be listed");

    const reply = await fetch(`${baseUrl}/admin/muse-chat/tasks/${task.id}/reply`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "x-admin-secret": process.env.MUSE_BRIEFING_SECRET
        },
        body: JSON.stringify({ text: "Reminder set in my head: test the new system tomorrow." })
    });
    assert.equal(reply.status, 201);
    const replyBody = await reply.json();
    assert.equal(replyBody.task.status, "answered");
    assert.equal(replyBody.briefing.title, "Reply from Muse");
    assert.equal(replyBody.briefing.priority, 8);

    const briefings = await fetch(`${baseUrl}/admin/muse-briefings`, {
        headers: { "x-admin-secret": process.env.MUSE_BRIEFING_SECRET }
    });
    assert.equal(briefings.status, 200);
    const briefingsBody = await briefings.json();
    assert.ok(briefingsBody.briefings.some(item => item.id === replyBody.briefing.id));
});

test("unverified callers cannot leave Muse messages", async () => {
    const result = await postForm("/chat/muse-process-speech", {
        CallSid: "CA_MUSE_BAD",
        From: "+19999999999",
        SpeechResult: "hello"
    });
    assert.equal(result.res.status, 200);
    assert.match(result.text, /<Reject/);
});
