import express from "express";
import twilio from "twilio";
import { CONFIG } from "../config.js";
import { gatherSegmentsOrSay, playSegmentsInterruptible, getUserTtsOptions } from "../services/tts.js";
import { flushStalePlaybackForCaller } from "../services/player.js";
import { getResumeCandidate, getResumeOfferText } from "../services/resume.js";
import { getWhatsNewSegments } from "../services/whatsNew.js";
import { getMuseBriefingSegments } from "../services/museBriefings.js";
import { getUser, isCallerVerified, isWhatsNewEnabled } from "../db.js";

const router = express.Router();
const VoiceResponse = twilio.twiml.VoiceResponse;

/**
 * Main Webhook Entry Point: /twiml
 */
router.all("/twiml", async (req, res) => {
    const caller = req.body.From;
    const r = new VoiceResponse();

    // Dynamic caller whitelist verification (backed by MongoDB system_config + memory cache)
    if (!isCallerVerified(caller)) {
        console.warn(`[Security] 🚫 Unauthorized call attempt from ${caller}`);
        r.reject();
        return res.type("text/xml").send(r.toString());
    }

    // If the caller's previous call dropped mid-song/podcast, save where it stopped before reading the profile
    await flushStalePlaybackForCaller(caller, req.body.CallSid);

    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he"; // Default English
    const ttsOpts = getUserTtsOptions(user);
    const resumeCandidate = getResumeCandidate(user);

    console.log(`[Menu] 📞 [Call: ${req.body.CallSid}] Main menu presented to ${caller} (Language: ${user.settings?.language || "en"})`);

    const hideAlbums = Boolean(user.settings?.hide_albums_menu);
    const whatsNewActive = isWhatsNewEnabled() && user.settings?.whats_new_enabled !== false;
    const whatsNew = whatsNewActive ? await getWhatsNewSegments(req.body.CallSid, user, isEn) : [];
    const museBriefings = await getMuseBriefingSegments(req.body.CallSid, user, isEn);
    const hasOpener = whatsNew.length > 0 || museBriefings.length > 0;
    const menuPrompt = hasOpener
        ? (isEn
            ? (hideAlbums
                ? "Press 1 for AI Assistant, 2 for Music, 3 for Podcasts, 4 for News, 6 for AI DJ by mood, 0 for Settings, or Pound anytime for voice commands."
                : "Press 1 for AI Assistant, 2 for Music, 3 for Podcasts, 4 for News, 6 for AI DJ by mood, 7 for Featured Albums, 0 for Settings, or Pound anytime for voice commands.")
            : (hideAlbums
                ? "לחץ 1 לבינה מלאכותית, 2 למוזיקה, 3 לפודקאסטים, 4 לחדשות, 6 לדי ג'יי חכם לפי מצב רוח, 0 להגדרות, או סולמית בכל שלב לפקודה קולית."
                : "לחץ 1 לבינה מלאכותית, 2 למוזיקה, 3 לפודקאסטים, 4 לחדשות, 6 לדי ג'יי חכם לפי מצב רוח, 7 לאלבומים מובילים, 0 להגדרות, או סולמית בכל שלב לפקודה קולית."))
        : (isEn
            ? (hideAlbums
                ? "Welcome to Voice OS. Press 1 for AI Assistant, 2 for Music, 3 for Podcasts, 4 for News, 6 for AI DJ by mood, 0 for Settings, or Pound anytime for voice commands."
                : "Welcome to Voice OS. Press 1 for AI Assistant, 2 for Music, 3 for Podcasts, 4 for News, 6 for AI DJ by mood, 7 for Featured Albums, 0 for Settings, or Pound anytime for voice commands.")
            : (hideAlbums
                ? "שלום. 1 לשיחה עם בינה מלאכותית, 2 למוזיקה, 3 לפודקאסטים, 4 לחדשות, 6 לדי ג'יי חכם לפי מצב רוח, 0 להגדרות, או סולמית בכל שלב לפקודה קולית."
                : "שלום. 1 לשיחה עם בינה מלאכותית, 2 למוזיקה, 3 לפודקאסטים, 4 לחדשות, 6 לדי ג'יי חכם לפי מצב רוח, 7 לאלבומים ולהיטים מובילים, 0 להגדרות, או סולמית בכל שלב לפקודה קולית."));

    const segments = [
        ...whatsNew,
        ...museBriefings,
        { text: menuPrompt, voice: isEn ? ttsOpts.english_voice : ttsOpts.hebrew_voice }
    ];

    // "Continue where I left off": short static offer first, so 9 works the moment the call connects
    if (resumeCandidate) {
        await playSegmentsInterruptible(
            r,
            [{ text: getResumeOfferText(resumeCandidate.type, isEn), voice: isEn ? ttsOpts.english_voice : ttsOpts.hebrew_voice }],
            `${CONFIG.BASE_URL}/main-menu-router`,
            ttsOpts
        );
    }

    await gatherSegmentsOrSay(
        r,
        segments,
        `${CONFIG.BASE_URL}/main-menu-router`,
        1,
        8,
        ttsOpts
    );

    // If caller didn't press a button, prompt once more or loop
    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

/**
 * Main Menu Router: /main-menu-router
 */
router.all("/main-menu-router", async (req, res) => {
    const r = new VoiceResponse();
    const digit = req.body.Digits;

    console.log(`[Menu] 🔘 [Call: ${req.body.CallSid}] Main menu digit selected: "${digit}"`);

    switch (digit) {
        case "1":
            r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
            break;
        case "2":
            r.redirect(`${CONFIG.BASE_URL}/music/menu`);
            break;
        case "3":
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
            break;
        case "4":
            r.redirect(`${CONFIG.BASE_URL}/news/menu`);
            break;
        case "6":
            r.redirect(`${CONFIG.BASE_URL}/dj/menu`);
            break;
        case "7": {
            const user = req.body.From ? await getUser(req.body.From) : null;
            if (user?.settings?.hide_albums_menu) {
                r.redirect(`${CONFIG.BASE_URL}/twiml`);
            } else {
                r.redirect(`${CONFIG.BASE_URL}/albums/menu`);
            }
            break;
        }
        case "9":
            r.redirect(`${CONFIG.BASE_URL}/resume`);
            break;
        case "0":
            r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
            break;
        case "#":
            r.redirect(`${CONFIG.BASE_URL}/voice-command`);
            break;
        default:
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            break;
    }

    res.type("text/xml").send(r.toString());
});

export default router;
