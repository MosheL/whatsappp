# WhatsApp UI Server

A headless WhatsApp client with a web UI, built on [Baileys](https://github.com/WhiskeySockets/baileys) (WhatsApp Web protocol implementation). Uses Redis for state persistence and serves a Vue 3 frontend.

## Architecture

```
whatsapp/
├── src/                    # Server-side (Node.js, TypeScript)
│   ├── index.ts            # HTTP server, routing, WebSocket
│   ├── bot.ts              # Core bot logic (Baileys connection, message processing)
│   ├── contact-cache.ts    # Contact/LID cache, presence/typing, sender display
│   ├── message-store.ts    # Message persistence in Redis
│   ├── message-processor.ts# Pure message parsing utilities
│   └── chat-store.ts       # Chat cache, message patching, call events
├── web/src/                # Client-side (Vue 3)
│   ├── App.vue             # Root component
│   ├── ChatList.vue        # Chat list sidebar
│   ├── ChatThread.vue      # Message thread view
│   ├── helpers.js          # Formatting utilities
│   ├── main.js             # Vue app entry
│   └── composables/        # Vue composables
├── test/                   # Tests
│   ├── api.test.ts         # API endpoint tests
│   ├── contact-cache.test.ts
│   ├── message-store.test.ts
│   ├── e2e.live.test.ts    # End-to-end live tests
│   └── E2E.md              # E2E test docs
└── web/public/             # Static assets (service worker)
```

### Data flow

```
WhatsApp Web (Baileys)
    ↓ (raw events: messages.upsert, presence.update, contacts.upsert, etc.)
bot.ts
    ├── recordBaileysMessage() → UiMessage
    │   ├── message-processor.ts (parse WA message → text, type, media, interactive data)
    │   ├── contact-cache.ts    (resolve sender name, LID→phone)
    │   └── message-store.ts    (persist to Redis)
    │
    ├── recordUiMessage() → store in memory + emit to UI via WebSocket
    │
    ├── presence.update handler
    │   └── contact-cache.ts (processPresenceData → typing indicator)
    │
    ├── contacts.upsert handler
    │   └── contact-cache.ts (rememberContact → cache + Redis)
    │
    └── chat.upsert handler
        └── chat-store.ts (upsertChatFromBaileys → cache + Redis)

WebSocket → Web UI (Vue)
    ↓
ChatList.vue / ChatThread.vue
    └── helpers.js (formatTime, formatDateFull, formatLastSeen)
```

## Key concepts

### Contacts & LIDs
WhatsApp uses **LID** (Login ID) identifiers (`13104096235587@lid`) alongside phone numbers (`972508849403@s.whatsapp.net`).  
`contact-cache.ts` handles:
- LID→phone mapping (`lidToPhone` Map)
- Reverse lookup: find contact by phone → find its LID
- `rememberContact()` — stores contact under all its IDs, preserves names
- `contactForJid()` — looks up by phone or LID, falls back to reverse LID lookup
- `senderDisplayName()` — resolves sender name for messages (excludes `remoteJid` for groups)
- `isMaskedPhoneName()` — rejects **masked numbers** (`+972∙∙∙∙∙∙∙29`, also `•`/`●`/`…` variants). WhatsApp sends these as `verifiedName`/`notify`/pushName for some business and hidden-number accounts: the number is a phone number with its middle hidden, not a name. It is therefore skipped by `contactName()`/`whatsappName()`, `senderDisplayName()`, `enrichChat()` and `chat-store` naming, so the real number we already know (the participant/chat JID) is shown instead of a redacted one
- `processPresenceData()` — typing indicators in groups (shows contact name, not number)

### Undecryptable messages
Baileys does not throw when an incoming message cannot be decrypted (missing
Signal session, or a group sender key that was never received — `No session
found to decrypt message`, `skmsg`/`pkmsg`). It hands the envelope on with
`messageStubType: CIPHERTEXT`, `message: undefined` and the reason in
`messageStubParameters`, having asked the sender to re-encrypt.

`recordBaileysMessage()` keeps those as a placeholder (`text` says so, and
`undecrypted` holds the reason) under the **real message id**, instead of dropping
them. When the retry arrives with the same id it is merged over the placeholder
and pushed to open clients as a `message-update`, so the gap heals itself. A
placeholder that never heals is visible evidence that WhatsApp refused to
re-send the ciphertext — not a silently swallowed message.

`recordUiMessage()` never ties the WebSocket event to chat enrichment: if
`ensureChatMeta()` fails or refuses the JID, the message is still emitted (with a
minimal chat stub) and still counted. Deleting `sender-key*` records on a group
decryption failure is deliberately **not** done — the sender keys are the only
material that can decrypt that group, and wiping them (for every author) turns one
transient failure into a permanent one.

### LID-addressed chats
`shouldIgnoreUiJid()` filters only `status@broadcast` and `@newsletter`.
`@lid` JIDs are real conversations: WhatsApp addresses a growing share of 1:1
chats by LID, and omits `remoteJidAlt`/`senderAlt` when the phone number may not
be disclosed. Such a chat is kept, displayed by its LID digits
(`lidNumber()`/`displayJid`), and folded into the phone-number chat by
`mergeChatJid()` → `MessageStore.mergeMessageStore()` as soon as a mapping is
learned (history sync, contact sync, or an envelope carrying both JIDs).

### Messages
- Raw Baileys `WAMessage` → `UiMessage` via `recordBaileysMessage()`
- Stored in Redis as JSON payloads, indexed by timestamp in sorted sets
- `message-store.ts` handles persistence, retrieval, trimming, media caching
- `message-processor.ts` parses message content (text, images, video, audio, documents, view-once, calls, interactive buttons/lists/templates)

#### Text formatting
Outgoing and incoming text is rendered by `web/src/message-renderer.js → formatMessageText()`. The renderer supports:

| Source | Renders as |
| --- | --- |
| `*bold*` | **bold** (`<strong>`) |
| `~struck~` | ~~struck~~ (`<del>`) |
| `*bold ~strike~*` | combined bold + strike |
| ``` ```monospace``` ``` | `monospace` (literal `<code class="mono">`; inner `*`/`~`/links are not parsed) |
| `https://example.com` / `www.example.com` | regular http(s) link |
| `wa.me/123…` / `chat.whatsapp.com/CODE` / `whatsapp.com/…` | WhatsApp link, no scheme needed (`href` is rewritten to `https://…`) |
| `user@example.com` | `mailto:` link |
| `@[972501234567\|Alice]` / `@972501234567` | mention (resolved in `App.vue → onMentionClick`) |
| `@someone` (no TLD) | plain mention |

Overlap resolution: emails beat mentions, URLs beat emails, WhatsApp link regex runs independently. The same parser is used by both the message bubble (`ChatThread.vue`) and the chat-list preview (`messagePreview`).

#### Editing sent messages
Outgoing (`fromMe`) text messages can be edited from the bubble's ⋯ menu (**ערוך**). The composer switches to edit mode — same `<textarea>`, prefilled with the current text and a cancel strip — and **ערוך** submits `POST /api/edit-message` → `bot.editMessage()`, which sends WhatsApp's `{ edit: key, text }` and patches the stored message (`text` + `edited: true`) so every browser updates live. The `נערך` label is shown on the bubble.

WhatsApp only accepts an edit within **15 minutes** of the original message. Baileys relays `{ edit }` and resolves without confirming server acceptance, so this window is enforced on both sides via `message-utils.ts → isMessageEditable()` / `MESSAGE_EDIT_WINDOW_MS`: the menu hides **ערוך** for older messages, and `bot.editMessage()` refuses before sending, so an expired edit can never be relayed and then marked edited locally. The server is authoritative if the clocks disagree, and the error is surfaced in the composer.

#### Deleting messages
WhatsApp has two kinds of delete, handled differently:

- **Delete for everyone** (delete in the group) keeps a **tombstone**: the message stays, flagged `deleted` (`deletedAt` / `deletedBy`), and renders as **הודעה נמחקה**. It arrives as a `protocolMessage` REVOKE upsert (`bot.deletedMessagePatch()`) or as a `messages.update` entry with `message: null` / `messageStubType: 'REVOKE'` (the usual path on linked devices). Both go through `updateStoredMessage()`.
- **Delete for me** (delete locally, synced across our own devices through app state) is **removed entirely** from memory and Redis. Baileys emits a `messages.delete` event; `bot.removeStoredMessage()` drops the in-memory entry, the Redis payload, the timestamp index and the cached media, recomputes the chat preview when it was the last message, and emits a `message-remove` WebSocket event so open clients splice it out of the thread.

In the UI, the bubble menu's **מחק** deletes for everyone (revoke + local tombstone, as WhatsApp shows it). A local delete — `POST /api/delete-message` with `{ local: true }`, removing it from memory and Redis with no revoke — is available two ways:

- **Shift+click** the **מחק** button, or press **Shift+Delete** on the hovered message / the one whose action menu is open.
- For a message that is already a tombstone, the button becomes **הסר** and a plain click removes the placeholder locally (a remote revoke would be meaningless).

#### Sharing a message by drag
Dragging a message bubble (or its media) from the thread onto a chat in the sidebar sends it to that chat. The drop is a **share in place**: the sidebar chat is highlighted as the drop target, but the open conversation is never switched and no navigation happens on drop — the user keeps reading the chat they started from.

- **Text / media message** → `POST /api/forward-message` with the dragged message's `jid`/`id` and the dropped chat as `targetJid`, followed by a `ההודעה הועברה אל <name>` toast. The forwarded bubble is only appended to the thread when the target *is* the open chat.
- **Media file** → the blob is fetched into a `File` and staged in the upload modal with `shareTargetJid` set, so the modal shows the destination (`נשלח אל: <name>`) and `POST /api/send-file` goes to that chat. The composer draft and text of the open chat are left untouched (the caption starts empty, and `text` is only cleared when the files go to the open chat), and the in-composer upload strip names the destination. The target is cleared on close, on success, and kept on failure so a retry cannot land in a different chat.
- **OS files** dropped on a chat follow the same staging path — the modal always shows where the files will go.

#### Status tick tooltip
The ticks next to an outgoing message's time (`StatusTick.vue`) carry a hover `title` built by `message-renderer.js → messageStatusTitle()`:

- **1:1 chat** — the moment the message reached its current state: the read time (`readTimestamp`/`playedTimestamp`), else the delivery time (`receiptTimestamp`/`deliveryTimestamp`), else `statusTimestamp`, else the send time. Shown as `HH:MM` when it happened today and as a short date (`DD.MM.YY`) before that (`helpers.js → formatStatusTime()`).
- **Group chat** — `נקרא על ידי: <names>`, the participants whose receipts carry a read/played timestamp (own devices excluded, one entry per participant, capped at 6 with `ועוד N`). Receipt protobufs only carry JIDs, so names are resolved through a JID → name index built in `App.vue` from the address book (`/api/contacts`) plus the open group's participants (`/api/group-participants`); unmapped entries fall back to `+<phone>` and unmapped `@lid` ids are omitted.

Direct (1:1) chats never get receipt objects — Baileys only emits `message-receipt.update` for groups. Their delivery/read updates arrive as `messages.update` entries `{ status, messageTimestamp }`, so `chat-store.ts → normalizeMessagePatch()` captures that moment on the message as `statusTimestamp` (ms, folded from `messageTimestamp`) and drops the raw field; `mergeMessagePatch()` refuses to rewind it when a stale update arrives after a further state, and the tooltip prefers it over the send time. `normalizeTimestamp()` handles epoch seconds, epoch milliseconds and `Long`-like objects.

Receipt timestamps are epoch seconds on the wire and normalized to milliseconds (`receiptTime()`), which also accepts already-millisecond values.

Readers are deduplicated by participant identity, never by display name: a receipt with a phone JID keys on the phone digits, a LID-only receipt keys on the LID and maps through the index's `LID_PHONE_MAP` (built from group participants that carry both `jid` and `phoneNumber`), so two different people who share a name both appear and the `ועוד N` count stays correct. Unnamed participants (the server's `Unknown participant` placeholder) are not treated as a name: the placeholder is skipped when building/resolving the index and such readers fall back to `+<phone>`.

#### Interactive messages
WhatsApp Cloud API / native-flow interactive messages (templates, buttons, lists, and `interactiveMessage`) are parsed by `message-processor.ts → messageInteractiveData()` into an `InteractiveData` block on the `UiMessage`, and rendered by `ChatThread.vue` with clickable buttons. Native-flow buttons carry their payload as a `buttonParamsJson` JSON string; the parser decodes it per button type:

| Button `name` | Parsed into | Rendered as |
| --- | --- | --- |
| `cta_url` | `type: 'url'`, `url`, `display_text` | clickable link opening in a new tab |
| `call_action` | `type: 'call'`, `phone`, `display_text` | `tel:` link |
| `copy_code` | `type: 'copy_code'`, `code`/`copy_code`, `display_text` | button that copies `code` to clipboard |
| `otp_select` | `type: 'otp'`, `display_text`/`text` | passive button (autofill only works on WhatsApp itself) |
| `quick_reply` | `type: 'quick_reply'`, `id`, `display_text` | disabled button (display only) |

The interactive **body** is rendered through the same `formatMessageText()` parser, so `*bold*`, links, and emails inside the body are formatted. Replies to interactive messages (`interactiveResponseMessage`, e.g. a CTA button tap) are extracted as plain text via `messageText()` and shown as a normal text message.

#### OTP messages (API authentication templates)
Automatic one-time-password messages sent through the WhatsApp Business API ("*123-456* is your verification code" auth templates) are fully supported. `message-processor.ts → messageOtpData()` extracts an `OtpData { code, otpType? }` block on the `UiMessage` from, in order:

1. the `copy_code` native-flow button params (`copy_code`/`code`),
2. the code echoed in the body wrapped in bold markers (`*123-456*`),
3. a standalone 3-4+3 or 4-8 digit number in the body of an autofill-only template (with `otp_select` button).

The thread renders a prominent, click-to-copy code chip above the message body. Regular text messages containing numbers are never flagged as OTP — extraction only applies to `interactiveMessage` auth-template payloads.

#### Unsupported messages
Message types the UI has no dedicated renderer for (e.g. `orderMessage`, `productMessage`, `groupInviteMessage`, `eventMessage`) are shown as a styled **"הודעה לא נתמכת"** placeholder instead of a blank bubble or a raw type string. Detection lives in `web/src/message-renderer.js → isUnsupportedMessage()`: a message is unsupported only when it has no renderable content (no text, media, contact, `interactiveData`, call, view-once, link preview, location, or OTP code) **and** its `type` is outside the supported set. Deleted messages are never flagged (they keep their own placeholder). The server-side chat-list previews (`bot.ts` and `chat-store.ts → updateChatFromEditedMessage()`) likewise fall back to `"הודעה לא נתמכת"` for these messages instead of leaking the raw protobuf type.

#### Wrapped content (`associatedChildMessage`, ephemeral, view-once)
Several WhatsApp payloads nest the real content one level down. `message-processor.ts → getMessageContent()` peels `ephemeralMessage`, `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `documentWithCaptionMessage` and `associatedChildMessage` before parsing, so the inner text/media is what gets rendered. `associatedChildMessage` is the wrapper WhatsApp uses for album items, the HD copy of a photo/video (paired media), motion-photo clips and edits of those — without peeling it the message carries no text/media and would land in the unsupported placeholder.

HD media arrives as two messages: the standard copy, then the HD copy linked to it by `messageContextInfo.messageAssociation` (`HD_*_DUAL_UPLOAD` + `parentMessageKey`). `bot.ts → hdChildPatch()` treats that copy as an upgrade of the stored parent — the parent keeps its single bubble and its `raw` payload is replaced with the HD copy, which is what the media downloader reads. Album items and motion-photo clips share the wrapper but have no HD association, so they stay separate messages.

#### Transcription (audio & video)
Audio and video messages expose a **תמלול** button in the UI. It calls
`POST /api/transcribe` → `bot.transcribeMessage()`, which downloads the media
(the server extracts the video's audio track itself), posts it to the
configured transcription service, and attaches the result to the message as
`UiMessage.transcript`. The transcript is persisted in Redis inside the message
payload, so it survives reloads and is pushed live to every browser via a
`message-update` WebSocket event.

- Incoming **audio** is transcribed automatically; **video** (and re-running an
audio transcription) is triggered from the bubble's button.
- The service URL is configurable and resolved as: request `url` →
  `TRANSCRIBE_URL` → `http://${TRANSCRIBE_HOST || REDIS_HOST}:${TRANSCRIBE_PORT || 8000}/transcribe`
  (see `bot.ts → transcribeEndpoint()` / `transcribeModel()`). The `POST /api/transcribe`
  body may carry `url`/`model` to target a specific instance (e.g. a CPU vs GPU server).
- The request is `{ type: 'blob', data: <base64>, model }`; the same shape works for
  audio and video.

#### Read-only groups
An **announcement** group (`announce: true` from WhatsApp) where the linked account
is **not** an admin can only be read, not posted to. `contact-cache.ts → groupReadOnly()`
detects this and stores `UiChat.readOnly = true` (refreshed on group metadata,
`groups.update` and `group-participants.update`).

- In a read-only group the transcript is **stored on the message only** — the
  `📝 מתמלל... / 📝 תמלול:` replies are skipped (both the automatic audio flow and
  the button), since sending would fail.
- The composer `<textarea>`, attach/contact/emoji buttons and send button are
  disabled client-side, with a hint that only admins can post.

#### Group name & photo
Both are edited from the chat-info window (`web/src/ChatInfoPopup.vue`): the pencil
next to the name and the 📷 button on the avatar.

- **Rename** → `POST /api/group-update` → `bot.groupUpdate()` → `sock.groupUpdateSubject()`.
  WhatsApp echoes a rename as an app-state patch that can land seconds later, while
  the throttled group-metadata cache (`ui:{authKey}:group-metadata-fetched:{jid}`, 10
  min) keeps the old subject — so the chat list used to keep showing the old name
  after a successful rename. `groupUpdate()` now applies the new subject to the
  chat immediately (`contactCache.upsertGroupMetadata()`, which persists and emits
  a chat event) and deletes the cache key, so the next refresh cannot resurrect it.
- **Photo** → `POST /api/group-photo` (multipart) → `bot.setGroupPhoto()`: the image
  is rotated/resized server-side (`sharp`) to a 640×640 JPEG, which `updateProfilePicture()`
  needs, then the same bytes are cached as the group's avatar variants (96px webp +
  large webp) and `avatarVersion` is bumped. The profile-picture IQ keeps returning
  the *old* URL for a while after the change, so caching the upload is what makes
  the new photo show up immediately (chat list and popup both).
- Permission failures come back as English Boom errors (`403 not-authorized`), so
  `bot.ts → groupEditError()` translates them into what the user can do:
  `רק מנהלי הקבוצה יכולים לשנות את שם הקבוצה` / `… את תמונת הקבוצה`.

### Chats
- `chat-store.ts` manages chat metadata in Redis
- `persistChat()` writes to Redis hash + sorted set for ordering
- `mergeMessagePatch()` applies status updates, receipts, reactions
- `updateChatFromEditedMessage()` updates chat preview (last message text)

### Redis keys
```
ui:{authKey}:contacts              → Hash: jid → JSON contact
ui:{authKey}:chat-index            → SortedSet: jid → timestamp
ui:{authKey}:chat:{jid}            → Hash field
ui:{authKey}:message-index:{jid}   → SortedSet: messageId → timestamp
ui:{authKey}:message:{base64}      → String: JSON UiMessage
ui:{authKey}:media:{base64}        → Buffer: media file bytes
ui:{authKey}:chat-settings-sync    → String: last sync timestamp
ui:{authKey}:connection-enabled    → String: '1' | '0' — UI connect/disconnect choice (missing = WA_AUTO_CONNECT)
ui:{authKey}:group-metadata-fetched:{jid} → NX lock for cache
```

## Running

### Local development
```bash
npm run dev          # Server (auto-restart on file changes)
npm run dev:client   # Vite dev server for UI
```

### Docker
```bash
docker compose up    # Server + Redis + UI
```

### Link / unlink from the UI
Linking happens only in the web UI — nothing is printed to the terminal.

The **bot line** (the client tabs, or the client selector when there are three or
more) carries the state: while connected it is plain — no marker at all; a red dot
and a red label appear only when the account is logged out; amber text while a QR
scan is pending or a reconnect is in flight. There is no separate status row.

The rarely used account actions live in the small menu (the ⌄ next to the chat
title), under the client names:

| State | Action | Effect |
|-------|--------|--------|
| `open` | **התנתק** | Closes the socket and stops reconnecting; the linked session is kept, so **התחבר** resumes without a QR scan |
| `qr` | (QR is rendered under the topbar) | Scan it with *WhatsApp → מכשירים מקושרים → קישור מכשיר*; **התנתק** aborts the wait |
| `close` | **התנתק** | Cancels the reconnect backoff instead of waiting for the next attempt |
| `disconnected` | **התחבר** | Reopens the socket; an unlinked account gets a fresh QR |
| any | **בטל קישור** (when linked) | Logs the device out on WhatsApp's side (`remove companion device`) and wipes its stored session + caches |

**בטל קישור** is the one action that deletes the stored conversations. A logout that
WhatsApp performs by itself (the device was removed from the phone, or the server
ends the stream) clears the session but **keeps** the conversations: Baileys 7.2.0
reports a stream error `516` as `loggedOut`, and deleting whole chats for a dropped
connection is not a reading of that we can defend. The next pairing has to prove it is
the same account before it inherits the history — see
`health.historyResets` / `health.lastHistoryResetReason` in the diagnostics, and
`lastPurgeKeptHistory` for what the last purge did.

These map to `POST /api/connect`, `POST /api/disconnect` and `POST /api/unlink`
(`{ "bot": "bot1" }`), so the connection can also be driven over HTTP (headless
setups: call `/api/connect` and read `qr` from `/api/session`).

The choice is stored in Redis (`ui:{authKey}:connection-enabled`), so a UI
disconnect survives a restart. On a fresh account the server follows
`WA_AUTO_CONNECT` (`true` by default) and opens a socket at boot.

### Environment variables
| Variable | Default | Description |
|----------|---------|-------------|
| `WHATSAPP_UI_PASSWORD` | `admin` | Login password for UI |
| `WHATSAPP_UI_SESSION_SECRET` | derived from UI password | Signs the HttpOnly UI session cookie |
| `WHATSAPP_EXTERNAL_API_KEY` | empty | Dedicated `X-API-Key` for external `POST /send`; empty disables it |
| `UI_STORED_MESSAGE_LIMIT` | `0` | Max messages stored per chat in Redis (0 = unlimited) |
| `UI_MEDIA_CACHE_TTL_SECONDS` | `14 days` | Media cache duration |
| `UI_CHAT_SETTINGS_RESYNC_INTERVAL_MS` | `24h` | Chat settings sync interval |
| `UI_HISTORY_SYNC_WAIT_MS` | `120s` | Max wait for full history sync |
| `UI_GROUP_METADATA_CACHE_MS` | `10 min` | Group metadata fetch cache |
| `UI_RESUME_REFRESH_THRESHOLD_MS` | `30s` | Min disconnect duration to trigger a full refresh on reconnect (e.g. laptop sleep) |
| `UI_RESUME_REFRESH_DELAY_MS` | `3s` | Delay before refreshing after reconnect (allows history sync/read receipts to settle) |
| `SYNC_FULL_HISTORY` | `true` | Request full history on connect |
| `WA_QUERY_TIMEOUT_MS` | `180s` | Query timeout |
| `WA_WEB_VERSION` | live `web.whatsapp.com` revision | Pin the WhatsApp Web client version, e.g. `2.3000.1056658690`. Set it when WhatsApp answers `405 Connection Failure` (client outdated) |
| `WA_WEB_VERSION_CACHE_MS` | `1h` | How long a resolved WA Web version is reused before re-reading `web.whatsapp.com/sw.js` |
| `WA_WEB_VERSION_TIMEOUT_MS` | `10s` | Timeout for that version lookup |
| `WA_RECONNECT_BASE_DELAY_MS` | `5s` | First reconnect delay; doubles per failed attempt |
| `WA_RECONNECT_MAX_DELAY_MS` | `5min` | Reconnect delay ceiling |
| `WA_AUTO_CONNECT` | `true` | Open a WhatsApp socket at startup. `false` = stay disconnected until **התחבר** is pressed (the UI choice in Redis wins over this) |
| `WA_DEFAULT_QUERY_TIMEOUT_MS` | `60s` | How long one IQ may stay unanswered before the socket counts as wedged. Replies take ~100-300ms; keep `WA_QUERY_TIMEOUT_MS` (the history-sync budget) separate |
| `WA_SOCKET_RECYCLE_COOLDOWN_MS` | `60s` | Minimum gap between automatic socket recycles |
| `WA_SESSION_ERROR_LIMIT` | `3` | Repeated session errors that authorise discarding the stored session (a genuine break fails again within seconds; a transient one does not) |
| `WA_SESSION_ERROR_WINDOW_MS` | `10min` | Window those errors are counted in |
| `WA_LOGOUT_TIMEOUT_MS` | `5s` | Cap on the "unlink this device" request made by **בטל קישור**, so a stalled socket cannot hang the API call |
| `TRANSCRIBE_URL` | empty | Full transcription endpoint URL (wins over host/port) |
| `TRANSCRIBE_HOST` | `REDIS_HOST` | Transcription server host |
| `TRANSCRIBE_PORT` | `8000` | Transcription server port |
| `TRANSCRIBE_MODEL` | `ivrit-ai/whisper-large-v3-turbo-ct2` | Model hint sent to the transcription server |
| `TRANSCRIBE_TIMEOUT_MS` | `300000` | Transcription request timeout |
| `WHATSAPP_SHARE_LIMIT` | `300` | Max (and default) message count for public share links |
| `WHATSAPP_SHARE_ALLOW_ALL` | `true` | Allow `?limit=all` on public share links (whole stored history) |
| `WHATSAPP_SHARE_ALL_MAX` | `0` | Optional cap for `?limit=all` (`0` = no cap, return everything) |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg binary used to transcode uploaded audio |
| `FFMPEG_TIMEOUT_MS` | `120000` | Hard timeout for one audio transcode |

## API endpoints
| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/login` | Authenticate with password |
| GET | `/api/diagnostics?bot=` | Read-only health report per account: socket state, decryption failures, and the Signal state in Redis (see below) |
| POST | `/api/connect` | Connect the WhatsApp socket `{ bot }` (shows a QR when the account is not linked) |
| POST | `/api/disconnect` | Close the socket and stop reconnecting, keeping the linked session `{ bot }` |
| POST | `/api/unlink` | Log the device out of WhatsApp and drop its stored session/caches `{ bot }` |
| POST | `/send` | External text send integration; requires `X-API-Key` |
| POST | `/api/sync-messages` | Fetch older messages for a chat |
| POST | `/api/mark-read` | Mark chat as read |
| POST | `/api/mark-all-read` | Mark all chats as read |
| POST | `/api/delete-message` | Delete a message for everyone; add `{ local: true }` to delete it only from our store |
| POST | `/api/react-message` | Add/remove reaction |
| POST | `/api/send-file` | Send file/image |
| POST | `/api/transcribe` | Transcribe an audio/video message `{ bot, jid, id, url?, model?, force? }` |
| POST | `/api/edit-message` | Edit an outgoing text message `{ bot, jid, id, text }` |
| POST | `/api/group-update` | Rename a group and/or set its description `{ bot, jid, subject?, description? }` (admin only) |
| POST | `/api/group-photo` | Replace the group photo (admin only) — multipart `bot`, `jid`, `file` (any image; resized to a 640×640 JPEG server-side) |
| GET | `/api/group-invite` | Group join link (`{ link }`); fails when the bot is not a group admin |
| GET | `/api/media` | Download media by JID + message ID |
| GET | `/api/share/&#8203;<token>` | **Public** (no login): last N messages of a shared chat — group or private (JSON) |
| GET | `/api/share/&#8203;<token>/attachments` | **Public** (no login): attachment index of the shared chat, with download URLs |
| GET | `/api/share/&#8203;<token>/media?id=&lt;messageId&gt;` | **Public** (no login): download one attachment from the shared chat |
| GET | `/api/shares?bot=&jid=` | List share links for a chat — group or private (UI session) |
| POST | `/api/shares` | Create a share link `{ bot, jid, label? }` (UI session) |
| DELETE | `/api/shares/<token>` | Revoke a share link (UI session) |

UI authentication uses an HttpOnly `SameSite=Strict` cookie. Media, avatar, API,
and WebSocket requests receive it automatically; session tokens are not stored in
browser storage or placed in URLs.

Example external send request:
```bash
curl -X POST http://localhost:3000/send \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $WHATSAPP_EXTERNAL_API_KEY" \
  -d '{"bot":"bot1","jid":"972501234567@s.whatsapp.net","text":"hello"}'
```

### Public chat share (for AI / automation)

Create a link from the UI: open a chat — a group **or** a private (1:1)
conversation — → פרטי שיחה → "קישור API" → **צור קישור**. The generated URL is
readable **without login** and returns the chat's last 300 messages as JSON
(tune with `?limit=1..300`, cap via `WHATSAPP_SHARE_LIMIT`).

To download **all history** the server still has (everything kept by
`UI_STORED_MESSAGE_LIMIT`, `0` = unlimited) add `?limit=all` — or the `?all=1`
shorthand. It is off only when `WHATSAPP_SHARE_ALLOW_ALL=false`, and
`WHATSAPP_SHARE_ALL_MAX` can cap it (e.g. `5000`):

```bash
curl http://localhost:3000/api/share/<token>?limit=300   # recent window
curl http://localhost:3000/api/share/<token>?limit=all   # whole history
curl http://localhost:3000/api/share/<token>/attachments?limit=all
```

The UI exposes both links per share token ("העתק" for the window, "כל ההיסטוריה"
for everything), and responses echo `limit: "all"` when the full history was
returned.

```json
{
  "token": "…",
  "chat": { "jid": "972501234567@s.whatsapp.net", "name": "דנה", "phoneNumber": "972501234567", "participantCount": null, "isGroup": false },
  "group": { "jid": "…", "name": "…", "isGroup": false },
  "limit": 300,
  "count": 2,
  "messages": [
    { "id": "…", "sender": "…", "text": "שלום", "timestamp": 1700000000, "…": "…" },
    { "id": "m1", "type": "documentMessage", "media": { "kind": "document", "fileName": "doc.pdf", "mimetype": "application/pdf" }, "mediaUrl": "/api/share/<token>/media?id=m1" }
  ]
}
```

`chat` describes the shared conversation (group or private); `group` is kept as
a **deprecated** alias for older consumers, so existing integrations keep working.

Share links are created per chat, exactly like WhatsApp conversations: open a
group or a private contact, the same "קישור API" section appears in both.

#### Downloading attachments

Every message that carries a file gets a `mediaUrl` (same shape for groups and
private chats, so a single client handles both):

```bash
curl -OJ http://localhost:3000/api/share/<token>/media?id=<messageId>
```

- The response body is the attachment itself (`Content-Type` from the message,
  `Content-Disposition: attachment; filename=…`).
- `GET /api/share/<token>/attachments[?limit=300]` returns a JSON index of the
  chat's files (`id`, `kind`, `mimetype`, `fileName`, `caption`, `timestamp`,
  `ready`, `url`) — convenient to enumerate before downloading.
- Media access is scoped to the token's own chat: passing a `jid` from another
  chat is rejected with `403`, and the token cannot read anything else.

Notes:
- Tokens are unguessable random strings stored in Redis (`ui:share:*`); anyone
  holding the URL can read the chat and its attachments, so treat it like a
  secret. Revoke from the same UI section (🗑️) or `DELETE /api/shares/<token>`.
- Messages are the same public payloads the UI receives (no raw wire data).
- `WHATSAPP_SHARE_LIMIT` (default 300) caps both the default and max numeric
  `limit`; `?limit=all` bypasses it (bounded by `WHATSAPP_SHARE_ALL_MAX`, when
  set) and by how much history is still stored in Redis.

### Audio uploads (ffmpeg)

WhatsApp can only play **MP3** and **AAC/M4A** audio inline. When a file is
dragged or picked in the UI, the browser sends it to `POST /api/send-file`
verbatim; `bot.sendFile()` therefore checks the mimetype/extension and, for
anything else (wav, flac, ogg/opus, amr, aiff, wma, ...), transcodes it to MP3
before sending:

```
audio uploaded ──> isAudioUpload? ──no──> send unchanged
                        │yes
                        ▼
                  isWhatsAppAudio? ──yes──> send unchanged (no quality loss)
                        │no
                        ▼
              ffmpeg -i <tmp> -vn -map_metadata -1 -c:a libmp3lame -b:a 128k <tmp>.mp3
                        │
                        ▼
                 sent as audio/mpeg, stored as .mp3 in Redis media cache
```

Notes:
- The conversion happens **server-side** in `src/audio-convert.ts`; the UI only
  shows a "יומר ל-MP3" hint in the upload modal (`web/src/UploadModal.vue`).
- Inputs go through temp files (`os.tmpdir()`), not stdin, because MP4/M4A
  containers with a trailing `moov` atom are unreliable over a pipe. The temp
  dir is always removed.
- ffmpeg is **required** for non-MP3/AAC audio: the official image installs it
  (`Dockerfile` → `apk add ffmpeg`), and `FFMPEG_PATH` lets you point at another
  binary. Without it the upload fails with
  `ffmpeg not found (ffmpeg). Install ffmpeg or set FFMPEG_PATH.`
- Already-supported audio is passed through untouched, so MP3/M4A uploads keep
  their original bytes and name.
- One conversion at a time is capped by `FFMPEG_TIMEOUT_MS` (default 120s); the
  uploaded size limit stays at the 50 MB enforced by `busboy`.

## Module dependencies
```
bot.ts ───┬── contact-cache.ts (contacts, LIDs, presence, sender display)
           ├── message-store.ts (message persistence in Redis)
           ├── message-processor.ts (pure message parsing)
           ├── audio-convert.ts (ffmpeg: unsupported audio -> MP3)
           └── chat-store.ts (chat cache, message patching, call events)
               └── (uses contact-cache.ts and message-processor.ts)
```

## When messages stop arriving

The socket can stay "open" and still deliver nothing the account can read, so
`connection: open` is not evidence. `GET /api/diagnostics` (UI session, or
`?bot=` for one account) answers the three questions that separate the causes:

```bash
curl -s -b "wa_ui_session=<token>" http://localhost:3000/api/diagnostics | jq '.bots[] | {
  connection, pendingUndecrypted, health, authStore, redis, warnings }'
```

| What the report shows | What it means |
|-----------------------|---------------|
| `pendingUndecrypted > 0`, `health.recentUndecryptable[*].reason` = *No session found…* | Envelopes arrive but **we** cannot decrypt them: this device's Signal session/group sender key is missing or out of step. WhatsApp is not withholding anything. |
| `authStore.preKeys: 0` | Nobody can open a *new* session with this device: messages from senders that have never talked to us (or reinstalled) fail. A reconnect uploads a fresh batch - which is why it helps for a while. |
| `authStore.sessions` dropped between two reports | The sessions exist and then go: something is deleting/expiring them (see `redis` below, or a purge - check `health.accountPurges`). |
| `authStore.senderKeys: 0` with `groups > 0` | Group messages will fail for every author until the keys are re-received. |
| `redis.policy` = `allkeys-lru` / `volatile-*` | **Redis is allowed to delete the account's Signal state on its own.** Set `maxmemory-policy noeviction`: this state cannot be rebuilt, only re-paired by scanning a QR again. |
| `redis.pressure` near 1 | Redis is full, so writes fail (`noeviction`) or keys get evicted. Media is cached in the same Redis - lower `UI_MEDIA_CACHE_TTL_SECONDS`, or give Redis more `maxmemory`. |
| `health.accountPurges: 1`, `lastPurgeReason` set | The stored session was discarded once, and `lastPurgeKeptHistory` says whether the cached history went with it. An automatic logout keeps the history (`lastPurgeKeptHistory: true`); only **בטל קישור** deletes it. The purge is logged loudly (`clearing the WhatsApp session` / `PURGING the WhatsApp session`). |
| `health.historyResets > 0`, `lastHistoryResetReason` set | Stored history was dropped because the slot paired as a **different** WhatsApp account. History follows the identity that produced it, so one account never inherits another's chats. |
| `health.socketStalls > 0`, `lastStall` set | The socket was open but stopped answering IQs. Baileys resolves such a query as `undefined`, so the failure surfaced as a `TypeError` (`Cannot destructure property 'content' of '(intermediate value)' as it is undefined`) from inside `sendMessage`/`readMessages`. The bot now recycles the socket itself instead of waiting for a restart: `socketRecycles` counts that. |

`warnings` states the same conclusions in words, so the report is readable without
this table. The server logs the audit once at startup, then only on change-worthy
events: `grep -E "PURGING|session error|redis error|undecryptable message|Signal state in Redis"`.

`Cannot destructure property 'content' of '(intermediate value)' as it is undefined`
deserves its own note, because it looks like an application bug and is not. It is
Baileys' `waitForMessage()` swallowing a query timeout (`return undefined` instead of
throwing), destructured by the library's own privacy-settings fetch - which runs before
`sendMessage` *and* `readMessages`. So it means **an IQ went unanswered for
`WA_DEFAULT_QUERY_TIMEOUT_MS`**, it can arrive from any call site, and the socket stays
nominally "open" while every outbound action fails. The bot watches the outbound seams
(`sendMessage`, `readMessages`, `chatModify`, `groupMetadata`), counts these as
`health.socketStalls`, and drops the connection so the reconnect path restores it
within seconds - no restart, and deliberately **no** purge, since the credentials are
not what broke. Decryption failures are excluded from this: they are not a dead socket
and reconnecting would only lose the retry.

A purge is deliberate, never casual: a `401` (WhatsApp says the device was unlinked)
purges at once, while a broken-session `5xx` must repeat `WA_SESSION_ERROR_LIMIT`
times within `WA_SESSION_ERROR_WINDOW_MS` first. No error *message text* can delete
credentials on its own any more - a transient stream error used to match
`/invalid session|bad session/i` and wipe the whole Signal state, after which every
message stayed undecryptable until the account was paired again.

## Tests
```bash
npm run test:unit    # Unit tests (contact-cache, message-store, audio-convert, ...)
npm run test:api     # API endpoint tests
npm run test:e2e     # E2E live tests (requires .env.e2e)
```
