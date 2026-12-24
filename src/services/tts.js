import { spawn } from "child_process";
import path from "path";
import fs from "fs";
import crypto from "crypto";
const uuidv4 = () => crypto.randomUUID();
import { CONFIG, isHebrewText } from "../config.js";
import { synthesizeEdgeTTS } from "./edgeNodeTTS.js";
import { recordFailure } from "./logger.js";

export const VOICES = {
    HEBREW: {
        Hila: "he-IL-HilaNeural",
        Avri: "he-IL-AvriNeural"
    },
    ENGLISH: {
        Jenny: "en-US-JennyNeural",
        Christopher: "en-US-ChristopherNeural",
        Guy: "en-US-GuyNeural"
    }
};

export function getUserTtsOptions(user) {
    const isEn = user?.settings?.language !== "he";
    const english_voice = user?.settings?.english_voice || VOICES.ENGLISH.Jenny;
    const hebrew_voice = user?.settings?.hebrew_voice || VOICES.HEBREW.Hila;
    return {
        voice: isEn ? english_voice : hebrew_voice,
        english_voice,
        hebrew_voice,
        rate: user?.settings?.tts_speed || "+0%"
    };
}

/**
 * Secondary CLI fallback if edge-tts CLI happens to be present in environment
 */
function runEdgeTtsCli(text, voice, rate, outPath) {
    return new Promise((resolve) => {
        try {
            const args = [`--text=${text}`, "--voice", voice, "--rate", rate, "--write-media", outPath];
            const child = spawn("edge-tts", args);
            let settled = false;
            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    try { child.kill("SIGKILL"); } catch (_) {}
                    resolve(false);
                }
            }, 8000);

            child.on("close", (code) => {
                clearTimeout(timer);
                if (!settled) {
                    settled = true;
                    resolve(code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 200);
                }
            });

            child.on("error", () => {
                clearTimeout(timer);
                if (!settled) {
                    settled = true;
                    resolve(false);
                }
            });
        } catch (_) {
            resolve(false);
        }
    });
}

/**
 * Generate speech file using Pure Node.js Edge TTS with persistent static prompt caching
 * NO Python, NO Docker, NO Twilio Programmable Voice required!
 */
export async function generateTTS(text, options = {}) {
    const cleanText = (text || "")
        .replace(/["'\n\r*`#_]/g, " ")
        .replace(/[\u0000-\u001F\u007F]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!cleanText) return null;

    const isHeb = isHebrewText(cleanText);
    const heVoice = options.hebrew_voice || VOICES.HEBREW.Hila;
    const enVoice = options.english_voice || VOICES.ENGLISH.Jenny;

    let voice = options.voice;
    if (isHeb && voice && voice.startsWith("en-")) {
        // English neural voices cannot pronounce Hebrew characters and drop them silently.
        voice = heVoice;
    } else if (!voice) {
        voice = isHeb ? heVoice : enVoice;
    }
    const rate = options.rate || "+0%";
    const isDynamic = options.isDynamic || false;

    // Helper to synthesize using pure Node.js WebSocket engine first, CLI second
    const renderToFile = async (outPath) => {
        try {
            const buf = await synthesizeEdgeTTS(cleanText, voice, rate);
            if (buf && buf.length > 200) {
                fs.writeFileSync(outPath, buf);
                return true;
            }
        } catch (err) {
            console.warn(`[TTS] ⚠️ Pure Node Edge TTS attempt failed (${voice}):`, err.message);
        }

        // Secondary fallback to CLI if available
        const cliOk = await runEdgeTtsCli(cleanText, voice, rate, outPath);
        return cliOk;
    };

    // 1. Static Prompt Cache: Re-use pre-generated audio for identical text (0 ms response!)
    if (!isDynamic) {
        const hash = crypto.createHash("md5").update(`${cleanText}_${voice}_${rate}`).digest("hex").slice(0, 16);
        const cachedFilename = `prompt_${hash}.mp3`;
        const cachedPath = path.resolve(CONFIG.DOWNLOAD_DIR, cachedFilename);

        if (fs.existsSync(cachedPath) && fs.statSync(cachedPath).size > 1000) {
            return cachedFilename;
        }

        console.log(`[TTS] 🎙️ Pure Node rendering static prompt (${voice}): "${cleanText.slice(0, 50)}..."`);
        const ok = await renderToFile(cachedPath);
        if (ok) {
            console.log(`[TTS] ✅ Prompt cached permanently: ${cachedFilename}`);
            return cachedFilename;
        }
        console.warn(`[TTS] ⚠️ Failed caching prompt for voice ${voice}`);
        recordFailure("TTS_SYNTH", `Failed static prompt synthesis (${voice})`, { detail: cleanText.slice(0, 80) });
        return null;
    }

    // 2. Dynamic Conversational Audio (unique Gemini answers)
    const id = uuidv4();
    const filename = `tts_${id}.mp3`;
    const outputPath = path.resolve(CONFIG.DOWNLOAD_DIR, filename);

    console.log(`[TTS] 🎙️ Pure Node generating dynamic speech (${voice}): "${cleanText.slice(0, 50)}..."`);
    const ok = await renderToFile(outputPath);
    if (ok) {
        // Auto-cleanup dynamic files after 6 minutes
        setTimeout(() => {
            try {
                if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
            } catch (e) {}
        }, 360000);
        return filename;
    }
    console.warn(`[TTS] ⚠️ Dynamic speech generation failed for voice ${voice}`);
    recordFailure("TTS_SYNTH", `Failed dynamic TTS synthesis (${voice})`, { detail: cleanText.slice(0, 80) });
    return null;
}

/**
 * Helper: Coalesces adjacent mixed-language segments sharing the same voice
 * so English & Hebrew parts are each spoken in the caller's configured voice.
 */
async function renderSegmentedAudio(segments, userOptions = {}) {
    const heVoice = userOptions.hebrew_voice || VOICES.HEBREW.Hila;
    const enVoice = userOptions.english_voice || VOICES.ENGLISH.Jenny;

    const prepared = [];
    for (const seg of segments) {
        const rawText = (typeof seg === "string" ? seg : seg?.text || "").trim();
        if (!rawText) continue;
        const explicitVoice = typeof seg === "object" ? seg.voice : null;
        const segVoice = explicitVoice || (isHebrewText(rawText) ? heVoice : enVoice);

        const prev = prepared[prepared.length - 1];
        if (prev && prev.voice === segVoice) {
            prev.text = `${prev.text}. ${rawText}`;
        } else {
            prepared.push({ text: rawText, voice: segVoice });
        }
    }

    const files = await Promise.all(
        prepared.map(seg => generateTTS(seg.text, {
            ...userOptions,
            voice: seg.voice,
            isDynamic: userOptions.isDynamic ?? false
        }))
    );

    return prepared.map((seg, idx) => ({
        text: seg.text,
        voice: seg.voice,
        file: files[idx]
    }));
}

function sayFallback(node, text) {
    const isHeb = isHebrewText(text);
    recordFailure("TTS_POLLY_FALLBACK", `Used emergency <Say> fallback`, { detail: (text || "").slice(0, 80) });
    node.say({ voice: isHeb ? "Polly.Carmit" : "Polly.Joanna", language: isHeb ? "he-IL" : "en-US" }, text);
}

function appendAudioItems(targetNode, renderedItems) {
    for (const item of renderedItems) {
        if (item.file) {
            targetNode.play(`${CONFIG.BASE_URL}/audio/${item.file}`);
        } else if (item.text) {
            sayFallback(targetNode, item.text);
        }
    }
}

/**
 * Twilio Helper: Plays mixed-language audio segments cleanly with DTMF gathering
 */
export async function gatherSegmentsOrSay(r, segments, actionUrl, numDigits = 1, timeout = 8, userOptions = {}) {
    const rendered = await renderSegmentedAudio(segments, userOptions);
    const g = r.gather({
        input: "dtmf",
        numDigits,
        finishOnKey: "",
        action: actionUrl,
        method: "POST",
        timeout
    });
    appendAudioItems(g, rendered);
    return g;
}

/**
 * Twilio Helper: Interruptible mixed-language audio segments
 */
export async function playSegmentsInterruptible(r, segments, actionUrl, userOptions = {}) {
    const rendered = await renderSegmentedAudio(segments, userOptions);
    const g = r.gather({
        input: "dtmf",
        numDigits: 1,
        finishOnKey: "",
        action: actionUrl,
        method: "POST",
        timeout: 0
    });
    appendAudioItems(g, rendered);
    return g;
}

/**
 * Twilio Helper: Plays audio/TTS with DTMF gathering to avoid nested Gather crashes
 */
export async function gatherPlayOrSay(r, text, actionUrl, numDigits = 1, timeout = 5, userOptions = {}) {
    let ttsFile = await generateTTS(text, { ...userOptions, isDynamic: false });
    if (!ttsFile) {
        ttsFile = await generateTTS(text, { ...userOptions, isDynamic: false });
    }

    const g = r.gather({
        input: "dtmf",
        numDigits,
        finishOnKey: "",
        action: actionUrl,
        method: "POST",
        timeout
    });

    if (ttsFile) {
        g.play(`${CONFIG.BASE_URL}/audio/${ttsFile}`);
    } else if (text) {
        sayFallback(g, text);
    }
    return g;
}

/**
 * Twilio Helper: Plays audio/TTS immediately interruptible by DTMF digits
 */
export async function playInterruptible(r, text, actionUrl, userOptions = {}) {
    let ttsFile = await generateTTS(text, { ...userOptions, isDynamic: false });
    if (!ttsFile) {
        ttsFile = await generateTTS(text, { ...userOptions, isDynamic: false });
    }

    const g = r.gather({
        input: "dtmf",
        numDigits: 1,
        finishOnKey: "",
        action: actionUrl,
        method: "POST",
        timeout: 0
    });

    if (ttsFile) {
        g.play(`${CONFIG.BASE_URL}/audio/${ttsFile}`);
    } else if (text) {
        sayFallback(g, text);
    }
    return g;
}

/**
 * Twilio Helper: Plays full audio confirmation then cleanly proceeds
 */
export async function playMessage(r, text, userOptions = {}) {
    let ttsFile = await generateTTS(text, { ...userOptions, isDynamic: false });
    if (!ttsFile) {
        ttsFile = await generateTTS(text, { ...userOptions, isDynamic: false });
    }

    if (ttsFile) {
        r.play(`${CONFIG.BASE_URL}/audio/${ttsFile}`);
    } else if (text) {
        sayFallback(r, text);
    }
}

/**
 * Pre-cache standard IVR prompts on startup so callers get instant 0ms responses
 */
export async function warmupStaticPrompts() {
    console.log("[TTS] ⚡ Warming up static prompt audio cache with pure Node Edge TTS...");
    const englishPrompts = [
        "Welcome to Voice OS. Press 1 for AI Assistant, 2 for Music, 3 for Podcasts, 4 for News, 6 for AI DJ by mood, 7 for Featured Albums, 0 for Settings, or Pound anytime for voice commands.",
        "Welcome to Voice OS. Press 1 for AI Assistant, 2 for Music, 3 for Podcasts, 4 for News, 6 for AI DJ by mood, 0 for Settings, or Pound anytime for voice commands.",
        "Speak your command after the beep, then press pound.",
        "AI DJ. What's your mood? Press 1 for happy, 2 for chill, 3 for energetic workout, 4 for romantic, 5 for sad and emotional, 6 for focus, 7 for party and dance, 8 for Israeli hits, 9 to surprise me, or Star for main menu. While playing, press 9 to skip a song.",
        "Featured Albums. Press 1 for Dua Lipa, 2 for Taylor Swift, 3 for Valhalla Calling, 4 for Alan Walker, 5 for Spotify Top Hits, 6 for Imagine Dragons, 7 for Ariana Grande, 8 for EDM and Pop Anthems, Star for main menu.",
        "Music Menu. Press 1 to search for a song, 2 for history, 3 for saved songs, 4 for playlists, 5 for search settings, Star for main menu.",
        "AI Assistant. Press 1 for a new chat, 2 to continue recent chat, 3 for saved chats, 4 for settings, 5 for live real-time call, Star for main menu.",
        "Settings. 1 English voice, 2 AI model, 3 persona style, 4 speech speed, 5 language, 6 Hebrew voice, 7 podcast speed, 8 Google search on or off, 9 for more system options including Menu 7 and music engine, 0 to hear your current settings, Star to return.",
        "More options. 1 to toggle the what's new call opener, 2 to hide or show Menu 7 Featured Albums, 3 to switch music search between SoundCloud and YouTube, Star to go back.",
        "Podcasts. Press 1 for Osim Historia, 2 for Bizman Sheavadtem, 3 for Ehad Bayom, 4 for Osim Technologia, 5 for Hateshuva, 6 for Waveform MKBHD, 7 for saved shows, 8 to add a podcast, 9 for YouTube channels, 0 to resume, or Star for menu.",
        "News Desk. Press 1 for Ynet Breaking, 2 for Tech News, 3 for Sports, 4 for World News, 5 for an AI 60-second summary, Star for main menu.",
        "Save menu. Press 1 for Favorites, 2 for Workout, 3 for Chill, 4 for Driving, Star to cancel.",
        "Say the song name or artist after the beep, then press pound.",
        "Speak after the tone, then press pound when finished.",
        "Searching for your song now...",
        "Finished. Press 8 to save, or Star for menu.",
        "Paused. Press 5 to resume, or Star for menu.",
        "Could not find the song. Please try another search.",
        "Could not understand speech. Please try again.",
        "1 to continue, 3 to save, 4 for previous turn, 6 for next turn, 7 for summary, Star for menu.",
        "Song saved to favorites.",
        "Added to playlist.",
        "Volume menu. Press 4 for louder, 6 for softer, 5 to resume."
    ];

    const hebrewPrompts = [
        "שלום. 1 לשיחה עם בינה מלאכותית, 2 למוזיקה, 3 לפודקאסטים, 4 לחדשות, 6 לדי ג'יי חכם לפי מצב רוח, 7 לאלבומים ולהיטים מובילים, 0 להגדרות, או סולמית בכל שלב לפקודה קולית.",
        "שלום. 1 לשיחה עם בינה מלאכותית, 2 למוזיקה, 3 לפודקאסטים, 4 לחדשות, 6 לדי ג'יי חכם לפי מצב רוח, 0 להגדרות, או סולמית בכל שלב לפקודה קולית.",
        "אמור את הבקשה שלך לאחר הצפצוף, ולחץ סולמית.",
        "די ג'יי חכם. מה מצב הרוח? 1 לשמח, 2 לרגוע, 3 לאנרגטי לאימון, 4 לרומנטי, 5 לעצוב ומרגש, 6 לריכוז, 7 למסיבה, 8 ללהיטים ישראליים, 9 להפתעה, או כוכבית לתפריט הראשי. בזמן ההשמעה, 9 מדלג לשיר הבא.",
        "אלבומים ולהיטים מובילים: 1 לדואה ליפה, 2 לטיילור סוויפט, 3 לואלהאלה קולינג, 4 לאלן ווקר, 5 ללהיטי ספוטיפיי, 6 לאימג'ין דראגונס, 7 לאריאנה גרנדה, 8 ללהיטי דאנס ופופ, כוכבית לתפריט הראשי.",
        "מוזיקה: 1 לחיפוש שיר, 2 להיסטוריה, 3 לשירים שמורים, 4 לפלייליסטים, 5 להגדרות, כוכבית לתפריט הראשי.",
        "שיחה עם בינה מלאכותית: 1 לשיחה חדשה, 2 להמשך שיחה מהיסטוריה, 3 לשיחות שמורות, 4 להגדרות, 5 לשיחה חיה בזמן אמת, כוכבית לתפריט הראשי.",
        "הגדרות. 1 קול בעברית, 2 מודל בינה מלאכותית, 3 סגנון שיחה, 4 קצב דיבור, 5 שפה, 6 קול באנגלית, 7 מהירות פודקאסטים, 8 חיפוש גוגל פועל או כבוי, 9 לאפשרויות נוספות כולל תפריט 7 ומנוע מוזיקה, 0 לשמיעת ההגדרות הנוכחיות, כוכבית לחזרה.",
        "אפשרויות נוספות. 1 להפעלה או כיבוי של הודעת מה חדש, 2 להסתרה או הצגה של תפריט 7 אלבומים מובילים, 3 להחלפת מנוע המוזיקה בין סאונדקלאוד ליוטיוב, כוכבית לחזרה.",
        "פודקאסטים: 1 לעושים היסטוריה, 2 לבזמן שעבדתם, 3 לאחד ביום, 4 לעושים טכנולוגיה, 5 לתשובה, 6 לפודקאסט מרקז בראונלי, 7 לתוכניות שמורות, 8 להוספת פודקאסט, 9 לערוצי יוטיוב, או כוכבית לתפריט הראשי.",
        "חדשות: 1 למבזקי וויינט, 2 לטכנולוגיה וגיקטיים, 3 לספורט, 4 לחדשות עולם, 5 לסיכום חדשות מהיר של בינה מלאכותית, כוכבית לתפריט הראשי.",
        "תפריט שמירה. לחץ 1 למועדפים, 2 לאימון, 3 לצ'יל, 4 לנסיעה, כוכבית לביטול.",
        "אמור את שם השיר או האמן לאחר הצפצוף, ולחץ על סולמית.",
        "דבר לאחר הצפצוף, ולסיום לחץ על סולמית.",
        "מחפש את השיר כעת...",
        "ההשמעה הסתיימה. לחץ 8 לשמירה, או כוכבית לתפריט.",
        "מושהה. לחץ 5 להמשך, או כוכבית לתפריט.",
        "שגיאה במציאת השיר. אנא נסה שוב.",
        "לא הצלחתי לזהות דיבור. אנא נסה שוב.",
        "1 להמשך, 3 לשמירה, 4 לקודם, 6 להבא, 7 לסיכום, כוכבית לתפריט.",
        "השיר נשמר במועדפים.",
        "השיר נוסף לפלייליסט.",
        "תפריט עוצמה. לחץ 4 להגברה, 6 להנמכה, 5 להמשך השמעה."
    ];

    for (const p of englishPrompts) {
        try {
            await generateTTS(p, { isDynamic: false, voice: VOICES.ENGLISH.Jenny });
        } catch (e) {}
    }

    for (const p of hebrewPrompts) {
        try {
            await generateTTS(p, { isDynamic: false, voice: VOICES.HEBREW.Hila });
        } catch (e) {}
    }

    console.log("[TTS] ✅ Core prompts ready in cache (English + Hebrew)!");
}
