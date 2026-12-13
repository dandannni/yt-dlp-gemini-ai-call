import express from "express";
import twilio from "twilio";
import { CONFIG, isHebrewText } from "../config.js";
import {
    PODCAST_CATALOG,
    getPodcastEpisodes,
    getPodcastEpisodesByFeedUrl,
    searchITunesPodcasts,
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
import {
    getUser,
    getCustomPodcasts,
    addCustomPodcast,
    removeCustomPodcast,
    getProgressSeconds
} from "../db.js";
import { transcribeAudio, analyzeAudioIntent, downloadTwilioRecording } from "../services/gemini.js";
import { recordFailure } from "../services/logger.js";

const router = express.Router();
const VoiceResponse = twilio.twiml.VoiceResponse;

const podcastSessions = new Map();

export function getPodcastSession(callSid) {
    if (!podcastSessions.has(callSid)) {
        podcastSessions.set(callSid, {
            podcastId: 1,
            podcastTitle: "Osim Historia",
            feedUrl: "",
            episodes: [],
            epIndex: 0,
            customList: [],
            customIndex: 0,
            searchResults: [],
            searchIndex: 0
        });
    }
    return podcastSessions.get(callSid);
}

function formatOffsetSpeech(offsetSeconds, isEn) {
    const mins = Math.floor(offsetSeconds / 60);
    const secs = Math.floor(offsetSeconds % 60);
    if (isEn) {
        if (mins === 0) return `${secs} seconds`;
        return secs >= 10 ? `${mins} minutes and ${secs} seconds` : `${mins} minute${mins === 1 ? "" : "s"}`;
    }
    if (mins === 0) return `${secs} שניות`;
    return `${mins} דקות`;
}

export function startPodcastEpisodePlayback(callSid, session, episode, r, startOffset = 0) {
    const playerState = getPlayerSession(callSid);
    let audioTarget = episode.resolvedUrl || episode.audioUrl;
    if (session.epIndex === 0 && startOffset === 0 && session.podcastId && session.podcastId <= 6) {
        const cachedFile = getCachedPodcastAudioFilename(session.podcastId, episode);
        if (cachedFile) {
            audioTarget = `${CONFIG.BASE_URL}/audio/${cachedFile}`;
        }
    }

    playerState.type = "podcast";
    playerState.title = episode.title;
    playerState.query = episode.title;
    playerState.fileUrl = audioTarget;
    playerState.offset = Math.max(0, startOffset || 0);
    playerState.isPaused = false;
    playerState.volume = 1.0;
    playerState.playlist = null;
    playerState.episodeKey = episode.guid || `${session.podcastTitle}::${episode.title}`;
    playerState.podcastId = session.podcastId || null;
    playerState.podcastTitle = session.podcastTitle || "";
    playerState.feedUrl = session.feedUrl || "";
    playerState.returnUrl = `${CONFIG.BASE_URL}/podcasts/browse`;

    r.redirect(`${CONFIG.BASE_URL}/player-play`);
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
        const hasResume = Boolean(user.last_podcast && user.last_podcast.offset >= 10);

        console.log(`[Podcast] 🎙️ [Call: ${req.body.CallSid}] Opening Podcasts Menu (Lang: ${isEn ? "English" : "Hebrew"}, Resume: ${hasResume})`);

        let prompt;
        if (isEn) {
            const base = "Podcasts. Press 1 for Osim Historia, 2 for Bizman Sheavadtem, 3 for Ehad Bayom, 4 for Osim Technologia, 5 for Hateshuva, 6 for Waveform MKBHD, 7 for saved shows, 8 to add a podcast, 9 for YouTube channels, including Jimmy Fallon and Cleo Abram";
            prompt = hasResume
                ? `${base}, 0 to resume ${user.last_podcast.title || "your last episode"}, or Star for main menu.`
                : `${base}, or Star for main menu.`;
        } else {
            const base = "פודקאסטים: 1 לעושים היסטוריה, 2 לבזמן שעבדתם, 3 לאחד ביום, 4 לעושים טכנולוגיה, 5 לתשובה, 6 לפודקאסט מרקז בראונלי, 7 לתוכניות שמורות, 8 להוספת פודקאסט, 9 לערוצי יוטיוב, כולל ג'ימי פאלון וקליאו אברם";
            prompt = hasResume
                ? `${base}, 0 להמשך ההאזנה האחרונה, או כוכבית לתפריט הראשי.`
                : `${base}, או כוכבית לתפריט הראשי.`;
        }

        await gatherSegmentsOrSay(
            r,
            [{ text: prompt }],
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

        if (key === "#") {
            r.redirect(`${CONFIG.BASE_URL}/voice-command`);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "*") {
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }

        // 0: Quick-resume last listened podcast directly
        if (key === "0") {
            const last = user.last_podcast;
            if (!last || !last.audioUrl || last.offset < 10) {
                const noMsg = isEn ? "No saved podcast position found yet." : "אין עדיין נקודת עצירה שמורה בפודקאסט.";
                await playInterruptible(r, noMsg, `${CONFIG.BASE_URL}/podcasts/menu`, ttsOpts);
                r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
                return res.type("text/xml").send(r.toString());
            }

            // Load episodes if feed known so browse / back works cleanly
            let episodes = [];
            if (last.podcastId) {
                episodes = await getPodcastEpisodes(last.podcastId);
            } else if (last.feedUrl) {
                episodes = await getPodcastEpisodesByFeedUrl(last.feedUrl, last.podcastTitle || "Podcast");
            }
            const matchedIdx = episodes.findIndex(e => e.guid === last.episodeKey || e.title === last.title);
            if (episodes.length > 0) {
                session.episodes = episodes;
                session.epIndex = matchedIdx >= 0 ? matchedIdx : 0;
            }
            session.podcastId = last.podcastId || null;
            session.podcastTitle = last.podcastTitle || "";
            session.feedUrl = last.feedUrl || "";

            const targetEp = matchedIdx >= 0
                ? episodes[matchedIdx]
                : { guid: last.episodeKey, title: last.title, audioUrl: last.audioUrl };

            const timeLabel = formatOffsetSpeech(last.offset, isEn);
            const msg = isEn
                ? `Resuming from ${timeLabel}.`
                : `ממשיך מדקה ${Math.floor(last.offset / 60)}.`;
            await playInterruptible(r, msg, `${CONFIG.BASE_URL}/podcasts/menu`, ttsOpts);
            startPodcastEpisodePlayback(req.body.CallSid, session, targetEp, r, last.offset);
            return res.type("text/xml").send(r.toString());
        }

        // 7: My Custom Saved Podcasts
        if (key === "7") {
            const custom = await getCustomPodcasts(caller);
            if (!custom || custom.length === 0) {
                const emptyMsg = isEn
                    ? "You have no saved custom shows yet. Press 8 to add one by voice."
                    : "אין לך עדיין תוכניות שמורות. לחץ 8 כדי להוסיף פודקאסט בקול.";
                await playInterruptible(r, emptyMsg, `${CONFIG.BASE_URL}/podcasts/menu`, ttsOpts);
                r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
                return res.type("text/xml").send(r.toString());
            }
            session.customList = custom;
            session.customIndex = 0;
            r.redirect(`${CONFIG.BASE_URL}/podcasts/custom-browse`);
            return res.type("text/xml").send(r.toString());
        }

        // 8: Add Custom Podcast by Voice (iTunes Search API)
        if (key === "8") {
            const prompt = isEn
                ? "Say the name of the podcast you want to add after the beep, then press pound."
                : "אמור את שם הפודקאסט שתרצה להוסיף לאחר הצפצוף, ולחץ סולמית.";
            await playInterruptible(r, prompt, `${CONFIG.BASE_URL}/podcasts/menu`, ttsOpts);
            r.record({
                action: `${CONFIG.BASE_URL}/podcasts/process-add`,
                method: "POST",
                maxLength: 20,
                playBeep: true,
                timeout: 15,
                finishOnKey: "#"
            });
            return res.type("text/xml").send(r.toString());
        }

        // 9: Audio YouTube Channels
        if (key === "9") {
            r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
            return res.type("text/xml").send(r.toString());
        }

        const podId = parseInt(key, 10);
        const selected = PODCAST_CATALOG.find(p => p.id === podId);

        if (!selected) {
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
            return res.type("text/xml").send(r.toString());
        }

        console.log(`[Podcast] ⏳ [Call: ${req.body.CallSid}] Fetching episodes for "${selected.titleEn}"...`);
        session.podcastId = podId;
        session.podcastTitle = selected.titleEn;
        session.feedUrl = selected.feedUrl;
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
 * Custom Podcasts Voice Search Processing: /podcasts/process-add
 */
router.all("/process-add", async (req, res) => {
    const r = new VoiceResponse();
    try {
        const session = getPodcastSession(req.body.CallSid);
        const caller = req.body.From;
        const user = await getUser(caller);
        const isEn = user.settings?.language !== "he";
        const ttsOpts = getUserTtsOptions(user);

        if (req.body.Digits === "*") {
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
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
            const failMsg = isEn ? "Could not understand the podcast name. Returning to podcast menu." : "לא הצלחתי לשמוע את שם הפודקאסט. חוזר לתפריט.";
            await playInterruptible(r, failMsg, `${CONFIG.BASE_URL}/podcasts/menu`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
            return res.type("text/xml").send(r.toString());
        }

        console.log(`[Podcast] 🔍 [Call: ${req.body.CallSid}] Searching iTunes Podcasts for "${query}"`);
        const matches = await searchITunesPodcasts(query, 5);
        if (!matches || matches.length === 0) {
            const noneMsg = isEn ? `No podcasts found matching ${query}.` : `לא נמצאו פודקאסטים התואמים ל ${query}.`;
            await playInterruptible(r, noneMsg, `${CONFIG.BASE_URL}/podcasts/menu`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
            return res.type("text/xml").send(r.toString());
        }

        session.searchResults = matches;
        session.searchIndex = 0;
        r.redirect(`${CONFIG.BASE_URL}/podcasts/add-confirm`);
        return res.type("text/xml").send(r.toString());
    } catch (err) {
        console.error(`[Podcast] ❌ /process-add error:`, err.message);
        recordFailure("PODCAST_ADD", err.message, { callSid: req.body?.CallSid, path: req.originalUrl });
        r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
        return res.type("text/xml").send(r.toString());
    }
});

/**
 * Confirm iTunes Search Match: /podcasts/add-confirm & /podcasts/add-confirm-action
 */
router.all("/add-confirm", async (req, res) => {
    const r = new VoiceResponse();
    const session = getPodcastSession(req.body.CallSid);
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    const match = session.searchResults?.[session.searchIndex];
    if (!match) {
        r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
        return res.type("text/xml").send(r.toString());
    }

    const segments = isEn
        ? [
            { text: `Found ${match.title}${match.artist ? " by " + match.artist : ""}.`, voice: isHebrewText(match.title) ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
            { text: "Press 1 to save and open episodes, 6 for the next match, or Star to cancel.", voice: ttsOpts.english_voice }
        ]
        : [
            { text: `נמצא ${match.title}${match.artist ? " מאת " + match.artist : ""}.`, voice: isHebrewText(match.title) ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
            { text: "לחץ 1 לשמירה ופתיחת הפרקים, 6 לתוצאה הבאה, או כוכבית לביטול.", voice: ttsOpts.hebrew_voice }
        ];

    await gatherSegmentsOrSay(r, segments, `${CONFIG.BASE_URL}/podcasts/add-confirm-action`, 1, 10, ttsOpts);
    r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
    res.type("text/xml").send(r.toString());
});

router.all("/add-confirm-action", async (req, res) => {
    const r = new VoiceResponse();
    const session = getPodcastSession(req.body.CallSid);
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
        r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "6") {
        session.searchIndex = (session.searchIndex + 1) % session.searchResults.length;
        r.redirect(`${CONFIG.BASE_URL}/podcasts/add-confirm`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "1") {
        const chosen = session.searchResults[session.searchIndex];
        await addCustomPodcast(caller, chosen);
        const episodes = await getPodcastEpisodesByFeedUrl(chosen.feedUrl, chosen.title);
        if (!episodes || episodes.length === 0) {
            const errMsg = isEn ? "Saved show, but its RSS feed could not load right now." : "התוכנית נשמרה, אך לא ניתן לטעון פרקים כרגע.";
            await playInterruptible(r, errMsg, `${CONFIG.BASE_URL}/podcasts/menu`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
            return res.type("text/xml").send(r.toString());
        }
        session.podcastId = null;
        session.podcastTitle = chosen.title;
        session.feedUrl = chosen.feedUrl;
        session.episodes = episodes;
        session.epIndex = 0;

        const savedMsg = isEn ? "Saved to your shows." : "נשמר בתוכניות שלך.";
        await playInterruptible(r, savedMsg, `${CONFIG.BASE_URL}/podcasts/browse`, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/podcasts/browse`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/podcasts/add-confirm`);
    res.type("text/xml").send(r.toString());
});

/**
 * Custom Saved Podcasts Browser: /podcasts/custom-browse & /podcasts/custom-action
 */
router.all("/custom-browse", async (req, res) => {
    const r = new VoiceResponse();
    const session = getPodcastSession(req.body.CallSid);
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    const item = session.customList?.[session.customIndex];
    if (!item) {
        r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
        return res.type("text/xml").send(r.toString());
    }

    const segments = isEn
        ? [
            { text: `Saved show ${session.customIndex + 1}.`, voice: ttsOpts.english_voice },
            { text: item.title, voice: isHebrewText(item.title) ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
            { text: "Press 5 to open episodes, 6 for next, 4 for previous, 9 to remove, Star for podcast menu.", voice: ttsOpts.english_voice }
        ]
        : [
            { text: `תוכנית שמורה ${session.customIndex + 1}.`, voice: ttsOpts.hebrew_voice },
            { text: item.title, voice: isHebrewText(item.title) ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
            { text: "לחץ 5 לפרקים, 6 להבא, 4 לקודם, 9 להסרה, כוכבית לתפריט פודקאסטים.", voice: ttsOpts.hebrew_voice }
        ];

    await gatherSegmentsOrSay(r, segments, `${CONFIG.BASE_URL}/podcasts/custom-action`, 1, 10, ttsOpts);
    r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
    res.type("text/xml").send(r.toString());
});

router.all("/custom-action", async (req, res) => {
    const r = new VoiceResponse();
    const session = getPodcastSession(req.body.CallSid);
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const key = req.body.Digits;

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "*" || !session.customList?.length) {
        r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "6") {
        session.customIndex = (session.customIndex + 1) % session.customList.length;
        r.redirect(`${CONFIG.BASE_URL}/podcasts/custom-browse`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "4") {
        session.customIndex = (session.customIndex - 1 + session.customList.length) % session.customList.length;
        r.redirect(`${CONFIG.BASE_URL}/podcasts/custom-browse`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "9") {
        await removeCustomPodcast(caller, session.customIndex);
        session.customList = await getCustomPodcasts(caller);
        session.customIndex = 0;
        const msg = isEn ? "Show removed." : "התוכנית הוסרה.";
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/podcasts/custom-browse`, ttsOpts);
        r.redirect(session.customList.length > 0 ? `${CONFIG.BASE_URL}/podcasts/custom-browse` : `${CONFIG.BASE_URL}/podcasts/menu`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "5") {
        const chosen = session.customList[session.customIndex];
        const episodes = await getPodcastEpisodesByFeedUrl(chosen.feedUrl, chosen.title);
        if (!episodes || episodes.length === 0) {
            const errMsg = isEn ? "No episodes available for this show right now." : "אין פרקים זמינים לתוכנית זו כרגע.";
            await playInterruptible(r, errMsg, `${CONFIG.BASE_URL}/podcasts/custom-browse`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/podcasts/custom-browse`);
            return res.type("text/xml").send(r.toString());
        }
        session.podcastId = null;
        session.podcastTitle = chosen.title;
        session.feedUrl = chosen.feedUrl;
        session.episodes = episodes;
        session.epIndex = 0;
        r.redirect(`${CONFIG.BASE_URL}/podcasts/browse`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/podcasts/custom-browse`);
    res.type("text/xml").send(r.toString());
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
        const savedOffset = getProgressSeconds(user.podcast_progress?.[currentEp.guid]);

        // Non-blocking background pre-resolution + chunk pre-warm (saved offset or 0)
        if (currentEp.audioUrl) {
            const targetRaw = currentEp.resolvedUrl || currentEp.audioUrl;
            resolveDirectAudioUrl(targetRaw)
                .then((resolved) => {
                    currentEp.resolvedUrl = resolved;
                    prewarmPodcastChunk(resolved, savedOffset >= 15 ? savedOffset : 0, 1.0, 60);
                })
                .catch(() => {});
        }

        const epNum = session.epIndex + 1;
        const epTitle = currentEp.title || `Episode ${epNum}`;
        const forceHebrewTitle = isHebrewText(epTitle) || (session.podcastId && session.podcastId <= 5);
        const resumeLabel = savedOffset >= 15 ? formatOffsetSpeech(savedOffset, isEn) : "";

        const controlsText = isEn
            ? (resumeLabel
                ? `Saved at ${resumeLabel}. Press 1 to resume, 5 to start from beginning, 6 for next episode, 4 for previous, 8 for more details, Star for menu.`
                : "Press 5 to play, 6 for next episode, 4 for previous episode, 8 for more details, Star for menu.")
            : (resumeLabel
                ? `נעצרת ב-${resumeLabel}. לחץ 1 להמשך מהמקום, 5 להתחיל מהתחלה, 6 לפרק הבא, 4 לקודם, 8 לפרטים נוספים, כוכבית לתפריט.`
                : "לחץ 5 להאזנה, 6 לפרק הבא, 4 לקודם, 8 לפרטים נוספים, כוכבית לתפריט.");

        const segments = isEn
            ? [
                { text: `Episode ${epNum}.`, voice: ttsOpts.english_voice },
                { text: epTitle, voice: forceHebrewTitle ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
                { text: controlsText, voice: ttsOpts.english_voice }
            ]
            : [
                { text: `פרק ${epNum}.`, voice: ttsOpts.hebrew_voice },
                { text: epTitle, voice: forceHebrewTitle ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
                { text: controlsText, voice: ttsOpts.hebrew_voice }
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

        if (key === "#") {
            r.redirect(`${CONFIG.BASE_URL}/voice-command`);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "*") {
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
            return res.type("text/xml").send(r.toString());
        }

        if (!session.episodes || session.episodes.length === 0) {
            r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
            return res.type("text/xml").send(r.toString());
        }

        const currentEp = session.episodes[session.epIndex];

        if (key === "1") {
            const savedOffset = getProgressSeconds(user.podcast_progress?.[currentEp.guid]);
            console.log(`[Podcast] ▶️ [Call: ${req.body.CallSid}] Resuming episode "${currentEp.title}" at ${savedOffset}s`);
            startPodcastEpisodePlayback(req.body.CallSid, session, currentEp, r, savedOffset);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "5") {
            console.log(`[Podcast] ▶️ [Call: ${req.body.CallSid}] Playing episode from 0s: "${currentEp.title}"`);
            startPodcastEpisodePlayback(req.body.CallSid, session, currentEp, r, 0);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "8") {
            const rawDetails = currentEp.description || currentEp.title || "";
            const noDetails = isEn ? "No additional details available." : "אין פרטים נוספים לפרק זה.";
            const spokenDetails = rawDetails.trim() || noDetails;
            const useHebrewVoice = isHebrewText(spokenDetails) || (spokenDetails === rawDetails.trim() && session.podcastId && session.podcastId <= 5);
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
