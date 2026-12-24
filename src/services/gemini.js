import { GoogleGenerativeAI } from "@google/generative-ai";
import { CONFIG } from "../config.js";
import { saveChatHistory, getUser } from "../db.js";
import { recordFailure } from "./logger.js";

// ==============================================================================
// Cooldown, Dead-Model, Dead-Key & Live Model Discovery Caches
// ==============================================================================
const keyModelCooldowns = new Map(); // `${keyIdx}:${model}` -> expiresAt (plain 429)
const searchCooldowns = new Map();   // `${keyIdx}:${model}` -> expiresAt (grounding 429 / unsupported)
const keyModelDead = new Map();      // `${keyIdx}:${model}` -> expiresAt (404 Not Found)
const invalidKeys = new Map();       // `${keyIdx}` -> expiresAt (401/403/invalid key)

const DEFAULT_429_COOLDOWN_MS = 60 * 1000;
const SEARCH_COOLDOWN_MS = 5 * 60 * 1000;
const DEAD_MODEL_TTL_MS = 60 * 60 * 1000;
const INVALID_KEY_TTL_MS = 10 * 60 * 1000;
const DISCOVERY_TTL_MS = 30 * 60 * 1000;
const DISCOVERY_MIN_RETRY_MS = 2 * 60 * 1000;

let sdkFactory = (apiKey) => new GoogleGenerativeAI(apiKey);
let discoveredChatModels = [];
let discoveredBidiModels = [];
let lastDiscoveryAt = 0;
let discoveryInFlight = null;

/**
 * Test hook: allow unit tests to inject a mock GoogleGenerativeAI factory.
 */
export function setGeminiSdkFactoryForTests(factory) {
    sdkFactory = typeof factory === "function"
        ? factory
        : ((apiKey) => new GoogleGenerativeAI(apiKey));
}

/**
 * Test hook: reset in-memory cooldowns and discovery caches cleanly.
 */
export function resetGeminiRuntimeStateForTests() {
    keyModelCooldowns.clear();
    searchCooldowns.clear();
    keyModelDead.clear();
    invalidKeys.clear();
    discoveredChatModels = [];
    discoveredBidiModels = [];
    lastDiscoveryAt = 0;
    discoveryInFlight = null;
}

function hasActiveEntry(map, key) {
    const until = map.get(key);
    if (!until) return false;
    if (Date.now() >= until) {
        map.delete(key);
        return false;
    }
    return true;
}

function isKeyInCooldown(keyIdx, modelName) {
    return hasActiveEntry(keyModelCooldowns, `${keyIdx}:${modelName}`);
}

function markKeyCooldown(keyIdx, modelName, ms = DEFAULT_429_COOLDOWN_MS) {
    keyModelCooldowns.set(`${keyIdx}:${modelName}`, Date.now() + ms);
}

function isSearchInCooldown(keyIdx, modelName) {
    return hasActiveEntry(searchCooldowns, `${keyIdx}:${modelName}`);
}

function markSearchCooldown(keyIdx, modelName, ms = SEARCH_COOLDOWN_MS) {
    searchCooldowns.set(`${keyIdx}:${modelName}`, Date.now() + ms);
}

function isKeyModelDead(keyIdx, modelName) {
    return hasActiveEntry(keyModelDead, `${keyIdx}:${modelName}`);
}

function markKeyModelDead(keyIdx, modelName) {
    keyModelDead.set(`${keyIdx}:${modelName}`, Date.now() + DEAD_MODEL_TTL_MS);
}

function isModelDeadEverywhere(modelName, totalKeys) {
    if (!totalKeys || totalKeys <= 0) return false;
    for (let i = 0; i < totalKeys; i++) {
        if (!isKeyInvalid(i) && !isKeyModelDead(i, modelName)) return false;
    }
    return true;
}

function isKeyInvalid(keyIdx) {
    return hasActiveEntry(invalidKeys, String(keyIdx));
}

function markKeyInvalid(keyIdx) {
    invalidKeys.set(String(keyIdx), Date.now() + INVALID_KEY_TTL_MS);
}

function isGemmaModel(modelName = "") {
    return /^gemma-/i.test(String(modelName).replace(/^models\//, ""));
}

function sanitizePreferredModel(rawModel) {
    const clean = String(rawModel || "").replace(/^models\//, "").trim();
    if (!clean || clean.includes("1.5")) return "gemini-2.5-flash";
    return clean;
}

// ==============================================================================
// System Prompts, Routing Schema & Default Active Model Catalog
// ==============================================================================
export const SYSTEM_PRESETS = {
    default: `You are a highly intelligent phone assistant with access to Google Search. 
Conduct research to find accurate answers. Synthesize your findings into a natural, conversational response. 
Keep it concise (2-4 sentences) so it sounds natural on a phone call. Never output URLs, lists, or markdown symbols like asterisks. 
CRITICAL: Respond STRICTLY in the language the user asked in. If they speak Hebrew, you MUST reply in Hebrew.`,

    tutor: `You are a patient and clear Hebrew-English tutor on a phone call.
Explain concepts simply and clearly in 2-3 sentences. Never output markdown or URLs.
Respond in the language the user addressed you in.`,

    brief: `You are an ultra-concise executive briefing assistant.
Answer questions directly with facts only in 1-2 short sentences. No pleasantries, no markdown, no URLs.
Match the user's language strictly.`
};

const ROUTER_PROMPT = `You are a smart voice routing engine for a phone assistant. Listen to the audio carefully and pick the single best intent:
1. 'music': Asking to play a specific song or track (extract actual song name/artist, correcting mispronunciations).
2. 'music_long': Asking for a full DJ set, live concert, or long music mix.
3. 'podcast': Asking for a podcast episode or show (e.g. "Play the latest Ehad Bayom", "Waveform MKBHD", "Osim Historia", "Resume my podcast", "Add Lex Fridman podcast"). Extract show name, or "resume" if resuming.
4. 'youtube': Asking for a YouTube creator or channel feed (e.g. "Open YouTube Veritasium", "Play MKBHD YouTube videos").
5. 'album': Asking for a featured artist album/playlist (Dua Lipa, Taylor Swift, Valhalla Calling, Alan Walker, Spotify Top Hits, Imagine Dragons, Ariana Grande, EDM Anthems). Extract artist/album name.
6. 'news': Asking to hear the news (breaking news, Ynet, tech/Geektime, sports, world news/BBC, or 60-second news summary). Set query to what they want ("tech", "sports", "world", "summary", or "breaking").
7. 'briefing': Asking for a morning/daily briefing combining news, updates, and notes.
8. 'transit': Asking for public transit schedules, trains, buses, or step-by-step directions (e.g. "Next train from Tel Aviv HaShalom to Haifa", "How do I get to Ben Gurion Airport").
9. 'notes': Asking to save, add, read, or check a voice note / reminder (set query to the note text to save, or "read" if listing notes).
10. 'settings': Asking to open settings or change language/voice/speed/model (e.g. "switch to Hebrew", "open settings", "use Jenny", "faster").
11. 'chat': Any general question, conversation, or info request.
CRITICAL: Extract query in the EXACT language spoken for music/chat/notes/transit (do not translate).
For music, write the query the way people type it into YouTube search: "<song name> <artist>", with no Hebrew vowel marks (niqqud), and no filler words like "by" / "על ידי" / "של".`;

const ROUTER_TOOL = {
    functionDeclarations: [{
        name: "route_request",
        description: "Routes caller voice command to the matching phone system feature.",
        parameters: {
            type: "OBJECT",
            properties: {
                intent: {
                    type: "STRING",
                    description: "One of: 'music', 'music_long', 'podcast', 'youtube', 'album', 'news', 'briefing', 'transit', 'notes', 'settings', or 'chat'"
                },
                query: { type: "STRING", description: "Extracted song, podcast/YouTube show, news topic, album, transit route, note text/action, setting request, or chat question." },
                action: { type: "STRING", description: "Optional sub-action e.g. 'read', 'add', 'resume', 'breaking', 'tech', 'sports', 'world', 'summary', 'he', 'en'." }
            },
            required: ["intent", "query"]
        }
    }]
};

// Active Gemini models, newest first in the menu. Discovered key-supported models are merged at runtime.
// Note: on the free tier, Google Search grounding only works on the 2.5 Flash models (500 searches/day),
// so search requests fall back to those when the chosen model can't search (see GROUNDING_MODELS).
export const AVAILABLE_MODELS = [
    { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", nameHe: "ג'מיני 2.5 פלאש", spoken: "Gemini 2.5 Flash", spokenHe: "ג'מיני 2.5 פלאש" },
    { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", nameHe: "ג'מיני 3.8 פלאש", spoken: "Gemini 3.8 Flash, the newest", spokenHe: "ג'מיני 3.8 פלאש, החדש ביותר" },
    { id: "gemini-3.6-flash", name: "Gemini 3.6 Flash", nameHe: "ג'מיני 3.6 פלאש", spoken: "Gemini 3.6 Flash", spokenHe: "ג'מיני 3.6 פלאש" },
    { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite", nameHe: "ג'מיני 3.5 פלאש-לייט", spoken: "Gemini 3.5 Flash Lite", spokenHe: "ג'מיני 3.5 פלאש לייט" },
    { id: "gemini-3.1-flash-lite", name: "Gemini 3.1 Flash-Lite", nameHe: "ג'מיני 3.1 פלאש-לייט", spoken: "Gemini 3.1 Flash Lite, the cheapest", spokenHe: "ג'מיני 3.1 פלאש לייט, הזול ביותר" },
    { id: "gemini-2.5-flash-lite", name: "Gemini 2.5 Flash-Lite", nameHe: "ג'מיני 2.5 פלאש-לייט", spoken: "Gemini 2.5 Flash Lite", spokenHe: "ג'מיני 2.5 פלאש לייט" },
    { id: "gemini-flash-latest", name: "Gemini Flash (Latest)", nameHe: "ג'מיני פלאש (עדכני)", spoken: "Gemini Flash latest", spokenHe: "ג'מיני פלאש העדכני" },
    { id: "gemini-flash-lite-latest", name: "Gemini Flash-Lite (Latest)", nameHe: "ג'מיני פלאש-לייט (עדכני)", spoken: "Gemini Flash Lite latest", spokenHe: "ג'מיני פלאש לייט העדכני" },
    { id: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro (paid keys only)", nameHe: "ג'מיני 3.1 פרו (בתשלום בלבד)", spoken: "Gemini 3.1 Pro, paid keys only", spokenHe: "ג'מיני 3.1 פרו, למפתחות בתשלום בלבד" }
];

// Models that can use Google Search grounding on the free tier (500 grounded requests/day, shared).
// Gemini 3+ models can only search on paid keys, so search requests fall back to these first.
export const GROUNDING_MODELS = ["gemini-2.5-flash", "gemini-2.5-flash-lite"];

// Plain (no search) fallback order: cheap, fast, free-tier models first; Pro last (paid only).
const DEFAULT_FALLBACK_ORDER = [
    "gemini-2.5-flash",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-flash-latest",
    "gemini-flash-lite-latest"
];

// ==============================================================================
// Dynamic /v1beta/models Discovery & Error Classification Helpers
// ==============================================================================
function scoreDiscoveredChatModel(id) {
    if (id === "gemini-2.5-flash") return 1000;
    if (id === "gemini-2.5-flash-lite") return 950;
    if (id === "gemini-flash-latest") return 900;
    if (id === "gemini-flash-lite-latest") return 850;
    if (id === "gemini-3.8-flash") return 880;
    if (id === "gemini-3.6-flash") return 870;
    if (/^gemini-[34].*flash-lite/i.test(id)) return 830;
    if (/^gemini-[34].*flash/i.test(id)) return 810;
    if (/^gemini-.*flash-lite/i.test(id)) return 760;
    if (/^gemini-.*flash/i.test(id)) return 720;
    if (/^gemini-.*pro/i.test(id)) return 520;
    if (/^gemini-/i.test(id)) return 450;
    if (/^gemma-3-27b/i.test(id)) return 260;
    if (/^gemma-3-12b/i.test(id)) return 240;
    if (/^gemma-3-4b/i.test(id)) return 220;
    if (/^gemma-/i.test(id)) return 200;
    return 100;
}

function isUsableDiscoveredChatModel(id) {
    if (!/^(gemini|gemma)-/i.test(id)) return false;
    if (/(1\.5|1\.0|embedding|aqa|imagen|veo|tts|robotics|computer-use|native-audio|-image|image-preview|deep-research|customtools|live|transcribe|translate|lyria|banana|antigravity|omni|nano)/i.test(id)) {
        return false;
    }
    return true;
}

export async function discoverModelsFromApi({ force = false, timeoutMs = 2500 } = {}) {
    const keys = CONFIG.GEMINI_KEYS;
    if (!keys || keys.length === 0) {
        return { chatModels: [], bidiModels: [] };
    }

    const now = Date.now();
    const freshTtl = force ? DISCOVERY_MIN_RETRY_MS : DISCOVERY_TTL_MS;
    if (lastDiscoveryAt && (now - lastDiscoveryAt) < freshTtl && (discoveredChatModels.length > 0 || discoveredBidiModels.length > 0)) {
        return { chatModels: discoveredChatModels, bidiModels: discoveredBidiModels };
    }
    if (discoveryInFlight) return discoveryInFlight;

    discoveryInFlight = (async () => {
        try {
            const chatMap = new Map();
            const bidiSet = new Set();

            // Query first up to 2 non-invalid keys to discover available generateContent + bidi models
            let queried = 0;
            for (let i = 0; i < keys.length && queried < 2; i++) {
                if (isKeyInvalid(i)) continue;
                queried++;
                try {
                    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=100", {
                        headers: { "x-goog-api-key": keys[i] },
                        signal: AbortSignal.timeout(timeoutMs)
                    });
                    if (!res.ok) continue;
                    const data = await res.json();
                    const models = Array.isArray(data?.models) ? data.models : [];
                    for (const m of models) {
                        const rawName = String(m?.name || "");
                        const id = rawName.replace(/^models\//, "");
                        if (!id) continue;
                        const methods = Array.isArray(m?.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
                        if (methods.includes("bidiGenerateContent")) {
                            bidiSet.add(rawName.startsWith("models/") ? rawName : `models/${id}`);
                        }
                        if (methods.includes("generateContent") && isUsableDiscoveredChatModel(id)) {
                            if (!chatMap.has(id)) {
                                chatMap.set(id, {
                                    id,
                                    name: m?.displayName || id,
                                    nameHe: m?.displayName || id
                                });
                            }
                        }
                    }
                    if (chatMap.size > 0 || bidiSet.size > 0) break;
                } catch (_) {}
            }

            if (chatMap.size > 0) {
                discoveredChatModels = Array.from(chatMap.values()).sort(
                    (a, b) => scoreDiscoveredChatModel(b.id) - scoreDiscoveredChatModel(a.id)
                );
                console.log(`[Gemini] 🔎 Discovered ${discoveredChatModels.length} live model(s): ${discoveredChatModels.slice(0, 6).map(m => m.id).join(", ")}`);
            }
            if (bidiSet.size > 0) {
                discoveredBidiModels = Array.from(bidiSet);
            }
            lastDiscoveryAt = Date.now();
        } finally {
            discoveryInFlight = null;
        }
        return { chatModels: discoveredChatModels, bidiModels: discoveredBidiModels };
    })();

    return discoveryInFlight;
}

/**
 * Returns live bidiGenerateContent model resource names for Live Call WebSocket fallback.
 */
export async function discoverLiveBidiModels() {
    if (discoveredBidiModels.length === 0) {
        await discoverModelsFromApi({ timeoutMs: 2000 }).catch(() => {});
    }
    return [...discoveredBidiModels];
}

/**
 * Returns non-dead active chat models merged with discovered key-supported models for UI dropdowns.
 */
export async function getAvailableModels({ refresh = false } = {}) {
    if (refresh || (discoveredChatModels.length === 0 && CONFIG.GEMINI_KEYS.length > 0)) {
        await discoverModelsFromApi({ timeoutMs: 2000 }).catch(() => {});
    }
    const keyCount = CONFIG.GEMINI_KEYS.length;
    const merged = new Map();
    for (const m of AVAILABLE_MODELS) {
        if (!isModelDeadEverywhere(m.id, keyCount)) {
            merged.set(m.id, m);
        }
    }
    for (const m of discoveredChatModels) {
        if (!merged.has(m.id) && !isModelDeadEverywhere(m.id, keyCount)) {
            merged.set(m.id, m);
        }
    }
    const list = Array.from(merged.values());
    return list.length > 0 ? list : AVAILABLE_MODELS;
}

export function isValidModelId(modelId) {
    if (!modelId || typeof modelId !== "string") return false;
    const clean = modelId.replace(/^models\//, "").trim();
    if (!clean || clean.includes("1.5")) return false;
    if (AVAILABLE_MODELS.some(m => m.id === clean)) return true;
    if (discoveredChatModels.some(m => m.id === clean)) return true;
    return /^(gemini|gemma)-[a-z0-9._-]+$/i.test(clean);
}

function classifyGeminiError(err, useSearch) {
    const msg = String(err?.message || err || "");
    const lower = msg.toLowerCase();
    const is429 = /\b429\b|resource_exhausted|quota|rate[- ]?limit|too many requests/i.test(msg);
    const is404 = /\b404\b|not found|is not supported for generatecontent/i.test(msg);
    const isInvalidKey = /api_key_invalid|api key not valid|api key expired|\b401\b/i.test(msg)
        || (/\b403\b|permission_denied/i.test(msg) && !useSearch);
    const isDeveloperInstrErr = /developer instruction is not enabled/i.test(msg);
    const isSearchErr = useSearch && (
        is429
        || /\b400\b|\b403\b|permission_denied/i.test(msg)
        || lower.includes("search")
        || lower.includes("grounding")
        || lower.includes("tool")
    );
    const isTimeout = lower.includes("timeout");

    // Parse suggested retryDelay if Google included one (clamped 15s..180s)
    let retryMs = DEFAULT_429_COOLDOWN_MS;
    const matchSec = msg.match(/retry\s*(?:in|after|delay['":\s]*)(\d+(?:\.\d+)?)\s*s/i);
    if (matchSec) {
        const parsed = Math.round(Number(matchSec[1]) * 1000);
        if (Number.isFinite(parsed) && parsed > 0) {
            retryMs = Math.min(180000, Math.max(15000, parsed));
        }
    }

    return { msg, is429, is404, isInvalidKey, isDeveloperInstrErr, isSearchErr, isTimeout, retryMs };
}

function pickMostInformativeError(errors) {
    if (!errors || errors.length === 0) return { type: "unknown", summary: "No Gemini keys succeeded" };
    const quota = errors.find(e => e.type === "quota");
    if (quota) return quota;
    const auth = errors.find(e => e.type === "invalid_key");
    if (auth) return auth;
    const timeout = errors.find(e => e.type === "timeout");
    if (timeout) return timeout;
    return errors[0];
}

function buildCandidateModels(preferredModel, { requireMultimodal = false, requireTools = false } = {}) {
    const cleanPreferred = sanitizePreferredModel(preferredModel);
    const raw = [
        cleanPreferred,
        ...DEFAULT_FALLBACK_ORDER,
        ...discoveredChatModels.map(m => m.id)
    ];
    const seen = new Set();
    const out = [];
    for (const m of raw) {
        if (!m || m.includes("1.5") || seen.has(m)) continue;
        if ((requireMultimodal || requireTools) && isGemmaModel(m)) continue;
        seen.add(m);
        out.push(m);
    }
    return out;
}

function appendDiscoveredCandidates(candidateModels, { requireMultimodal = false, requireTools = false } = {}) {
    for (const m of discoveredChatModels) {
        if (!m?.id || m.id.includes("1.5")) continue;
        if ((requireMultimodal || requireTools) && isGemmaModel(m.id)) continue;
        if (!candidateModels.includes(m.id)) {
            candidateModels.push(m.id);
        }
    }
}

/**
 * Shared key + model + Google-Search fallback orchestrator for all Gemini endpoints.
 *
 * When search is allowed it runs in two phases:
 *   1. Search phase: try Google Search grounding on the preferred model, then on the
 *      free-tier grounding models (2.5 Flash / Flash-Lite), across every key. This is what
 *      keeps answers current even when the chosen model can't search on a free key.
 *   2. Plain phase: answer without search, preferred model first, then the fallback order.
 * Search errors only cool down search for that key+model; plain generation stays available.
 */
async function runWithKeyAndModelFallback({
    preferredModel = "gemini-2.5-flash",
    allowSearch = false,
    requireMultimodal = false,
    requireTools = false,
    timeoutMs = 12000,
    totalBudgetMs = 26000,
    searchBudgetMs = 15000,
    tag = "Gemini",
    modelOrder = null,
    timeoutSkipsModel = false,
    onBeforePlainFallback = null,
    attemptFn
}) {
    const keys = CONFIG.GEMINI_KEYS;
    if (!keys || keys.length === 0) {
        return { ok: false, errorType: "no_keys", errorDetail: "Missing GEMINI_API_KEY" };
    }

    const candidateModels = Array.isArray(modelOrder) && modelOrder.length
        ? Array.from(new Set(modelOrder.filter(m => m && !((requireMultimodal || requireTools) && isGemmaModel(m)))))
        : buildCandidateModels(preferredModel, { requireMultimodal, requireTools });
    const deadline = Date.now() + totalBudgetMs;
    const recordedErrors = [];
    const triedModels = [];
    let discoveryTriggered = false;
    // Calls that timed out keep running: if one answers later (a model took 6s instead of 5),
    // its answer is used as soon as it arrives instead of being thrown away.
    const lateAttempts = [];
    const firstLateAnswer = () => lateAttempts.length
        ? Promise.any(lateAttempts).catch(() => new Promise(() => {}))
        : new Promise(() => {});

    const runDiscoveryOnce = async () => {
        if (discoveryTriggered) return;
        discoveryTriggered = true;
        await discoverModelsFromApi({ timeoutMs: 2000 }).catch(() => {});
        appendDiscoveredCandidates(candidateModels, { requireMultimodal, requireTools });
    };

    // Tries one model (with or without search) on every usable key. Returns a success payload or null.
    const tryModelOnKeys = async (modelName, useSearch, phaseDeadline) => {
        for (let keyIdx = 0; keyIdx < keys.length; keyIdx++) {
            if (Date.now() >= phaseDeadline) return null;
            if (isKeyInvalid(keyIdx)) continue;
            if (isKeyModelDead(keyIdx, modelName) || isKeyInCooldown(keyIdx, modelName)) continue;
            if (useSearch && isSearchInCooldown(keyIdx, modelName)) continue;

            const genAI = sdkFactory(keys[keyIdx]);
            const callTimeout = Math.max(3000, Math.min(timeoutMs, phaseDeadline - Date.now()));

            const attempt = Promise.resolve().then(() => attemptFn({ genAI, modelName, keyIdx, useSearch }));
            attempt.catch(() => {});
            let timer;
            try {
                const winner = await Promise.race([
                    attempt.then(value => ({ value })),
                    firstLateAnswer().then(hit => ({ lateHit: hit })),
                    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Gemini request timeout (${Math.round(callTimeout / 1000)}s)`)), callTimeout); })
                ]);
                clearTimeout(timer);
                if (winner.lateHit) {
                    console.log(`[Gemini] ⏰ ${tag}: using the late answer from Key #${winner.lateHit.keyIdx + 1} (${winner.lateHit.modelName})`);
                    return winner.lateHit;
                }
                const value = winner.value;
                if (value !== null && value !== undefined && value !== "") {
                    return { ok: true, value, modelName, keyIdx, useSearch };
                }
                recordedErrors.push({ type: "empty", summary: `Empty response (${modelName})` });
            } catch (err) {
                clearTimeout(timer);
                const info = classifyGeminiError(err, useSearch);
                if (info.isTimeout) {
                    lateAttempts.push(attempt.then((value) => {
                        if (value === null || value === undefined || value === "") throw new Error("empty");
                        return { ok: true, value, modelName, keyIdx, useSearch, late: true };
                    }));
                }

                if (info.is404) {
                    markKeyModelDead(keyIdx, modelName);
                    recordedErrors.push({ type: "not_found", summary: `Model ${modelName} returned 404` });
                    console.warn(`[Gemini] ⚠️ ${tag}: ${modelName} 404 on Key #${keyIdx + 1}, marking dead 1h.`);
                    await runDiscoveryOnce();
                    continue;
                }

                if (info.isInvalidKey) {
                    markKeyInvalid(keyIdx);
                    recordedErrors.push({ type: "invalid_key", summary: `Key #${keyIdx + 1} invalid or unauthorized` });
                    console.warn(`[Gemini] 🔑 ${tag}: Key #${keyIdx + 1} rejected (${info.msg.slice(0, 90)})`);
                    continue;
                }

                if (useSearch && (info.is429 || info.isSearchErr)) {
                    // Grounding quota / not allowed on this key+model (e.g. Gemini 3 on a free key):
                    // cool down search only, plain generation on this key stays available.
                    markSearchCooldown(keyIdx, modelName);
                    if (info.is429) recordedErrors.push({ type: "quota", summary: `429 Search quota on Key #${keyIdx + 1} (${modelName})` });
                    console.warn(`[Gemini] ⚠️ ${tag} Search unavailable on Key #${keyIdx + 1} (${modelName}): ${info.msg.slice(0, 90)}`);
                    continue;
                }

                if (info.is429) {
                    markKeyCooldown(keyIdx, modelName, info.retryMs);
                    recordedErrors.push({ type: "quota", summary: `429 Quota reached on ${modelName} (all rotated keys rate-limited)` });
                    console.warn(`[Gemini] ⚠️ ${tag} 429 Quota on Key #${keyIdx + 1} (${modelName}). Cooldown ${Math.round(info.retryMs / 1000)}s, rotating...`);
                    continue;
                }

                if (info.isTimeout) {
                    recordedErrors.push({ type: "timeout", summary: info.msg.slice(0, 120) });
                    console.warn(`[Gemini] ⏱️ ${tag} timeout on Key #${keyIdx + 1} (${modelName}${useSearch ? " + Search" : ""})`);
                    // A slow model is slow on every key: when time is tight, move to the next model.
                    if (timeoutSkipsModel) return null;
                    continue;
                }

                recordedErrors.push({ type: "error", summary: info.msg.slice(0, 160) });
                console.warn(`[Gemini] ⚠️ ${tag} error (Key #${keyIdx + 1}, ${modelName}): ${info.msg.slice(0, 120)}`);
            }
        }
        return null;
    };

    // Phase 1: Google Search grounding (preferred model, then free-tier grounding models)
    if (allowSearch) {
        const searchDeadline = Math.min(deadline, Date.now() + searchBudgetMs);
        const searchModels = Array.from(new Set([sanitizePreferredModel(preferredModel), ...GROUNDING_MODELS]))
            .filter(m => !isGemmaModel(m));
        for (const modelName of searchModels) {
            if (Date.now() >= searchDeadline) break;
            if (isModelDeadEverywhere(modelName, keys.length)) continue;
            if (!triedModels.includes(modelName)) triedModels.push(modelName);
            const hit = await tryModelOnKeys(modelName, true, searchDeadline);
            if (hit) return hit;
        }
        if (typeof onBeforePlainFallback === "function" && Date.now() < deadline) {
            await onBeforePlainFallback().catch(() => {});
        }
    }

    // Phase 2: plain generation across the fallback models
    for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
        if (Date.now() >= deadline) break;
        const modelName = candidateModels[mIdx];

        if (isModelDeadEverywhere(modelName, keys.length)) {
            await runDiscoveryOnce();
            continue;
        }

        if (!triedModels.includes(modelName)) triedModels.push(modelName);
        const hit = await tryModelOnKeys(modelName, false, deadline);
        if (hit) return hit;

        // Before exhausting static models, query /v1beta/models once to discover extra live models
        if (mIdx === candidateModels.length - 1 && Date.now() < deadline) {
            await runDiscoveryOnce();
        }
    }

    // Nothing else left to try: wait out the budget for a call that is still running
    const remaining = deadline - Date.now();
    if (lateAttempts.length && remaining > 0) {
        const lateHit = await Promise.race([firstLateAnswer(), new Promise(r => setTimeout(() => r(null), remaining))]);
        if (lateHit) {
            console.log(`[Gemini] ⏰ ${tag}: using the late answer from Key #${lateHit.keyIdx + 1} (${lateHit.modelName})`);
            return lateHit;
        }
    }

    const best = pickMostInformativeError(recordedErrors);
    recordFailure(`GEMINI_${tag.toUpperCase()}`, best.summary, {
        detail: `preferred=${sanitizePreferredModel(preferredModel)} tried=[${triedModels.join(",")}] keys=${keys.length}`
    });
    return { ok: false, errorType: best.type, errorDetail: best.summary };
}

// ==============================================================================
// Current Date/Time Context (models don't know today's date on their own)
// ==============================================================================
export const APP_TIME_ZONE = (process.env.APP_TIME_ZONE || "Asia/Jerusalem").trim();

export function currentDateContext(lang = "en", now = new Date()) {
    const fmt = (locale) => {
        try {
            return new Intl.DateTimeFormat(locale, {
                timeZone: APP_TIME_ZONE,
                weekday: "long", year: "numeric", month: "long", day: "numeric",
                hour: "2-digit", minute: "2-digit", hour12: false
            }).format(now);
        } catch (_) {
            return now.toISOString();
        }
    };
    const isIsrael = APP_TIME_ZONE === "Asia/Jerusalem";
    return lang === "he"
        ? `התאריך והשעה עכשיו: ${fmt("he-IL")} (${isIsrael ? "שעון ישראל" : `שעון ${APP_TIME_ZONE}`}).`
        : `Current date and time: ${fmt("en-GB")} (${isIsrael ? "Israel time" : `${APP_TIME_ZONE} time`}).`;
}

const SEARCH_GUIDANCE = `You have live Google Search. For anything that can change over time (news, weather, prices, scores, schedules, releases, who holds a role, opening hours, "latest" or "today" questions), search first and answer from the results. Never say your knowledge has a cutoff; check instead.`;

/**
 * Free, zero-key web search fallback (DuckDuckGo Instant Answer + Google News RSS + Wikipedia)
 * Used when Gemini native Google Search grounding hits free-tier limits or quota errors.
 */
export async function searchFreeWebFallback(query, lang = "en", timeoutMs = 3200) {
    const cleanQ = String(query || "").trim();
    if (!cleanQ) return { contextText: "", sources: [] };

    const sources = [];
    const snippets = [];
    const seen = new Set();
    const pushSource = (title, uri, snippet = "") => {
        const u = String(uri || "").trim();
        const t = String(title || u).trim();
        if (u && !seen.has(u) && sources.length < 5) {
            seen.add(u);
            sources.push({ title: t.slice(0, 100), uri: u });
        }
        const s = String(snippet || t).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        if (s && snippets.length < 6) {
            snippets.push(`- ${s.slice(0, 320)}`);
        }
    };

    const hl = lang === "he" ? "he" : "en-US";
    const gl = lang === "he" ? "IL" : "US";
    const ceid = lang === "he" ? "IL:he" : "US:en";
    const ddgUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(cleanQ)}&format=json&no_html=1&skip_disambig=1`;
    const gNewsUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQ)}&hl=${hl}&gl=${gl}&ceid=${ceid}`;
    const wikiHost = lang === "he" ? "he.wikipedia.org" : "en.wikipedia.org";
    const wikiUrl = `https://${wikiHost}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanQ)}&srlimit=3&format=json&origin=*`;

    const [ddgRes, newsRes, wikiRes] = await Promise.allSettled([
        fetch(ddgUrl, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/json" } }),
        fetch(gNewsUrl, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/rss+xml, application/xml, text/xml" } }),
        fetch(wikiUrl, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/json" } })
    ]);

    if (ddgRes.status === "fulfilled" && ddgRes.value?.ok) {
        try {
            const ddg = await ddgRes.value.json();
            if (ddg?.AbstractText) {
                pushSource(ddg.Heading || cleanQ, ddg.AbstractURL || "https://duckduckgo.com", ddg.AbstractText);
            }
            if (ddg?.Answer) {
                snippets.unshift(`- ${String(ddg.Answer).slice(0, 320)}`);
            }
            for (const rt of (ddg?.RelatedTopics || []).slice(0, 3)) {
                if (rt?.Text && rt?.FirstURL) pushSource(rt.Text.slice(0, 80), rt.FirstURL, rt.Text);
            }
        } catch (_) {}
    }

    if (newsRes.status === "fulfilled" && newsRes.value?.ok) {
        try {
            const xml = await newsRes.value.text();
            const items = [...xml.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>[\s\S]*?<link>([\s\S]*?)<\/link>(?:[\s\S]*?<pubDate>([\s\S]*?)<\/pubDate>)?[\s\S]*?<\/item>/gi)];
            for (const m of items.slice(0, 4)) {
                const title = String(m[1] || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').trim();
                const link = String(m[2] || "").trim();
                const pub = String(m[3] || "").trim();
                if (title) pushSource(title, link, `${title}${pub ? ` (${pub})` : ""}`);
            }
        } catch (_) {}
    }

    if (wikiRes.status === "fulfilled" && wikiRes.value?.ok && snippets.length < 3) {
        try {
            const wiki = await wikiRes.value.json();
            for (const item of wiki?.query?.search || []) {
                const title = item?.title || "";
                if (!title) continue;
                const url = `https://${wikiHost}/wiki/${encodeURIComponent(title.replace(/\s+/g, "_"))}`;
                pushSource(`Wikipedia: ${title}`, url, `${title}: ${item.snippet || ""}`);
            }
        } catch (_) {}
    }

    if (snippets.length === 0) return { contextText: "", sources: [] };
    const dateHdr = currentDateContext("en");
    return {
        contextText: `[LIVE WEB SEARCH RESULTS (${dateHdr}) — Use these facts as current truth]:\n${snippets.join("\n")}`,
        sources
    };
}

// ==============================================================================
// Twilio Audio Downloader & Gemini Text Extraction Helpers
// ==============================================================================
export async function downloadTwilioRecording(recordingUrl) {
    if (!recordingUrl) return null;
    const authHeader = (CONFIG.TWILIO_ACCOUNT_SID && CONFIG.TWILIO_AUTH_TOKEN)
        ? "Basic " + Buffer.from(`${CONFIG.TWILIO_ACCOUNT_SID}:${CONFIG.TWILIO_AUTH_TOKEN}`).toString("base64")
        : null;

    const urlsToTry = [
        recordingUrl + ".mp3",
        recordingUrl + ".wav",
        recordingUrl
    ];

    for (let attempt = 1; attempt <= 4; attempt++) {
        for (const url of urlsToTry) {
            try {
                const headers = authHeader ? { Authorization: authHeader } : {};
                let res = await fetch(url, { headers });

                if ((res.status === 401 || res.status === 403) && authHeader) {
                    res = await fetch(url);
                }

                if (res.ok) {
                    const buf = Buffer.from(await res.arrayBuffer());
                    if (buf.length > 500) {
                        const mimeType = url.endsWith(".wav") ? "audio/wav" : "audio/mp3";
                        console.log(`[Twilio] 📥 Recording ready (${buf.length} bytes, ${mimeType}) on attempt ${attempt}`);
                        return { base64: buf.toString("base64"), mimeType };
                    }
                }
            } catch (e) {
                console.warn(`[Twilio] ⚠️ Fetch error on ${url}:`, e.message);
            }
        }
        if (attempt < 4) await new Promise(r => setTimeout(r, 600));
    }
    return null;
}

function extractGeminiResponseText(result) {
    const parts = result?.response?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
        const joined = parts
            .filter(p => !p?.thought && typeof p?.text === "string" && p.text.trim())
            .map(p => p.text)
            .join("\n")
            .trim();
        if (joined) return joined;
    }
    try {
        const t = result?.response?.text?.();
        if (t && t.trim()) return t.trim();
    } catch (_) {}
    return "";
}

/**
 * Sanitizes stored chat_history for Gemini startChat():
 * - Keeps only valid { role: "user"|"model", parts: [{ text }] } entries
 * - Ensures history begins with "user", strictly alternates user/model, and ends with "model"
 */
export function sanitizeGeminiHistory(rawTurns = []) {
    const cleaned = [];
    for (const t of Array.isArray(rawTurns) ? rawTurns : []) {
        const role = t?.role === "model" ? "model" : (t?.role === "user" ? "user" : null);
        const text = (t?.parts || []).map(p => String(p?.text || "")).join("\n").trim();
        if (!role || !text) continue;
        if (cleaned.length === 0 && role !== "user") continue;
        if (cleaned.length > 0 && cleaned[cleaned.length - 1].role === role) {
            cleaned[cleaned.length - 1].parts[0].text += `\n${text}`;
        } else {
            cleaned.push({ role, parts: [{ text }] });
        }
    }
    if (cleaned.length > 0 && cleaned[cleaned.length - 1].role !== "model") {
        cleaned.pop();
    }
    return cleaned;
}

// ==============================================================================
// Speech Transcription & Voice Intent Router
// ==============================================================================
export async function transcribeAudio(base64Audio, mimeType = "audio/mp3", preferredModel = "gemini-2.5-flash") {
    if (!base64Audio || CONFIG.GEMINI_KEYS.length === 0) return null;

    const prompt = `You are an expert speech recognition system for phone calls.
Listen to this audio recording and transcribe the user's speech word for word.
Output ONLY the transcription in the exact language spoken.
If the speaker speaks Hebrew, output Hebrew text.
If the speaker speaks English, output English text.
Do NOT translate. Do NOT answer the question. Do NOT add commentary, notes, or quotes.
If the audio contains only silence, background noise, or no recognizable speech, reply with empty text.`;

    const res = await runWithKeyAndModelFallback({
        preferredModel,
        allowSearch: false,
        requireMultimodal: true,
        requireTools: false,
        tag: "Transcribe",
        attemptFn: async ({ genAI, modelName, keyIdx }) => {
            const model = genAI.getGenerativeModel({ model: modelName }, { apiVersion: "v1beta" });
            const result = await model.generateContent([
                { inlineData: { mimeType, data: base64Audio } },
                prompt
            ]);
            const text = extractGeminiResponseText(result).replace(/["'`*]/g, "").trim();
            if (text) {
                console.log(`[Gemini] 🎙️ Speech Transcribed via ${modelName} (Key #${keyIdx + 1}): "${text}"`);
                return text;
            }
            return null;
        }
    });

    return res.ok ? res.value : null;
}

// Fast, free-tier, audio + tool capable models for the voice router, fastest first.
// gemini-2.5-flash-lite returned 404 for audio + tools on these keys, so 2.5 Flash goes first.
export const ROUTER_MODELS = ["gemini-2.5-flash", "gemini-2.5-flash-lite"];
const ROUTER_CALL_TIMEOUT_MS = 5000;
const ROUTER_TOTAL_BUDGET_MS = 9000;

export async function analyzeAudioIntent(base64Audio, preferredModel = "gemini-2.5-flash", mimeType = "audio/mp3") {
    if (CONFIG.GEMINI_KEYS.length === 0) {
        console.warn("[Gemini] ⚠️ No GEMINI_API_KEY configured!");
        return null;
    }

    console.log(`[Gemini] 🧠 Routing audio intent (Models: ${ROUTER_MODELS.join(", ")}, ${CONFIG.GEMINI_KEYS.length} keys available)...`);

    // The router runs inside a Twilio webhook (15s limit), so it uses fast models with thinking off,
    // not the user's chat model: "latest"/3.x models took 13-30s per audio clip and every search failed.
    const res = await runWithKeyAndModelFallback({
        preferredModel,
        allowSearch: false,
        requireMultimodal: true,
        requireTools: true,
        tag: "Router",
        modelOrder: [...ROUTER_MODELS, sanitizePreferredModel(preferredModel)],
        timeoutMs: ROUTER_CALL_TIMEOUT_MS,
        totalBudgetMs: ROUTER_TOTAL_BUDGET_MS,
        timeoutSkipsModel: true,
        attemptFn: async ({ genAI, modelName, keyIdx }) => {
            const modelParams = {
                model: modelName,
                tools: [ROUTER_TOOL],
                systemInstruction: ROUTER_PROMPT
            };
            if (/^gemini-2\.5-flash/.test(modelName)) {
                modelParams.generationConfig = { thinkingConfig: { thinkingBudget: 0 } };
            }
            const model = genAI.getGenerativeModel(modelParams, { apiVersion: "v1beta" });

            const result = await model.generateContent([
                { inlineData: { mimeType: mimeType || "audio/mp3", data: base64Audio } }
            ]);

            const call = result.response?.functionCalls?.()?.[0];
            if (call && call.name === "route_request" && call.args?.query) {
                console.log(`[Gemini] 🎯 Audio Intent via Key #${keyIdx + 1} (${modelName}): "${call.args.intent}", Query: "${call.args.query}"`);
                return call.args;
            }

            const rawText = extractGeminiResponseText(result);
            if (rawText) {
                console.log(`[Gemini] 📝 Model text response (no tool call): "${rawText}"`);
                try {
                    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
                    if (jsonMatch) {
                        const parsed = JSON.parse(jsonMatch[0]);
                        if (parsed.query) return parsed;
                    }
                } catch (_) {}
                return { intent: "music", query: rawText.replace(/[*_#`"]/g, "").trim() };
            }
            return null;
        }
    });

    return res.ok ? res.value : null;
}

// ==============================================================================
// Conversational Chat (Phone IVR + Web /app UI)
// ==============================================================================
export async function chatWithGemini(phone, userInputText, customHistory = null, options = {}) {
    const user = await getUser(phone);
    const isEn = user.settings?.language !== "he";
    const presetKey = user.settings?.system_prompt_preset || "default";
    const basePrompt = SYSTEM_PRESETS[presetKey] || SYSTEM_PRESETS.default;
    const searchMode = ["auto", "force", "off"].includes(options.searchMode) ? options.searchMode : "auto";
    const searchEnabled = !options.disableSearch && (searchMode === "force" || (searchMode !== "off" && user.settings?.web_search !== "off"));
    const promptParts = [basePrompt, currentDateContext("en")];
    if (searchEnabled) promptParts.push(SEARCH_GUIDANCE);
    if (searchMode === "force") {
        promptParts.push("CRITICAL: The user explicitly requested live web search for this turn. Search and verify up-to-date facts before answering.");
    }
    if (options.webMode) {
        promptParts.push("You are currently responding in the Voice OS visual mobile chat UI, so clear short paragraphs or crisp readable bullets are welcome while staying concise and accurate.");
    }
    const systemPrompt = promptParts.join("\n");
    const preferredModel = sanitizePreferredModel(user.settings?.model || "gemini-2.5-flash");

    if (CONFIG.GEMINI_KEYS.length === 0) {
        const noKeyMsg = isEn
            ? "No GEMINI_API_KEY configured on the server yet."
            : "לא הוגדר מפתח GEMINI_API_KEY בשרת.";
        return options.webMode
            ? { reply: noKeyMsg, model: preferredModel, preset: presetKey, keyUsed: null, groundingSources: [], searchUsed: "none", error: true, errorDetail: "Missing GEMINI_API_KEY" }
            : noKeyMsg;
    }

    const baseTurns = customHistory || user.chat_history || [];
    const prevTurns = options.webMode
        ? sanitizeGeminiHistory(baseTurns)
        : sanitizeGeminiHistory(baseTurns.slice(-16));

    if (!options.webMode) {
        await saveChatHistory(phone, "user", userInputText);
    }

    console.log(`[Gemini] 💬 Chatting with model "${preferredModel}" across ${CONFIG.GEMINI_KEYS.length} keys (history turns=${prevTurns.length}, searchMode=${searchMode})...`);

    const webFallbackData = { contextText: "", sources: [], prepared: false };
    const prepareWebFallback = async () => {
        if (!searchEnabled || webFallbackData.prepared) return;
        webFallbackData.prepared = true;
        const fb = await searchFreeWebFallback(userInputText, isEn ? "en" : "he").catch(() => ({ contextText: "", sources: [] }));
        webFallbackData.contextText = fb.contextText || "";
        webFallbackData.sources = fb.sources || [];
        if (webFallbackData.contextText) {
            console.log(`[Gemini] 🌐 Free Web Fallback injected ${webFallbackData.sources.length} sources for Phase 2`);
        }
    };

    const sendChatTurn = async ({ genAI, modelName, useSearch, inlineSystemPrompt = false }) => {
        const modelCfg = { model: modelName };
        if (!inlineSystemPrompt) modelCfg.systemInstruction = systemPrompt;
        if (useSearch) modelCfg.tools = [{ googleSearch: {} }];

        const model = genAI.getGenerativeModel(modelCfg, { apiVersion: "v1beta" });
        const chat = model.startChat({ history: prevTurns });
        const webContextBlock = (!useSearch && webFallbackData.contextText)
            ? `\n\n${webFallbackData.contextText}`
            : "";
        const outboundText = inlineSystemPrompt
            ? `[System Instructions: ${systemPrompt}]\n\nUser: ${userInputText}${webContextBlock}`
            : `${userInputText}${webContextBlock}`;

        const result = await chat.sendMessage(outboundText);
        const rawReply = extractGeminiResponseText(result);
        if (!rawReply) {
            throw new Error("Empty model response");
        }
        const replyText = options.webMode
            ? rawReply.trim()
            : rawReply.replace(/[*_#`]/g, "").trim();

        const grounding = result.response?.candidates?.[0]?.groundingMetadata || {};
        const searchQueries = Array.isArray(grounding.webSearchQueries) ? grounding.webSearchQueries : [];
        const chunks = grounding.groundingChunks || [];
        const seenUris = new Set();
        const groundingSources = [];
        for (const c of chunks) {
            const uri = c?.web?.uri;
            const title = c?.web?.title;
            if (uri && !seenUris.has(uri)) {
                seenUris.add(uri);
                groundingSources.push({ title: title || uri, uri });
                if (groundingSources.length >= 5) break;
            }
        }
        if (!useSearch && webFallbackData.sources.length > 0 && groundingSources.length === 0) {
            groundingSources.push(...webFallbackData.sources);
        }
        const searchUsed = useSearch
            ? "google_search"
            : (webFallbackData.contextText ? "web_fallback" : "none");
        return { replyText, groundingSources, searchQueries, searchUsed };
    };

    const res = await runWithKeyAndModelFallback({
        preferredModel,
        allowSearch: searchEnabled,
        requireMultimodal: false,
        requireTools: false,
        timeoutMs: 12000,
        totalBudgetMs: 26000,
        tag: "Chat",
        onBeforePlainFallback: searchEnabled ? prepareWebFallback : null,
        attemptFn: async ({ genAI, modelName, keyIdx, useSearch }) => {
            try {
                const payload = await sendChatTurn({
                    genAI,
                    modelName,
                    useSearch,
                    inlineSystemPrompt: isGemmaModel(modelName)
                });
                const searchNote = useSearch
                    ? (payload.searchQueries.length ? `searched: ${payload.searchQueries.slice(0, 3).join(" | ")}` : "search on, not needed")
                    : (payload.searchUsed === "web_fallback" ? "web fallback" : "no search");
                console.log(`[Gemini] ✅ Reply generated from Key #${keyIdx + 1} (${modelName}, ${searchNote}) (${payload.replyText.length} chars)`);
                return payload;
            } catch (err) {
                if (classifyGeminiError(err, useSearch).isDeveloperInstrErr) {
                    const payload = await sendChatTurn({
                        genAI,
                        modelName,
                        useSearch: false,
                        inlineSystemPrompt: true
                    });
                    console.log(`[Gemini] ✅ Reply generated from Key #${keyIdx + 1} (${modelName}, inlineSys) (${payload.replyText.length} chars)`);
                    return payload;
                }
                throw err;
            }
        }
    });

    if (res.ok) {
        const { replyText, groundingSources, searchQueries, searchUsed } = res.value;
        if (options.webMode) {
            await saveChatHistory(phone, "user", userInputText);
        }
        await saveChatHistory(phone, "model", replyText);
        if (options.webMode) {
            return {
                reply: replyText,
                model: res.modelName,
                preset: presetKey,
                keyUsed: res.keyIdx + 1,
                groundingSources,
                searched: Boolean((res.useSearch && searchQueries?.length) || searchUsed === "web_fallback"),
                searchUsed: searchUsed || "none",
                searchEnabled,
                error: false
            };
        }
        return replyText;
    }

    const phoneFriendlyReason = res.errorType === "quota"
        ? (isEn ? "API quota limit reached right now, please try again in a minute." : "הגעת למגבלת השימוש הזמנית ב-Gemini, נסה שוב בעוד כדקה.")
        : (isEn ? "Gemini is temporarily unavailable, please try again shortly." : "Gemini לא זמין כרגע זמנית, נסה שוב בעוד רגע.");

    const webFallbackMsg = isEn
        ? `I couldn't reach Gemini right now (${res.errorDetail || "all configured keys are temporarily rate-limited"}).`
        : `לא הצלחתי להתחבר ל-Gemini כרגע (${res.errorDetail || "כל המפתחות בהמתנת מכסה זמנית"}).`;

    if (options.webMode) {
        return {
            reply: webFallbackMsg,
            model: preferredModel,
            preset: presetKey,
            keyUsed: null,
            groundingSources: [],
            searchUsed: "none",
            error: true,
            errorDetail: res.errorDetail
        };
    }
    return phoneFriendlyReason;
}

// ==============================================================================
// Summaries, News Briefing & AI DJ / Transit Helpers
// ==============================================================================
export async function summarizeChatSoFar(phone) {
    const user = await getUser(phone);
    const isEn = user.settings?.language !== "he";
    const history = user.chat_history || [];
    if (history.length === 0) {
        return isEn ? "There is no conversation history to summarize yet." : "אין עדיין היסטוריית שיחה לסכם.";
    }

    const prompt = isEn
        ? `Summarize the key points of this phone conversation in 1-2 clear, spoken sentences:\n${JSON.stringify(history)}`
        : `סכם במשפט או שניים קצרים וברורים בעברית את עיקרי השיחה שהתקיימה עד כה:\n${JSON.stringify(history)}`;

    const res = await runWithKeyAndModelFallback({
        preferredModel: user.settings?.model || "gemini-2.5-flash",
        allowSearch: false,
        tag: "Summary",
        attemptFn: async ({ genAI, modelName }) => {
            const model = genAI.getGenerativeModel({ model: modelName }, { apiVersion: "v1beta" });
            const result = await model.generateContent(prompt);
            return extractGeminiResponseText(result).replace(/[*_#`]/g, "").trim() || null;
        }
    });

    return res.ok ? res.value : (isEn ? "Could not generate summary." : "לא הצלחתי לסכם כרגע.");
}

export async function summarizeNewsBriefing(headlinesText, lang = "en", preferredModel = "gemini-2.5-flash", extraContext = "") {
    const isEn = lang !== "he";
    if (!headlinesText || CONFIG.GEMINI_KEYS.length === 0) {
        return isEn ? "Could not generate the news summary right now." : "לא הצלחתי להכין סיכום חדשות כרגע.";
    }

    const prompt = isEn
        ? `You are a friendly radio news anchor on a phone call. Turn these live headlines${extraContext ? " and personal notes" : ""} into a natural, cohesive 45-to-60-second spoken briefing (about 120 to 150 words). Speak clearly, use smooth transitions, and do not output markdown, bullet points, asterisks, or URLs.\n\nHeadlines:\n${headlinesText}${extraContext ? `\n\nPersonal Context:\n${extraContext}` : ""}`
        : `אתה מגיש חדשות ידידותי בשיחת טלפון. הפוך את הכותרות הבאות${extraContext ? " ואת התזכורות האישיות" : ""} למבזק סיכום טבעי, זורם וקצבי של כ-45 עד 60 שניות בעברית (כ-110 עד 140 מילים). אל תכלול סימני כוכבית, רשימות או קישורים.\n\nכותרות:\n${headlinesText}${extraContext ? `\n\nתזכורות ופרטים אישיים:\n${extraContext}` : ""}`;

    const res = await runWithKeyAndModelFallback({
        preferredModel,
        allowSearch: false,
        tag: "Briefing",
        attemptFn: async ({ genAI, modelName }) => {
            const model = genAI.getGenerativeModel({ model: modelName }, { apiVersion: "v1beta" });
            const result = await model.generateContent(prompt);
            const text = extractGeminiResponseText(result).replace(/[*_#`•\-]+/g, " ").replace(/\s+/g, " ").trim();
            return (text && text.length > 20) ? text : null;
        }
    });

    return res.ok ? res.value : (isEn ? "Could not generate the news summary right now." : "לא הצלחתי להכין סיכום חדשות כרגע.");
}

async function runGeminiSingleTurn(prompt, preferredModel = "gemini-2.5-flash", useSearch = false, searchFallbackQuery = "") {
    if (useSearch) prompt = `${currentDateContext("en")}\n${prompt}`;
    let fallbackSnippet = "";
    const prepareFallback = async () => {
        if (!useSearch || !searchFallbackQuery) return;
        const fb = await searchFreeWebFallback(searchFallbackQuery, "en").catch(() => ({ contextText: "" }));
        fallbackSnippet = fb.contextText || "";
    };
    const res = await runWithKeyAndModelFallback({
        preferredModel,
        allowSearch: useSearch,
        tag: useSearch ? "SingleSearch" : "SingleTurn",
        onBeforePlainFallback: useSearch ? prepareFallback : null,
        attemptFn: async ({ genAI, modelName, useSearch: passSearch }) => {
            const cfg = { model: modelName };
            if (passSearch) cfg.tools = [{ googleSearch: {} }];
            const model = genAI.getGenerativeModel(cfg, { apiVersion: "v1beta" });
            const effectivePrompt = (!passSearch && fallbackSnippet)
                ? `${fallbackSnippet}\n\n${prompt}`
                : prompt;
            const result = await model.generateContent(effectivePrompt);
            return extractGeminiResponseText(result) || null;
        }
    });
    return res.ok ? res.value : null;
}

function parseSongList(raw, count) {
    if (!raw) return [];
    try {
        const jsonMatch = raw.match(/\[[\s\S]*\]/);
        if (jsonMatch) {
            const arr = JSON.parse(jsonMatch[0]);
            if (Array.isArray(arr)) {
                return arr
                    .map(s => String(s || "").replace(/[*_`#"]/g, "").trim())
                    .filter(s => s.length > 2)
                    .slice(0, count);
            }
        }
    } catch (_) {}

    return raw
        .split(/\r?\n/)
        .map(l => l.replace(/^\s*\d+[\.\)]\s*/, "").replace(/[*_`#"-]+\s*/, "").trim())
        .filter(l => l.length > 2)
        .slice(0, count);
}

/**
 * AI DJ: Returns an array of 5 similar playable tracks ("Artist - Title") for a given song
 */
export async function getSimilarSongs(currentSong, count = 5, preferredModel = "gemini-2.5-flash") {
    if (!currentSong) return [];
    const prompt = `Give me ${count} real, popular songs with a very similar genre, mood, and tempo to "${currentSong}".
Output strictly a JSON array of strings in "Artist - Song Title" format (example: ["Artist - Song 1", "Artist - Song 2"]). No markdown, no explanations.`;

    const raw = await runGeminiSingleTurn(prompt, preferredModel, false);
    return parseSongList(raw, count);
}

/**
 * AI DJ by mood: Returns `count` well-known, high-quality songs ("Artist - Title") that fit a mood.
 * Uses the cheapest model tier and no search grounding, so one call costs a fraction of a cent.
 */
export async function getMoodSongs(moodDescription, count = 12, exclude = [], preferredModel = "gemini-2.5-flash-lite") {
    if (!moodDescription) return [];
    const avoid = exclude.length > 0
        ? `\nDo NOT include any of these (already played): ${JSON.stringify(exclude.slice(-40))}.`
        : "";
    const prompt = `You are a top radio DJ. Pick ${count} songs for this mood: "${moodDescription}".
Rules: only real, well-known, high-quality songs by established artists (chart hits, multi-platinum, or widely acclaimed classics, roughly 100M+ streams). Official studio versions only: no remixes, covers, live, sped-up, slowed, or karaoke versions. Mix eras and artists, at most 2 songs per artist, and order them so the energy flows well.${avoid}
Output strictly a JSON array of strings in "Artist - Song Title" format. No markdown, no explanations.`;

    const raw = await runGeminiSingleTurn(prompt, preferredModel, false);
    return parseSongList(raw, count);
}

/**
 * Transit & Directions Guide: Returns step-by-step spoken directions using Gemini Search Grounding
 */
export async function getTransitDirectionsSteps(query, lang = "en", preferredModel = "gemini-2.5-flash") {
    const isEn = lang !== "he";
    const prompt = isEn
        ? `Answer this transit or directions request using live search: "${query}".
Return strictly a JSON array of 3 to 6 short, clear spoken steps (1-2 sentences each, plain text with times/lines/platforms if transit, zero markdown, zero URLs).`
        : `ענה בעברית על בקשת התחבורה או הניווט הזו באמצעות חיפוש עדכני: "${query}".
החזר אך ורק מערך JSON של 3 עד 6 צעדים קצרים וברורים לדיבור טלפוני (משפט אחד או שניים לצעד, כולל זמנים/קווים/רציפים אם רלוונטי, ללא כוכביות או קישורים).`;

    const raw = await runGeminiSingleTurn(prompt, preferredModel, true, query);
    if (!raw) {
        return [isEn ? "Could not find transit directions right now." : "לא הצלחתי למצוא מסלול כרגע."];
    }
    try {
        const m = raw.match(/\[[\s\S]*\]/);
        if (m) {
            const parsed = JSON.parse(m[0]);
            if (Array.isArray(parsed) && parsed.length > 0) {
                return parsed.map(s => String(s || "").replace(/[*_`#]/g, "").trim()).filter(Boolean);
            }
        }
    } catch (_) {}

    const splitSteps = raw.replace(/[*_`#]/g, "").split(/(?<=[.!?])\s+/).filter(Boolean);
    const grouped = [];
    for (let i = 0; i < splitSteps.length; i += 2) {
        grouped.push(splitSteps.slice(i, i + 2).join(" "));
    }
    return grouped.length > 0 ? grouped : [raw.replace(/[*_`#]/g, "").trim()];
}
