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
