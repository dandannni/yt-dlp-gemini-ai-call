// ==============================================================================
// Muse Briefings (local prototype)
// A small, authenticated inbox for proactive updates prepared outside Voice OS.
// Voice OS stores the briefings, plays each pending one once when Daniel calls
// in, and then marks it delivered. This module deliberately does not call Muse,
// send outbound calls/texts, or deploy anything.
// ==============================================================================
import crypto from "crypto";
import { getSystemConfig, setSystemConfig } from "../db.js";

export const MUSE_BRIEFINGS_CONFIG_ID = "muse_briefings";
export const MUSE_BRIEFING_CATEGORIES = new Set([
    "general",
    "future-tech",
    "cleo",
    "mcu",
    "system",
    "idea"
]);

const MAX_TITLE_CHARS = 140;
const MAX_TEXT_CHARS = 700;
const MAX_DEDUPE_KEY_CHARS = 160;
const MAX_STORED_BRIEFINGS = 100;
const DEFAULT_MAX_PER_CALL = 3;
const DEFAULT_TTL_HOURS = 7 * 24;
const MAX_TTL_HOURS = 30 * 24;

function cleanText(value, maxChars) {
    return String(value ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxChars)
        .trim();
}

function parseDate(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

function clampInteger(value, fallback, min, max) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.round(number)));
}

export function normalizeMuseBriefingInput(input = {}, now = new Date()) {
    const title = cleanText(input.title, MAX_TITLE_CHARS);
    const text = cleanText(input.text, MAX_TEXT_CHARS);
    const textHe = cleanText(input.textHe ?? input.text_he, MAX_TEXT_CHARS);
    if (!title) throw new Error("Briefing title is required");
    if (!text && !textHe) throw new Error("Briefing text or textHe is required");

    const category = cleanText(input.category || "general", 40).toLowerCase();
    if (!MUSE_BRIEFING_CATEGORIES.has(category)) {
        throw new Error(`Unsupported briefing category: ${category}`);
    }

    const createdAt = parseDate(now) || new Date();
    const ttlHours = clampInteger(input.ttlHours, DEFAULT_TTL_HOURS, 1, MAX_TTL_HOURS);
    const explicitExpiry = parseDate(input.expiresAt);
    const expiresAt = explicitExpiry && explicitExpiry > createdAt
        ? explicitExpiry
        : new Date(createdAt.getTime() + ttlHours * 60 * 60 * 1000);

    return {
        id: cleanText(input.id, 80) || crypto.randomUUID(),
        title,
        text,
        textHe,
        category,
        priority: clampInteger(input.priority, 0, -10, 10),
        dedupeKey: cleanText(input.dedupeKey ?? input.dedupe_key, MAX_DEDUPE_KEY_CHARS),
        createdAt: createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        deliveredAt: null,
        deliveredCallSid: null
    };
}

function normalizeStoredBriefing(item) {
    if (!item || typeof item !== "object") return null;
    const title = cleanText(item.title, MAX_TITLE_CHARS);
    const text = cleanText(item.text, MAX_TEXT_CHARS);
    const textHe = cleanText(item.textHe ?? item.text_he, MAX_TEXT_CHARS);
    if (!title || (!text && !textHe)) return null;

    const category = cleanText(item.category || "general", 40).toLowerCase();
    return {
        id: cleanText(item.id, 80) || crypto.randomUUID(),
        title,
        text,
        textHe,
        category: MUSE_BRIEFING_CATEGORIES.has(category) ? category : "general",
        priority: clampInteger(item.priority, 0, -10, 10),
        dedupeKey: cleanText(item.dedupeKey ?? item.dedupe_key, MAX_DEDUPE_KEY_CHARS),
        createdAt: (parseDate(item.createdAt) || new Date(0)).toISOString(),
        expiresAt: parseDate(item.expiresAt)?.toISOString() || null,
        deliveredAt: parseDate(item.deliveredAt)?.toISOString() || null,
        deliveredCallSid: cleanText(item.deliveredCallSid, 80) || null
    };
}

function isExpired(briefing, now) {
    const expiresAt = parseDate(briefing.expiresAt);
    return Boolean(expiresAt && expiresAt <= now);
}

function sortForDelivery(a, b) {
    return b.priority - a.priority
        || new Date(a.createdAt) - new Date(b.createdAt)
        || a.id.localeCompare(b.id);
}

/**
 * Creates a briefing store with injectable persistence, which keeps the logic
 * unit-testable without MongoDB or the local JSON database.
 */
export function createMuseBriefingStore({ load, save, now = () => new Date() } = {}) {
    if (typeof load !== "function" || typeof save !== "function") {
        throw new Error("Muse briefing store requires load and save functions");
    }

    const presentedCalls = new Set();

    async function readAll() {
        const doc = await load();
        const items = Array.isArray(doc?.items) ? doc.items : [];
        return items.map(normalizeStoredBriefing).filter(Boolean);
    }

    async function writeAll(items) {
        const trimmed = [...items]
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
            .slice(0, MAX_STORED_BRIEFINGS);
        await save({ items: trimmed });
        return trimmed;
    }

    return {
        async add(input) {
            const currentTime = parseDate(now()) || new Date();
            const briefing = normalizeMuseBriefingInput(input, currentTime);
            const items = await readAll();

            if (briefing.dedupeKey) {
                const duplicate = items.find(item =>
                    item.dedupeKey === briefing.dedupeKey && !isExpired(item, currentTime)
                );
                if (duplicate) return { briefing: duplicate, duplicate: true };
            }

            await writeAll([briefing, ...items]);
            return { briefing, duplicate: false };
        },

        async list({ includeDelivered = false, includeExpired = false } = {}) {
            const currentTime = parseDate(now()) || new Date();
            return (await readAll())
                .filter(item => includeDelivered || !item.deliveredAt)
                .filter(item => includeExpired || !isExpired(item, currentTime))
                .sort(sortForDelivery);
        },

        /**
         * Claims up to `limit` pending briefings for one call. Claimed items are
         * marked delivered immediately so a menu loop or a second call does not
         * repeat them. A given CallSid can claim only once per server process.
         */
        async claimForCall(callSid, { limit = DEFAULT_MAX_PER_CALL } = {}) {
            const cleanCallSid = cleanText(callSid, 80);
            if (!cleanCallSid || presentedCalls.has(cleanCallSid)) return [];
            presentedCalls.add(cleanCallSid);

            const currentTime = parseDate(now()) || new Date();
            const items = await readAll();
            const claimed = items
                .filter(item => !item.deliveredAt && !isExpired(item, currentTime))
                .sort(sortForDelivery)
                .slice(0, clampInteger(limit, DEFAULT_MAX_PER_CALL, 1, 10));

            if (claimed.length === 0) return [];

            const claimedIds = new Set(claimed.map(item => item.id));
            const updated = items.map(item => claimedIds.has(item.id)
                ? {
                    ...item,
                    deliveredAt: currentTime.toISOString(),
                    deliveredCallSid: cleanCallSid
                }
                : item);
            await writeAll(updated);

            return claimed.map(item => ({
                ...item,
                deliveredAt: currentTime.toISOString(),
                deliveredCallSid: cleanCallSid
            }));
        },

        async remove(id) {
            const cleanId = cleanText(id, 80);
            if (!cleanId) return false;
            const items = await readAll();
            const remaining = items.filter(item => item.id !== cleanId);
            if (remaining.length === items.length) return false;
            await writeAll(remaining);
            return true;
        }
    };
}

const defaultStore = createMuseBriefingStore({
    load: () => getSystemConfig(MUSE_BRIEFINGS_CONFIG_ID, { items: [] }),
    save: ({ items }) => setSystemConfig(MUSE_BRIEFINGS_CONFIG_ID, { items })
});

export function isMuseBriefingsEnabled() {
    return String(process.env.MUSE_BRIEFINGS_ENABLED || "true").toLowerCase() !== "false";
}

export function addMuseBriefing(input) {
    return defaultStore.add(input);
}

export function listMuseBriefings(options) {
    return defaultStore.list(options);
}

export function removeMuseBriefing(id) {
    return defaultStore.remove(id);
}

export function buildMuseBriefingSegments(briefings, user, isEn) {
    if (!Array.isArray(briefings) || briefings.length === 0) return [];

    const englishVoice = user?.settings?.english_voice || "en-US-JennyNeural";
    const hebrewVoice = user?.settings?.hebrew_voice || "he-IL-HilaNeural";
    const segments = [{
        text: isEn ? "Muse has an update for you." : "יש עדכון ממיוז בשבילך.",
        voice: isEn ? englishVoice : hebrewVoice
    }];

    for (const briefing of briefings) {
        const useHebrew = !isEn && Boolean(briefing.textHe);
        const body = useHebrew ? briefing.textHe : (briefing.text || briefing.textHe);
        if (!body) continue;
        segments.push({
            text: `${briefing.title}. ${body}`,
            voice: useHebrew || (!briefing.text && briefing.textHe) ? hebrewVoice : englishVoice
        });
    }

    return segments.length > 1 ? segments : [];
}

export async function getMuseBriefingSegments(callSid, user, isEn) {
    if (!isMuseBriefingsEnabled()) return [];
    if (user?.settings?.muse_briefings_enabled === false) return [];

    try {
        const briefings = await defaultStore.claimForCall(callSid);
        return buildMuseBriefingSegments(briefings, user, isEn);
    } catch (error) {
        // A briefing failure must never block the phone menu.
        console.warn(`[Muse Briefings] Could not load briefings: ${error.message}`);
        return [];
    }
}
