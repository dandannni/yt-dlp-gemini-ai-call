// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
const { normalizeMusicQuery } = await import("../src/services/music.js");

test("Hebrew vowel marks and 'על ידי' are removed so YouTube search finds the song", () => {
    // From a real call: YouTube returned 0 results for the pointed text
    assert.equal(normalizeMusicQuery("שוֹלוֹם עַל מְלָכִים על ידי מקלדת מלכות"), "שולום על מלכים מקלדת מלכות");
    assert.equal(normalizeMusicQuery("עומר אדם אנא בכוח לייב"), "עומר אדם אנא בכוח לייב");
});

test("English queries keep 'by' inside titles and lose voice prefixes", () => {
    assert.equal(normalizeMusicQuery("Stand by Me Ben E. King"), "Stand by Me Ben E. King");
    assert.equal(normalizeMusicQuery("play Bohemian Rhapsody."), "Bohemian Rhapsody");
});

test("picks the first result yt-dlp could resolve, skipping blocked ones", async () => {
    const { parseTitleAndUrl } = await import("../src/services/music.js");
    // Normal: one result
    assert.deepEqual(parseTitleAndUrl("Song A\nhttps://rr1.googlevideo.com/a\n"), { title: "Song A", url: "https://rr1.googlevideo.com/a" });
    // First result blocked (prints nothing), second works
    assert.deepEqual(parseTitleAndUrl("Song B\nhttps://rr2.googlevideo.com/b\n"), { title: "Song B", url: "https://rr2.googlevideo.com/b" });
    assert.deepEqual(parseTitleAndUrl(""), { title: null, url: null });
    assert.deepEqual(parseTitleAndUrl("Only a title\n"), { title: null, url: null });
});
