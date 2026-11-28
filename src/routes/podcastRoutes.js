import express from "express";
import twilio from "twilio";
import { CONFIG, isHebrewText } from "../config.js";
import {
    PODCAST_CATALOG,
    getPodcastEpisodes,
    resolveDirectAudioUrl,
    getCachedPodcastAudioFilename
} from "../services/podcasts.js";
import {
    gatherPlayOrSay,
    gatherSegmentsOrSay,
    playInterruptible,
    playSegmentsInterruptible,
    getUserTtsOptions
} from "../services/tts.js";
import { getPlayerSession, prewarmPodcastChunk } from "../services/player.js";
import { getUser } from "../db.js";
import { recordFailure } from "../services/logger.js";

const router = express.Router();
const VoiceResponse = twilio.twiml.VoiceResponse;

const podcastSessions = new Map();

function getPodcastSession(callSid) {
    if (!podcastSessions.has(callSid)) {
        podcastSessions.set(callSid, { podcastId: 1, episodes: [], epIndex: 0 });
    }
    return podcastSessions.get(callSid);
}

/**
 * Podcasts Catalog Menu: /podcasts/menu
 */
router.all("/menu", async (req, res) => {
    const r = new VoiceResponse();
    try {
        const caller = req.body.From;
        const user = await getUser(caller);
        const isEn = user.settings?.language !== "he";
        const ttsOpts = getUserTtsOptions(user);

        console.log(`[Podcast] 🎙️ [Call: ${req.body.CallSid}] Opening Podcasts Menu (Lang: ${isEn ? "English" : "Hebrew"})`);

        const prompt = isEn
            ? "Podcasts. Press 1 for Osim Historia, 2 for Bizman Sheavadtem, 3 for Ehad Bayom, 4 for Osim Technologia, 5 for Hateshuva, 6 for Waveform MKBHD, Star for main menu."
            : "פודקאסטים: 1 לעושים היסטוריה, 2 לבזמן שעבדתם, 3 לאחד ביום, 4 לעושים טכנולוגיה, 5 לתשובה, 6 לפודקאסט וייבפורם של מרקז בראונלי, כוכבית לתפריט הראשי.";

        await gatherPlayOrSay(
            r,
            prompt,
            `${CONFIG.BASE_URL}/podcasts/select`,
            1,
            8,
            ttsOpts
        );
    } catch (err) {
        console.error(`[Podcast] ❌ /menu error:`, err.message);
        recordFailure("PODCAST_MENU", err.message, { callSid: req.body?.CallSid, path: req.originalUrl });
    }

    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

/**
 * Podcast Selection: /podcasts/select
 */
router.all("/select", async (req, res) => {
    const r = new VoiceResponse();
    try {
        const session = getPodcastSession(req.body.CallSid);
        const caller = req.body.From;
        const user = await getUser(caller);
        const isEn = user.settings?.language !== "he";
        const ttsOpts = getUserTtsOptions(user);
        const key = req.body.Digits;

        console.log(`[Podcast] 🔘 [Call: ${req.body.CallSid}] Podcast selected: "${key}"`);

        if (key === "*") {
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }

        const podId = parseInt(key);
        const selected = PODCAST_CATALOG.find(p => p.id === podId);

        if (!selected) {
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
            return res.type("text/xml").send(r.toString());
        }

        console.log(`[Podcast] ⏳ [Call: ${req.body.CallSid}] Fetching episodes for "${selected.titleEn}"...`);
        session.podcastId = podId;
        const episodes = await getPodcastEpisodes(podId);

        if (!episodes || episodes.length === 0) {
            console.warn(`[Podcast] ⚠️ [Call: ${req.body.CallSid}] No episodes found for "${selected.titleEn}"`);
            recordFailure("PODCAST_EMPTY", `No episodes returned for ${selected.titleEn}`, { callSid: req.body?.CallSid, path: req.originalUrl });
            const noEpMsg = isEn ? "No episodes found at this time." : "לא נמצאו פרקים כרגע.";
            await playInterruptible(r, noEpMsg, `${CONFIG.BASE_URL}/podcasts/menu`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
            return res.type("text/xml").send(r.toString());
        }

        console.log(`[Podcast] 📚 [Call: ${req.body.CallSid}] Loaded ${episodes.length} episodes for "${selected.titleEn}"`);
        session.episodes = episodes;
        session.epIndex = 0;
        r.redirect(`${CONFIG.BASE_URL}/podcasts/browse`);
        return res.type("text/xml").send(r.toString());
    } catch (err) {
        console.error(`[Podcast] ❌ /select error:`, err.message);
        recordFailure("PODCAST_SELECT", err.message, { callSid: req.body?.CallSid, path: req.originalUrl });
        r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
        return res.type("text/xml").send(r.toString());
    }
});

/**
 * Episode Browser: /podcasts/browse
 */
router.all("/browse", async (req, res) => {
    const r = new VoiceResponse();
    try {
        const session = getPodcastSession(req.body.CallSid);
        const caller = req.body.From;
        const user = await getUser(caller);
        const isEn = user.settings?.language !== "he";
        const ttsOpts = getUserTtsOptions(user);

        if (!session.episodes || session.episodes.length === 0) {
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
            return res.type("text/xml").send(r.toString());
        }

        const currentEp = session.episodes[session.epIndex];

        // Non-blocking background pre-resolution + chunk 0 pre-warm while caller listens to title
        if (currentEp.audioUrl) {
            const targetRaw = currentEp.resolvedUrl || currentEp.audioUrl;
            resolveDirectAudioUrl(targetRaw)
                .then((resolved) => {
                    currentEp.resolvedUrl = resolved;
                    prewarmPodcastChunk(resolved, 0, 1.0, 60);
                })
                .catch(() => {});
        }

        const epNum = session.epIndex + 1;
        const epTitle = currentEp.title || `Episode ${epNum}`;
        const forceHebrewTitle = isHebrewText(epTitle) || session.podcastId <= 5;
        const segments = isEn
            ? [
                { text: `Episode ${epNum}.`, voice: ttsOpts.english_voice },
                { text: epTitle, voice: forceHebrewTitle ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
                { text: "Press 5 to play, 6 for next episode, 4 for previous episode, 8 for more details, Star for menu.", voice: ttsOpts.english_voice }
            ]
            : [
                { text: `פרק ${epNum}.`, voice: ttsOpts.hebrew_voice },
                { text: epTitle, voice: forceHebrewTitle ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
                { text: "לחץ 5 להאזנה, 6 לפרק הבא, 4 לקודם, 8 לפרטים נוספים, כוכבית לתפריט.", voice: ttsOpts.hebrew_voice }
            ];

        await gatherSegmentsOrSay(
            r,
            segments,
            `${CONFIG.BASE_URL}/podcasts/action`,
            1,
            10,
            ttsOpts
        );
    } catch (err) {
        console.error(`[Podcast] ❌ /browse error:`, err.message);
        recordFailure("PODCAST_BROWSE", err.message, { callSid: req.body?.CallSid, path: req.originalUrl });
    }

    r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
    res.type("text/xml").send(r.toString());
});

/**
 * Episode Action: /podcasts/action
 */
router.all("/action", async (req, res) => {
    const r = new VoiceResponse();
    try {
        const session = getPodcastSession(req.body.CallSid);
        const caller = req.body.From;
        const user = await getUser(caller);
        const isEn = user.settings?.language !== "he";
        const ttsOpts = getUserTtsOptions(user);
        const key = req.body.Digits;

        console.log(`[Podcast] 🔘 [Call: ${req.body.CallSid}] Episode action key: "${key}"`);

        if (key === "*") {
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
            return res.type("text/xml").send(r.toString());
        }

        if (!session.episodes || session.episodes.length === 0) {
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
            return res.type("text/xml").send(r.toString());
        }

        const currentEp = session.episodes[session.epIndex];

        if (key === "5") {
            const playerState = getPlayerSession(req.body.CallSid);

            let audioTarget = currentEp.resolvedUrl || currentEp.audioUrl;
            if (session.epIndex === 0) {
                const cachedFile = getCachedPodcastAudioFilename(session.podcastId, currentEp);
                if (cachedFile) {
                    audioTarget = `${CONFIG.BASE_URL}/audio/${cachedFile}`;
                }
            }

            console.log(`[Podcast] ▶️ [Call: ${req.body.CallSid}] Playing episode: "${currentEp.title}" -> ${audioTarget}`);

            playerState.type = "podcast";
            playerState.title = currentEp.title;
            playerState.query = currentEp.title;
            playerState.fileUrl = audioTarget;
            playerState.offset = 0;
            playerState.isPaused = false;
            playerState.volume = 1.0;
            playerState.playlist = null;
            playerState.returnUrl = `${CONFIG.BASE_URL}/podcasts/browse`;

            r.redirect(`${CONFIG.BASE_URL}/player-play`);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "8") {
            const rawDetails = currentEp.description || currentEp.title || "";
            const noDetails = isEn ? "No additional details available." : "אין פרטים נוספים לפרק זה.";
            const spokenDetails = rawDetails.trim() || noDetails;
            const useHebrewVoice = isHebrewText(spokenDetails) || (spokenDetails === rawDetails.trim() && session.podcastId <= 5);
            console.log(`[Podcast] 📖 [Call: ${req.body.CallSid}] Reading episode details for "${currentEp.title}" (HebrewVoice=${useHebrewVoice})`);

            if (isEn && useHebrewVoice) {
                await playSegmentsInterruptible(
                    r,
                    [
                        { text: "Episode details.", voice: ttsOpts.english_voice },
                        { text: spokenDetails, voice: ttsOpts.hebrew_voice }
                    ],
                    `${CONFIG.BASE_URL}/podcasts/action`,
                    ttsOpts
                );
            } else {
                await playInterruptible(r, spokenDetails, `${CONFIG.BASE_URL}/podcasts/action`, {
                    ...ttsOpts,
                    voice: useHebrewVoice ? ttsOpts.hebrew_voice : ttsOpts.english_voice
                });
            }
            r.redirect(`${CONFIG.BASE_URL}/podcasts/browse`);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "6") {
            session.epIndex = (session.epIndex + 1) % session.episodes.length;
            r.redirect(`${CONFIG.BASE_URL}/podcasts/browse`);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "4") {
            session.epIndex = (session.epIndex - 1 + session.episodes.length) % session.episodes.length;
            r.redirect(`${CONFIG.BASE_URL}/podcasts/browse`);
            return res.type("text/xml").send(r.toString());
        }
    } catch (err) {
        console.error(`[Podcast] ❌ /action error:`, err.message);
        recordFailure("PODCAST_ACTION", err.message, { callSid: req.body?.CallSid, path: req.originalUrl });
    }

    r.redirect(`${CONFIG.BASE_URL}/podcasts/browse`);
    res.type("text/xml").send(r.toString());
});

export default router;
