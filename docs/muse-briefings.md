# Muse briefings prototype

This is phase 1 of adding Muse to Voice OS as a proactive bot: an authenticated
briefing inbox.

Muse (outside this server) prepares a short update, posts it to Voice OS, and
Voice OS plays pending briefings once when Daniel next calls in, before the main
menu. Briefings are stored in the existing `system_config` store, so they persist
in MongoDB when configured and fall back to the local JSON store otherwise.

This prototype does **not**:

- embed or call Muse from inside Voice OS;
- make outbound calls or send texts;
- push to GitHub or deploy to Render;
- change the existing Gemini voice-chat flow.

## Configuration

Briefings are enabled by default. Set this environment variable to disable the
call-in playback without deleting stored briefings:

```text
MUSE_BRIEFINGS_ENABLED=false
```

The admin API uses `MUSE_BRIEFING_SECRET` when set, otherwise the existing
`ADMIN_SECRET`. Send it only in the `x-admin-secret` header, never in a URL or
query string. If neither secret is configured, the API rejects requests. A
dedicated `MUSE_BRIEFING_SECRET` is recommended for production.

Each caller also has a `muse_briefings_enabled` user setting, defaulting to
`true`.

## Add a briefing

```bash
curl -X POST "$VOICE_OS_URL/admin/muse-briefings" \
  -H "Content-Type: application/json" \
  -H "x-admin-secret: $ADMIN_SECRET" \
  -d '{
    "title": "New Cleo Abram video",
    "text": "Cleo published a new Huge If True video. It is ready in your system when you want to listen.",
    "category": "cleo",
    "priority": 5,
    "dedupeKey": "cleo:VIDEO_ID",
    "ttlHours": 168
  }'
```

Fields:

- `title` (required, max 140 characters)
- `text` and/or `textHe` (at least one required, max 700 characters each)
- `category`: `general`, `future-tech`, `cleo`, `mcu`, `system`, or `idea`
- `priority`: `-10` to `10`; higher plays first
- `dedupeKey`: optional; a second unexpired briefing with the same key returns
  the existing one instead of creating a duplicate
- `ttlHours`: optional, 1 hour to 30 days; default 7 days
- `expiresAt`: optional explicit expiry instead of `ttlHours`

At most three briefings are claimed for one call. Claimed briefings are marked
delivered immediately, so menu loops and later calls do not repeat them.

## Inspect or remove briefings

```bash
curl "$VOICE_OS_URL/admin/muse-briefings" \
  -H "x-admin-secret: $ADMIN_SECRET"

curl -X DELETE "$VOICE_OS_URL/admin/muse-briefings/BRIEFING_ID" \
  -H "x-admin-secret: $ADMIN_SECRET"
```

Add `?includeDelivered=true` and/or `?includeExpired=true` to the list request
when debugging.

## Async Muse chat: menu 1 -> 7

In the AI menu, press `7` to leave a spoken message for Muse. Voice OS records
and transcribes it (Gemini is used only for transcription), stores it as a
pending task, and confirms on the call. Muse outside the server reads pending
tasks and replies; the reply is stored as a high-priority briefing and plays on
a later call.

Set `MUSE_CHAT_ENABLED=false` to disable menu 1 -> 7.

```bash
# List pending messages for Muse
curl "$VOICE_OS_URL/admin/muse-chat/tasks?status=pending" \
  -H "x-admin-secret: $MUSE_BRIEFING_SECRET"

# Reply to one task; this creates a briefing and marks the task answered
curl -X POST "$VOICE_OS_URL/admin/muse-chat/tasks/TASK_ID/reply" \
  -H "Content-Type: application/json" \
  -H "x-admin-secret: $MUSE_BRIEFING_SECRET" \
  -d '{"text":"Here is my reply for your next call."}'
```

Only verified callers can leave Muse messages. Task text is private and is
returned only through the authenticated admin API.

## Suggested next phases

1. **System watch:** Muse checks `/health` and authenticated failure logs on a
   schedule, then either posts a `system` briefing or prepares a code fix for
   Daniel's approval. No automatic deployment.
2. **Muse polling:** Muse checks pending Muse-chat tasks on a schedule so
   replies arrive without Daniel asking in the app first.
3. **Voice chat:** a live in-call Muse conversation needs a real supported
   integration path. Until then, Gemini chat remains Gemini chat rather than
   pretending to be Muse.

## Music history (read-only)

Daniel approved Muse reading his music history so briefings and recommendations
can match his taste. `GET /admin/muse-music-history` with the same
`x-admin-secret` header returns each verified caller's `music_history`,
`likes`, and `playlists` (phone numbers are masked to the last 4 digits).
It is read-only and changes nothing.
