// Run: npm test
// A real call: Gemini answered 6s after the 5s per-call timeout and the answer was thrown away,
// so the caller heard "could not understand". A late answer must now be used.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.GEMINI_API_KEYS = "test-key-1,test-key-2";
const gemini = await import("../src/services/gemini.js");

test("the router uses an answer that arrives after its call timed out", async () => {
    gemini.resetGeminiRuntimeStateForTests?.();
    gemini.setGeminiSdkFactoryForTests(() => ({
        getGenerativeModel: ({ model }) => ({
            generateContent: () => model === "gemini-2.5-flash"
                ? new Promise((resolve) => setTimeout(() => resolve({
                    response: { functionCalls: () => [{ name: "route_request", args: { intent: "music", query: "עומר אדם שווארמה" } }] }
                }), 6000))
                : new Promise(() => {}) // every other model hangs
        })
    }));
    const t0 = Date.now();
    const result = await gemini.analyzeAudioIntent("AAAA", "gemini-2.5-flash", "audio/wav");
    const ms = Date.now() - t0;
    gemini.setGeminiSdkFactoryForTests(null);
    assert.equal(result?.query, "עומר אדם שווארמה");
    assert.ok(ms < 7500, `took ${ms}ms`);
});
