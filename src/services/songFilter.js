/**
 * Picks the original recording of a song from SoundCloud search results.
 *
 * SoundCloud search is full of remixes, covers, live recordings, sped-up / nightcore uploads and
 * karaoke tracks. Each result gets a score; the highest one is played:
 *   + query words found in the title (and the artist found in the title or uploader)
 *   - remix / cover / live / sped up / karaoke / edit / acoustic / "version" words (English and
 *     Hebrew), unless the caller asked for that kind of version ("... remix", "... לייב")
 *   - 30s previews, very short tracks, and long DJ sets
 *   + a little for tracks played many times, and for "official" / "original"
 *
 * The word lists and points are in song_filter_rules.json, which sc_fast.py reads too, so the
 * Node and Python pickers rank the same way (test/songFilter.test.mjs checks that they agree).
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const RULES_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "song_filter_rules.json");
export const SONG_FILTER_RULES = JSON.parse(fs.readFileSync(RULES_PATH, "utf8"));

const HEBREW = /[֐-׿]/;

/** Lowercase, no accents or Hebrew vowel marks, punctuation and hyphens as spaces, padded with spaces. */
export function normalizeForMatch(text) {
    const t = String(text || "")
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9א-ת\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    return ` ${t} `;
}

/** True when `term` appears in normalized `text` as whole words (Hebrew: also after a prefix letter). */
export function hasTerm(text, term) {
    const t = normalizeForMatch(term).trim();
    if (!t) return false;
    if (text.includes(` ${t} `)) return true;
    if (HEBREW.test(t)) {
        const p = SONG_FILTER_RULES.hebrewPrefixes;
        return new RegExp(` [${p}]{1,2}${t} `).test(text);
    }
    return false;
}

function removePhrases(text, phrases) {
    let out = text;
    for (const phrase of phrases) {
        const p = normalizeForMatch(phrase).trim();
        if (p) out = out.split(` ${p} `).join(" ");
    }
    return out;
}

/** Names of the variant groups (remix, cover, live...) whose words appear in `text`. */
export function variantGroupsIn(text, groups = Object.keys(SONG_FILTER_RULES.variantGroups)) {
    const t = removePhrases(normalizeForMatch(text), SONG_FILTER_RULES.neutralPhrases);
    return groups.filter(g => SONG_FILTER_RULES.variantGroups[g].some(term => hasTerm(t, term)));
}

function queryWords(query) {
    const stop = new Set(SONG_FILTER_RULES.stopWords);
    return normalizeForMatch(query).trim().split(" ").filter(w => w.length >= 2 && !stop.has(w));
}

function wordIn(text, w) {
    return text.includes(` ${w} `) || (w.length >= 3 && text.includes(w));
}

/**
 * Scores one search result for a query. candidate: { title, uploader, duration, plays, url }.
 * Higher is better.
 */
export function scoreSongCandidate(query, candidate = {}) {
    const P = SONG_FILTER_RULES.points;
    const q = normalizeForMatch(query);
    const title = normalizeForMatch(candidate.title);
    const uploader = normalizeForMatch(candidate.uploader);
    const words = queryWords(query);
    const asked = new Set(variantGroupsIn(query));

    let score = 0;
    let found = 0;
    let uploaderHit = false;
    for (const w of words) {
        if (wordIn(title, w)) {
            score += P.titleWord;
            found += 1;
        } else if (uploader.trim() && wordIn(uploader, w)) {
            uploaderHit = true;
            found += 1;
        }
    }
    if (uploaderHit) score += P.uploaderMatch;
    if (words.length && found === words.length) score += P.allWordsFound;

    for (const g of variantGroupsIn(candidate.title)) {
        if (!asked.has(g)) score += P.variantTitle;
    }
    for (const g of variantGroupsIn(candidate.uploader, SONG_FILTER_RULES.uploaderGroups)) {
        if (!asked.has(g)) score += P.variantUploader;
    }
    if (SONG_FILTER_RULES.bonusWords.some(b => hasTerm(title, b) && !hasTerm(q, b))) score += P.bonus;

    if (isSoundCloudPreviewUrl(candidate.url)) score += P.preview;

    const d = Number(candidate.duration) || 0;
    if (d) {
        if (d < 60) score += P.durationUnder60;
        else if (d < 90) score += P.durationUnder90;
        else if (d > 900) score += P.durationOver900;
        else if (d > 600) score += P.durationOver600;
        else if (d <= 480) score += P.durationNormal;
    }

    const plays = Number(candidate.plays) || 0;
    if (plays > 0) score += Math.min(P.playsMax, Math.round(Math.log10(plays + 1) * P.playsPerTenfold));

    return score;
}

/**
 * True for SoundCloud's 30-second preview streams (Go+ / DRM tracks, or tracks a region can't play):
 * a "preview" host or path, or SoundCloud's /playlist/0/30/ cut. These are never played as songs.
 */
export function isSoundCloudPreviewUrl(url) {
    const u = String(url || "");
    return /^https?:\/\/[^/?#]*preview[^/?#]*\//i.test(u) || /\/preview\//i.test(u) || /\/(?:preview|playlist)\/0\/30\//.test(u);
}

/**
 * True when a finished stream is far shorter than the track it came from: a 30-second preview
 * that slipped through. `fullSeconds` is the track length SoundCloud reported.
 */
export function looksLikePreviewAudio(audioSeconds, fullSeconds) {
    const a = Number(audioSeconds) || 0;
    const full = Number(fullSeconds) || 0;
    return a > 0 && a <= 32 && full >= 45;
}

/** Sorts candidates best first (ties keep search order) and adds .score to each. */
export function rankSongCandidates(query, candidates) {
    return candidates
        .map((c, i) => ({ ...c, order: c.order ?? i, score: scoreSongCandidate(query, c) }))
        .sort((a, b) => b.score - a.score || a.order - b.order);
}
