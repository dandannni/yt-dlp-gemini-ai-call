import express from "express";
import twilio from "twilio";
import { CONFIG, isHebrewText } from "../config.js";
import { searchYouTubeChannels, getYouTubeChannelVideos, getPodcastEpisodes, PODCAST_CATALOG } from "../services/podcasts.js";
import { getPodcastSession, startPodcastEpisodePlayback } from "./podcastRoutes.js";
import {
    gatherSegmentsOrSay,
    playInterruptible,
    getUserTtsOptions
} from "../services/tts.js";
import { transcribeAudio, analyzeAudioIntent, downloadTwilioRecording } from "../services/gemini.js";
import { getUser, getYouTubeChannels, addYouTubeChannel, removeYouTubeChannel } from "../db.js";
import { recordFailure } from "../services/logger.js";

const router = express.Router();
const VoiceResponse = twilio.twiml.VoiceResponse;

const ytSessions = new Map();

// Built-in shows on this menu (digit -> PODCAST_CATALOG id). They play from the show's audio feed, not YouTube.
const FEATURED_SHOWS = { "3": 7, "4": 8 };

export function getYtSession(callSid) {
    if (!ytSessions.has(callSid)) {
        ytSessions.set(callSid, { channels: [], chIndex: 0, searchResults: [], searchIndex: 0 });
    }
    return ytSessions.get(callSid);
}

/**
 * Audio YouTube Channels Menu: /youtube/menu
 */
router.all("/menu", async (req, res) => {
    const r = new VoiceResponse();
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    const channels = user.youtube_channels || [];
    const prompt = isEn
        ? `YouTube Audio Channels. You follow ${channels.length} channels. Press 1 to browse your channels, 2 to subscribe to a new channel by voice, 3 for The Tonight Show with Jimmy Fallon, 4 for Huge If True with Cleo Abram, or Star for podcasts menu.`
        : `ערוצי יוטיוב להאזנה. יש לך ${channels.length} ערוצים שמורים. לחץ 1 לדפדוף בערוצים, 2 להוספת ערוץ חדש בקול, 3 לתוכנית הלילה עם ג'ימי פאלון, 4 להיוג' איף טרו עם קליאו אברם, או כוכבית לתפריט פודקאסטים.`;

    await gatherSegmentsOrSay(r, [{ text: prompt }], `${CONFIG.BASE_URL}/youtube/select`, 1, 8, ttsOpts);
    r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
    res.type("text/xml").send(r.toString());
});

router.all("/select", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const session = getYtSession(req.body.CallSid);
    const key = req.body.Digits;

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "*") {
        r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "1") {
        const list = await getYouTubeChannels(caller);
        if (!list.length) {
            const msg = isEn ? "No saved YouTube channels yet. Press 2 to add one by voice." : "אין עדיין ערוצי יוטיוב שמורים. לחץ 2 כדי להוסיף.";
            await playInterruptible(r, msg, `${CONFIG.BASE_URL}/youtube/menu`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
            return res.type("text/xml").send(r.toString());
        }
        session.channels = list;
        session.chIndex = 0;
        r.redirect(`${CONFIG.BASE_URL}/youtube/browse`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "2") {
        const msg = isEn
            ? "Say the YouTube channel or creator name after the beep, then press pound."
            : "אמור את שם ערוץ היוטיוב לאחר הצפצוף, ולחץ סולמית.";
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/youtube/menu`, ttsOpts);
        r.record({
            action: `${CONFIG.BASE_URL}/youtube/process-add`,
            method: "POST",
            maxLength: 20,
            playBeep: true,
            timeout: 15,
            finishOnKey: "#"
        });
        return res.type("text/xml").send(r.toString());
    }

    if (FEATURED_SHOWS[key]) {
        const podId = FEATURED_SHOWS[key];
        const show = PODCAST_CATALOG.find(p => p.id === podId);
        console.log(`[YouTube] 🎙️ [Call: ${req.body.CallSid}] Opening featured show "${show.titleEn}"`);
        const episodes = await getPodcastEpisodes(podId);
        if (!episodes.length) {
            recordFailure("PODCAST_EMPTY", `No episodes returned for ${show.titleEn}`, { callSid: req.body?.CallSid, path: req.originalUrl });
            const msg = isEn ? "No episodes found at this time." : "לא נמצאו פרקים כרגע.";
            await playInterruptible(r, msg, `${CONFIG.BASE_URL}/youtube/menu`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
            return res.type("text/xml").send(r.toString());
        }
        const podSession = getPodcastSession(req.body.CallSid);
        podSession.podcastId = podId;
        podSession.podcastTitle = show.titleEn;
        podSession.feedUrl = show.feedUrl;
        podSession.episodes = episodes;
        podSession.epIndex = 0;
        r.redirect(`${CONFIG.BASE_URL}/podcasts/browse`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
    res.type("text/xml").send(r.toString());
});

router.all("/process-add", async (req, res) => {
    const r = new VoiceResponse();
    try {
        const caller = req.body.From;
        const user = await getUser(caller);
        const isEn = user.settings?.language !== "he";
        const ttsOpts = getUserTtsOptions(user);
        const session = getYtSession(req.body.CallSid);

        if (req.body.Digits === "*") {
            r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
            return res.type("text/xml").send(r.toString());
        }

        let query = req.body.SpeechResult || null;
        if (!query && req.body.RecordingUrl) {
            const rec = await downloadTwilioRecording(req.body.RecordingUrl);
            if (rec) {
                query = await transcribeAudio(rec.base64, rec.mimeType, user.settings?.model);
                if (!query) {
                    const intentData = await analyzeAudioIntent(rec.base64, user.settings?.model, rec.mimeType);
                    if (intentData?.query) query = intentData.query;
                }
            }
        }

        if (!query) {
            const msg = isEn ? "Could not recognize channel name." : "לא הצלחתי לזהות את שם הערוץ.";
            await playInterruptible(r, msg, `${CONFIG.BASE_URL}/youtube/menu`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
            return res.type("text/xml").send(r.toString());
        }

        const matches = await searchYouTubeChannels(query, 5);
        if (!matches.length) {
            const msg = isEn ? `No YouTube channels found for ${query}.` : `לא נמצאו ערוצי יוטיוב עבור ${query}.`;
            await playInterruptible(r, msg, `${CONFIG.BASE_URL}/youtube/menu`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
            return res.type("text/xml").send(r.toString());
        }

        session.searchResults = matches;
        session.searchIndex = 0;
        r.redirect(`${CONFIG.BASE_URL}/youtube/add-confirm`);
        return res.type("text/xml").send(r.toString());
    } catch (err) {
        recordFailure("YOUTUBE_ADD", err.message, { callSid: req.body?.CallSid, path: req.originalUrl });
        r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
        return res.type("text/xml").send(r.toString());
    }
});

router.all("/add-confirm", async (req, res) => {
    const r = new VoiceResponse();
    const session = getYtSession(req.body.CallSid);
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    const match = session.searchResults?.[session.searchIndex];
    if (!match) {
        r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
        return res.type("text/xml").send(r.toString());
    }

    const segments = isEn
        ? [
            { text: `Found YouTube channel ${match.title}.`, voice: isHebrewText(match.title) ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
            { text: "Press 1 to subscribe and open newest uploads, 6 for next channel, or Star to cancel.", voice: ttsOpts.english_voice }
        ]
        : [
            { text: `נמצא ערוץ יוטיוב ${match.title}.`, voice: isHebrewText(match.title) ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
            { text: "לחץ 1 להרשמה ופתיחת הסרטונים האחרונים, 6 לערוץ הבא, או כוכבית לביטול.", voice: ttsOpts.hebrew_voice }
        ];

    await gatherSegmentsOrSay(r, segments, `${CONFIG.BASE_URL}/youtube/add-confirm-action`, 1, 10, ttsOpts);
    r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
    res.type("text/xml").send(r.toString());
});

router.all("/add-confirm-action", async (req, res) => {
    const r = new VoiceResponse();
    const session = getYtSession(req.body.CallSid);
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const key = req.body.Digits;

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "*" || !session.searchResults?.length) {
        r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "6") {
        session.searchIndex = (session.searchIndex + 1) % session.searchResults.length;
        r.redirect(`${CONFIG.BASE_URL}/youtube/add-confirm`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "1") {
        const chosen = session.searchResults[session.searchIndex];
        await addYouTubeChannel(caller, chosen);
        const videos = await getYouTubeChannelVideos(chosen.channelId, chosen.title);
        if (!videos.length) {
            const msg = isEn ? "Channel saved, but no uploads loaded right now." : "הערוץ נשמר, אך לא נטענו סרטונים כרגע.";
            await playInterruptible(r, msg, `${CONFIG.BASE_URL}/youtube/menu`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
            return res.type("text/xml").send(r.toString());
        }
        const podSession = getPodcastSession(req.body.CallSid);
        podSession.podcastId = null;
        podSession.podcastTitle = chosen.title;
        podSession.feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${chosen.channelId}`;
        podSession.episodes = videos;
        podSession.epIndex = 0;

        const okMsg = isEn ? "Subscribed! Opening newest uploads." : "נרשמת לערוץ! פותח סרטונים אחרונים.";
        await playInterruptible(r, okMsg, `${CONFIG.BASE_URL}/podcasts/browse`, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/podcasts/browse`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/youtube/add-confirm`);
    res.type("text/xml").send(r.toString());
});

router.all("/browse", async (req, res) => {
    const r = new VoiceResponse();
    const session = getYtSession(req.body.CallSid);
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    const ch = session.channels?.[session.chIndex];
    if (!ch) {
        r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
        return res.type("text/xml").send(r.toString());
    }

    const segments = isEn
        ? [
            { text: `Channel ${session.chIndex + 1}.`, voice: ttsOpts.english_voice },
            { text: ch.title, voice: isHebrewText(ch.title) ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
            { text: "Press 5 for newest uploads, 6 for next, 4 for previous, 9 to unsubscribe, Star for YouTube menu.", voice: ttsOpts.english_voice }
        ]
        : [
            { text: `ערוץ ${session.chIndex + 1}.`, voice: ttsOpts.hebrew_voice },
            { text: ch.title, voice: isHebrewText(ch.title) ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
            { text: "לחץ 5 לסרטונים אחרונים, 6 להבא, 4 לקודם, 9 להסרה, כוכבית לתפריט.", voice: ttsOpts.hebrew_voice }
        ];

    await gatherSegmentsOrSay(r, segments, `${CONFIG.BASE_URL}/youtube/browse-action`, 1, 10, ttsOpts);
    r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
    res.type("text/xml").send(r.toString());
});

router.all("/browse-action", async (req, res) => {
    const r = new VoiceResponse();
    const session = getYtSession(req.body.CallSid);
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const key = req.body.Digits;

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "*" || !session.channels?.length) {
        r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "6") {
        session.chIndex = (session.chIndex + 1) % session.channels.length;
        r.redirect(`${CONFIG.BASE_URL}/youtube/browse`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "4") {
        session.chIndex = (session.chIndex - 1 + session.channels.length) % session.channels.length;
        r.redirect(`${CONFIG.BASE_URL}/youtube/browse`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "9") {
        await removeYouTubeChannel(caller, session.chIndex);
        session.channels = await getYouTubeChannels(caller);
        session.chIndex = 0;
        const msg = isEn ? "Channel removed." : "הערוץ הוסר.";
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/youtube/browse`, ttsOpts);
        r.redirect(session.channels.length > 0 ? `${CONFIG.BASE_URL}/youtube/browse` : `${CONFIG.BASE_URL}/youtube/menu`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "5") {
        const chosen = session.channels[session.chIndex];
        const videos = await getYouTubeChannelVideos(chosen.channelId, chosen.title);
        if (!videos.length) {
            const msg = isEn ? "No videos available for this channel right now." : "אין סרטונים זמינים בערוץ זה כרגע.";
            await playInterruptible(r, msg, `${CONFIG.BASE_URL}/youtube/browse`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/youtube/browse`);
            return res.type("text/xml").send(r.toString());
        }
        const podSession = getPodcastSession(req.body.CallSid);
        podSession.podcastId = null;
        podSession.podcastTitle = chosen.title;
        podSession.feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${chosen.channelId}`;
        podSession.episodes = videos;
        podSession.epIndex = 0;
        r.redirect(`${CONFIG.BASE_URL}/podcasts/browse`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/youtube/browse`);
    res.type("text/xml").send(r.toString());
});

export default router;
