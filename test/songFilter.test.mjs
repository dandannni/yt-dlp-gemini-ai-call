// Run: npm test
// SoundCloud search returns remixes, covers, live and sped-up uploads next to the real song.
// The picker must play the original unless the caller asked for another version.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.NODE_ENV = "test";
const { rankSongCandidates, scoreSongCandidate, variantGroupsIn } = await import("../src/services/songFilter.js");
const { parseSoundCloudMeta, callerChoosesSource, youtubeFallbackEnabled } = await import("../src/services/music.js");

const best = (query, candidates) => rankSongCandidates(query, candidates)[0].title;

const CASES = [
    {
        name: "English: the original beats a remix, a cover, a sped-up upload and a live take",
        query: "shape of you ed sheeran",
        want: "Shape of You",
        candidates: [
            { title: "Ed Sheeran - Shape of You (DJ Kobi Remix)", uploader: "DJ Kobi", duration: 245, plays: 2000000 },
            { title: "Shape of You - Ed Sheeran (Cover)", uploader: "Anna Sings", duration: 230, plays: 300000 },
            { title: "shape of you (sped up)", uploader: "speedy songs", duration: 170, plays: 900000 },
            { title: "Ed Sheeran - Shape Of You [Live at Wembley]", uploader: "Live Vault", duration: 260, plays: 150000 },
            { title: "Shape of You", uploader: "Ed Sheeran", duration: 233, plays: 45000000 }
        ]
    },
    {
        name: "Hebrew: the original beats רמיקס, בהופעה and קאבר",
        query: "עומר אדם אנא בכוח",
        want: "עומר אדם - אנא בכוח",
        candidates: [
            { title: "עומר אדם - אנא בכוח (רמיקס)", uploader: "DJ Remixer IL", duration: 210, plays: 80000 },
            { title: "עומר אדם - אנא בכוח - בהופעה בפארק הירקון", uploader: "הופעות", duration: 290, plays: 60000 },
            { title: "אנא בכוח - קאבר", uploader: "זמרת", duration: 200, plays: 5000 },
            { title: "עומר אדם - אנא בכוח", uploader: "Omer Adam", duration: 215, plays: 40000 }
        ]
    },
    {
        name: "Hebrew: asking for לייב plays the live version",
        query: "עומר אדם אנא בכוח לייב",
        want: "עומר אדם - אנא בכוח (לייב)",
        candidates: [
            { title: "עומר אדם - אנא בכוח", uploader: "Omer Adam", duration: 215, plays: 40000 },
            { title: "עומר אדם - אנא בכוח (לייב)", uploader: "Omer Adam", duration: 260, plays: 9000 }
        ]
    },
    {
        name: "English: asking for a remix plays the remix",
        query: "levitating remix",
        want: "Levitating (feat. DaBaby) [Remix]",
        candidates: [
            { title: "Levitating", uploader: "Dua Lipa", duration: 203, plays: 9000000 },
            { title: "Levitating (feat. DaBaby) [Remix]", uploader: "Dua Lipa", duration: 223, plays: 3000000 }
        ]
    },
    {
        name: "nightcore / karaoke uploaders are pushed down even when the title looks clean",
        query: "bad guy billie eilish",
        want: "bad guy",
        candidates: [
            { title: "Billie Eilish - bad guy", uploader: "Nightcore Hits", duration: 160, plays: 600000 },
            { title: "Billie Eilish - Bad Guy", uploader: "Karaoke Version", duration: 195, plays: 400000 },
            { title: "bad guy", uploader: "Billie Eilish", duration: 194, plays: 700000 }
        ]
    },
    {
        name: "30s previews, very short clips and hour-long DJ sets lose to the full song",
        query: "blinding lights the weeknd",
        want: "The Weeknd - Blinding Lights",
        candidates: [
            { title: "The Weeknd - Blinding Lights", uploader: "The Weeknd", duration: 30, url: "https://cf-media.sndcdn.com/preview/0/30/abc.mp3", plays: 100 },
            { title: "Blinding Lights The Weeknd", uploader: "clips", duration: 45, plays: 100 },
            { title: "The Weeknd Blinding Lights 2 hours", uploader: "Party", duration: 3600, plays: 10000 },
            { title: "The Weeknd - Blinding Lights", uploader: "The Weeknd", duration: 200, plays: 1000 }
        ]
    },
    {
        name: "'Original Mix', 'Radio Edit' and 'Taylor's Version' count as the original",
        query: "love story taylor swift",
        want: "Love Story (Taylor's Version)",
        candidates: [
            { title: "Love Story (Slowed + Reverb)", uploader: "taylor swift slowed", duration: 280, plays: 50000 },
            { title: "Love Story (Taylor's Version)", uploader: "Taylor Swift", duration: 235, plays: 20000000 }
        ]
    },
    {
        name: "the artist found only in the uploader name still wins over a stranger's upload",
        query: "kol od halev omer adam",
        want: "Kol Od HaLev",
        candidates: [
            { title: "Kol Od HaLev", uploader: "random uploads 2021", duration: 200, plays: 2000 },
            { title: "Kol Od HaLev", uploader: "Omer Adam", duration: 200, plays: 2000 }
        ],
        // both titles match; the uploader match must decide, so the second one (by Omer Adam) wins
        wantIndex: 1
    }
];

for (const c of CASES) {
    test(c.name, () => {
        const ranked = rankSongCandidates(c.query, c.candidates);
        assert.equal(ranked[0].title, c.want, `ranked: ${ranked.map(r => `${r.score}:${r.title}/${r.uploader}`).join(" | ")}`);
        if (c.wantIndex !== undefined) assert.equal(ranked[0].order, c.wantIndex);
    });
}

test("variant words: whole words in English, with prefix letters in Hebrew", () => {
    assert.deepEqual(variantGroupsIn("Live Forever (Remastered)"), ["live"]);
    assert.deepEqual(variantGroupsIn("Olive tree"), []);
    assert.deepEqual(variantGroupsIn("Credit card blues"), []);
    assert.deepEqual(variantGroupsIn("שיר - מהופעה"), ["live"]);
    assert.deepEqual(variantGroupsIn("שיר בגרסה אקוסטית"), ["acoustic", "other"]);
    assert.deepEqual(variantGroupsIn("Song (Original Mix)"), []);
    assert.deepEqual(variantGroupsIn("Song (Radio Edit)"), []);
    assert.deepEqual(variantGroupsIn("Sped-Up Song"), ["speed"]);
    assert.deepEqual(variantGroupsIn("עם ישראל חי"), []);
    // Hebrew vowel marks are ignored
    assert.deepEqual(variantGroupsIn("רֶמִיקְס"), ["remix"]);
});

test("a variant only wins when nothing clean was found", () => {
    assert.equal(best("toxic britney spears", [
        { title: "Toxic (Remix)", uploader: "DJ", duration: 200 },
        { title: "Toxic (Nightcore)", uploader: "x", duration: 150 }
    ]), "Toxic (Remix)");
    assert.ok(scoreSongCandidate("toxic", { title: "Toxic", duration: 200 }) > scoreSongCandidate("toxic", { title: "Toxic (Remix)", duration: 200 }));
});

test("yt-dlp SCMETA lines with missing fields parse cleanly", () => {
    assert.deepEqual(parseSoundCloudMeta("SCMETA\t233.5\t4500\tEd Sheeran\tShape of You"),
        { duration: 233.5, plays: 4500, uploader: "Ed Sheeran", title: "Shape of You" });
    assert.deepEqual(parseSoundCloudMeta("SCMETA\tNA\tNA\tNA\tA\tB", "q"),
        { duration: 0, plays: 0, uploader: "", title: "A\tB" });
    assert.deepEqual(parseSoundCloudMeta("SCMETA\tNA\tNA\tNA\t", "fallback"),
        { duration: 0, plays: 0, uploader: "", title: "fallback" });
});

test("SoundCloud is the main source unless MUSIC_PRIMARY_SOURCE=caller; YOUTUBE_FALLBACK=off skips YouTube", () => {
    const saved = { p: process.env.MUSIC_PRIMARY_SOURCE, y: process.env.YOUTUBE_FALLBACK };
    try {
        delete process.env.MUSIC_PRIMARY_SOURCE;
        delete process.env.YOUTUBE_FALLBACK;
        assert.equal(callerChoosesSource(), false);
        assert.equal(youtubeFallbackEnabled(), true);
        process.env.MUSIC_PRIMARY_SOURCE = "caller";
        process.env.YOUTUBE_FALLBACK = "off";
        assert.equal(callerChoosesSource(), true);
        assert.equal(youtubeFallbackEnabled(), false);
    } finally {
        if (saved.p === undefined) delete process.env.MUSIC_PRIMARY_SOURCE; else process.env.MUSIC_PRIMARY_SOURCE = saved.p;
        if (saved.y === undefined) delete process.env.YOUTUBE_FALLBACK; else process.env.YOUTUBE_FALLBACK = saved.y;
    }
});

test("sc_fast.py scores every case exactly like songFilter.js", (t) => {
    const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/services/sc_fast.py");
    const rows = [];
    for (const c of CASES) for (const cand of c.candidates) rows.push({ query: c.query, ...cand });
    const py = `
import json, sys, importlib.util
spec = importlib.util.spec_from_file_location("sc_fast", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
rows = json.load(sys.stdin)
print(json.dumps([m.score(r["query"], r["title"], r.get("duration", 0), r.get("url", ""), r.get("uploader", ""), r.get("plays", 0)) for r in rows]))
`;
    const run = spawnSync("python3", ["-I", "-c", py, script], { input: JSON.stringify(rows), encoding: "utf8" });
    if (run.error) return t.skip("python3 not installed");
    assert.equal(run.status, 0, run.stderr);
    const pyScores = JSON.parse(run.stdout);
    const jsScores = rows.map(r => scoreSongCandidate(r.query, r));
    assert.deepEqual(pyScores, jsScores);
});

test("30-second previews are recognized and never treated as a full song", async () => {
    const { isSoundCloudPreviewUrl, looksLikePreviewAudio } = await import("../src/services/songFilter.js");
    for (const u of [
        "https://cf-preview-media.sndcdn.com/preview/0/30/abc.128.mp3?Policy=x",
        "https://cf-hls-media.sndcdn.com/playlist/0/30/abc.128.mp3/playlist.m3u8",
        "https://cf-preview-hls-media.sndcdn.com/playlist/abc/playlist.m3u8"
    ]) assert.equal(isSoundCloudPreviewUrl(u), true, u);
    for (const u of [
        "https://cf-hls-media.sndcdn.com/playlist/AbCd.128.mp3/playlist.m3u8?Policy=x",
        "https://cf-media.sndcdn.com/AbCd.128.mp3",
        "https://rr1---sn.googlevideo.com/videoplayback?dur=200"
    ]) assert.equal(isSoundCloudPreviewUrl(u), false, u);
    assert.equal(looksLikePreviewAudio(30, 215), true);
    assert.equal(looksLikePreviewAudio(29.9, 0), false); // unknown length: can't tell
    assert.equal(looksLikePreviewAudio(30, 31), false);  // a genuinely short track
    assert.equal(looksLikePreviewAudio(200, 215), false);
});

test("the full-length upload wins even when only its preview has more plays", () => {
    assert.equal(rankSongCandidates("hallelujah", [
        { title: "Hallelujah", uploader: "Leonard Cohen", duration: 280, plays: 9000000, url: "https://cf-preview-media.sndcdn.com/preview/0/30/x.mp3" },
        { title: "Hallelujah", uploader: "Leonard Cohen Archive", duration: 280, plays: 3000, url: "https://cf-hls-media.sndcdn.com/playlist/x.128.mp3/playlist.m3u8" }
    ])[0].uploader, "Leonard Cohen Archive");
});
