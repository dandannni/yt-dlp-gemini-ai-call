// Run: npm test
// Cleo Abram's show: newer videos saved by the huge-audio GitHub job go ahead of the official feed.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
const { mapHugeEpisodes } = await import("../src/services/hugeAudio.js");
const { mergeEpisodeLists, PODCAST_CATALOG } = await import("../src/services/podcasts.js");

test("saved videos map to playable episodes on this server", () => {
    const eps = mapHugeEpisodes([
        { id: "abcdefghijk", title: "New video", published: "2026-12-10T15:00:00+00:00", file: "abcdefghijk.mp3" },
        { id: "bad", title: "Bad file name", file: "../../etc/passwd" },
        { id: "zzzzzzzzzzz", title: "Not uploaded", file: "zzzzzzzzzzz.mp3" }
    ], "https://example.test", new Set(["abcdefghijk.mp3"]));
    assert.equal(eps.length, 1);
    assert.equal(eps[0].audioUrl, "https://example.test/huge-episode/abcdefghijk.mp3");
    assert.equal(eps[0].guid, "huge_abcdefghijk");
});

test("merge puts newest first and keeps one copy of a title in both lists", () => {
    const saved = [
        { title: "Why Planes Aren't Electric Yet", pubDate: "2026-12-10T15:00:00Z", audioUrl: "saved-1" },
        { title: "What If You Just Keep Digging", pubDate: "2025-10-27T19:17:00Z", audioUrl: "saved-2" }
    ];
    const official = [
        { title: "What If You Just Keep Digging", pubDate: "Mon, 27 Oct 2025 19:17:00 GMT", audioUrl: "official-dup" },
        { title: "What Bothers Physicists About Black Holes", pubDate: "Tue, 28 Oct 2025 11:21:51 GMT", audioUrl: "official-1" }
    ];
    const merged = mergeEpisodeLists(saved, official);
    assert.deepEqual(merged.map(e => e.audioUrl), ["saved-1", "official-1", "saved-2"]);
    assert.deepEqual(merged.map(e => e.index), [0, 1, 2]);
});

test("Cleo Abram's show uses the official feed plus the saved videos", () => {
    const huge = PODCAST_CATALOG.find(p => p.id === 8);
    assert.match(huge.feedUrl, /spreaker\.com\/show\/6776973/);
    assert.equal(huge.extraSource, "huge-audio");
});
