import express from "express";
import twilio from "twilio";
import { CONFIG, isHebrewText } from "../config.js";
import {
    gatherPlayOrSay,
    playInterruptible,
    playSegmentsInterruptible,
    generateTTS,
    getUserTtsOptions,
    VOICES
} from "../services/tts.js";
import { recordFailure } from "../services/logger.js";
import {
    transcribeAudio,
    analyzeAudioIntent,
    chatWithGemini,
    summarizeChatSoFar
} from "../services/gemini.js";
import { liveExitTargets } from "../services/liveCall.js";
import {
    getUser,
    saveChatHistory,
    clearChatHistory,
    saveCurrentChatAsBookmark,
    deleteSavedChat,
    updateUserSettings
} from "../db.js";

const router = express.Router();
const VoiceResponse = twilio.twiml.VoiceResponse;

const chatSessions = new Map();

export function getChatSession(callSid) {
    if (!chatSessions.has(callSid)) {
        chatSessions.set(callSid, {
            activeTurns: [],
            currentTurnIndex: 0,
            pendingReplyText: "",
            pendingTtsFile: null,
            browseIndex: 0
        });
    }
    return chatSessions.get(callSid);
}

/**
 * Chat Main Menu: /chat/menu
 */
router.all("/menu", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";

    console.log(`[Chat] 🤖 [Call: ${req.body.CallSid}] Opening Chat Menu (Lang: ${isEn ? "English" : "Hebrew"})`);

    const prompt = isEn
        ? "AI Assistant. Press 1 for a new chat, 2 to continue recent chat, 3 for saved chats, 4 for settings, 5 for live real-time call, Star for main menu."
        : "שיחה עם בינה מלאכותית: 1 לשיחה חדשה, 2 להמשך שיחה מהיסטוריה, 3 לשיחות שמורות, 4 להגדרות, 5 לשיחה חיה בזמן אמת, כוכבית לתפריט הראשי.";

    await gatherPlayOrSay(
        r,
        prompt,
        `${CONFIG.BASE_URL}/chat/menu-action`,
        1,
        8,
        { voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice }
    );

    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

/**
 * Chat Menu Action
 */
router.all("/menu-action", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const session = getChatSession(req.body.CallSid);
    // "Continue where I left off" (/resume) jumps straight into "continue recent chat"
    const key = req.query.resume === "1" ? "2" : req.body.Digits;

    console.log(`[Chat] 🔘 [Call: ${req.body.CallSid}] Chat menu key: "${key}"`);

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "1") {
        // Start brand new chat via voice recording (Zero Twilio ASR cost)
        console.log(`[Chat] 🆕 [Call: ${req.body.CallSid}] Starting brand new chat session`);
        await clearChatHistory(caller);
        session.activeTurns = [];
        session.currentTurnIndex = 0;

        const speakPrompt = isEn ? "Speak after the tone. Press pound when finished." : "דבר לאחר הצפצוף, ולחץ סולמית לסיום.";
        await playInterruptible(r, speakPrompt, `${CONFIG.BASE_URL}/chat/record-prompt`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });

        r.record({
            action: `${CONFIG.BASE_URL}/chat/process-speech`,
            method: "POST",
            maxLength: 300,
            playBeep: true,
            timeout: 45,
            finishOnKey: "#"
        });
        return res.type("text/xml").send(r.toString());
    }

    if (key === "2") {
        // Continue chat from history
        const history = user.chat_history || [];
        if (history.length === 0) {
            console.log(`[Chat] ℹ️ [Call: ${req.body.CallSid}] No previous history found`);
            const noHistMsg = isEn ? "No previous chats found in history." : "אין שיחות קודמות בהיסטוריה.";
            await playInterruptible(r, noHistMsg, `${CONFIG.BASE_URL}/chat/menu`, {
                voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
            });
            r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
            return res.type("text/xml").send(r.toString());
        }

        console.log(`[Chat] 📜 [Call: ${req.body.CallSid}] Resuming chat with ${history.length} previous turns`);
        session.activeTurns = [...history];
        session.currentTurnIndex = Math.max(0, history.length - 1);

        const resumePrompt = isEn ? "Resuming previous chat. Speak after the tone, and press pound when finished." : "ממשיך שיחה קודמת. דבר לאחר הצפצוף, ולחץ סולמית לסיום.";
        await playInterruptible(r, resumePrompt, `${CONFIG.BASE_URL}/chat/record-prompt`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });

        r.record({
            action: `${CONFIG.BASE_URL}/chat/process-speech`,
            method: "POST",
            maxLength: 300,
            playBeep: true,
            timeout: 45,
            finishOnKey: "#"
        });
        return res.type("text/xml").send(r.toString());
    }

    if (key === "3") {
        // Saved chats
        const saved = user.saved_chats || [];
        if (saved.length === 0) {
            console.log(`[Chat] ℹ️ [Call: ${req.body.CallSid}] No saved chats found`);
            const noSavedMsg = isEn ? "No saved chats found." : "אין שיחות שמורות.";
            await playInterruptible(r, noSavedMsg, `${CONFIG.BASE_URL}/chat/menu`, {
                voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
            });
            r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
            return res.type("text/xml").send(r.toString());
        }
        session.browseIndex = 0;
        r.redirect(`${CONFIG.BASE_URL}/chat/browse-saved`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "4") {
        // Settings
        r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "5") {
        // Real-Time Conversation Mode (Twilio Media Streams <-> Gemini Live WebSocket)
        r.redirect(`${CONFIG.BASE_URL}/chat/live-call`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

async function downloadTwilioAudio(recordingUrl) {
    if (!recordingUrl) return null;
    const baseUri = recordingUrl.replace(/\.(mp3|wav)$/i, "");
    const candidateUrls = [
        `${baseUri}.wav`,
        `${baseUri}.mp3`,
        recordingUrl
    ];

    let headers = {};
    if (CONFIG.TWILIO_ACCOUNT_SID && CONFIG.TWILIO_AUTH_TOKEN) {
        headers["Authorization"] = "Basic " + Buffer.from(`${CONFIG.TWILIO_ACCOUNT_SID}:${CONFIG.TWILIO_AUTH_TOKEN}`).toString("base64");
    }

    for (let attempt = 1; attempt <= 5; attempt++) {
        for (const candidate of candidateUrls) {
            try {
                let res = await fetch(candidate, { headers });
                if (!res.ok && (res.status === 401 || res.status === 403)) {
                    res = await fetch(candidate);
                }
                if (res.ok) {
                    const buf = Buffer.from(await res.arrayBuffer());
                    if (buf.length > 500) {
                        const isWav = candidate.endsWith(".wav");
                        return {
                            data: buf.toString("base64"),
                            mimeType: isWav ? "audio/wav" : "audio/mp3"
                        };
                    }
                }
            } catch (e) {
                // proceed to next candidate
            }
        }
        if (attempt < 5) await new Promise(r => setTimeout(r, 600));
    }
    return null;
}

/**
 * Handle DTMF interrupts during record announcement prompt
 */
router.all("/record-prompt", (req, res) => {
    const r = new VoiceResponse();
    if (req.body.Digits === "*") {
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }
    r.record({
        action: `${CONFIG.BASE_URL}/chat/process-speech`,
        method: "POST",
        maxLength: 300,
        playBeep: true,
        timeout: 45,
        finishOnKey: "#"
    });
    res.type("text/xml").send(r.toString());
});

const chatQueue = new Map();

async function runChatTurnAsync(callSid, caller, recordingUrl, initialQueryText, user) {
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const session = getChatSession(callSid);

    chatQueue.set(callSid, { status: "pending", startTime: Date.now() });

    try {
        let queryText = initialQueryText || null;

        if (!queryText && recordingUrl) {
            console.log(`[Chat] 🎙️ [Call: ${callSid}] Speech recording received: ${recordingUrl}`);
            const audioPayload = await downloadTwilioAudio(recordingUrl);
            if (audioPayload) {
                queryText = await transcribeAudio(audioPayload.data, audioPayload.mimeType, user.settings?.model);
                if (!queryText) {
                    const intentData = await analyzeAudioIntent(audioPayload.data, user.settings?.model, audioPayload.mimeType);
                    if (intentData?.query) queryText = intentData.query;
                }
            }
        }

        if (!queryText) {
            console.warn(`[Chat] ⚠️ [Call: ${callSid}] Could not transcribe user speech.`);
            recordFailure("CHAT_ASR", "Could not transcribe Twilio recording", { callSid, path: "/chat/process-speech" });
            chatQueue.set(callSid, { status: "no_speech", startTime: Date.now() });
            return;
        }

        console.log(`[Chat] 🧠 [Call: ${callSid}] Query recognized: "${queryText}"`);
        const replyText = await chatWithGemini(caller, queryText);
        console.log(`[Chat] 💬 [Call: ${callSid}] Gemini replied: "${replyText.slice(0, 100)}..."`);

        const replyOpts = isHebrewText(replyText)
            ? { ...ttsOpts, voice: ttsOpts.hebrew_voice, isDynamic: true }
            : { ...ttsOpts, voice: ttsOpts.english_voice, isDynamic: true };
        const ttsFile = await generateTTS(replyText, replyOpts);

        session.pendingReplyText = replyText;
        session.pendingTtsFile = ttsFile;

        const freshUser = await getUser(caller);
        session.activeTurns = freshUser.chat_history || [];
        session.currentTurnIndex = Math.max(0, session.activeTurns.length - 1);

        chatQueue.set(callSid, { status: "done", startTime: Date.now() });
    } catch (err) {
        console.error(`[Chat] ❌ Async chat error:`, err.message);
        recordFailure("CHAT_GEMINI", err.message, { callSid, path: "/chat/process-speech" });
        chatQueue.set(callSid, { status: "error", startTime: Date.now() });
    }
}

/**
 * Process User Speech -> Background Queue (never breaches Twilio 15s timeout!)
 */
router.all("/process-speech", async (req, res) => {
    const r = new VoiceResponse();
    try {
        const caller = req.body.From;
        const callSid = req.body.CallSid;
        const user = await getUser(caller);
        const recordingUrl = req.body.RecordingUrl;
        const initialQuery = req.body.SpeechResult || req.body.TranscriptionText || null;

        if (req.body.Digits === "*") {
            r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
            return res.type("text/xml").send(r.toString());
        }

        runChatTurnAsync(callSid, caller, recordingUrl, initialQuery, user);
        r.redirect(`${CONFIG.BASE_URL}/chat/wait-loop`);
        return res.type("text/xml").send(r.toString());
    } catch (err) {
        console.error(`[Chat] ❌ /process-speech error:`, err.message);
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }
});

/**
 * Polling Loop while Gemini thinks & renders TTS: /chat/wait-loop
 */
router.all("/wait-loop", async (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const task = chatQueue.get(callSid);

    if (!task) {
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    // Fast-path: wait up to 5s inside this request to avoid unnecessary roundtrips
    for (let i = 0; i < 20; i++) {
        if (task.status !== "pending") break;
        await new Promise(resolve => setTimeout(resolve, 250));
    }

    if (task.status === "done") {
        chatQueue.delete(callSid);
        r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
        return res.type("text/xml").send(r.toString());
    }

    if (task.status === "no_speech") {
        chatQueue.delete(callSid);
        const retryPrompt = isEn
            ? "Could not understand speech. Speak after the tone, and press pound when finished."
            : "לא הצלחתי לזהות דיבור. אנא דבר לאחר הצפצוף, ולסיום לחץ סולמית.";
        await playInterruptible(r, retryPrompt, `${CONFIG.BASE_URL}/chat/record-prompt`, ttsOpts);
        r.record({
            action: `${CONFIG.BASE_URL}/chat/process-speech`,
            method: "POST",
            maxLength: 300,
            playBeep: true,
            timeout: 45,
            finishOnKey: "#"
        });
        return res.type("text/xml").send(r.toString());
    }

    if (task.status === "error" || (Date.now() - task.startTime > 35000)) {
        chatQueue.delete(callSid);
        const errMsg = isEn
            ? "I encountered a temporary issue. Please try asking again."
            : "נתקלתי בבעיה זמנית. אנא נסה שוב.";
        await playInterruptible(r, errMsg, `${CONFIG.BASE_URL}/chat/menu`, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    r.pause({ length: 1 });
    r.redirect(`${CONFIG.BASE_URL}/chat/wait-loop`);
    res.type("text/xml").send(r.toString());
});

/**
 * Play Model Reply + Gather Next Action
 */
router.all("/play-reply", async (req, res) => {
    const r = new VoiceResponse();
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const session = getChatSession(req.body.CallSid);

    const g = r.gather({
        input: "dtmf",
        numDigits: 1,
        finishOnKey: "",
        action: `${CONFIG.BASE_URL}/chat/post-reply-action`,
        method: "POST",
        timeout: 2
    });

    if (!session.pendingTtsFile && session.pendingReplyText) {
        const replyOpts = (isHebrewText(session.pendingReplyText) || !isEn)
            ? { ...getUserTtsOptions(user), voice: user.settings?.hebrew_voice || VOICES.HEBREW.Hila, isDynamic: true }
            : { ...getUserTtsOptions(user), voice: user.settings?.english_voice || VOICES.ENGLISH.Jenny, isDynamic: true };
        session.pendingTtsFile = await generateTTS(session.pendingReplyText, replyOpts);
    }

    if (session.pendingTtsFile) {
        g.play(`${CONFIG.BASE_URL}/audio/${session.pendingTtsFile}`);
    }

    // Controls prompt
    const ctrlPrompt = isEn
        ? "1 to continue, 3 to save, 4 for previous turn, 6 for next turn, 7 for summary, Star for menu."
        : "1 להמשך, 3 לשמירה, 4 לקודם, 6 להבא, 7 לסיכום, כוכבית לתפריט.";

    await gatherPlayOrSay(
        r,
        ctrlPrompt,
        `${CONFIG.BASE_URL}/chat/post-reply-action`,
        1,
        8,
        { voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice }
    );

    r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
    res.type("text/xml").send(r.toString());
});

/**
 * Controls After Reply (1=Continue, 3=Save, 4=Repeat Prev, 6=Repeat Next, 7=Summary, *=Menu)
 */
router.all("/post-reply-action", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const session = getChatSession(req.body.CallSid);
    const key = req.body.Digits;

    console.log(`[Chat] 🔘 [Call: ${req.body.CallSid}] Post-reply action key: "${key}"`);

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "*") {
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "1") {
        // Continue chat via voice recording (Zero Twilio ASR cost)
        const speakPrompt = isEn ? "Speak after the tone. Press pound when finished." : "דבר לאחר הצפצוף, ולחץ סולמית לסיום.";
        await playInterruptible(r, speakPrompt, `${CONFIG.BASE_URL}/chat/record-prompt`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });

        r.record({
            action: `${CONFIG.BASE_URL}/chat/process-speech`,
            method: "POST",
            maxLength: 300,
            playBeep: true,
            timeout: 45,
            finishOnKey: "#"
        });
        return res.type("text/xml").send(r.toString());
    }

    if (key === "3") {
        // Save current chat session
        const title = session.activeTurns[0]?.parts[0]?.text?.slice(0, 30) || (isEn ? "Saved Chat" : "שיחה שמורה");
        await saveCurrentChatAsBookmark(caller, title);
        console.log(`[Chat] 💾 [Call: ${req.body.CallSid}] Chat bookmarked: "${title}"`);
        const savedMsg = isEn ? "Chat saved successfully." : "השיחה נשמרה בהצלחה.";
        await playInterruptible(r, savedMsg, `${CONFIG.BASE_URL}/chat/play-reply`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "4") {
        // Replay previous model response
        const modelTurns = (session.activeTurns || []).filter(t => t.role === "model");
        if (session.currentTurnIndex > 0) session.currentTurnIndex--;
        const turn = modelTurns[session.currentTurnIndex] || modelTurns[modelTurns.length - 1];
        if (turn) {
            session.pendingReplyText = turn.parts[0]?.text || "";
            session.pendingTtsFile = await generateTTS(session.pendingReplyText, {
                voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
            });
        }
        r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "6") {
        // Replay next model response
        const modelTurns = (session.activeTurns || []).filter(t => t.role === "model");
        if (session.currentTurnIndex < modelTurns.length - 1) session.currentTurnIndex++;
        const turn = modelTurns[session.currentTurnIndex];
        if (turn) {
            session.pendingReplyText = turn.parts[0]?.text || "";
            session.pendingTtsFile = await generateTTS(session.pendingReplyText, {
                voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
            });
        }
        r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "7") {
        // Quick 15-second summary
        console.log(`[Chat] 📝 [Call: ${req.body.CallSid}] Generating quick chat summary`);
        const summary = await summarizeChatSoFar(caller);
        session.pendingReplyText = summary;
        session.pendingTtsFile = await generateTTS(summary, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
    res.type("text/xml").send(r.toString());
});

/**
 * Browse Saved Chats
 */
router.all("/browse-saved", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const session = getChatSession(req.body.CallSid);

    const saved = user.saved_chats || [];
    if (saved.length === 0) {
        const noSavedMsg = isEn ? "No saved chats." : "אין שיחות שמורות.";
        await playInterruptible(r, noSavedMsg, `${CONFIG.BASE_URL}/chat/menu`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    const current = saved[session.browseIndex];
    const prompt = isEn
        ? `Saved chat: ${current.title}. Press 5 to continue this chat, 6 for next, 4 for previous, 9 to delete, Star to return.`
        : `שיחה שמורה: ${current.title}. לחץ 5 להמשך שיחה זו, 6 להבאה, 4 לקודמת, 9 למחיקה, כוכבית לחזרה.`;

    await gatherPlayOrSay(
        r,
        prompt,
        `${CONFIG.BASE_URL}/chat/saved-action`,
        1,
        10,
        { voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice }
    );

    r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
    res.type("text/xml").send(r.toString());
});

/**
 * Saved Chat Action
 */
router.all("/saved-action", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const session = getChatSession(req.body.CallSid);
    const key = req.body.Digits;

    const saved = user.saved_chats || [];

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "*") {
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "5") {
        // Resume saved chat
        const target = saved[session.browseIndex];
        if (target && target.turns) {
            console.log(`[Chat] 📂 [Call: ${req.body.CallSid}] Resuming saved chat: "${target.title}"`);
            await clearChatHistory(caller);
            for (const t of target.turns) {
                await saveChatHistory(caller, t.role, t.parts[0]?.text);
            }
            session.activeTurns = [...target.turns];
            const speakPrompt = isEn ? "Resuming saved conversation. Speak after the tone, and press pound when finished." : "ממשיך שיחה זו. דבר לאחר הצפצוף, ולחץ סולמית לסיום.";
            await playInterruptible(r, speakPrompt, `${CONFIG.BASE_URL}/chat/record-prompt`, {
                voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
            });
            r.record({
                action: `${CONFIG.BASE_URL}/chat/process-speech`,
                method: "POST",
                maxLength: 300,
                playBeep: true,
                timeout: 45,
                finishOnKey: "#"
            });
            return res.type("text/xml").send(r.toString());
        }
    }

    if (key === "6") {
        if (session.browseIndex < saved.length - 1) session.browseIndex++;
        r.redirect(`${CONFIG.BASE_URL}/chat/browse-saved`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "4") {
        if (session.browseIndex > 0) session.browseIndex--;
        r.redirect(`${CONFIG.BASE_URL}/chat/browse-saved`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "9") {
        // Delete saved chat
        await deleteSavedChat(caller, session.browseIndex);
        session.browseIndex = 0;
        console.log(`[Chat] 🗑️ [Call: ${req.body.CallSid}] Deleted saved chat at index ${session.browseIndex}`);
        const delMsg = isEn ? "Chat deleted." : "השיחה נמחקה.";
        await playInterruptible(r, delMsg, `${CONFIG.BASE_URL}/chat/browse-saved`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/chat/browse-saved`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/chat/browse-saved`);
    res.type("text/xml").send(r.toString());
});

/**
 * Settings Menu: /chat/settings
 */
router.all("/settings", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";

    console.log(`[Settings] ⚙️ [Call: ${req.body.CallSid}] Opening Settings Menu`);

    const prompt = isEn
        ? "Settings: Press 1 for English voice, 2 for AI model, 3 for persona style, 4 for speech speed, 5 to change language, 6 for Hebrew voice, Star to return."
        : "הגדרות: 1 לקול בעברית, 2 לבחירת מודל בינה מלאכותית, 3 לסגנון שיחה, 4 לקצב דיבור, 5 להחלפת שפה, 6 לקול באנגלית, כוכבית לחזרה.";

    await gatherPlayOrSay(
        r,
        prompt,
        `${CONFIG.BASE_URL}/chat/settings-action`,
        1,
        8,
        { voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice }
    );

    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

/**
 * Shared helper for toggling English or Hebrew voice cleanly in Settings
 */
async function handleVoiceToggle(caller, user, isEn, targetLang, r) {
    const ttsOpts = getUserTtsOptions(user);
    if (targetLang === "en") {
        const current = user.settings?.english_voice || VOICES.ENGLISH.Jenny;
        const next = current === VOICES.ENGLISH.Jenny ? VOICES.ENGLISH.Christopher : VOICES.ENGLISH.Jenny;
        await updateUserSettings(caller, { english_voice: next });
        const label = next === VOICES.ENGLISH.Jenny ? "Jenny" : "Christopher";
        console.log(`[Settings] English voice changed to ${label}`);
        if (isEn) {
            await playInterruptible(r, `English voice set to ${label}.`, `${CONFIG.BASE_URL}/chat/settings`, { ...ttsOpts, voice: next });
        } else {
            await playSegmentsInterruptible(
                r,
                [{ text: "הקול באנגלית הוגדר ל", voice: ttsOpts.hebrew_voice }, { text: label, voice: next }],
                `${CONFIG.BASE_URL}/chat/settings`,
                ttsOpts
            );
        }
        return;
    }

    const current = user.settings?.hebrew_voice || VOICES.HEBREW.Hila;
    const next = current === VOICES.HEBREW.Hila ? VOICES.HEBREW.Avri : VOICES.HEBREW.Hila;
    await updateUserSettings(caller, { hebrew_voice: next });
    const labelHe = next === VOICES.HEBREW.Hila ? "הילה" : "אברי";
    console.log(`[Settings] Hebrew voice changed to ${labelHe}`);
    if (isEn) {
        await playSegmentsInterruptible(
            r,
            [{ text: "Hebrew voice set to", voice: ttsOpts.english_voice }, { text: labelHe, voice: next }],
            `${CONFIG.BASE_URL}/chat/settings`,
            ttsOpts
        );
    } else {
        await playInterruptible(r, `הקול בעברית הוגדר לקול של ${labelHe}.`, `${CONFIG.BASE_URL}/chat/settings`, { ...ttsOpts, voice: next });
    }
}

/**
 * Settings Action Router
 */
router.all("/settings-action", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const key = req.body.Digits;

    console.log(`[Settings] 🔘 [Call: ${req.body.CallSid}] Settings key: "${key}"`);

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "1") {
        await handleVoiceToggle(caller, user, isEn, isEn ? "en" : "he", r);
        r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "6") {
        // Configure secondary voice (Hebrew voice when main menu is English, English voice when Hebrew)
        await handleVoiceToggle(caller, user, isEn, isEn ? "he" : "en", r);
        r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "2") {
        // AI Model Selection Sub-menu
        r.redirect(`${CONFIG.BASE_URL}/chat/models-menu`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "3") {
        // Prompt preset toggle (default -> tutor -> brief)
        const currentPreset = user.settings?.system_prompt_preset || "default";
        const nextPreset = currentPreset === "default" ? "tutor" : (currentPreset === "tutor" ? "brief" : "default");
        await updateUserSettings(caller, { system_prompt_preset: nextPreset });
        console.log(`[Settings] Persona preset changed to ${nextPreset}`);
        const msg = isEn ? `Persona style set to ${nextPreset}.` : `סגנון השיחה הוגדר ל-${nextPreset}.`;
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/chat/settings`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "4") {
        // TTS Speed toggle (+0% -> +20% -> +35%)
        const currentSpeed = user.settings?.tts_speed || "+0%";
        const nextSpeed = currentSpeed === "+0%" ? "+20%" : (currentSpeed === "+20%" ? "+35%" : "+0%");
        await updateUserSettings(caller, { tts_speed: nextSpeed });
        console.log(`[Settings] Speech rate changed to ${nextSpeed}`);
        const msg = isEn ? `Speech speed set to ${nextSpeed}.` : `קצב הדיבור הוגדר ל-${nextSpeed}.`;
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/chat/settings`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice,
            rate: nextSpeed
        });
        r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "5") {
        // Language Toggle (English <-> Hebrew)
        const newLang = isEn ? "he" : "en";
        await updateUserSettings(caller, { language: newLang });
        console.log(`[Settings] 🌐 System language toggled to: ${newLang === "en" ? "English" : "Hebrew"}`);
        if (newLang === "en") {
            await playInterruptible(r, "Language set to English.", `${CONFIG.BASE_URL}/chat/settings`, {
                voice: user.settings?.english_voice || VOICES.ENGLISH.Jenny
            });
        } else {
            await playInterruptible(r, "השפה הוגדרה בהצלחה לעברית.", `${CONFIG.BASE_URL}/chat/settings`, {
                voice: user.settings?.hebrew_voice || VOICES.HEBREW.Hila
            });
        }
        r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

/**
 * AI Model Selection Sub-menu: /chat/models-menu
 */
router.all("/models-menu", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const currentModel = user.settings?.model || "gemini-2.5-flash";

    console.log(`[Settings] 🤖 [Call: ${req.body.CallSid}] Opening Model Menu (Current: ${currentModel})`);

    const prompt = isEn
        ? `AI Model Menu. Current model is ${currentModel}. Press 1 for Gemini 2.5 Flash, 2 for Gemini 2.5 Flash Lite, 3 for Gemini Flash Latest, Star to return.`
        : `תפריט מודלים. המודל הנוכחי הוא ${currentModel}. לחץ 1 לג'מיני 2.5 פלאש, 2 לג'מיני 2.5 פלאש לייט, 3 לג'מיני פלאש עדכני, כוכבית לחזרה.`;

    await gatherPlayOrSay(
        r,
        prompt,
        `${CONFIG.BASE_URL}/chat/models-action`,
        1,
        8,
        { voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice }
    );

    r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
    res.type("text/xml").send(r.toString());
});

/**
 * AI Model Selection Action: /chat/models-action
 */
router.all("/models-action", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const key = req.body.Digits;

    console.log(`[Settings] 🔘 [Call: ${req.body.CallSid}] Model selected key: "${key}"`);

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "*") {
        r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
        return res.type("text/xml").send(r.toString());
    }

    const modelMap = {
        "1": "gemini-2.5-flash",
        "2": "gemini-2.5-flash-lite",
        "3": "gemini-flash-latest"
    };

    const selectedModel = modelMap[key];
    if (selectedModel) {
        await updateUserSettings(caller, { model: selectedModel });
        console.log(`[Settings] ✅ Model updated to: ${selectedModel}`);
        const msg = isEn ? `Model set to ${selectedModel}.` : `המודל הוגדר ל-${selectedModel}.`;
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/chat/settings`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });
    }

    r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
    res.type("text/xml").send(r.toString());
});

/**
 * Real-Time Gemini Live Conversation Mode (Twilio Media Streams)
 */
router.all("/live-call", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From || "";
    const callSid = req.body.CallSid || "";
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    const wsBase = CONFIG.BASE_URL.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
    const wsUrl = `${wsBase}/media-stream?caller=${encodeURIComponent(caller)}&callSid=${encodeURIComponent(callSid)}`;

    const intro = isEn
        ? "Connecting live voice mode. Start speaking anytime, interrupt whenever you want, and press star when finished."
        : "מתחבר לשיחה חיה בזמן אמת. דבר חופשי בכל רגע, והקש כוכבית לסיום.";
    const ttsFile = await generateTTS(intro, { ...ttsOpts, isDynamic: false });
    if (ttsFile) {
        r.play(`${CONFIG.BASE_URL}/audio/${ttsFile}`);
    }

    const connect = r.connect();
    connect.stream({ url: wsUrl });

    r.redirect(`${CONFIG.BASE_URL}/chat/live-exit`);
    res.type("text/xml").send(r.toString());
});

router.all("/live-exit", (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const target = (callSid && liveExitTargets.get(callSid)) || "/chat/menu";
    if (callSid) liveExitTargets.delete(callSid);
    r.redirect(`${CONFIG.BASE_URL}${target}`);
    res.type("text/xml").send(r.toString());
});

export default router;
