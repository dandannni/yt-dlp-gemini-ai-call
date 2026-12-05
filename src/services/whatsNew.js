// ==============================================================================
// Call Opening "What's New" Highlight Generator
// Checks Osim Historia (strictly excludes Ehad Bayom!) + Big News headlines
// Fast non-blocking cache so /twiml responds immediately without blocking Twilio
// ==============================================================================
import { getPodcastEpisodes } from "./podcasts.js";
import { getNewsByChannel } from "./news.js";
import { isHebrewText } from "../config.js";

const welcomedCalls = new Map(); // callSid -> timestamp (plays once per call pickup!)
const highlightCache = {
    en: { timestamp: 0, data: null },
    he: { timestamp: 0, data: null }
};
const CACHE_TTL_MS = 20 * 60 * 1000;

const BIG_NEWS_RX = /\b(breaking|urgent|war|ceasefire|attack|strike|missile|hostage|election|prime minister|president|earthqu|emergency)\b|דחוף|מלחמה|הפסקת אש|תקיפה|פיגוע|חטופ|טילים|רעידת|חירום|ראש הממשלה/i;

function pickFeaturedHeadline(ynetItems = [], worldItems = []) {
    const candidates = [...(ynetItems || []).slice(0, 6), ...(worldItems || []).slice(0, 5)];
    if (candidates.length === 0) return null;
    const major = candidates.find(it => BIG_NEWS_RX.test(it.title || ""));
    return major || candidates[0];
}

async function refreshWhatsNew(lang = "en") {
    const mode = lang === "he" ? "he" : "en";
    try {
        // NOTE: Only check Osim Historia (id=1) — strictly exclude Ehad Bayom (id=3) per user preference!
        const [osimRes, ynetRes, worldRes] = await Promise.allSettled([
            getPodcastEpisodes(1),
            getNewsByChannel(1, mode),
            getNewsByChannel(4, mode)
        ]);

        const osimLatest = osimRes.status === "fulfilled" && osimRes.value?.[0] ? osimRes.value[0] : null;
        const ynetItems = ynetRes.status === "fulfilled" ? ynetRes.value : [];
        const worldItems = worldRes.status === "fulfilled" ? worldRes.value : [];
        const topNews = pickFeaturedHeadline(ynetItems, worldItems);

        const data = {
            osimTitle: osimLatest?.title || null,
            newsTitle: topNews?.title || null,
            newsIsUrgent: topNews ? BIG_NEWS_RX.test(topNews.title || "") : false
        };
        highlightCache[mode] = { timestamp: Date.now(), data };
        return data;
    } catch (_) {
        return highlightCache[mode].data || null;
    }
}

export function clearCallWelcome(callSid) {
    if (callSid) welcomedCalls.delete(callSid);
}

export async function warmupWhatsNew() {
    await refreshWhatsNew("en");
}

/**
 * Returns spoken "What's New" TTS segments once per incoming CallSid (empty on repeat menu loops).
 */
export async function getWhatsNewSegments(callSid, user, isEn) {
    if (!callSid || welcomedCalls.has(callSid)) return [];
    welcomedCalls.set(callSid, Date.now());

    // Prune older CallSid entries over 2 hours
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    for (const [k, ts] of welcomedCalls.entries()) {
        if (ts < cutoff) welcomedCalls.delete(k);
    }

    const mode = isEn ? "en" : "he";
    const cached = highlightCache[mode];
    let info = (cached.data && (Date.now() - cached.timestamp < CACHE_TTL_MS)) ? cached.data : null;

    if (!info) {
        // Wait at most 1.5s so incoming calls stay crisp even on cold start
        info = await Promise.race([
            refreshWhatsNew(mode),
            new Promise((resolve) => setTimeout(() => resolve(cached.data || null), 1500))
        ]);
    } else if (Date.now() - cached.timestamp > CACHE_TTL_MS / 2) {
        refreshWhatsNew(mode).catch(() => {});
    }

    if (!info || (!info.osimTitle && !info.newsTitle)) return [];

    const engVoice = user?.settings?.english_voice || "en-US-JennyNeural";
    const heVoice = user?.settings?.hebrew_voice || "he-IL-HilaNeural";
    const segments = [];

    if (isEn) {
        segments.push({ text: "Welcome to Voice OS. Here is what's new.", voice: engVoice });
        if (info.osimTitle) {
            segments.push({ text: "New episode of Osim Historia:", voice: engVoice });
            segments.push({ text: info.osimTitle, voice: heVoice });
        }
        if (info.newsTitle) {
            const label = info.newsIsUrgent ? "Big news update:" : "Top headline:";
            segments.push({ text: label, voice: engVoice });
            segments.push({
                text: info.newsTitle,
                voice: isHebrewText(info.newsTitle) ? heVoice : engVoice
            });
        }
    } else {
        segments.push({ text: "שלום, הנה מה שחדש היום.", voice: heVoice });
        if (info.osimTitle) {
            segments.push({ text: `פרק חדש בעושים היסטוריה: ${info.osimTitle}.`, voice: heVoice });
        }
        if (info.newsTitle) {
            const label = info.newsIsUrgent ? "עדכון חדשות מרכזי:" : "בחדשות:";
            segments.push({ text: label, voice: heVoice });
            segments.push({
                text: info.newsTitle,
                voice: isHebrewText(info.newsTitle) ? heVoice : engVoice
            });
        }
    }

    return segments;
}
