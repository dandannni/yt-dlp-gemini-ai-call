import express from "express";
import twilio from "twilio";
import { CONFIG, isHebrewText } from "../config.js";
import {
    NEWS_CHANNELS,
    getNewsByChannel,
    getMultiChannelHeadlinesText
} from "../services/news.js";
import { summarizeNewsBriefing } from "../services/gemini.js";
import {
    gatherPlayOrSay,
    gatherSegmentsOrSay,
    playInterruptible,
    playSegmentsInterruptible,
    getUserTtsOptions
} from "../services/tts.js";
import { getUser } from "../db.js";
import { recordFailure } from "../services/logger.js";

const router = express.Router();
const VoiceResponse = twilio.twiml.VoiceResponse;

const newsSessions = new Map();
const summaryQueue = new Map(); // callSid -> { status, text, startTime }

export function getNewsSession(callSid) {
    if (!newsSessions.has(callSid)) {
        newsSessions.set(callSid, { channelId: 1, items: [], index: 0 });
    }
    return newsSessions.get(callSid);
}

/**
 * Multi-Channel News Menu: /news/menu
 */
router.all("/menu", async (req, res) => {
    const r = new VoiceResponse();
    try {
        const caller = req.body.From;
        const user = await getUser(caller);
        const isEn = user.settings?.language !== "he";
        const ttsOpts = getUserTtsOptions(user);

        console.log(`[News] 📰 [Call: ${req.body.CallSid}] Opening Multi-Channel News Desk (Lang: ${isEn ? "English" : "Hebrew"})`);

        const prompt = isEn
            ? "News Desk. Press 1 for Ynet Breaking, 2 for Tech News, 3 for Sports, 4 for World News, 5 for an AI 60-second summary, Star for main menu."
            : "חדשות: 1 למבזקי וויינט, 2 לטכנולוגיה וגיקטיים, 3 לספורט, 4 לחדשות עולם, 5 לסיכום חדשות מהיר של בינה מלאכותית, כוכבית לתפריט הראשי.";

        await gatherPlayOrSay(
            r,
            prompt,
            `${CONFIG.BASE_URL}/news/select`,
            1,
            8,
            ttsOpts
        );
    } catch (err) {
        console.error(`[News] ❌ /menu error:`, err.message);
        recordFailure("NEWS_MENU", err.message, { callSid: req.body?.CallSid, path: req.originalUrl });
    }

    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

/**
 * Channel Selector: /news/select
 */
router.all("/select", async (req, res) => {
    const r = new VoiceResponse();
    try {
        const callSid = req.body.CallSid;
        const session = getNewsSession(callSid);
        const caller = req.body.From;
        const user = await getUser(caller);
        const isEn = user.settings?.language !== "he";
        const ttsOpts = getUserTtsOptions(user);
        const key = req.body.Digits;

        if (key === "#") {
            r.redirect(`${CONFIG.BASE_URL}/voice-command`);
            return res.type("text/xml").send(r.toString());
        }
        if (key === "*") {
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "5") {
            const lang = isEn ? "en" : "he";
            summaryQueue.set(callSid, { status: "pending", text: "", startTime: Date.now() });
            (async () => {
                try {
                    const headlines = await getMultiChannelHeadlinesText(lang);
                    const summary = await summarizeNewsBriefing(headlines, lang, user.settings?.model);
                    summaryQueue.set(callSid, { status: "done", text: summary, startTime: Date.now() });
                } catch (e) {
                    recordFailure("NEWS_SUMMARY", e.message, { callSid, path: "/news/select" });
                    summaryQueue.set(callSid, { status: "error", text: "", startTime: Date.now() });
                }
            })();

            const prepMsg = isEn ? "Preparing your 60-second news summary." : "מכין עבורך סיכום חדשות מהיר.";
            await playInterruptible(r, prepMsg, `${CONFIG.BASE_URL}/news/summary-wait`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/news/summary-wait`);
            return res.type("text/xml").send(r.toString());
        }

        const chId = parseInt(key, 10);
        if (!NEWS_CHANNELS[chId]) {
            r.redirect(`${CONFIG.BASE_URL}/news/menu`);
            return res.type("text/xml").send(r.toString());
        }

        const items = await getNewsByChannel(chId, isEn ? "en" : "he");
        if (!items || items.length === 0) {
            const errMsg = isEn ? "Could not load headlines for that channel right now." : "לא הצלחתי לטעון כותרות בערוץ זה כרגע.";
            await playInterruptible(r, errMsg, `${CONFIG.BASE_URL}/news/menu`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/news/menu`);
            return res.type("text/xml").send(r.toString());
        }

        console.log(`[News] ⚡ [Call: ${callSid}] Loaded ${items.length} headlines for Channel ${chId} (${NEWS_CHANNELS[chId].nameEn})`);
        session.channelId = chId;
        session.items = items;
        session.index = 0;
        r.redirect(`${CONFIG.BASE_URL}/news/read`);
        return res.type("text/xml").send(r.toString());
    } catch (err) {
        console.error(`[News] ❌ /select error:`, err.message);
        recordFailure("NEWS_SELECT", err.message, { callSid: req.body?.CallSid, path: req.originalUrl });
        r.redirect(`${CONFIG.BASE_URL}/news/menu`);
        return res.type("text/xml").send(r.toString());
    }
});

/**
 * Async Wait-Loop for AI 60-Second News Summary: /news/summary-wait
 */
router.all("/summary-wait", async (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    if (req.body.Digits === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }
    if (req.body.Digits === "*") {
        r.redirect(`${CONFIG.BASE_URL}/news/menu`);
        return res.type("text/xml").send(r.toString());
    }

    const job = summaryQueue.get(callSid);
    if (!job) {
        r.redirect(`${CONFIG.BASE_URL}/news/menu`);
        return res.type("text/xml").send(r.toString());
    }

    for (let i = 0; i < 12; i++) {
        if (job.status !== "pending") break;
        await new Promise(resolve => setTimeout(resolve, 250));
    }

    if (job.status === "done" && job.text) {
        summaryQueue.delete(callSid);
        await playInterruptible(r, job.text, `${CONFIG.BASE_URL}/news/menu`, {
            ...ttsOpts,
            isDynamic: true,
            voice: isHebrewText(job.text) ? ttsOpts.hebrew_voice : ttsOpts.english_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/news/menu`);
        return res.type("text/xml").send(r.toString());
    }

    if (job.status === "error" || (Date.now() - job.startTime > 25000)) {
        summaryQueue.delete(callSid);
        const failMsg = isEn ? "Could not prepare the news summary right now." : "לא הצלחתי להכין את הסיכום כרגע.";
        await playInterruptible(r, failMsg, `${CONFIG.BASE_URL}/news/menu`, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/news/menu`);
        return res.type("text/xml").send(r.toString());
    }

    r.pause({ length: 1 });
    r.redirect(`${CONFIG.BASE_URL}/news/summary-wait`);
    res.type("text/xml").send(r.toString());
});

/**
 * Read current flash news item: /news/read
 */
router.all("/read", async (req, res) => {
    const r = new VoiceResponse();
    try {
        const session = getNewsSession(req.body.CallSid);
        const caller = req.body.From;
        const user = await getUser(caller);
        const isEn = user.settings?.language !== "he";
        const ttsOpts = getUserTtsOptions(user);

        if (!session.items || session.items.length === 0) {
            r.redirect(`${CONFIG.BASE_URL}/news/menu`);
            return res.type("text/xml").send(r.toString());
        }

        const current = session.items[session.index];
        const titleVoice = isHebrewText(current.title) ? ttsOpts.hebrew_voice : ttsOpts.english_voice;

        if (isEn) {
            const segments = [];
            if (current.time) segments.push({ text: `Time ${current.time}.`, voice: ttsOpts.english_voice });
            segments.push({ text: current.title, voice: titleVoice });
            segments.push({ text: "Press 6 for next, 4 for previous, 8 for details, Star for news channels.", voice: ttsOpts.english_voice });
            await gatherSegmentsOrSay(r, segments, `${CONFIG.BASE_URL}/news/action`, 1, 10, ttsOpts);
        } else {
            const segments = [];
            if (current.time) segments.push({ text: `שעה ${current.time}.`, voice: ttsOpts.hebrew_voice });
            segments.push({ text: current.title, voice: titleVoice });
            segments.push({ text: "לחץ 6 למבזק הבא, 4 לקודם, 8 לפרטים, כוכבית לערוצי החדשות.", voice: ttsOpts.hebrew_voice });
            await gatherSegmentsOrSay(r, segments, `${CONFIG.BASE_URL}/news/action`, 1, 10, ttsOpts);
        }
    } catch (err) {
        console.error(`[News] ❌ /read error:`, err.message);
        recordFailure("NEWS_READ", err.message, { callSid: req.body?.CallSid, path: req.originalUrl });
    }

    r.redirect(`${CONFIG.BASE_URL}/news/menu`);
    res.type("text/xml").send(r.toString());
});

/**
 * Flash news action: /news/action
 */
router.all("/action", async (req, res) => {
    const r = new VoiceResponse();
    try {
        const session = getNewsSession(req.body.CallSid);
        const caller = req.body.From;
        const user = await getUser(caller);
        const isEn = user.settings?.language !== "he";
        const ttsOpts = getUserTtsOptions(user);
        const key = req.body.Digits;

        console.log(`[News] 🔘 [Call: ${req.body.CallSid}] News action key: "${key}" (Ch: ${session.channelId}, Index: ${session.index})`);

        if (key === "#") {
            r.redirect(`${CONFIG.BASE_URL}/voice-command`);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "*" || !session.items || session.items.length === 0) {
            r.redirect(`${CONFIG.BASE_URL}/news/menu`);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "6") {
            session.index = (session.index + 1) % session.items.length;
            r.redirect(`${CONFIG.BASE_URL}/news/read`);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "4") {
            session.index = (session.index - 1 + session.items.length) % session.items.length;
            r.redirect(`${CONFIG.BASE_URL}/news/read`);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "8") {
            const current = session.items[session.index];
            let details = (current.details || current.title || "").trim();
            if (details.length > 650) {
                details = details.slice(0, 650).replace(/\s+\S*$/, "") + ".";
            }
            const bodyText = isEn
                ? `${current.creator ? "Reported by " + current.creator + ". " : ""}${details}`
                : `${current.creator ? "מאת " + current.creator + ". " : ""}${details}`;
            const bodyVoice = isHebrewText(bodyText) ? ttsOpts.hebrew_voice : ttsOpts.english_voice;
            console.log(`[News] 📖 [Call: ${req.body.CallSid}] Reading full news snippet for "${current.title}" (Voice: ${bodyVoice})`);

            if (isEn) {
                await playSegmentsInterruptible(
                    r,
                    [
                        { text: "Details.", voice: ttsOpts.english_voice },
                        { text: bodyText, voice: bodyVoice }
                    ],
                    `${CONFIG.BASE_URL}/news/action`,
                    ttsOpts
                );
            } else {
                await playInterruptible(r, bodyText, `${CONFIG.BASE_URL}/news/action`, {
                    ...ttsOpts,
                    voice: bodyVoice
                });
            }
            r.redirect(`${CONFIG.BASE_URL}/news/read`);
            return res.type("text/xml").send(r.toString());
        }
    } catch (err) {
        console.error(`[News] ❌ /action error:`, err.message);
        recordFailure("NEWS_ACTION", err.message, { callSid: req.body?.CallSid, path: req.originalUrl });
    }

    r.redirect(`${CONFIG.BASE_URL}/news/read`);
    res.type("text/xml").send(r.toString());
});

export default router;
