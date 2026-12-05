import { GoogleGenerativeAI } from "@google/generative-ai";
import { CONFIG } from "../config.js";
import { saveChatHistory, getUser } from "../db.js";

// Short-lived per-(keyIndex:model) 429 cooldown so multi-key rotation skips quota-exhausted keys quickly
const keyModelCooldowns = new Map();
const COOLDOWN_429_MS = 60 * 1000;

function isKeyInCooldown(keyIdx, modelName) {
    const until = keyModelCooldowns.get(`${keyIdx}:${modelName}`);
    if (!until) return false;
    if (Date.now() >= until) {
        keyModelCooldowns.delete(`${keyIdx}:${modelName}`);
        return false;
    }
    return true;
}

function markKeyCooldown(keyIdx, modelName) {
    keyModelCooldowns.set(`${keyIdx}:${modelName}`, Date.now() + COOLDOWN_429_MS);
}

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
CRITICAL: Extract query in the EXACT language spoken for music/chat/notes/transit (do not translate).`;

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

// Supported Gemini Models for User Selection (Strictly Gemini 2.x - Gemini 1.5 fully purged)
export const AVAILABLE_MODELS = [
    { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", nameHe: "ג'מיני 2.5 פלאש" },
    { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", nameHe: "ג'מיני 2.5 פרו" },
    { id: "gemini-2.0-flash", name: "Gemini 2.0 Flash", nameHe: "ג'מיני 2.0 פלאש" }
];

/**
 * Robust Twilio recording downloader with auto-retry and multi-format support
 */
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

                // Fallback to unauthenticated if basic auth returns 401/403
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

/**
 * Direct speech-to-text transcription via Gemini 2.5 Flash / 2.0 Flash
 * Transcribes any speech (questions, greetings, requests) in Hebrew or English without tool calling constraints
 */
export async function transcribeAudio(base64Audio, mimeType = "audio/mp3", preferredModel = "gemini-2.5-flash") {
    if (!base64Audio || CONFIG.GEMINI_KEYS.length === 0) return null;

    const cleanPreferred = (preferredModel && !preferredModel.includes("1.5")) ? preferredModel : "gemini-2.5-flash";
    const modelsToTry = [cleanPreferred, "gemini-2.5-flash", "gemini-2.0-flash"];

    const prompt = `You are an expert speech recognition system for phone calls.
Listen to this audio recording and transcribe the user's speech word for word.
Output ONLY the transcription in the exact language spoken.
If the speaker speaks Hebrew, output Hebrew text.
If the speaker speaks English, output English text.
Do NOT translate. Do NOT answer the question. Do NOT add commentary, notes, or quotes.
If the audio contains only silence, background noise, or no recognizable speech, reply with empty text.`;

    for (const modelName of modelsToTry) {
        for (let keyIdx = 0; keyIdx < CONFIG.GEMINI_KEYS.length; keyIdx++) {
            const key = CONFIG.GEMINI_KEYS[keyIdx];
            const genAI = new GoogleGenerativeAI(key);

            try {
                const model = genAI.getGenerativeModel({ model: modelName }, { apiVersion: "v1beta" });
                const result = await model.generateContent([
                    { inlineData: { mimeType, data: base64Audio } },
                    prompt
                ]);

                const text = result.response.text()?.trim().replace(/["'`*]/g, "");
                if (text && text.length > 0) {
                    console.log(`[Gemini] 🎙️ Speech Transcribed via ${modelName} (Key #${keyIdx + 1}): "${text}"`);
                    return text;
                }
            } catch (e) {
                if (e.message.includes("429")) {
                    console.warn(`[Gemini] ⚠️ 429 on transcription (Key #${keyIdx + 1}, ${modelName}), rotating...`);
                    continue;
                }
                console.warn(`[Gemini] ⚠️ Transcription error (${modelName}):`, e.message.slice(0, 80));
            }
        }
    }
    return null;
}

/**
 * Direct Audio -> Intent + Query using Gemini Multimodal Function Calling
 * Rotates across all 3 configured Gemini API keys with multi-model fallback on 429
 */
export async function analyzeAudioIntent(base64Audio, preferredModel = "gemini-2.5-flash", mimeType = "audio/mp3") {
    if (CONFIG.GEMINI_KEYS.length === 0) {
        console.warn("[Gemini] ⚠️ No GEMINI_API_KEY configured!");
        return null;
    }

    const cleanPreferred = (preferredModel && !preferredModel.includes("1.5")) ? preferredModel : "gemini-2.5-flash";
    const modelsToTry = [
        cleanPreferred,
        "gemini-2.5-flash",
        "gemini-2.0-flash",
        "gemini-2.5-pro"
    ].filter((m, idx, arr) => m && !m.includes("1.5") && arr.indexOf(m) === idx);

    console.log(`[Gemini] 🧠 Routing audio intent (Preferred: ${cleanPreferred}, ${CONFIG.GEMINI_KEYS.length} keys available)...`);

    for (const modelName of modelsToTry) {
        for (let keyIdx = 0; keyIdx < CONFIG.GEMINI_KEYS.length; keyIdx++) {
            const key = CONFIG.GEMINI_KEYS[keyIdx];
            const genAI = new GoogleGenerativeAI(key);

            try {
                const model = genAI.getGenerativeModel({
                    model: modelName,
                    tools: [ROUTER_TOOL],
                    systemInstruction: ROUTER_PROMPT
                }, { apiVersion: "v1beta" });

                const result = await model.generateContent([
                    { inlineData: { mimeType: mimeType || "audio/mp3", data: base64Audio } }
                ]);

                const call = result.response.functionCalls()?.[0];
                if (call && call.name === "route_request" && call.args?.query) {
                    console.log(`[Gemini] 🎯 Audio Intent via Key #${keyIdx + 1} (${modelName}): "${call.args.intent}", Query: "${call.args.query}"`);
                    return call.args;
                }

                // Text fallback if tool call was not directly invoked
                const rawText = result.response.text?.()?.trim();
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
            } catch (e) {
                if (e.message.includes("429")) {
                    console.warn(`[Gemini] ⚠️ 429 Quota on Key #${keyIdx + 1} (${modelName}). Rotating to next key...`);
                    continue;
                }
                console.error(`[Gemini] ❌ Router error (Key #${keyIdx + 1}, ${modelName}):`, e.message.slice(0, 80));
            }
        }
    }
    return null;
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
        if (cleaned.length === 0 && role !== "user") continue; // Gemini requires starting with 'user'
        if (cleaned.length > 0 && cleaned[cleaned.length - 1].role === role) {
            // Merge consecutive same-role entries so roles strictly alternate
            cleaned[cleaned.length - 1].parts[0].text += `\n${text}`;
        } else {
            cleaned.push({ role, parts: [{ text }] });
        }
    }
    if (cleaned.length > 0 && cleaned[cleaned.length - 1].role !== "model") {
        cleaned.pop(); // Previous history before new user message must end with 'model'
    }
    return cleaned;
}

function extractGeminiResponseText(result) {
    try {
        const t = result?.response?.text?.();
        if (t && t.trim()) return t.trim();
    } catch (_) {}
    const parts = result?.response?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
        const joined = parts.map(p => p?.text || "").filter(Boolean).join("\n").trim();
        if (joined) return joined;
    }
    return "";
}

/**
 * Conversational Chat with Gemini (with Google Search Grounding & Persistent History)
 * Rotates across all 3 configured Gemini API keys with multi-model fallback on 429
 */
export async function chatWithGemini(phone, userInputText, customHistory = null, options = {}) {
    const user = await getUser(phone);
    const isEn = user.settings?.language !== "he";
    const presetKey = user.settings?.system_prompt_preset || "default";
    const basePrompt = SYSTEM_PRESETS[presetKey] || SYSTEM_PRESETS.default;
    const systemPrompt = options.webMode
        ? `${basePrompt}\nYou are currently responding in the Voice OS visual mobile chat UI, so clear short paragraphs or crisp readable bullets are welcome while staying concise and accurate.`
        : basePrompt;
    const rawPreferred = user.settings?.model || "gemini-2.5-flash";
    const preferredModel = rawPreferred.includes("1.5") ? "gemini-2.5-flash" : rawPreferred;

    if (CONFIG.GEMINI_KEYS.length === 0) {
        const noKeyMsg = isEn
            ? "No GEMINI_API_KEY configured on the server yet."
            : "לא הוגדר מפתח GEMINI_API_KEY בשרת.";
        return options.webMode
            ? { reply: noKeyMsg, model: preferredModel, preset: presetKey, keyUsed: null, groundingSources: [], error: true, errorDetail: "Missing GEMINI_API_KEY" }
            : noKeyMsg;
    }

    const baseTurns = customHistory || user.chat_history || [];
    const prevTurns = options.webMode
        ? sanitizeGeminiHistory(baseTurns)
        : sanitizeGeminiHistory(baseTurns.slice(-16));

    if (!options.webMode) {
        await saveChatHistory(phone, "user", userInputText);
    }

    const modelsToTry = [
        preferredModel,
        "gemini-2.5-flash",
        "gemini-2.0-flash",
        "gemini-2.5-pro"
    ].filter((m, idx, arr) => m && !m.includes("1.5") && arr.indexOf(m) === idx);

    console.log(`[Gemini] 💬 Chatting with model "${preferredModel}" across ${CONFIG.GEMINI_KEYS.length} keys (history turns=${prevTurns.length})...`);

    let lastErrMsg = "";
    for (const modelName of modelsToTry) {
        for (let keyIdx = 0; keyIdx < CONFIG.GEMINI_KEYS.length; keyIdx++) {
            if (isKeyInCooldown(keyIdx, modelName)) continue;
            const key = CONFIG.GEMINI_KEYS[keyIdx];
            const genAI = new GoogleGenerativeAI(key);

            for (const useSearch of [true, false]) {
                try {
                    const modelCfg = {
                        model: modelName,
                        systemInstruction: systemPrompt
                    };
                    if (useSearch) modelCfg.tools = [{ googleSearch: {} }];

                    const model = genAI.getGenerativeModel(modelCfg, { apiVersion: "v1beta" });
                    const chat = model.startChat({ history: prevTurns });

                    const result = await Promise.race([
                        chat.sendMessage(userInputText),
                        new Promise((_, reject) => setTimeout(() => reject(new Error("Gemini request timeout (15s)")), 15000))
                    ]);
                    const rawReply = extractGeminiResponseText(result);
                    if (!rawReply) {
                        throw new Error("Empty model response");
                    }
                    const replyText = options.webMode
                        ? rawReply.trim()
                        : rawReply.replace(/[*_#`]/g, "").trim();

                    const chunks = result.response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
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

                    console.log(`[Gemini] ✅ Reply generated from Key #${keyIdx + 1} (${modelName}, search=${useSearch}) (${replyText.length} chars)`);
                    if (options.webMode) {
                        await saveChatHistory(phone, "user", userInputText);
                    }
                    await saveChatHistory(phone, "model", replyText);
                    if (options.webMode) {
                        return {
                            reply: replyText,
                            model: modelName,
                            preset: presetKey,
                            keyUsed: keyIdx + 1,
                            groundingSources,
                            error: false
                        };
                    }
                    return replyText;
                } catch (e) {
                    const msg = String(e?.message || e);
                    lastErrMsg = msg.slice(0, 160);
                    if (msg.includes("429")) {
                        markKeyCooldown(keyIdx, modelName);
                        console.warn(`[Gemini] ⚠️ 429 Quota on Key #${keyIdx + 1} (${modelName}). Cooldown 60s, rotating...`);
                        break; // Skip non-search retry for same 429 key/model; move to next key
                    }
                    if (useSearch && (msg.includes("400") || msg.toLowerCase().includes("search") || msg.toLowerCase().includes("tool"))) {
                        console.warn(`[Gemini] ⚠️ Grounding tool error on ${modelName}, retrying without search...`);
                        continue;
                    }
                    console.error(`[Gemini] ❌ Chat error (Key #${keyIdx + 1}, ${modelName}):`, msg.slice(0, 120));
                    break;
                }
            }
        }
    }

    const fallbackMsg = isEn
        ? `I couldn't reach Gemini right now (${lastErrMsg || "all configured keys are in 60s 429 cooldown"}).`
        : `לא הצלחתי להתחבר ל-Gemini כרגע (${lastErrMsg || "כל המפתחות בהמתנת מכסה של 60 שניות"}).`;

    if (options.webMode) {
        return {
            reply: fallbackMsg,
            model: preferredModel,
            preset: presetKey,
            keyUsed: null,
            groundingSources: [],
            error: true,
            errorDetail: lastErrMsg
        };
    }
    return fallbackMsg;
}

/**
 * Generate a quick 15-second summary of the chat so far
 */
export async function summarizeChatSoFar(phone) {
    const user = await getUser(phone);
    const isEn = user.settings?.language !== "he";
    const history = user.chat_history || [];
    if (history.length === 0) {
        return isEn ? "There is no conversation history to summarize yet." : "אין עדיין היסטוריית שיחה לסכם.";
    }

    const rawPreferred = user.settings?.model || "gemini-2.5-flash";
    const preferredModel = rawPreferred.includes("1.5") ? "gemini-2.5-flash" : rawPreferred;
    const modelsToTry = [preferredModel, "gemini-2.5-flash", "gemini-2.0-flash"].filter((m, idx, arr) => !m.includes("1.5") && arr.indexOf(m) === idx);

    for (const modelName of modelsToTry) {
        for (const key of CONFIG.GEMINI_KEYS) {
            const genAI = new GoogleGenerativeAI(key);
            try {
                const model = genAI.getGenerativeModel({ model: modelName }, { apiVersion: "v1beta" });
                const prompt = isEn
                    ? `Summarize the key points of this phone conversation in 1-2 clear, spoken sentences:\n${JSON.stringify(history)}`
                    : `סכם במשפט או שניים קצרים וברורים בעברית את עיקרי השיחה שהתקיימה עד כה:\n${JSON.stringify(history)}`;

                const result = await model.generateContent(prompt);
                return result.response.text().replace(/[*_#`]/g, "").trim();
            } catch (e) {
                continue;
            }
        }
    }
    return isEn ? "Could not generate summary." : "לא הצלחתי לסכם כרגע.";
}

/**
 * Generates a spoken 45-60s AI summary across multiple news sections (and optional briefing items)
 */
export async function summarizeNewsBriefing(headlinesText, lang = "en", preferredModel = "gemini-2.5-flash", extraContext = "") {
    const isEn = lang !== "he";
    if (!headlinesText || CONFIG.GEMINI_KEYS.length === 0) {
        return isEn ? "Could not generate the news summary right now." : "לא הצלחתי להכין סיכום חדשות כרגע.";
    }

    const cleanPreferred = (preferredModel && !preferredModel.includes("1.5")) ? preferredModel : "gemini-2.5-flash";
    const modelsToTry = [cleanPreferred, "gemini-2.5-flash", "gemini-2.0-flash"].filter((m, idx, arr) => !m.includes("1.5") && arr.indexOf(m) === idx);

    const prompt = isEn
        ? `You are a friendly radio news anchor on a phone call. Turn these live headlines${extraContext ? " and personal notes" : ""} into a natural, cohesive 45-to-60-second spoken briefing (about 120 to 150 words). Speak clearly, use smooth transitions, and do not output markdown, bullet points, asterisks, or URLs.\n\nHeadlines:\n${headlinesText}${extraContext ? `\n\nPersonal Context:\n${extraContext}` : ""}`
        : `אתה מגיש חדשות ידידותי בשיחת טלפון. הפוך את הכותרות הבאות${extraContext ? " ואת התזכורות האישיות" : ""} למבזק סיכום טבעי, זורם וקצבי של כ-45 עד 60 שניות בעברית (כ-110 עד 140 מילים). אל תכלול סימני כוכבית, רשימות או קישורים.\n\nכותרות:\n${headlinesText}${extraContext ? `\n\nתזכורות ופרטים אישיים:\n${extraContext}` : ""}`;

    for (const modelName of modelsToTry) {
        for (const key of CONFIG.GEMINI_KEYS) {
            const genAI = new GoogleGenerativeAI(key);
            try {
                const model = genAI.getGenerativeModel({ model: modelName }, { apiVersion: "v1beta" });
                const result = await model.generateContent(prompt);
                const text = result.response.text()?.replace(/[*_#`•\-]+/g, " ").replace(/\s+/g, " ").trim();
                if (text && text.length > 20) {
                    return text;
                }
            } catch (e) {
                continue;
            }
        }
    }
    return isEn ? "Could not generate the news summary right now." : "לא הצלחתי להכין סיכום חדשות כרגע.";
}

async function runGeminiSingleTurn(prompt, preferredModel = "gemini-2.5-flash", useSearch = false) {
    if (CONFIG.GEMINI_KEYS.length === 0) return null;
    const cleanPreferred = (preferredModel && !preferredModel.includes("1.5")) ? preferredModel : "gemini-2.5-flash";
    const modelsToTry = [cleanPreferred, "gemini-2.5-flash", "gemini-2.0-flash"].filter((m, idx, arr) => !m.includes("1.5") && arr.indexOf(m) === idx);

    for (const modelName of modelsToTry) {
        for (const key of CONFIG.GEMINI_KEYS) {
            const genAI = new GoogleGenerativeAI(key);
            try {
                const cfg = { model: modelName };
                if (useSearch) cfg.tools = [{ googleSearch: {} }];
                const model = genAI.getGenerativeModel(cfg, { apiVersion: "v1beta" });
                const result = await model.generateContent(prompt);
                const text = result.response.text()?.trim();
                if (text) return text;
            } catch (e) {
                continue;
            }
        }
    }
    return null;
}

/**
 * AI DJ: Returns an array of 5 similar playable tracks ("Artist - Title") for a given song
 */
export async function getSimilarSongs(currentSong, count = 5, preferredModel = "gemini-2.5-flash") {
    if (!currentSong) return [];
    const prompt = `Give me ${count} real, popular songs with a very similar genre, mood, and tempo to "${currentSong}".
Output strictly a JSON array of strings in "Artist - Song Title" format (example: ["Artist - Song 1", "Artist - Song 2"]). No markdown, no explanations.`;

    const raw = await runGeminiSingleTurn(prompt, preferredModel, false);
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
 * Transit & Directions Guide: Returns step-by-step spoken directions using Gemini Search Grounding
 */
export async function getTransitDirectionsSteps(query, lang = "en", preferredModel = "gemini-2.5-flash") {
    const isEn = lang !== "he";
    const prompt = isEn
        ? `Answer this transit or directions request using live search: "${query}".
Return strictly a JSON array of 3 to 6 short, clear spoken steps (1-2 sentences each, plain text with times/lines/platforms if transit, zero markdown, zero URLs).`
        : `ענה בעברית על בקשת התחבורה או הניווט הזו באמצעות חיפוש עדכני: "${query}".
החזר אך ורק מערך JSON של 3 עד 6 צעדים קצרים וברורים לדיבור טלפוני (משפט אחד או שניים לצעד, כולל זמנים/קווים/רציפים אם רלוונטי, ללא כוכביות או קישורים).`;

    const raw = await runGeminiSingleTurn(prompt, preferredModel, true);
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
