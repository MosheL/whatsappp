import {
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  generateWAMessageFromContent,
  getUrlInfo,
  initAuthCreds,
  isJidGroup,
  makeWASocket,
  proto
} from '@whiskeysockets/baileys'
import sharp from 'sharp'
import type { WAMessage } from '@whiskeysockets/baileys'
import type { WAMessageKey, WAUrlInfo } from '@whiskeysockets/baileys/lib/Types/Message.js'
import type { Chat } from '@whiskeysockets/baileys/lib/Types/Chat.js'
import type { Contact } from '@whiskeysockets/baileys/lib/Types/Contact.js'
import { deleteHSetKeys, useRedisAuthStateWithHSet } from 'baileys-redis-auth'
import { EventEmitter } from 'events'
import type { UiChat, UiMessage, LinkPreviewData, ContactData, MessagePatch, BotStatus, GroupMention } from './types.ts'
import {
  ContactCache,
  isLidJid,
  shouldIgnoreUiJid,
  shouldIgnoreChatJid,
  normalizePhoneJid,
  displayPhoneForJidLike,
  looksLikeLidNumber,
  displayPhone,
  contactName,
  whatsappName,
  contactImage,
  isMaskedPhoneName
} from './contact-cache.ts'
import { buildContactVcard } from './contact-vcard.ts'
import { ChatStore } from './chat-store.ts'
import {
  normalizeTimestamp,
  getMessageContent,
  unwrapMessageForMedia,
  isViewOnceBaileysMessage,
  viewOnceKindFromType,
  viewOnceLabel,
  interactivePreviewLabel,
  messageText,
  messageType,
  messageMedia,
  messageContact,
  messageLinkPreview,
  messageLocation,
  messageContext,
  isForwardedMessage,
  callInfoFromMessage,
  messagePatchFromContent,
  isTransportMessage,
  isSupportedMessageType,
  messageInteractiveData,
  messageMasked,
  messageOtpData,
  messageAlbum,
  albumPreviewLabel,
  hdChildParent,
  unwrapEditedMessage,
  phoneFromVcard
} from './message-processor.ts'
import { MessageStore } from './message-store.ts'
import { listKeyStoreIds } from './auth-key-ids.ts'
import { mergeMessagePatch, messageStatusRank, isMessageEditable } from './message-utils.ts'
import { prepareAudioUpload } from './audio-convert.ts'
import { authStoreWarnings, classifyAuthFields, describeWarnings, parseRedisInfo, readRedisMemory, type AuthStoreSummary, type RedisMemory } from './redis-health.ts'
import { stalledSocketReason } from './socket-health.ts'

const redisOptions = {
  host: process.env.REDIS_HOST ?? '127.0.0.1',
  port: Number(process.env.REDIS_PORT ?? 6379),
  password: process.env.REDIS_PASS || undefined,
  db: 6
}
const sharedWhatsAppNames = new Map<string, string>()
/** The Redis/Signal audit is about the store, not the account: run it once per process. */
let authStoreAudited = false

const CACHE_LIMIT = 100
const MEMORY_MESSAGE_LIMIT = 300
const STORED_MESSAGE_LIMIT = Number(process.env.UI_STORED_MESSAGE_LIMIT || 0)
const MEDIA_CACHE_TTL_SECONDS = Number(process.env.UI_MEDIA_CACHE_TTL_SECONDS || 14 * 24 * 60 * 60)
const CHAT_LIMIT = 500
const syncFullHistory = process.env.SYNC_FULL_HISTORY !== 'false'
const WA_QUERY_TIMEOUT_MS = Number(process.env.WA_QUERY_TIMEOUT_MS || 180000)
/**
 * How long one IQ may stay unanswered before Baileys gives up on it. On timeout the
 * library resolves `undefined` instead of rejecting (see socket-health.ts), so a
 * large value does not buy patience - it buys minutes of a wedged socket, and then a
 * TypeError at a random call site. A healthy round trip is a few hundred ms.
 */
const WA_DEFAULT_QUERY_TIMEOUT_MS = Number(process.env.WA_DEFAULT_QUERY_TIMEOUT_MS || 60 * 1000)
const CHAT_SETTINGS_RESYNC_INTERVAL_MS = Number(process.env.UI_CHAT_SETTINGS_RESYNC_INTERVAL_MS || 24 * 60 * 60 * 1000)
const HISTORY_SYNC_WAIT_MS = Number(process.env.UI_HISTORY_SYNC_WAIT_MS || 120000)
const HISTORY_SYNC_INITIAL_WAIT_MS = Number(process.env.UI_HISTORY_SYNC_INITIAL_WAIT_MS || 10000)
const RESUME_REFRESH_THRESHOLD_MS = Number(process.env.UI_RESUME_REFRESH_THRESHOLD_MS || 30 * 1000)
const RESUME_REFRESH_DELAY_MS = Number(process.env.UI_RESUME_REFRESH_DELAY_MS || 3 * 1000)
const GROUP_METADATA_CACHE_MS = Number(process.env.UI_GROUP_METADATA_CACHE_MS || 10 * 60 * 1000)
const LINK_PREVIEW_TIMEOUT_MS = Number(process.env.UI_LINK_PREVIEW_TIMEOUT_MS || 5000)
const LINK_PREVIEW_CACHE_MS = Number(process.env.UI_LINK_PREVIEW_CACHE_MS || 2 * 60 * 1000)

// WhatsApp rejects clients whose WA Web revision is too old with a stream failure
// `<failure reason="405">` ("Connection Failure"). Announce the revision our bundled
// WAProto was built for by default: the wire format is gated by version, so claiming a
// build newer than our protobufs can make messages arrive as containers we can't decode
// (silently dropped, no error). Treat the live web.whatsapp.com revision as a repair step
// for 405 only, not as the default.
type WAVersion = [number, number, number]
const WA_WEB_VERSION_OVERRIDE = (process.env.WA_WEB_VERSION || '').trim()
const WA_WEB_VERSION_TIMEOUT_MS = Number(process.env.WA_WEB_VERSION_TIMEOUT_MS || 10000)
/** Pinned at build time by the installed @whiskeysockets/baileys release (see Defaults/index.js). */
const WA_BUILTIN_VERSION: WAVersion = (DEFAULT_CONNECTION_CONFIG.version as WAVersion) || [2, 3000, 1056658690]
const RECONNECT_BASE_DELAY_MS = Number(process.env.WA_RECONNECT_BASE_DELAY_MS || 5000)
const RECONNECT_MAX_DELAY_MS = Number(process.env.WA_RECONNECT_MAX_DELAY_MS || 60 * 1000)
/** Ceiling for repeated 403/405 refusals: reconnecting faster only earns a rate-limit ban. */
const RECONNECT_REFUSED_MAX_DELAY_MS = Number(process.env.WA_RECONNECT_REFUSED_MAX_DELAY_MS || 5 * 60 * 1000)
const RECONNECT_ESCALATED_DELAY_MS = Number(process.env.WA_RECONNECT_ESCALATED_DELAY_MS || 2000)
// A broken session fails repeatedly and fast. One such close must not cost the user
// the stored history, so the purge waits for a streak (see the socket close handler).
const SESSION_ERROR_LIMIT = Number(process.env.WA_SESSION_ERROR_LIMIT || 3)
const SESSION_ERROR_WINDOW_MS = Number(process.env.WA_SESSION_ERROR_WINDOW_MS || 10 * 60 * 1000)
/** Do not rebuild the socket in a tight loop if the network keeps swallowing queries. */
const SOCKET_RECYCLE_COOLDOWN_MS = Number(process.env.WA_SOCKET_RECYCLE_COOLDOWN_MS || 60 * 1000)
/** Default on startup: open a socket even before the UI is opened (legacy behaviour). */
const AUTO_CONNECT = process.env.WA_AUTO_CONNECT !== 'false'
/** Cap on the "unlink this device" request, so a stalled socket cannot hang the HTTP call. */
const LOGOUT_TIMEOUT_MS = Number(process.env.WA_LOGOUT_TIMEOUT_MS || 5000)

/** Set once WhatsApp refuses our revision with 405, so later sockets stay on the newer one. */
let escalatedWaVersion: WAVersion | undefined

function parseWaVersion(raw: string): WAVersion | undefined {
  const parts = raw.split(/[.\s]+/).filter(Boolean).map(Number)
  if (parts.some(part => !Number.isFinite(part) || part < 0)) return undefined
  if (parts.length === 3) return [parts[0], parts[1], parts[2]]
  if (parts.length === 1) return [2, 3000, parts[0]]
  return undefined
}

/**
 * WhatsApp answers group edits with English Boom errors. Translate the ones the UI
 * can act on (the bot is not an admin, the group is gone) instead of leaking the
 * protocol text, which reads like a crash.
 */
function groupEditError(err: any, target: 'name' | 'description' | 'photo'): Error {
  const what = target === 'name' ? 'את שם הקבוצה' : target === 'photo' ? 'את תמונת הקבוצה' : 'את תיאור הקבוצה'
  const text = String(err?.message || err || '')
  const status = Number(err?.output?.statusCode || err?.statusCode || 0)
  if (status === 403 || /not-authorized|not authorized|forbidden/i.test(text)) return new Error(`רק מנהלי הקבוצה יכולים לשנות ${what}`)
  if (status === 404 || /item-not-found/i.test(text)) return new Error('הקבוצה לא נמצאה — ייתכן שהמספר הוסר ממנה')
  return new Error(`שינוי ${what} נכשל: ${text || 'שגיאה לא ידועה'}`)
}

function resolveWaVersion(): WAVersion {
  if (WA_WEB_VERSION_OVERRIDE) {
    const overridden = parseWaVersion(WA_WEB_VERSION_OVERRIDE)
    if (overridden) return overridden
    console.error(`ignoring invalid WA_WEB_VERSION "${WA_WEB_VERSION_OVERRIDE}" (expected e.g. 2.3000.1056658690)`)
  }
  return escalatedWaVersion || WA_BUILTIN_VERSION
}

/**
 * 405 means WhatsApp no longer accepts the revision we announce. Only then adopt the
 * live WA Web build, and log every step — a silent version change is how message loss
 * becomes invisible.
 */
async function escalateWaVersion(rejected: WAVersion): Promise<WAVersion | undefined> {
  // A valid WA_WEB_VERSION pin wins: resolveWaVersion() would keep returning it, so
  // escalating here is pointless — worse, it would trigger the fast retry and hammer
  // WhatsApp with the same rejected revision every 2s. Back off and let the operator act.
  if (WA_WEB_VERSION_OVERRIDE && parseWaVersion(WA_WEB_VERSION_OVERRIDE)) {
    console.error(`${waVersionLabel(rejected)} was rejected as outdated, but WA_WEB_VERSION is pinned to it — keeping the pin and backing off`)
    return undefined
  }
  const live = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(WA_WEB_VERSION_TIMEOUT_MS) })
    .catch(error => ({ version: undefined, isLatest: false, error }))
  const next = live.isLatest && live.version ? live.version as WAVersion : undefined
  if (!next || next.join('.') === rejected.join('.')) {
    const why = live.error?.message || `live revision is the same (${next?.join('.') || 'unknown'})`
    console.error(`${waVersionLabel(rejected)} was rejected as outdated and could not be raised: ${why}`)
    return undefined
  }
  escalatedWaVersion = next
  console.warn(`WA Web version raised ${waVersionLabel(rejected)} -> ${waVersionLabel(next)} after the server rejected it as outdated`)
  return next
}

function waVersionLabel(version: WAVersion): string {
  return `2.${version[1]}.${version[2]}`
}

export function linkPreviewUrlFromText(text: string): { matchedText: string, fetchUrl: string } | undefined {
  const matchedText = text.match(/(?:https?:\/\/|www\.)[^\s<>"']+/i)?.[0]
  if (!matchedText) return undefined
  return {
    matchedText,
    fetchUrl: matchedText.toLowerCase().startsWith('www.') ? `https://${matchedText}` : matchedText
  }
}

/**
 * The content to re-send when a recipient asks for a message again (a retry receipt).
 * Baileys keeps only a small in-memory send cache, so anything older has to come from
 * our store - and only if this account sent it: answering with a message that arrived
 * from someone else would make the bot re-send it as its own.
 */
export function retryMessageContent(stored: UiMessage | undefined, key: WAMessageKey): WAMessageContent | undefined {
  if (!stored?.raw?.message) return undefined
  if (Boolean(stored.fromMe) !== Boolean(key.fromMe)) return undefined
  // A message the user deleted must not come back through a retry receipt.
  if (stored.deleted) return undefined
  // What we keep for a view-once message is the *unwrapped* content: re-sending that
  // would deliver a view-once photo as an ordinary one.
  if (stored.viewOnce) return undefined
  // `raw` is the payload as it first arrived. An edit replaced the text or media, so
  // re-sending `raw` would restore content the sender already changed.
  if (stored.edited) return undefined
  return stored.raw.message
}

function publicLinkPreview(preview: Awaited<ReturnType<typeof getUrlInfo>>): LinkPreviewData | undefined {
  if (!preview) return undefined
  return {
    url: preview['canonical-url'] || preview['matched-text'],
    matchedText: preview['matched-text'],
    title: preview.title,
    description: preview.description,
    thumbnail: preview.jpegThumbnail ? `data:image/jpeg;base64,${Buffer.from(preview.jpegThumbnail).toString('base64')}` : undefined,
    thumbnailWidth: Number(preview.highQualityThumbnail?.width || 0) || undefined,
    thumbnailHeight: Number(preview.highQualityThumbnail?.height || 0) || undefined
  }
}

/**
 * Resolve the transcription endpoint. Precedence:
 *   1. explicit `override` argument
 *   2. TRANSCRIBE_URL env (full URL, wins over host/port)
 *   3. TRANSCRIBE_HOST / TRANSCRIBE_PORT env (falling back to REDIS_HOST / 8000)
 */
export function transcribeEndpoint(override?: string): string {
  if (override) return override
  const explicit = (process.env.TRANSCRIBE_URL || '').trim()
  if (explicit) return explicit
  const host = (process.env.TRANSCRIBE_HOST || process.env.REDIS_HOST || '127.0.0.1').trim()
  const port = (process.env.TRANSCRIBE_PORT || '8000').trim()
  return `http://${host}:${port}/transcribe`
}

export function transcribeModel(override?: string): string {
  return override || process.env.TRANSCRIBE_MODEL || 'ivrit-ai/whisper-large-v3-turbo-ct2'
}

/**
 * Transcribe (or translate) a media buffer — audio or video; the server
 * extracts the audio track itself. Options override the env-configured
 * endpoint/model, so a caller (or an API request parameter) can point a
 * single transcription at a different server.
 */
export async function transcribeBuffer(buffer: Buffer, opts: { url?: string; model?: string } = {}): Promise<string> {
  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), parseInt(process.env.TRANSCRIBE_TIMEOUT_MS, 10) || 300000)
    try {
      const res = await fetch(
        transcribeEndpoint(opts.url),
        {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'blob', data: buffer.toString('base64'), model: transcribeModel(opts.model) })
        }
      )
      if (!res.ok) {
        console.error('transcription error status:', res.status)
        return ''
      }
      const data = await res.json()
      return data.text || ''
    } finally {
      clearTimeout(timeout)
    }
  } catch (err: any) {
    console.error('transcription error:', err.message)
    return ''
  }
}

async function deleteRedisPattern(redis: any, pattern: string, keep?: string): Promise<void> {
  let cursor = '0'
  do {
    const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100)
    cursor = String(nextCursor)
    const doomed = keep ? keys.filter((key: string) => key !== keep) : keys
    if (doomed.length) await redis.unlink(...doomed)
  } while (cursor !== '0')
}

export class Bot {
  // -------- Public properties --------
  sock: ReturnType<typeof makeWASocket> | undefined = undefined
  events: EventEmitter
  id = ''
  botId = '' // map key in the bots Map (e.g. 'bot1', 'bot2')
  readonly authKey: string
  readonly label: string
  connection = 'connecting'
  qr = ''
  /** Whether the UI wants a live socket. Persisted, so a UI disconnect survives restarts. */
  enabled = true
  chats: Map<string, UiChat>
  messages: Map<string, UiMessage[]>
  contacts: Map<string, Partial<Contact>>
  lidToPhone: Map<string, string>

  // -------- Stores --------
  contactCache!: ContactCache
  messageStore!: MessageStore
  chatStore!: ChatStore

  // -------- Internal state --------
  redis: any
  state: any
  saveCreds: any
  healedGroups: Map<string, number>
  pendingChatSettings: Map<string, Partial<Chat>>
  chatCacheKey: string
  chatIndexKey: string
  contactCacheKey: string
  lidCacheKey: string
  messageIndexKey: (jid: string) => string
  messagePayloadKey: (jid: string, id: string) => string
  mediaCacheKey: (jid: string, id: string) => string
  groupMetadataCacheKey: (jid: string) => string
  chatSettingsSyncKey: string
  connectionEnabledKey: string
  /** Redis key naming the WhatsApp identity whose conversations are stored here. */
  historyOwnerKey: string
  currentWait: NodeJS.Timeout | undefined
  disconnectTime = 0
  reconnectAttempts = 0
  sockStarting = false
  /** Set when the next attempt needs a new socket (a 405 repair changes the announced WA version). */
  rebuildSock = false
  /**
   * Resolves once the WhatsApp identity owning the stored conversations is settled.
   * Nothing may be recorded before it: on an account change the store is being deleted.
   * Installed before every connection, so events that arrive before `open` wait too.
   */
  historyOwnerReady: Promise<void> = Promise.resolve()
  /** False when the owner check could not complete: records are not written then. */
  historyOwnerOk = true
  /** True while a pairing has yet to reveal which account it is. */
  historyOwnerPending = false
  private settleHistoryOwner: (() => void) | undefined
  statusTimer: NodeJS.Timeout | undefined
  transcriptionCache: Map<string, string>
  linkPreviewCache: Map<string, { expiresAt: number, promise: Promise<WAUrlInfo | undefined> }>
  callPeers: Map<string, string>
  chatStoreSocket: { current: any }
  avatarLoads: Map<string, Promise<void>>
  avatarFailures: Map<string, number>
  avatarQueue: Array<() => void>
  avatarActive = 0
  scheduledQueueKey: string
  scheduledSender: NodeJS.Timeout | undefined
  /**
   * Ground truth for "why did messages stop?", kept in memory because the answer
   * has to be readable *after* the failure, from a UI that was never restarted.
   */
  health = {
    /** Sockets opened since boot (a reconnect storm looks like a big number). */
    socketOpens: 0,
    /** Envelopes we received but could not decrypt (their content was not delivered). */
    undecryptable: 0,
    /** Of those, how many were later recovered by a retried copy. */
    recovered: 0,
    /** Account data purges - each one costs a QR scan. */
    accountPurges: 0,
    lastPurgeReason: '',
    lastPurgeAt: 0,
    /** False when that purge also deleted the stored conversations. */
    lastPurgeKeptHistory: false,
    /** Stored history dropped because a different WhatsApp identity paired next. */
    historyResets: 0,
    lastHistoryResetReason: '',
    /** Incoming work skipped because the stored history's owner could not be settled. */
    historyOwnerFailures: 0,
    lastHistoryOwnerError: '',
    /** Redis client errors (connection lost, OOM on write, ACL denial). */
    redisErrors: 0,
    lastRedisError: '',
    lastRedisErrorAt: 0,
    /** Session-error closes that did not (yet) escalate to a purge. */
    sessionErrors: 0,
    /** Outbound calls that failed because a query went unanswered (wedged socket). */
    socketStalls: 0,
    /** Sockets recycled by us in response, instead of waiting for a restart. */
    socketRecycles: 0,
    lastStall: undefined as undefined | { at: number, operation: string, reason: string },
    /** `delivery` times of the last few undecryptable envelopes, newest first. */
    recentUndecryptable: [] as Array<{ at: number, jid: string, id?: string, from?: string, reason: string }>
  }
  /** Timestamps of recent session-error closes, to tell a blip from a broken session. */
  sessionErrorTimes: number[] = []
  /** Test seam: overrides the ffmpeg transcode used by sendFile for unsupported audio. */
  audioTranscoder?: (file: Buffer, fileName: string, mimeType: string) => Promise<{ buffer: Buffer, fileName: string, mimeType: string } | null>

  constructor(authKey: string, label: string, state: any, saveCreds: any, redis: any, botId = '') {
    this.events = new EventEmitter()
    this.authKey = authKey
    this.label = label
    this.botId = botId
    this.state = state
    this.saveCreds = saveCreds
    this.redis = redis
    // ioredis re-emits connection failures and rejections as 'error' on the client;
    // an EventEmitter 'error' with no listener *throws*, which killed the process
    // (Node cannot keep the auth state without a socket anyway). Count them: a
    // Redis that is refusing writes is the difference between "a message is late"
    // and "a message can never be decrypted again".
    if (typeof this.redis?.on === 'function') {
      this.redis.on('error', (error: any) => {
        this.health.redisErrors += 1
        this.health.lastRedisError = String(error?.message || error || 'unknown')
        this.health.lastRedisErrorAt = Date.now()
        console.error(`${label}: redis error (${this.health.redisErrors})`, this.health.lastRedisError)
      })
    }
    this.chats = new Map<string, UiChat>()
    this.messages = new Map<string, UiMessage[]>()
    this.contacts = new Map<string, Partial<Contact>>()
    this.lidToPhone = new Map<string, string>()
    this.healedGroups = new Map<string, number>()
    this.pendingChatSettings = new Map<string, Partial<Chat>>()
    this.transcriptionCache = new Map<string, string>()
    this.linkPreviewCache = new Map<string, { expiresAt: number, promise: Promise<WAUrlInfo | undefined> }>()
    this.callPeers = new Map<string, string>()
    this.avatarLoads = new Map<string, Promise<void>>()
    this.avatarFailures = new Map<string, number>()
    this.avatarQueue = []

    this.chatCacheKey = `ui:${authKey}:chats`
    this.chatIndexKey = `ui:${authKey}:chat-index`
    this.contactCacheKey = `ui:${authKey}:contacts`
    this.lidCacheKey = `ui:${authKey}:lid-phone`
    this.messageIndexKey = (jid: string) => `ui:${authKey}:message-index:${jid}`
    this.messagePayloadKey = (jid: string, id: string) => `ui:${authKey}:message:${Buffer.from(`${jid}:${id}`).toString('base64url')}`
    this.mediaCacheKey = (jid: string, id: string) => `ui:${authKey}:media:${Buffer.from(`${jid}:${id}`).toString('base64url')}`
    this.groupMetadataCacheKey = (jid: string) => `ui:${authKey}:group-metadata-fetched:${jid}`
    this.chatSettingsSyncKey = `ui:${authKey}:chat-settings-sync-at:archive-v1`
    this.connectionEnabledKey = `ui:${authKey}:connection-enabled`
    this.historyOwnerKey = `ui:${authKey}:history-owner`

    this.chatStoreSocket = { current: null }

    // Initialize stores
    this.contactCache = new ContactCache({
      redis,
      label,
      contactCacheKey: this.contactCacheKey,
      lidCacheKey: this.lidCacheKey,
      chatCacheKey: this.chatCacheKey,
      chatIndexKey: this.chatIndexKey,
      groupMetadataCacheKey: (jid: string) => this.groupMetadataCacheKey(jid),
      groupMetadataCacheMs: GROUP_METADATA_CACHE_MS,
      getSock: () => this.sock,
      getOwnId: () => this.id,
      contacts: this.contacts,
      lidToPhone: this.lidToPhone,
      chats: this.chats,
      onChatEvent: (chat: UiChat) => {
        this.events.emit('event', { type: 'chat', bot: authKey, chat })
        this.emitStatusDebounced()
      },
      onChatMerge: async (fromJid: string, toJid: string, chat: UiChat) => {
        try {
          await this.messageStore.mergeMessageStore(fromJid, toJid)
          await redis.multi().hdel(this.chatCacheKey, fromJid).zrem(this.chatIndexKey, fromJid).exec()
        } catch (err: any) {
          console.error(`${label}: failed merging message store`, { fromJid, toJid, error: err.message })
        }
        this.events.emit('event', { type: 'chat-merge', bot: authKey, fromJid, toJid, chat })
      },
      loadAvatar: (jid: string) => this.loadAvatar(jid),
      onAvatarChanged: (jid: string) => {
        this.refreshContactAvatar(jid).catch((err: any) =>
          console.error(`${label}: failed refreshing changed avatar`, err?.message || err))
      },
      persistChat: (chat: UiChat) => this.persistChat(chat),
      trimChatCache: () => this.trimChatCache(),
      removeNonChat: (jid: string) => this.removeNonChat(jid),
      restoreMessages: () => this.messageStore.restoreRecentMessages()
    })

    this.messageStore = new MessageStore({
      redis,
      label,
      messageIndexKey: this.messageIndexKey,
      messagePayloadKey: this.messagePayloadKey,
      mediaCacheKey: this.mediaCacheKey,
      MEDIA_CACHE_TTL_SECONDS,
      STORED_MESSAGE_LIMIT,
      MEMORY_MESSAGE_LIMIT,
      HISTORY_SYNC_WAIT_MS,
      canonicalJid: (jid: string) => this.contactCache.canonicalJid(jid),
      messages: this.messages,
      chats: this.chats,
      listChats: () => this.listChats(),
      getSock: () => this.sock,
      publicMessage: (message: UiMessage) => this.publicMessage(message),
      onMessageEvent: (jid: string, id: string, patch: MessagePatch) => {}
    })

    this.chatStore = new ChatStore({
      redis,
      label,
      chatCacheKey: this.chatCacheKey,
      chatIndexKey: this.chatIndexKey,
      messagePayloadKey: this.messagePayloadKey,
      chatSettingsSyncKey: this.chatSettingsSyncKey,
      CHAT_LIMIT,
      CHAT_SETTINGS_RESYNC_INTERVAL_MS,
      canonicalJid: (jid: string) => this.contactCache.canonicalJid(jid),
      isOwnReceipt: (receipt: any) => this.contactCache.isOwnReceipt(receipt),
      resolveContactName: (jid: string) => {
        const contact = this.contactCache.contactForJid(jid)
        return contactName(contact) || ''
      },
      chats: this.chats,
      listChats: () => this.listChats(),
      sock: this.chatStoreSocket,
      onChatEvent: (chat: UiChat) => {
        this.events.emit('event', { type: 'chat', bot: authKey, chat })
        this.emitStatusDebounced()
      }
    })

    // Scheduled ("send later") messages, stored in Redis and flushed by a timer.
    this.scheduledQueueKey = `ui:${authKey}:scheduled`
    this.scheduledSender = setInterval(() => {
      this.flushScheduledMessages().catch(err => console.error(`${label}: scheduled send failed`, err.message))
    }, 20000)
    this.scheduledSender.unref()
    // Flush shortly after startup so restarts pick up pending items quickly
    setTimeout(() => {
      this.flushScheduledMessages().catch(() => {})
    }, 5000).unref()
  }

  // -------- Public API --------

  /** `<authKey>:auth` - the hash baileys-redis-auth writes the Signal state to. */
  get authStoreKey() { return `${this.authKey}:auth` }

  /**
   * Everything needed to tell the ways "messages stop arriving" apart, without a
   * restart and without guessing: is the socket up, what failed last, and is the
   * Signal state in Redis still complete?
   */
  async diagnostics() {
    const store = await this.authStoreHealth()
    const redis = await this.redisMemoryHealth()
    const groups = [...this.chats.values()].filter(chat => chat.isGroup).length
    const pendingUndecrypted = [...this.messages.values()]
      .reduce((count, messages) => count + messages.filter(message => message.undecrypted).length, 0)
    return {
      bot: this.botId,
      authKey: this.authKey,
      label: this.label,
      account: this.id,
      connection: this.connection,
      enabled: this.enabled,
      linked: Boolean(this.state?.creds?.registered),
      qr: Boolean(this.qr),
      chats: this.chats.size,
      groups,
      contacts: this.contacts.size,
      pendingUndecrypted,
      health: { ...this.health, recentUndecryptable: this.health.recentUndecryptable.slice(0, 5) },
      authStore: store,
      redis,
      warnings: authStoreWarnings({
        policy: redis?.policy,
        usedMemory: redis?.usedMemory,
        maxMemory: redis?.maxMemory,
        store,
        groupChats: groups,
        pendingUndecrypted
      })
    }
  }

  /** Read `<authKey>:auth` without failing the whole report when Redis is unreachable. */
  async authStoreHealth(): Promise<AuthStoreSummary> {
    try {
      const fields: string[] = await this.redis.hkeys(this.authStoreKey)
      const summary = classifyAuthFields(fields)
      // One hash holding the whole Signal state is a blast-radius question;
      // MEMORY USAGE is the cheapest honest answer (best effort, may be denied).
      const bytes = await this.redis.call?.('MEMORY', 'USAGE', this.authStoreKey).catch(() => undefined)
      if (typeof bytes === 'number' && bytes > 0) summary.bytes = bytes
      return summary
    } catch (err: any) {
      return {
        available: false, fields: 0, preKeys: 0, sessions: 0, senderKeys: 0, senderKeyMemory: 0, appStateKeys: 0, creds: false,
        error: String(err?.message || err)
      } as AuthStoreSummary
    }
  }

  /** INFO memory is the one Redis surface we can count on (CONFIG is often denied). */
  async redisMemoryHealth(): Promise<RedisMemory | undefined> {
    try {
      return readRedisMemory(parseRedisInfo(await this.redis.info('memory')))
    } catch (err: any) {
      const reason = String(err?.message || err)
      this.health.lastRedisError = `INFO memory failed: ${reason}`
      this.health.lastRedisErrorAt = Date.now()
      console.warn(`${this.label}: cannot read Redis memory stats (${reason})`)
      return undefined
    }
  }

  status(): BotStatus {
    const chats = this.listChats()
    // Only count unread chats that are NOT archived, so the selector badge
    // reflects actionable (inbox) unread rather than hidden chats.
    const unreadChats = chats.filter(chat => Number(chat.unread || 0) > 0 && !chat.isArchived)
    return {
      id: this.id,
      authKey: this.authKey,
      label: this.label,
      connection: this.connection,
      linked: Boolean(this.state?.creds?.registered),
      qr: this.qr,
      chatCount: chats.length,
      unreadSessionCount: unreadChats.length,
      unreadMessageCount: chats
        .filter(chat => !chat.isArchived)
        .reduce((sum, chat) => sum + Math.max(0, Number(chat.unread || 0)), 0),
      unreadMutedSessionCount: unreadChats.filter(chat => chat.isMuted).length
    }
  }

  listChats(): UiChat[] {
    return [...this.chats.values()]
      .filter(chat => Boolean(chat.timestamp || chat.lastMessage))
      .filter(chat => !chat.jid.endsWith('@newsletter') && chat.jid !== 'status@broadcast')
      .sort((a, b) => b.timestamp - a.timestamp)
  }

  listContacts(): Array<{ jid: string; name: string; phoneNumber: string; vcard?: string }> {
    const seen = new Set<string>()
    const result: Array<{ jid: string; name: string; phoneNumber: string; vcard?: string }> = []
    const remember = (jid: string, name: string, phoneNumber = '') => {
      if (!jid || !name) return
      const canonicalJid = phoneNumber || this.lidToPhone.get(jid) || (!isLidJid(jid) ? normalizePhoneJid(jid) : jid)
      const keys = [jid, canonicalJid, phoneNumber].filter(Boolean)
      if (keys.some(key => seen.has(key))) return
      keys.forEach(key => seen.add(key))
      // Generate a WhatsApp-native vCard (must carry waid so the receiver can chat)
      const vcard = phoneNumber ? buildContactVcard(name, phoneNumber) : ''
      result.push({ jid: canonicalJid, name, phoneNumber, vcard })
    }
    for (const [jid, contact] of this.contacts) {
      const phoneNumber = this.contactCache.phoneForJid(jid, contact)
      // A masked display name ("+972∙∙∙∙∙∙∙29") must not hide the contact's number.
      const name = contactName(contact) || displayPhone(phoneNumber)
      remember(jid, name, phoneNumber)
    }
    // Also add contacts from lidToPhone that have a chat but no contact entry
    for (const [lid, phone] of this.lidToPhone) {
      const chat = this.chats.get(phone)
      if (chat?.name) remember(lid, chat.name, phone)
    }
    return result.sort((a, b) => a.name.localeCompare(b.name))
  }

  async getMessages(jid: string, limit = MEMORY_MESSAGE_LIMIT, before?: number, after?: number): Promise<UiMessage[]> {
    // Reads wait for the owner check too: a UI refresh during an account change would
    // otherwise mix the two accounts' conversations.
    await this.historyOwnerReady
    jid = this.contactCache.canonicalJid(jid)
    const safeLimit = Math.max(1, Math.min(limit, 500))
    const indexKey = this.messageIndexKey(jid)
    let ids: string[]
    if (before) {
      ids = await this.redis.zrevrangebyscore(indexKey, `(${before}`, '-inf', 'LIMIT', 0, safeLimit)
    } else if (after) {
      ids = await this.redis.zrangebyscore(indexKey, `(${after}`, '+inf', 'LIMIT', 0, safeLimit)
    } else {
      ids = await this.redis.zrange(indexKey, -safeLimit, -1)
    }
    const raw = await this.messageStore.loadMessagePayloads(jid, ids)
    return raw
      .filter(Boolean)
      .map(item => this.publicMessage(JSON.parse(item!)))
      .sort((a, b) => a.timestamp - b.timestamp)
  }

  /**
   * Return the whole stored history of a chat, oldest first.
   *
   * `getMessages` is intentionally windowed (500 newest). This walks the index
   * in pages instead, so share links can expose every message Redis still holds
   * — i.e. everything kept by UI_STORED_MESSAGE_LIMIT (0 = unlimited).
   * `max` is an optional safety cap applied to the newest chunk.
   */
  async getAllMessages(jid: string, max?: number): Promise<UiMessage[]> {
    await this.historyOwnerReady
    jid = this.contactCache.canonicalJid(jid)
    const indexKey = this.messageIndexKey(jid)
    const PAGE_SIZE = 500
    const cap = Number.isFinite(max) && Number(max) > 0 ? Number(max) : 0

    let ids: string[]
    if (cap && cap <= PAGE_SIZE) {
      ids = await this.redis.zrange(indexKey, -cap, -1)
    } else {
      const total = await this.redis.zcard(indexKey)
      const start = cap ? Math.max(0, total - cap) : 0
      ids = []
      for (let offset = start; offset < total; offset += PAGE_SIZE) {
        const page = await this.redis.zrange(indexKey, offset, Math.min(offset + PAGE_SIZE - 1, total - 1))
        if (page?.length) ids.push(...page)
      }
    }
    if (!ids.length) return []

    // Load in chunks; the whole id list is already in memory so a missing
    // payload can be dropped from the index without shifting the paging above.
    const raw: string[] = []
    for (let offset = 0; offset < ids.length; offset += PAGE_SIZE) {
      raw.push(...await this.messageStore.loadMessagePayloads(jid, ids.slice(offset, offset + PAGE_SIZE)))
    }
    return raw
      .filter(Boolean)
      .map(item => this.publicMessage(JSON.parse(item!)))
      .sort((a, b) => a.timestamp - b.timestamp)
  }

  /**
   * Return a contiguous block of full messages around an anchor message id,
   * so the UI can show the context surrounding a search hit.
   */
  async getMessagesAround(jid: string, messageId: string, limit = 40): Promise<{ messages: UiMessage[], hasOlder: boolean, hasNewer: boolean }> {
    await this.historyOwnerReady
    jid = this.contactCache.canonicalJid(jid)
    const indexKey = this.messageIndexKey(jid)
    const anchor = await this.messageStore.getStoredMessage(jid, messageId)
    if (!anchor) return { messages: [], hasOlder: false, hasNewer: false }
    const half = Math.max(1, Math.ceil(limit / 2))
    const ts = anchor.timestamp || 0
    // Exclusive score bounds so the anchor isn't duplicated; consistent with `before`.
    const olderIds = await this.redis.zrevrangebyscore(indexKey, `(${ts}`, '-inf', 'LIMIT', 0, half)
    const newerIds = await this.redis.zrangebyscore(indexKey, `(${ts}`, '+inf', 'LIMIT', 0, half)
    const ids = [...[...olderIds].reverse(), messageId, ...newerIds]
    const raw = await this.messageStore.loadMessagePayloads(jid, ids)
    const messages = raw
      .filter(Boolean)
      .map(item => this.publicMessage(JSON.parse(item!)))
      .sort((a, b) => a.timestamp - b.timestamp)
    const olderCount = await this.redis.zcount(indexKey, '-inf', `(${ts}`)
    const newerCount = await this.redis.zcount(indexKey, `(${ts}`, '+inf')
    return {
      messages,
      hasOlder: olderCount > half,
      hasNewer: newerCount > half
    }
  }

  /**
   * Search the `text` of stored messages across chats (recent-biased, bounded).
   * Returns lightweight rows (no `raw`/media) enriched with chat metadata.
   */
  async searchMessages(query: string, opts: { chatJid?: string, limit?: number, maxScan?: number } = {}): Promise<{ results: any[], truncated: boolean }> {
    await this.historyOwnerReady
    const q = String(query || '').trim().toLowerCase()
    if (!q) return { results: [], truncated: false }
    const limit = Math.max(1, Math.min(Number(opts.limit) || 50, 200))
    // Search the whole stored history, not only the newest slice: page through
    // each chat's index (500 ids at a time) instead of scanning a fixed window,
    // so messages older than the newest 500 per chat are found too.
    const maxScan = Math.max(limit, Number(opts.maxScan) || 20000)
    const PAGE = 500

    const candidateJids = opts.chatJid
      ? [this.contactCache.canonicalJid(opts.chatJid)]
      : await this.redis.zrevrange(this.chatIndexKey, 0, -1)

    const results: any[] = []
    let scanned = 0
    for (const jid of candidateJids) {
      if (results.length >= limit || scanned >= maxScan) break
      if (!jid) continue
      // Page from newest to oldest until the index is exhausted.
      let exhausted = false
      for (let offset = 0; !exhausted && results.length < limit && scanned < maxScan; offset += PAGE) {
        const ids: string[] = await this.redis.zrevrange(this.messageIndexKey(jid), offset, offset + PAGE - 1)
        if (!ids.length) break
        if (ids.length < PAGE) exhausted = true
        const raw = await this.messageStore.loadMessagePayloads(jid, ids)
        scanned += ids.length
        for (const item of raw) {
          if (!item) continue
          let message: UiMessage
          try { message = JSON.parse(item) } catch { continue }
          const text = String(message.text || '')
          if (!text || !text.toLowerCase().includes(q)) continue
          const safe = this.publicMessage(message)
          results.push({
            jid: safe.jid,
            id: safe.id,
            text: safe.text,
            sender: safe.sender,
            fromMe: safe.fromMe,
            timestamp: safe.timestamp,
            type: safe.type
          })
          if (results.length >= limit) break
        }
      }
    }

    results.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))

    // Enrich with chat metadata (name etc.) for display.
    const uniqueJids = [...new Set(results.map((r: any) => r.jid))].filter(Boolean)
    const chatsById = new Map<string, UiChat>()
    if (uniqueJids.length) {
      const chatRows = await this.redis.hmget(this.chatCacheKey, ...uniqueJids)
      for (let i = 0; i < uniqueJids.length; i++) {
        const row = chatRows[i]
        if (!row) continue
        try { chatsById.set(uniqueJids[i], JSON.parse(row)) } catch {}
      }
    }
    for (const result of results) {
      const chat = chatsById.get(result.jid)
      result.chatName = chat?.name || ''
      result.displayJid = chat?.displayJid || chat?.phoneNumber || ''
      result.isGroup = Boolean(chat?.isGroup)
    }

    return { results, truncated: scanned >= maxScan }
  }

  async syncOlderMessages(jid: string, count = 50) {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.resolveOutgoingJid(jid)
    const oldest = await this.messageStore.getOldestStoredMessage(jid)
    if (!oldest) {
      const requestId = await this.messageStore.requestFullHistorySync()
      const messages = await this.messageStore.waitForStoredMessages(
        jid,
        Math.min(HISTORY_SYNC_INITIAL_WAIT_MS, HISTORY_SYNC_WAIT_MS, WA_QUERY_TIMEOUT_MS)
      )
      return { requestId, requested: 'full-history', received: messages.length, messages }
    }

    // The UI/store JID may be canonicalized from LID to PN. WhatsApp history
    // queries must use the original transport key or the phone returns an empty chunk.
    const transportKey = oldest.raw?.key || oldest.key || {}
    const key = {
      ...transportKey,
      id: transportKey.id || oldest.id,
      fromMe: transportKey.fromMe ?? oldest.fromMe,
      remoteJid: transportKey.remoteJid || jid
    }
    if (!key.id || !key.remoteJid) {
      const err: any = new Error('להודעה הישנה ביותר אין מזהה תקין להורדת היסטוריה מהטלפון')
      err.statusCode = 409
      throw err
    }
    const timestamp = normalizeTimestamp(oldest.raw?.messageTimestamp || oldest.timestamp || Date.now())
    const requestCount = Math.max(1, Math.min(count, 50))
    console.log(`${this.label}: requesting older messages`, {
      chatJid: key.remoteJid,
      uiJid: jid,
      anchorId: key.id,
      anchorTimestamp: timestamp,
      count: requestCount
    })
    const requestId = await this.sock.fetchMessageHistory(requestCount, key, timestamp)
    const messages = await this.messageStore.waitForOlderMessages(
      jid,
      oldest.timestamp,
      Math.min(HISTORY_SYNC_INITIAL_WAIT_MS, HISTORY_SYNC_WAIT_MS, WA_QUERY_TIMEOUT_MS)
    )
    return {
      requestId,
      requested: requestCount,
      anchorId: key.id,
      anchorJid: key.remoteJid,
      anchorTimestamp: timestamp,
      received: messages.length,
      messages
    }
  }

  async syncChatSettings(forceSnapshot = false) {
    if (!this.sock) throw new Error('Socket not connected')
    if (forceSnapshot) await this.state.keys.set({ 'app-state-sync-version': { regular_high: null } })
    await this.sock.resyncAppState(['regular_high'], true)
    return { ok: true, forceSnapshot }
  }

  /**
   * Drop the WhatsApp session. Credentials always go - after a logout or a broken
   * session the device has to pair again. The stored conversations go only when the
   * caller asks for it: 7.2.0 maps a server-side stream error 516 to `loggedOut`, and
   * treating that as "this account is gone" deleted whole conversations for what was
   * a dropped connection. History is only dropped on an explicit action here.
   */
  async purgeAccountData(reason = 'manual', options: { keepHistory?: boolean } = {}) {
    const keepHistory = options.keepHistory === true
    this.health.accountPurges += 1
    this.health.lastPurgeReason = reason
    this.health.lastPurgeAt = Date.now()
    this.health.lastPurgeKeptHistory = keepHistory
    console.warn(`${this.label}: ${keepHistory ? 'clearing the WhatsApp session' : 'PURGING the WhatsApp session and its cached history'}`, {
      reason,
      purges: this.health.accountPurges,
      keptHistory: keepHistory
    })
    const work: Array<Promise<unknown>> = [
      deleteHSetKeys({ redis: this.redis, sessionId: this.authKey, logger: console.log })
    ]
    if (!keepHistory) work.push(this.deleteStoredHistory())
    await Promise.all(work)
    if (!keepHistory) {
      this.clearHistoryInMemory()
      // Tell the UI to drop what it shows. With history kept the conversations are
      // still there and should stay on screen - a re-pair brings them back.
      this.events?.emit('event', { type: 'account-purged', bot: this.authKey })
    }
    const freshCreds = initAuthCreds()
    for (const key of Object.keys(this.state.creds || {})) delete this.state.creds[key]
    Object.assign(this.state.creds, freshCreds)
    this.id = ''
    this.qr = ''
  }

  /** The stored conversations, and everything derived from them. */
  private async deleteStoredHistory() {
    // Keep the UI's connect/disconnect preference: it belongs to the operator, not to
    // the account, and must survive a logout/link cycle (and a purge running from the
    // socket-close handler in parallel with unlink()).
    await deleteRedisPattern(this.redis, `ui:${this.authKey}:*`, this.connectionEnabledKey)
  }

  private clearHistoryInMemory() {
    this.chats.clear()
    this.messages.clear()
    this.contacts.clear()
    this.lidToPhone.clear()
    this.healedGroups.clear()
    this.pendingChatSettings.clear()
    this.transcriptionCache.clear()
    this.linkPreviewCache.clear()
    this.callPeers.clear()
    this.avatarLoads.clear()
    this.avatarFailures.clear()
    this.avatarQueue = []
    this.avatarActive = 0
  }

  /**
   * Stored conversations belong to the WhatsApp identity that produced them. An
   * automatic logout keeps them, so the next pairing has to prove it is the same
   * account before inheriting them - otherwise one account would read another's
   * chats. Called on every open, when the identity is known.
   */
  async adoptHistoryOwner(accountId: string | undefined) {
    const owner = String(accountId || '').split(':')[0].split('@')[0]
    if (!owner) return
    let stored: string | null = null
    try {
      stored = await this.redis.get(this.historyOwnerKey)
    } catch (error: any) {
      this.recordHistoryOwnerFailure('reading the stored history owner', error)
      return
    }
    if (stored && stored !== owner) {
      this.health.historyResets += 1
      this.health.lastHistoryResetReason = `history belonged to ${stored}, this device pairs as ${owner}`
      console.warn(`${this.label}: dropping stored history - it belongs to another WhatsApp account`, {
        stored,
        owner,
        resets: this.health.historyResets
      })
      try {
        await this.deleteStoredHistory()
      } catch (error: any) {
        // The old conversations are still in Redis. Recording the new owner now would
        // make them look like this account's - and nothing would ever retry the delete.
        this.recordHistoryOwnerFailure('dropping another account\'s history', error)
        return
      }
      this.clearHistoryInMemory()
      this.events?.emit('event', { type: 'account-purged', bot: this.authKey })
    }
    if (stored !== owner) {
      await this.redis.set(this.historyOwnerKey, owner).catch((error: any) =>
        this.recordHistoryOwnerFailure('storing the history owner', error))
    }
    this.historyOwnerOk = true
    this.health.lastHistoryOwnerError = ''
  }

  /** The store's owner is unknown: keep writes out of it until a later check settles it. */
  private recordHistoryOwnerFailure(what: string, error: any) {
    this.historyOwnerOk = false
    this.health.lastHistoryOwnerError = `${what}: ${error?.message || error}`
    console.error(`${this.label}: could not settle the stored history's owner (${what}) - not recording until it does`, error?.message || error)
  }

  /**
   * Installed before a connection exists, so a flush that carries the account change
   * and this connection's first messages cannot record them into a store still being
   * deleted. Settled by the check, or by the connection ending without one.
   */
  private startHistoryOwnerGate() {
    this.finishHistoryOwnerGate()
    this.historyOwnerReady = new Promise<void>(resolve => { this.settleHistoryOwner = resolve })
    this.historyOwnerOk = true
    this.historyOwnerPending = false
  }

  private finishHistoryOwnerGate() {
    const settle = this.settleHistoryOwner
    this.settleHistoryOwner = undefined
    settle?.()
  }

  /** Waits for the owner check and reports whether the store may be written to. */
  private async waitForHistoryOwner(): Promise<boolean> {
    await this.historyOwnerReady
    return this.historyOwnerOk
  }

  private skipUnsettledHistory(count: number, what: string) {
    this.health.historyOwnerFailures += 1
    console.warn(`${this.label}: skipping ${count} ${what} - the stored history's owner is unsettled`, {
      reason: this.health.lastHistoryOwnerError,
      skipped: this.health.historyOwnerFailures
    })
  }

  async markRead(jid: string) {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.canonicalJid(jid)
    if (shouldIgnoreUiJid(jid)) return { marked: 0 }
    const stored = await this.messageStore.getStoredMessages(jid, 200)
    const memory = this.messages.get(jid) || []
    const all = [...stored, ...memory]
    const keys = all
      .filter(message => !message.fromMe && message.key?.id)
      .map(message => ({ ...message.key, remoteJid: jid }))
    if (keys.length) await this.sock.readMessages(keys)
    // Persist the read state on the stored incoming messages themselves, exactly
    // like device-originated reads do (messages.update). Without this,
    // recalculateUnreadCounts() (runs after every resume) counts those messages
    // as unread again and resurrects the badge in every open browser.
    const seen = new Set<string>()
    let read = 0
    for (const message of all) {
      if (message.fromMe || !message.id || seen.has(message.id)) continue
      seen.add(message.id)
      if (messageStatusRank(message.status) >= 4) continue
      this.updateStoredMessage(jid, message.id, { status: 4 })
      read++
    }
    this.setChatUnread(jid, 0)
    return { marked: keys.length, read, remote: true }
  }

  async markLocalRead(jid: string) {
    jid = this.contactCache.canonicalJid(jid)
    if (shouldIgnoreUiJid(jid)) return { marked: 0 }
    this.setChatUnread(jid, 0)
    return { marked: 0, remote: false }
  }

  async markAllRead() {
    if (!this.sock) throw new Error('Socket not connected')
    let total = 0
    for (const chat of this.listChats()) {
      if (chat.unread > 0) {
        try {
          await this.markRead(chat.jid)
          total++
        } catch {}
      }
    }
    return { marked: total }
  }

  async archiveChat(jid: string, archive: boolean) {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.canonicalJid(jid)
    await this.sock.chatModify({ archive }, jid)
    // Update local chat state immediately
    const chat = this.chats.get(jid)
    if (chat) {
      chat.isArchived = archive
      this.persistChat(chat)
    }
    return { ok: true, archived: archive }
  }

  /**
   * Build the `lastMessages` payload required by Baileys' chatModify for
   * archive/clear/delete sync actions. The list must be sorted reverse
   * chronologically and only needs to cover the most recent messages.
   */
  private async lastMessagesForChat(jid: string): Promise<proto.SyncActionValue.ISyncActionMessageRange['messages']> {
    let messages = this.messages.get(jid) || []
    if (!messages.length) {
      const stored = await this.messageStore.getStoredMessages(jid, 20)
      messages = stored
    }
    const lastMessages = messages
      .slice(-20)
      .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
      .map(message => {
        const seconds = message.timestamp || 0
        const key: proto.IMessageKey = {
          ...(message.key || {}),
          id: message.id,
          remoteJid: jid,
          fromMe: Boolean(message.fromMe)
        }
        return { key, messageTimestamp: Math.floor(seconds / 1000) }
      })
      // Baileys rejects group messages from others without a participant.
      .filter(entry => !(isJidGroup(jid) && !entry.key.fromMe && !entry.key.participant))
    return lastMessages.length ? lastMessages : undefined
  }

  /**
   * Clear the content of a chat/group.
   * - `local`: wipe messages + media from the server store only.
   * - `remote`: also tell the phone to clear the chat (keep the chat entry).
   * - `both` (default): local + remote.
   */
  async clearChat(jid: string, scope: 'local' | 'remote' | 'both' = 'both') {
    jid = this.contactCache.canonicalJid(jid)
    if (scope === 'remote' || scope === 'both') {
      if (!this.sock) throw new Error('Socket not connected')
      const lastMessages = await this.lastMessagesForChat(jid)
      await this.sock.chatModify({ clear: true, lastMessages }, jid)
    }
    if (scope === 'local' || scope === 'both') {
      await this.clearLocalChatContent(jid)
      this.events.emit('event', { type: 'chat-cleared', bot: this.authKey, jid })
    }
    return { ok: true, jid, scope }
  }

  /** Remove stored messages + cached media for a chat without touching the chat entry. */
  async clearLocalChatContent(jid: string) {
    jid = this.contactCache.canonicalJid(jid)
    const chat = this.chats.get(jid)
    if (chat) {
      chat.lastMessage = ''
      chat.lastMessageId = ''
      chat.lastMessageFromMe = false
      chat.lastMessageStatus = undefined
      chat.lastMessageReceipt = undefined
      chat.lastMessageUserReceipt = undefined
      chat.unread = 0
      this.persistChat(chat)
      this.events.emit('event', { type: 'chat', bot: this.authKey, chat })
    }
    this.messages.delete(jid)
    await this.messageStore.clearMediaStore(jid).catch(() => {})
    await this.messageStore.removeMessageStore(jid)
  }

  /**
   * Delete a chat/group entirely.
   * - `local`: remove messages, media and the chat entry from the server store.
   * - `remote`: also delete the chat from the phone.
   * - `both` (default): local + remote.
   */
  async deleteChat(jid: string, scope: 'local' | 'remote' | 'both' = 'both') {
    jid = this.contactCache.canonicalJid(jid)
    if (scope === 'remote' || scope === 'both') {
      if (!this.sock) throw new Error('Socket not connected')
      const lastMessages = await this.lastMessagesForChat(jid)
      await this.sock.chatModify({ delete: true, lastMessages }, jid)
    }
    if (scope === 'local' || scope === 'both') {
      await this.messageStore.clearMediaStore(jid).catch(() => {})
      await this.messageStore.removeMessageStore(jid)
      this.messages.delete(jid)
      await this.removeChatStore(jid)
      this.events.emit('event', { type: 'chat-deleted', bot: this.authKey, jid })
    }
    return { ok: true, jid, scope }
  }

  /**
   * Clear the content of every archived chat/group, locally and on the phone.
   * `deleteChats` removes the archived chats entirely instead of just clearing
   * their messages.
   */
  async clearArchivedChats(options: { scope?: 'local' | 'remote' | 'both'; deleteChats?: boolean } = {}) {
    const scope = options.scope || 'both'
    const archived = this.listChats().filter(chat => chat.isArchived)
    const result: { jid: string; ok: boolean; error?: string }[] = []
    for (const chat of archived) {
      try {
        if (options.deleteChats) await this.deleteChat(chat.jid, scope)
        else await this.clearChat(chat.jid, scope)
        result.push({ jid: chat.jid, ok: true })
      } catch (err: any) {
        result.push({ jid: chat.jid, ok: false, error: err?.message || String(err) })
      }
    }
    return {
      ok: true,
      total: archived.length,
      cleared: result.filter(item => item.ok).length,
      failed: result.filter(item => !item.ok).length,
      results: result
    }
  }

  async muteChat(jid: string, muted: boolean) {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.canonicalJid(jid)
    // Mute for 1 week (604800000 ms), or null to unmute
    const muteDuration = muted ? 7 * 24 * 60 * 60 * 1000 : null
    await this.sock.chatModify({ mute: muteDuration }, jid)
    // Update local chat state immediately
    const chat = this.chats.get(jid)
    if (chat) {
      chat.isMuted = muted
      this.persistChat(chat)
    }
    return { ok: true, muted }
  }

  async getMedia(jid: string, messageId: string) {
    return await this.messageStore.getMedia(jid, messageId)
  }

  async loadAvatar(jid: string, force = false): Promise<void> {
    jid = this.contactCache.canonicalJid(jid)
    if (!jid || !this.sock) return

    const existing = this.avatarLoads.get(jid)
    if (existing) {
      // A forced reload (photo changed) must wait for the in-flight fetch so the
      // fresh image wins, then start a new load instead of reusing the old one.
      if (!force) return existing
      await existing.catch(() => {})
    }
    if (!force && (this.avatarFailures.get(jid) || 0) > Date.now()) return
    if (force) this.avatarFailures.delete(jid)

    const load = this.queueAvatarLoad(() => this.fetchAndCacheAvatar(jid))
    this.avatarLoads.set(jid, load)
    try {
      await load
    } finally {
      if (this.avatarLoads.get(jid) === load) this.avatarLoads.delete(jid)
    }
  }

  /**
   * The contact's profile photo changed. Drop the cached image variants, tell
   * connected UIs to refetch it (chat event carries a new avatarVersion that
   * busts the browser cache), then download the new photo right away so it is
   * ready before the next avatar request.
   */
  async refreshContactAvatar(jid: string): Promise<void> {
    jid = this.contactCache.canonicalJid(jid)
    if (!jid || shouldIgnoreUiJid(jid)) return
    const keys = [
      Bot.avatarKey(this.authKey, jid, 'default'),
      Bot.avatarKey(this.authKey, jid, 'large')
    ]
    await this.redis.del(...keys).catch((err: any) =>
      console.error(`${this.label}: failed clearing avatar cache`, err?.message || err))
    this.avatarFailures.delete(jid)
    const chat = this.chats.get(jid)
    if (chat) {
      chat.avatarVersion = Date.now()
      this.persistChat(chat)
      this.events.emit('event', { type: 'chat', bot: this.authKey, chat })
    }
    await this.loadAvatar(jid, true)
  }

  static avatarKey(authKey: string, jid: string, size: 'default' | 'large'): string {
    const base = `ui:${authKey}:avatar:${jid}`
    return size === 'large' ? `${base}:lg` : base
  }

  async fetchAndCacheAvatar(jid: string): Promise<void> {
    const contact = this.contactCache.contactForJid(jid)
    const imgUrl = contact?.imgUrl
    let sourceUrl = imgUrl && imgUrl !== 'changed' && imgUrl.startsWith('https://') ? imgUrl : ''
    let avatarNotFound = false
    if (sourceUrl) {
      const avatar = await this.downloadOriginalAvatar(sourceUrl)
      if (avatar) {
        await this.cacheAvatarVariants(jid, avatar)
        this.avatarFailures.delete(jid)
        return
      }
      sourceUrl = ''
    }

    if (!sourceUrl) {
      try {
        // User profile-picture IQs time out when Baileys attaches its stored privacy token.
        // This does not affect the separate privacy-token path used for 1:1 messages.
        if (this.sock!.serverProps) this.sock.serverProps.profilePicPrivacyToken = false
        sourceUrl = await this.withTimeout(
          this.sock.profilePictureUrl(jid, 'image', 10000),
          10500
        ) || ''
      } catch (err: any) {
        if (this.isAvatarNotFoundError(err)) {
          avatarNotFound = true
        } else {
          console.error(`${this.label}: avatar lookup failed for ${jid}`, err.message)
        }
      }
    }

    if (avatarNotFound) {
      this.avatarFailures.set(jid, Date.now() + 24 * 60 * 60 * 1000)
      return
    }

    if (!sourceUrl) {
      this.avatarFailures.set(jid, Date.now() + 6 * 60 * 1000)
      return
    }

    const avatar = await this.downloadOriginalAvatar(sourceUrl)
    if (avatar) {
      await this.cacheAvatarVariants(jid, avatar)
      this.avatarFailures.delete(jid)
    } else {
      this.avatarFailures.set(jid, Date.now() + 5 * 60 * 1000)
    }
  }

  queueAvatarLoad(task: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const run = () => {
        this.avatarActive += 1
        task()
          .then(resolve, reject)
          .finally(() => {
            this.avatarActive -= 1
            this.avatarQueue.shift()?.()
          })
      }
      if (this.avatarActive < 2) run()
      else this.avatarQueue.push(run)
    })
  }

  isAvatarNotFoundError(error: any): boolean {
    const text = String(error?.message || error || '').toLowerCase()
    const status = Number(error?.output?.statusCode || error?.statusCode || error?.status || 0)
    return status === 404 || text.includes('item-not-found') || text.includes('not found')
  }

  async withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timeout')), ms)
    })
    try {
      return await Promise.race([promise, timeoutPromise])
    } finally {
      clearTimeout(timer!)
    }
  }

  async downloadOriginalAvatar(url: string): Promise<Buffer | undefined> {
    try {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 15000)
      let response: Response
      try {
        response = await fetch(url, {
          signal: controller.signal,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept': 'image/webp,image/*,*/*'
          }
        })
      } finally {
        clearTimeout(timeout)
      }
      if (!response.ok) {
        console.error(`${this.label}: avatar download returned ${response.status} from ${url.slice(0, 80)}`)
        return undefined
      }
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.length < 50) {
        console.error(`${this.label}: avatar too small (${buffer.length} bytes) from ${url.slice(0, 80)}`)
        return undefined
      }
      return buffer
    } catch (err: any) {
      console.error(`${this.label}: failed to download avatar`, err.message, 'from', url.slice(0, 80))
      return undefined
    }
  }

  // Build and cache both a small thumbnail (low memory for the chat list) and a
  // full-resolution re-encode (for displaying the avatar large in the popup).
  async cacheAvatarVariants(jid: string, original: Buffer) {
    const smallKey = Bot.avatarKey(this.authKey, jid, 'default')
    const largeKey = Bot.avatarKey(this.authKey, jid, 'large')
    const [small, large] = await Promise.all([
      sharp(original).rotate().resize({ width: 96, height: 96, fit: 'cover', position: 'centre' }).webp({ quality: 82 }).toBuffer(),
      sharp(original).rotate().webp({ quality: 92 }).toBuffer()
    ])
    await Promise.all([
      this.redis.set(smallKey, small),
      this.redis.set(largeKey, large)
    ])
  }


  async groupParticipants(jid: string): Promise<GroupMention[]> {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.resolveOutgoingJid(jid)
    if (!isJidGroup(jid)) return []
    const group = await this.sock.groupMetadata(jid)
    const useLid = group.addressingMode === 'lid'
    const recentMessages = await this.messageStore.getStoredMessages(jid, 500).catch(() => this.messages.get(jid) || [])
    const allMemoryMessages = [...(this.messages?.values() || [])].flat()
    return Promise.all((group.participants || []).map(async participant => {
      this.contactCache.rememberContact(participant)
      const mentionJid = useLid
        ? participant.lid || (participant.id?.endsWith('@lid') ? participant.id : '')
        : participant.phoneNumber || participant.id
      let phoneNumber = this.contactCache.phoneForJid(mentionJid || participant.id, participant)
      if (!phoneNumber && mentionJid.endsWith('@lid')) {
        phoneNumber = await this.contactCache.resolveLidToPhone(mentionJid) || ''
      }
      const savedContact = this.contactCache.contactForJid(mentionJid || participant.id)
        || this.contactCache.contactForJid(phoneNumber)
      const directChat = this.chats?.get(phoneNumber)
        || [...(this.chats?.values() || [])].find(chat => !chat.isGroup && chat.phoneNumber === phoneNumber)
      const directChatName = directChat?.name
        && directChat.name !== directChat.jid
        && directChat.name !== directChat.displayJid
        && !/^\+?\d+$/.test(directChat.name)
        && !isMaskedPhoneName(directChat.name)
        ? directChat.name
        : ''
      const identifiers = new Set([mentionJid, participant.id, participant.lid, participant.phoneNumber, phoneNumber].filter(Boolean))
      const historicalName = [...recentMessages].reverse().find(message => {
        const key = message.key as any
        const messageIdentifiers = [key?.participant, key?.participantAlt, key?.participantPn]
        if (messageIdentifiers.some(value => value && identifiers.has(value))) return true
        const participantPhone = displayPhone(phoneNumber)
        return Boolean(participantPhone && message.senderNumber === participantPhone)
      })?.raw?.pushName || [...recentMessages].reverse().find(message => {
        const key = message.key as any
        return [key?.participant, key?.participantAlt, key?.participantPn].some(value => value && identifiers.has(value))
      })?.sender
      const usableHistoricalName = historicalName && !/^\+?\d+$/.test(historicalName) && !isMaskedPhoneName(historicalName) ? historicalName : ''
      const participantPhone = displayPhone(phoneNumber)
      const globalMessage = [...allMemoryMessages].reverse().find(message => {
        const key = message.key as any
        if (participantPhone && message.senderNumber === participantPhone) return true
        return [key?.participant, key?.participantAlt, key?.participantPn].some(value => value && identifiers.has(value))
      })
      const globalName = globalMessage?.raw?.pushName || globalMessage?.sender || ''
      const usableGlobalName = globalName && !/^\+?\d+$/.test(globalName) && !isMaskedPhoneName(globalName) ? globalName : ''
      const sharedName = sharedWhatsAppNames.get(phoneNumber) || sharedWhatsAppNames.get(mentionJid)
      const learnedWhatsAppName = whatsappName(savedContact)
        || whatsappName(participant)
        || usableHistoricalName
        || usableGlobalName
      if (learnedWhatsAppName) {
        for (const id of identifiers) sharedWhatsAppNames.set(id, learnedWhatsAppName)
      }
      const name = contactName(savedContact)
        || whatsappName(savedContact)
        || whatsappName(participant)
        || directChatName
        || usableHistoricalName
        || usableGlobalName
        || sharedName
        || 'Unknown participant'
      if (name !== 'Unknown participant' && !/^\+?\d+$/.test(name) && !isMaskedPhoneName(name)) {
        for (const id of identifiers) sharedWhatsAppNames.set(id, name)
      }
      return { jid: mentionJid, name, phoneNumber, admin: participant.admin || undefined }
    })).then(participants => participants.filter(participant => participant.jid))
  }

  async groupInfo(jid: string) {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.resolveOutgoingJid(jid)
    if (!isJidGroup(jid)) return { subject: '', description: '', creation: 0, participantCount: 0 }
    const group = await this.sock.groupMetadata(jid)
    return {
      subject: group.subject || '',
      description: group.desc || '',
      creation: group.creation || 0,
      participantCount: (group.participants || []).length
    }
  }

  async groupAddParticipant(jid: string, phone: string) {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.resolveOutgoingJid(jid)
    if (!isJidGroup(jid)) throw new Error('Not a group')
    let digits = String(phone || '').replace(/[^\d]/g, '')
    if (digits.startsWith('0') && digits.length > 1) digits = `972${digits.slice(1)}`
    const target = this.contactCache.resolveOutgoingJid(digits)
    if (!target) throw new Error('לא ניתן לפתור את המספר')
    return this.sock.groupParticipantsUpdate(jid, [target], 'add')
  }

  async groupLeave(jid: string) {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.resolveOutgoingJid(jid)
    if (!isJidGroup(jid)) throw new Error('Not a group')
    return this.sock.groupLeave(jid)
  }

  async groupUpdate(jid: string, subject?: string, description?: string) {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.resolveOutgoingJid(jid)
    if (!isJidGroup(jid)) throw new Error('Not a group')
    const canonical = this.contactCache.canonicalJid(jid)
    if (subject !== undefined && subject !== null) {
      try {
        await this.sock.groupUpdateSubject(jid, String(subject))
      } catch (err: any) {
        throw groupEditError(err, 'name')
      }
      // WhatsApp echoes the change as an app-state patch that can land seconds
      // later (or not at all), while the throttled group-metadata cache holds the
      // old subject for up to ten minutes — so the chat list kept showing the old
      // name after a successful rename. Apply the new subject here and drop the
      // cache entry, so the next refresh cannot bring the old name back.
      this.contactCache.upsertGroupMetadata(canonical, { subject: String(subject) })
      await this.redis.del(this.groupMetadataCacheKey(canonical)).catch(() => {})
    }
    if (description !== undefined && description !== null) {
      try {
        await this.sock.groupUpdateDescription(jid, String(description))
      } catch (err: any) {
        throw groupEditError(err, 'description')
      }
      await this.redis.del(this.groupMetadataCacheKey(canonical)).catch(() => {})
    }
  }

  /**
   * Replace the group photo with an uploaded image. WhatsApp wants a square JPEG,
   * so the file is resized here — any photo or screenshot works. The same bytes
   * are cached as the group's avatar immediately: the profile-picture IQ keeps
   * returning the old URL for a while after the change, which would otherwise
   * leave the UI showing the previous photo.
   */
  async setGroupPhoto(jid: string, image: Buffer) {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.resolveOutgoingJid(jid)
    if (!isJidGroup(jid)) throw new Error('Not a group')
    let photo: Buffer
    try {
      photo = await sharp(image, { failOn: 'none' }).rotate()
        .resize({ width: 640, height: 640, fit: 'cover', position: 'centre' })
        .jpeg({ quality: 88 })
        .toBuffer()
    } catch {
      throw new Error('לא ניתן לקרוא את התמונה שהועלתה')
    }
    try {
      await this.sock.updateProfilePicture(jid, photo)
    } catch (err: any) {
      throw groupEditError(err, 'photo')
    }
    const canonical = this.contactCache.canonicalJid(jid)
    await this.cacheAvatarVariants(canonical, photo)
    this.avatarFailures.delete(canonical)
    const chat = this.chats.get(canonical)
    if (chat) {
      chat.avatarVersion = Date.now()
      this.persistChat(chat)
      this.events.emit('event', { type: 'chat', bot: this.authKey, chat })
    }
    return true
  }

  /**
   * Public join link for a group (https://chat.whatsapp.com/<code>). Returns ''
   * when the group has no invite code; throws when the bot lacks permission
   * (only group admins can read the invite code) — callers treat both as
   * "link not available".
   */
  /**
   * Groups the bot administers (admin or superadmin), for "add to group" pickers.
   * The bot's own participant entry may be recorded in LID or PN form (or both),
   * depending on the group's addressing mode — so match against every known
   * identity (id / lid / phoneNumber) of the account.
   */
  async managedGroups(): Promise<Array<{ jid: string; subject: string }>> {
    if (!this.sock) throw new Error('Socket not connected')
    const groups = await this.sock.groupFetchAllParticipating()
    const bare = (value: unknown) => String(value || '').split(':')[0].split('@')[0]
    const ownIds = new Set([
      bare(this.id),
      bare(this.sock.user?.lid),
      bare(this.sock.user?.phoneNumber),
      bare(this.sock.user?.id)
    ].filter(Boolean))
    const result: Array<{ jid: string; subject: string }> = []
    for (const group of Object.values(groups || {}) as any[]) {
      const me = (group.participants || []).find(participant =>
        [participant?.id, participant?.lid, participant?.phoneNumber]
          .some(value => value && ownIds.has(bare(value))))
      if (me?.admin || me?.isAdmin || me?.isSuperAdmin) result.push({ jid: group.id, subject: group.subject || group.id })
    }
    if (!result.length) {
      console.log(`${this.label}: managedGroups found none — own identities [${[...ownIds].join(', ')}], groups fetched: ${Object.keys(groups || {}).length}`)
    }
    return result.sort((a, b) => a.subject.localeCompare(b.subject, 'he'))
  }

  async groupInviteLink(jid: string): Promise<string> {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.resolveOutgoingJid(jid)
    if (!isJidGroup(jid)) throw new Error('Not a group')
    const code = await this.sock.groupInviteCode(jid)
    return code ? `https://chat.whatsapp.com/${code}` : ''
  }

  // -------- Scheduled ("send later") messages --------

  async scheduleMessage(jid: string, text: string, sendAt: number): Promise<{ id: string, sendAt: number }> {
    jid = this.contactCache.resolveOutgoingJid(jid)
    const id = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    const item = { id, jid, text, sendAt, attempts: 0 }
    await this.redis.zadd(this.scheduledQueueKey, sendAt, JSON.stringify(item))
    this.events.emit('event', { type: 'scheduled', bot: this.authKey, jid })
    return { id, sendAt }
  }

  async scheduledMessages(jid?: string) {
    const rows = await this.redis.zrange(this.scheduledQueueKey, 0, -1)
    const items = []
    for (const row of rows) {
      try {
        const item = JSON.parse(row)
        if (!jid || this.contactCache.canonicalJid(item.jid) === this.contactCache.canonicalJid(jid)) {
          items.push({ id: item.id, jid: this.contactCache.canonicalJid(item.jid), text: item.text, sendAt: item.sendAt })
        }
      } catch {}
    }
    return items.sort((a, b) => a.sendAt - b.sendAt)
  }

  async cancelScheduledMessage(id: string) {
    const rows = await this.redis.zrange(this.scheduledQueueKey, 0, -1)
    for (const row of rows) {
      try {
        const item = JSON.parse(row)
        if (item?.id === id) {
          await this.redis.zrem(this.scheduledQueueKey, row)
          this.events.emit('event', { type: 'scheduled', bot: this.authKey, jid: item.jid })
        }
      } catch {}
    }
  }

  // Edit a pending scheduled message (text and/or time) by re-queuing it.
  async updateScheduledMessage(id: string, text: string, sendAt: number) {
    const rows = await this.redis.zrange(this.scheduledQueueKey, 0, -1)
    for (const row of rows) {
      let item: any
      try { item = JSON.parse(row) } catch { continue }
      if (item?.id !== id) continue
      await this.redis.zrem(this.scheduledQueueKey, row)
      const next = { ...item, text, sendAt, attempts: 0 }
      await this.redis.zadd(this.scheduledQueueKey, sendAt, JSON.stringify(next))
      this.events.emit('event', { type: 'scheduled', bot: this.authKey, jid: item.jid })
      return { id, sendAt }
    }
    throw new Error('הודעה מתוזמנת לא נמצאה')
  }

  // Send everything whose time has come. Called on a timer; also runs once at
  // startup so pending messages survive restarts.
  async flushScheduledMessages() {
    if (!this.sock) return
    // A send reads stored history (its quoted context) and writes to the same account:
    // hold it until the owner is settled, and drop this tick if it could not be.
    if (!await this.waitForHistoryOwner()) {
      this.skipUnsettledHistory(1, 'scheduled send tick')
      return
    }
    const now = Date.now()
    const rows = await this.redis.zrangebyscore(this.scheduledQueueKey, 0, now)
    for (const row of rows) {
      let item: any
      try { item = JSON.parse(row) } catch { await this.redis.zrem(this.scheduledQueueKey, row); continue }
      if (!item?.jid || !item?.text) {
        await this.redis.zrem(this.scheduledQueueKey, row)
        continue
      }
      try {
        await this.sendText(item.jid, item.text)
        await this.redis.zrem(this.scheduledQueueKey, row)
        this.events.emit('event', { type: 'scheduled', bot: this.authKey, jid: item.jid })
        console.log(`${this.label}: scheduled message sent to ${item.jid}`)
      } catch (err: any) {
        // Keep the message for the next tick, but give up after repeated failures
        item.attempts = (item.attempts || 0) + 1
        if (item.attempts >= 5) {
          await this.redis.zrem(this.scheduledQueueKey, row)
          console.error(`${this.label}: dropped scheduled message to ${item.jid} after 5 attempts`, err.message)
        } else {
          await this.redis.zadd(this.scheduledQueueKey, Date.now() + 60000, JSON.stringify(item))
          await this.redis.zrem(this.scheduledQueueKey, row)
        }
      }
    }
  }

  async sendText(jid: string, text: string, quotedId = '', quotedJid = '', mentions: string[] = []) {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.resolveOutgoingJid(jid)
    const quoted = quotedId ? await this.messageStore.getStoredMessage(quotedJid || jid, quotedId) : undefined
    const preview = await this.resolveLinkPreview(text)
    const allowedMentions = isJidGroup(jid) && mentions.length
      ? new Set((await this.groupParticipants(jid)).map(participant => participant.jid))
      : new Set<string>()
    const resolvedMentions = [...new Set(mentions.filter(mention => allowedMentions.has(mention)))]
    const sent = await this.sock.sendMessage(
      jid,
      { text, linkPreview: preview || null, mentions: resolvedMentions },
      quoted?.raw ? { quoted: quoted.raw } : undefined
    )
    const now = Date.now()
    const message = this.recordUiMessage({
      id: sent?.key?.id || `${now}`,
      jid,
      key: sent?.key || { remoteJid: jid, id: `${now}`, fromMe: true } as WAMessageKey,
      quoted: quoted ? this.quotedPreview(quoted) : undefined,
      linkPreview: publicLinkPreview(preview),
      fromMe: true,
      sender: 'אני',
      text,
      type: 'conversation',
      status: 'sent',
      timestamp: now
    })
    return message
  }

  async previewText(text: string) {
    return publicLinkPreview(await this.resolveLinkPreview(text))
  }

  /** Reply to a template quick-reply button, the way WhatsApp Web does. */
  async sendTemplateButtonReply(jid: string, text: string, buttonId = '', selectedIndex = -1, quotedId = '', quotedJid = '') {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.resolveOutgoingJid(jid)
    const quoted = quotedId ? await this.messageStore.getStoredMessage(quotedJid || jid, quotedId) : undefined
    if (quotedId && !quoted?.raw) console.log(`${this.label}: template button reply quoted message missing raw`, quotedId)
    const now = Date.now()
    const sent = await this.sock.sendMessage(
      jid,
      {
        type: 'template',
        buttonReply: {
          id: buttonId || text,
          displayText: text,
          index: selectedIndex >= 0 ? selectedIndex : 0
        }
      },
      quoted?.raw ? { quoted: quoted.raw } : undefined
    )
    const message = this.recordUiMessage({
      id: sent?.key?.id || `${now}`,
      jid,
      key: sent?.key || { remoteJid: jid, id: `${now}`, fromMe: true } as WAMessageKey,
      quoted: quoted ? this.quotedPreview(quoted) : undefined,
      fromMe: true,
      sender: 'אני',
      text,
      type: 'templateButtonReplyMessage',
      status: 'sent',
      timestamp: now
    })
    return message
  }

  /**
   * Reply to a quick-reply button on an interactive (native-flow) message, using
   * the same wire format a real WhatsApp client produces when the user taps a
   * button: a buttonsResponseMessage carrying the selected button id.
   * (Cloud API interactive 'button' messages travel over the multi-device
   * protocol as buttonsMessage; tapping their quick replies produces
   * buttonsResponseMessage, which Meta's webhook delivers to the business as
   * interactive.button_reply {id, title} — the format business bots route on.
   * interactiveResponseMessage variants arrive as nfm_reply instead, which most
   * bots don't parse, and templateButtonReplyMessage arrives as type 'button'
   * with the id only in button.payload.)
   */
  async sendInteractiveButtonReply(jid: string, text: string, buttonId = '', quotedId = '', quotedJid = '') {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.resolveOutgoingJid(jid)
    const quoted = quotedId ? await this.messageStore.getStoredMessage(quotedJid || jid, quotedId) : undefined
    if (quotedId && !quoted?.raw) console.log(`${this.label}: interactive button reply quoted message missing raw`, quotedId)
    const content = {
      buttonsResponseMessage: {
        selectedButtonId: buttonId || text,
        selectedDisplayText: text,
        type: proto.Message.ButtonsResponseMessage.Type.DISPLAY_TEXT
      }
    }
    const now = Date.now()
    const msg = generateWAMessageFromContent(jid, content as any, {
      userJid: this.sock.user?.id,
      timestamp: new Date(now),
      quoted: quoted?.raw ? quoted.raw : undefined
    })
    await this.sock.relayMessage(jid, msg.message, { messageId: msg.key.id })
    const message = this.recordUiMessage({
      id: msg.key.id,
      jid,
      key: msg.key,
      quoted: quoted ? this.quotedPreview(quoted) : undefined,
      fromMe: true,
      sender: 'אני',
      text,
      type: 'buttonsResponseMessage',
      status: 'sent',
      timestamp: now
    })
    return message
  }

  /**
   * Reply to a quick-reply button, choosing the wire format by the quoted
   * message: interactive (native-flow) menus get an interactiveResponseMessage
   * — the format official WhatsApp clients send and business bots parse for the
   * button id — while legacy template messages keep templateButtonReplyMessage.
   * forceNative overrides the detection when the caller knows better.
   */
  async sendButtonReply(jid: string, text: string, buttonId = '', selectedIndex = -1, quotedId = '', quotedJid = '', forceNative = false) {
    const quoted = quotedId ? await this.messageStore.getStoredMessage(quotedJid || jid, quotedId) : undefined
    if (forceNative || quoted?.interactiveData) {
      return this.sendInteractiveButtonReply(jid, text, buttonId, quotedId, quotedJid)
    }
    return this.sendTemplateButtonReply(jid, text, buttonId, selectedIndex, quotedId, quotedJid)
  }

  async resolveLinkPreview(text: string): Promise<WAUrlInfo | undefined> {
    const trimmedText = text.trim()
    if (!trimmedText) return undefined
    const link = linkPreviewUrlFromText(trimmedText)
    if (!link) return undefined
    const key = link.fetchUrl
    const cached = this.linkPreviewCache.get(key)
    if (cached && cached.expiresAt > Date.now()) return cached.promise

    const promise = getUrlInfo(link.fetchUrl, {
        thumbnailWidth: 192,
        fetchOpts: { timeout: LINK_PREVIEW_TIMEOUT_MS }
      })
      .then(preview => preview ? { ...preview, 'matched-text': link.matchedText } : undefined)
      .catch((err: any) => {
      console.error(`${this.label}: link preview failed`, err.message)
      return undefined
    })
    this.linkPreviewCache.set(key, { expiresAt: Date.now() + LINK_PREVIEW_CACHE_MS, promise })
    if (this.linkPreviewCache.size > CACHE_LIMIT) {
      const oldestKey = this.linkPreviewCache.keys().next().value
      if (oldestKey) this.linkPreviewCache.delete(oldestKey)
    }
    return promise
  }

  /**
   * Delete a message. Default is "delete for everyone": send WhatsApp's revoke
   * and keep the local tombstone (as WhatsApp shows it). With `local: true` it
   * is "delete for me": drop it from our memory and Redis without notifying
   * anyone.
   */
  async deleteMessage(jid: string, messageId: string, options: { local?: boolean } = {}) {
    jid = this.contactCache.canonicalJid(jid)
    if (options.local) {
      await this.removeStoredMessage(jid, messageId)
      return { id: messageId, removed: true, local: true }
    }
    if (!this.sock) throw new Error('Socket not connected')
    const message = await this.messageStore.getStoredMessage(jid, messageId)
    if (!message?.key?.id) throw new Error('הודעה לא נמצאה')
    await this.sock.sendMessage(jid, { delete: { ...message.key, remoteJid: jid } })
    const patch: MessagePatch = { deleted: true, deletedAt: Date.now(), deletedBy: this.id || 'me' }
    this.updateStoredMessage(jid, messageId, patch)
    return { id: messageId, patch }
  }

  /**
   * Permanently remove a message (deleted from the device) from memory and
   * Redis, refresh the chat preview when it was the last one, and tell every
   * client to drop it from the thread.
   */
  async removeStoredMessage(jid: string, messageId: string) {
    jid = this.contactCache.canonicalJid(jid)
    const chat = this.chats.get(jid)
    const wasLast = Boolean(chat && chat.lastMessageId === messageId)
    await this.messageStore.removeStoredMessage(jid, messageId)
    if (wasLast && chat) {
      const remaining = [...(this.messages.get(jid) || [])].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
      const last = remaining[remaining.length - 1]
      if (last) {
        // Point the chat at the new last message; updateChatFromEditedMessage
        // only rewrites the preview when the id matches the chat's lastMessageId.
        chat.lastMessageId = last.id
        this.chatStore.updateChatFromEditedMessage(jid, last)
      } else {
        chat.lastMessage = ''
        chat.lastMessageId = undefined
        chat.lastMessageFromMe = undefined
        chat.lastMessageStatus = undefined
        chat.lastMessageReceipt = undefined
        chat.lastMessageUserReceipt = undefined
        this.persistChat(chat)
        this.events.emit('event', { type: 'chat', bot: this.authKey, chat })
      }
    }
    this.events.emit('event', { type: 'message-remove', bot: this.authKey, jid, id: messageId })
    return { id: messageId, jid }
  }

  async reactMessage(jid: string, messageId: string, emoji: string) {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.canonicalJid(jid)
    const message = await this.messageStore.getStoredMessage(jid, messageId)
    if (!message?.key?.id) throw new Error('הודעה לא נמצאה')
    await this.sock.sendMessage(jid, { react: { text: emoji, key: { ...message.key, remoteJid: jid } } })
    const patch: MessagePatch = {
      reaction: {
        userJid: 'me',
        sender: 'אני',
        text: emoji,
        timestamp: Date.now()
      }
    }
    this.updateStoredMessage(jid, messageId, patch)
    return { id: messageId, patch }
  }

  async forwardMessage(sourceJid: string, sourceId: string, targetJid: string) {
    if (!this.sock) throw new Error('Socket not connected')
    sourceJid = this.contactCache.canonicalJid(sourceJid)
    targetJid = this.contactCache.resolveOutgoingJid(targetJid)

    const message = await this.messageStore.getStoredMessage(sourceJid, sourceId)
    if (!message) throw new Error('הודעה לא נמצאה')

    if (message.media) {
      // Forward media message
      const media = await this.messageStore.getMedia(sourceJid, sourceId)
      const content: any =
        media.mimetype.startsWith('image/')
          ? { image: media.buffer, mimetype: media.mimetype, caption: message.text || '' }
          : media.mimetype.startsWith('video/')
            ? { video: media.buffer, mimetype: media.mimetype, caption: message.text || '' }
            : media.mimetype.startsWith('audio/')
              ? { audio: media.buffer, mimetype: media.mimetype }
              : { document: media.buffer, fileName: media.fileName || 'file', mimetype: media.mimetype, caption: message.text || '' }
      content.contextInfo = { forwardingScore: 1, isForwarded: true }

      const sent = await this.sock.sendMessage(targetJid, content)
      const now = Date.now()
      if (sent?.key?.id) {
        await this.messageStore.persistMedia(targetJid, sent.key.id, media.buffer)
      }
      const resultMedia = media.mimetype.startsWith('image/')
        ? { kind: 'image' as const, mimetype: media.mimetype, caption: message.text || '', url: '' }
        : media.mimetype.startsWith('video/')
          ? { kind: 'video' as const, mimetype: media.mimetype, caption: message.text || '', url: '' }
          : media.mimetype.startsWith('audio/')
            ? { kind: 'audio' as const, mimetype: media.mimetype, caption: '', fileName: media.fileName, url: '' }
            : { kind: 'document' as const, mimetype: media.mimetype, caption: message.text || '', fileName: media.fileName, url: '' }
      const result = this.recordUiMessage({
        id: sent?.key?.id || `${now}`,
        jid: targetJid,
        key: sent?.key || { remoteJid: targetJid, id: `${now}`, fromMe: true } as WAMessageKey,
        media: resultMedia,
        forwarded: true,
        fromMe: true,
        sender: 'אני',
        text: message.text || '',
        type: media.mimetype.startsWith('image/') ? 'imageMessage' : media.mimetype.startsWith('video/') ? 'videoMessage' : media.mimetype.startsWith('audio/') ? 'audioMessage' : 'documentMessage',
        status: 'sent',
        timestamp: now
      })
      return result
    }

    // Forward text message (or contact/link preview)
    const text = message.text || ''
    const preview = await this.resolveLinkPreview(text)
    const sent = await this.sock.sendMessage(
      targetJid,
      {
        text,
        linkPreview: preview || null,
        contextInfo: { forwardingScore: 1, isForwarded: true }
      },
      undefined
    )
    const now = Date.now()
    const result = this.recordUiMessage({
      id: sent?.key?.id || `${now}`,
      jid: targetJid,
      key: sent?.key || { remoteJid: targetJid, id: `${now}`, fromMe: true } as WAMessageKey,
      quoted: message.quoted ? this.quotedPreview(message) : undefined,
      linkPreview: publicLinkPreview(preview),
      forwarded: true,
      fromMe: true,
      sender: 'אני',
      text,
      type: 'conversation',
      status: 'sent',
      timestamp: now
    })
    return result
  }

  async sendContact(jid: string, displayName: string, vcard: string) {
    if (!this.sock) throw new Error('Socket not connected')
    jid = this.contactCache.resolveOutgoingJid(jid)
    const phone = phoneFromVcard(vcard)
    if (!phone || looksLikeLidNumber(phone)) throw new Error('מספר הטלפון של איש הקשר אינו תקין לשליחה')
    const sent = await this.sock.sendMessage(jid, {
      contacts: {
        displayName,
        contacts: [{ vcard }]
      }
    })
    const now = Date.now()
    const resultContact = {
      displayName,
      phone
    }
    const message = this.recordUiMessage({
      id: sent?.key?.id || `${now}`,
      jid,
      key: sent?.key || { remoteJid: jid, id: `${now}`, fromMe: true } as WAMessageKey,
      contact: resultContact,
      fromMe: true,
      sender: 'אני',
      text: displayName,
      type: 'contactMessage',
      status: 'sent',
      timestamp: now
    })
    return message
  }

  async sendFile(jid: string, file: Buffer, fileName: string, mimeType: string, caption = '', forwarded = false) {
    if (!this.sock) throw new Error('Socket not connected')
    // WhatsApp only plays MP3/AAC audio; transcode anything else (wav, flac,
    // ogg/opus, amr, ...) with ffmpeg so the upload is not shown as unsupported.
    // `audioTranscoder` is injectable so tests never shell out to ffmpeg.
    const transcodeAudio = this.audioTranscoder || prepareAudioUpload
    const audio = await transcodeAudio(file, fileName, mimeType)
    if (audio) {
      file = audio.buffer
      fileName = audio.fileName
      mimeType = audio.mimeType
    }
    jid = this.contactCache.resolveOutgoingJid(jid)
    const content: any =
      mimeType.startsWith('image/')
        ? { image: file, mimetype: mimeType, caption }
        : mimeType.startsWith('video/')
          ? { video: file, mimetype: mimeType, caption }
          : mimeType.startsWith('audio/')
            ? { audio: file, mimetype: mimeType }
            : { document: file, fileName, mimetype: mimeType, caption }
    if (forwarded) content.contextInfo = { forwardingScore: 1, isForwarded: true }

    // Generate a thumbnail + dimensions for sent images so they render with a
    // preview in the UI, exactly like received ones.
    let thumbnail: string | undefined
    let width = 0
    let height = 0
    if (mimeType.startsWith('image/')) {
      try {
        const rotated = sharp(file, { failOn: 'none' }).rotate()
        const meta = await sharp(file, { failOn: 'none' }).metadata()
        width = (meta.orientation && meta.orientation >= 5 ? meta.height : meta.width) || 0
        height = (meta.orientation && meta.orientation >= 5 ? meta.width : meta.height) || 0
        const thumb = await rotated.resize({ width: 320, height: 320, fit: 'inside' }).jpeg({ quality: 60 }).toBuffer()
        thumbnail = `data:image/jpeg;base64,${thumb.toString('base64')}`
      } catch {
        // Not fatal — the message is sent without a preview
      }
    }

    const sent = await this.sock.sendMessage(jid, content)
    const now = Date.now()
    if (sent?.key?.id) {
      await this.messageStore.persistMedia(jid, sent.key.id, file)
    }
    const media = mimeType.startsWith('image/')
      ? { kind: 'image' as const, mimetype: mimeType, caption, url: '', thumbnail, width: width || undefined, height: height || undefined }
      : mimeType.startsWith('video/')
        ? { kind: 'video' as const, mimetype: mimeType, caption, url: '' }
        : mimeType.startsWith('audio/')
          ? { kind: 'audio' as const, mimetype: mimeType, caption: '', fileName, url: '' }
          : { kind: 'document' as const, mimetype: mimeType, caption, fileName, url: '' }
    const message = this.recordUiMessage({
      id: sent?.key?.id || `${now}`,
      jid,
      key: sent?.key || { remoteJid: jid, id: `${now}`, fromMe: true } as WAMessageKey,
      media,
      forwarded,
      fromMe: true,
      sender: 'אני',
      text: caption || fileName,
      type: mimeType.startsWith('image/') ? 'imageMessage' : mimeType.startsWith('video/') ? 'videoMessage' : mimeType.startsWith('audio/') ? 'audioMessage' : 'documentMessage',
      status: 'sent',
      timestamp: now
    })
    return message
  }

  // -------- Internal message helpers --------

  /**
   * Minimal chat for a 'message' event when chat enrichment was not possible.
   * App.vue upserts `data.chat` before the message, so it must never be null.
   */
  chatStub(jid: string, message: UiMessage): UiChat {
    const name = message.sender && message.sender !== 'אני' ? message.sender : jid.replace(/@.*$/, '')
    return {
      jid,
      displayJid: jid.replace(/@.*$/, ''),
      phoneNumber: '',
      name,
      lastMessage: message.text || '',
      timestamp: message.timestamp || Date.now(),
      unread: 0,
      isGroup: isJidGroup(jid),
      isMuted: false,
      isArchived: false
    }
  }

  publicMessage(message: UiMessage): UiMessage {
    const { raw, ...safe } = message
    safe.downloadable = Boolean(message.media && raw?.message)
    if (isJidGroup(safe.jid)) {
      safe.senderNumber = this.contactCache.senderNumberFromKey(safe.key) || (looksLikeLidNumber(safe.senderNumber) ? '' : safe.senderNumber)
    }
    if (safe.senderNumber && isLidJid(safe.senderNumber)) safe.senderNumber = ''
    if (safe.quoted?.sender?.includes('@lid')) {
      safe.quoted = {
        ...safe.quoted,
        sender: this.contactCache.senderDisplayName({ participant: safe.quoted.sender }) || ''
      }
    }
    return safe
  }

  quotedPreview(message: UiMessage) {
    return {
      id: message.id,
      sender: message.fromMe ? 'אני' : this.contactCache.senderDisplayName(message.key, message.sender),
      text: message.text || '',
      mediaKind: message.media?.kind || message.viewOnceType
    }
  }

  recordUiMessage(item: UiMessage, options: { countUnread?: boolean } = {}): UiMessage {
    const sourceJid = item.jid
    item = { ...item, jid: this.contactCache.canonicalJid(sourceJid) }
    if (sourceJid !== item.jid) this.contactCache.mergeChatJid(sourceJid, item.jid)
    item.key = { remoteJid: item.jid, ...(item.key || {}) }
    const displayable = Boolean(item.text || item.media || item.contact || item.interactiveData || item.call || item.linkPreview || item.location || item.otp || item.masked || item.album) && !isTransportMessage(item.type)
    const messages = this.messages.get(item.jid) || []
    const existingIndex = messages.findIndex(message => message.id === item.id)
    const existing = messages[existingIndex]
    if (item.undecrypted && existing && !existing.undecrypted) return this.publicMessage(existing)
    const isNew = existingIndex < 0
    // A placeholder written for a message we could not decrypt, now replaced by
    // the retried, decryptable copy (same id): the open UI must be told to swap it.
    const wasUndecrypted = Boolean(existing?.undecrypted) && !item.undecrypted
    if (wasUndecrypted) this.health.recovered += 1
    let storedMessage = item
    if (isNew) {
      messages.push(item)
    } else {
      storedMessage = mergeMessagePatch(existing, item)
      // Only a real copy may clear the placeholder flag (a spread merge keeps a
      // key the incoming object simply does not carry).
      if (!item.undecrypted) delete storedMessage.undecrypted
      messages[existingIndex] = storedMessage
    }
    messages.sort((a, b) => a.timestamp - b.timestamp)
    while (messages.length > MEMORY_MESSAGE_LIMIT) messages.shift()
    this.messages.set(item.jid, messages)
    this.messageStore.persistSingleMessage(item.jid, storedMessage, { ifAbsent: Boolean(item.undecrypted) })

    const emitStoredMessage = (chat?: UiChat) => {
      const payload = { type: 'message', bot: this.authKey, message: this.publicMessage(storedMessage), chat: chat || this.chatStub(item.jid, storedMessage) }
      if (isNew) {
        this.events.emit('event', payload)
        return
      }
      // Same id already stored: a retried copy of an undecryptable placeholder (or
      // an echo) must still reach the UI, as a patch, or it would stay a placeholder.
      if (wasUndecrypted) {
        this.events.emit('event', { type: 'message-update', bot: this.authKey, jid: item.jid, id: item.id, patch: this.publicMessage(storedMessage) })
      }
    }

    this.contactCache.ensureChatMeta(item.jid, item.fromMe ? '' : item.sender).then(chat => {
      if (!chat) {
        emitStoredMessage()
        return
      }
      const itemTimestamp = storedMessage.timestamp || Date.now()
      const isLatestKnown = itemTimestamp >= (chat.timestamp || 0)
      // Use the most up-to-date message data, not the snapshot captured at call time.
      // Receipt updates (via updateStoredMessage) may have modified the message in-place
      // after recordUiMessage returned but before this async callback runs.
      const currentMessages = this.messages.get(item.jid)
      const currentMessage = currentMessages?.find(m => m.id === storedMessage.id)
      const messageData = currentMessage || storedMessage
      if (displayable && isLatestKnown) {
        chat.lastMessageId = messageData.id
        chat.lastMessage = messageData.text || (messageData.viewOnce ? viewOnceLabel(messageData.viewOnceType) : messageData.contact ? (messageData.contact.contacts?.length ? 'אנשי קשר' : 'איש קשר') : messageData.media?.kind === 'image' ? 'תמונה' : messageData.media?.kind === 'video' ? 'וידאו' : messageData.media?.kind === 'document' ? 'קובץ' : messageData.masked || messageData.type === 'placeholderMessage' ? 'קוד אימות (מוסתר)' : messageData.otp ? `קוד אימות: ${messageData.otp.code}` : messageData.album || messageData.type === 'albumMessage' ? albumPreviewLabel(messageData.album) : messageData.interactiveData ? interactivePreviewLabel(messageData.interactiveData) : messageData.location ? (messageData.location.name || 'מיקום') : isSupportedMessageType(messageData.type) ? messageData.type : 'הודעה לא נתמכת')
        chat.lastMessageFromMe = messageData.fromMe
        // Only overwrite status/receipt if the incoming data has meaningful values.
        // Incoming messages often have undefined status, which would erase the
        // correct delivery/read status set by receipt updates (updateChatFromEditedMessage).
        if (messageData.status != null && messageData.status !== '' && messageData.status !== 0) {
          chat.lastMessageStatus = messageData.status
        }
        if (messageData.receipt != null) {
          chat.lastMessageReceipt = messageData.receipt
        }
        if (messageData.userReceipt != null) {
          chat.lastMessageUserReceipt = messageData.userReceipt
        }
        chat.timestamp = itemTimestamp
      }
      // Reflect the sender's last activity for incoming messages. Presence-based
      // lastSeen is absent for business/bot accounts and stale while a contact
      // is online; a fresh incoming message is a reliable activity signal, so
      // advance lastSeen to the message time (never move it backwards).
      if (displayable && !messageData.fromMe && itemTimestamp > (chat.lastSeen || 0)) {
        chat.lastSeen = itemTimestamp
      }
      if (displayable && options.countUnread && isNew) chat.unread = messageData.fromMe ? chat.unread : chat.unread + 1
      this.persistChat(chat)
      this.trimChatCache()
      emitStoredMessage(chat)
    }).catch((err: any) => {
      // Chat enrichment is cosmetic; the message itself is already stored. Never
      // let a failure here swallow the event (that used to lose it entirely).
      console.error(`${this.label}: failed recording chat metadata`, err?.message || err)
      emitStoredMessage()
    })
    return this.publicMessage(storedMessage)
  }

  recordBaileysMessage(msg: WAMessage, options: { countUnread?: boolean } = {}) {
    const fromMe = this.contactCache.isOwnMessage(msg)
    const reaction = this.reactionMessagePatch(msg)
    if (reaction) {
      this.updateStoredMessage(reaction.jid, reaction.id, reaction.patch)
      return
    }

    const deleted = this.deletedMessagePatch(msg)
    if (deleted) {
      this.updateStoredMessage(deleted.jid, deleted.id, deleted.patch)
      return
    }

    const edited = this.editedMessagePatch(msg)
    if (edited) {
      this.updateStoredMessage(edited.jid, edited.id, edited.patch)
      return
    }

    const secretEncrypted = this.secretEncryptedMessagePatch(msg)
    if (secretEncrypted) {
      this.updateStoredMessage(secretEncrypted.jid, secretEncrypted.id, secretEncrypted.patch)
      return
    }

    const hdChild = this.hdChildPatch(msg)
    if (hdChild) {
      this.updateStoredMessage(hdChild.jid, hdChild.id, hdChild.patch)
      return
    }

    const jid = this.contactCache.messageRemoteJid(msg)
    if (shouldIgnoreUiJid(jid)) return
    if (!fromMe && msg.pushName) {
      const participantIds = [
        msg.key.participant,
        (msg.key as any).participantAlt,
        (msg.key as any).participantPn
      ].filter(Boolean) as string[]
      const participantJid = participantIds[0]
      if (participantJid) {
        this.contactCache.rememberContact({
          id: participantJid,
          lid: participantIds.find(isLidJid),
          phoneNumber: participantIds.find(value => value.endsWith('@s.whatsapp.net')),
          notify: msg.pushName
        })
        for (const id of participantIds) sharedWhatsAppNames.set(id, msg.pushName)
      }
    }
    const callInfo = callInfoFromMessage(msg)
    if (callInfo) {
      this.recordUiMessage({
        id: callInfo.id,
        jid,
        key: { ...msg.key, remoteJid: jid } as WAMessageKey,
        call: callInfo.call,
        fromMe,
        sender: fromMe ? 'אני' : this.contactCache.senderDisplayName(msg.key, msg.pushName || jid),
        senderNumber: isJidGroup(jid) ? this.contactCache.participantPhone(msg) : '',
        text: callInfo.text,
        type: 'callMessage',
        timestamp: normalizeTimestamp(msg.messageTimestamp)
      }, options)
      return
    }

    const type = messageType(msg.message)
    const text = messageText(msg.message)
    const media = messageMedia(msg.message, type)
    let contact = messageContact(msg.message, type)
    // Enrich contact displayName from our contacts list when missing
    if (contact && !fromMe && !contact.displayName) {
      const senderJid = msg.key.participant || msg.key.remoteJidAlt || msg.key.remoteJid || ''
      const senderName = this.contactCache.senderDisplayName(msg.key, '')
      if (senderName) {
        contact = { ...contact, displayName: senderName }
      }
    }
    const linkPreview = messageLinkPreview(msg.message)
    const location = messageLocation(msg.message)
    const viewOnce = isViewOnceBaileysMessage(msg)
    const viewOnceType = media?.kind || viewOnceKindFromType(type)
    // Resolve @mentions in text: replace LID/phone placeholders with @[phone|name] format
    const mentionedJid = messageContext(msg.message)?.mentionedJid || []
    let displayText = text || (viewOnce ? viewOnceLabel(viewOnceType) : '')
    if (displayText && mentionedJid.length) {
      for (const targetJid of mentionedJid) {
        const rawId = String(targetJid).split('@')[0]?.split(':')[0] || ''
        const canonicalJid = this.contactCache.canonicalJid(targetJid)
        const canonicalId = String(canonicalJid).split('@')[0]?.split(':')[0] || ''
        const mentionIds = [...new Set([rawId, canonicalId].filter(Boolean))]
          .sort((a, b) => b.length - a.length)
          .map(id => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        if (!mentionIds.length) continue

        const displayName = this.contactCache.senderDisplayName({ participant: targetJid }, '')
        const phone = canonicalJid && !canonicalJid.endsWith('@lid') && !canonicalJid.endsWith('@g.us')
          ? canonicalJid.replace(/@s\.whatsapp\.net$/, '')
          : ''
        const isMe = this.contactCache.isOwnJid(targetJid)
        const label = (isMe ? 'אני' : (displayName || phone || rawId)).replace(/\]/g, ')')
        const replacement = phone ? `@[${phone}|${label}]` : `@${label}`
        const mentionPattern = new RegExp(`(^|\\s)@(?:${mentionIds.join('|')})(?=$|[\\s.,!?;:()\\[\\]{}])`, 'g')
        displayText = displayText.replace(mentionPattern, (_match, prefix) => `${prefix}${replacement}`)
      }
    }
    const interactiveData = messageInteractiveData(msg.message)
    const otp = messageOtpData(msg.message)
    const masked = messageMasked(msg.message)
    const album = messageAlbum(msg.message)
    // Never drop interactive/OTP payloads (auth templates may have no body text
    // at all — the code lives in the native-flow buttons), masked messages
    // (WhatsApp hides verification codes from linked devices entirely) or album
    // placeholders (the media arrives as separate messages right after).
    //
    // A message whose content we don't recognise used to vanish here without a
    // trace, which is indistinguishable from "WhatsApp lost it". Keep it as an
    // unsupported placeholder and name the content keys we failed to parse, so a
    // proto/version mismatch shows up as a log line and a visible stub instead.
    // Baileys does not throw when a message cannot be decrypted: it keeps the
    // envelope, sets `messageStubType: CIPHERTEXT` and puts the reason in
    // `messageStubParameters` ("No session found to decrypt message" — a missing
    // Signal session or group sender key, private *and* group chats alike), after
    // asking the sender to re-encrypt. Those stubs used to be dropped here for
    // having no content, which is exactly how a message disappears without trace.
    // Keep a placeholder under the real id instead: a successful retry arrives
    // with the same id, so it is merged over the placeholder and pushed to the UI
    // as an update, and the user sees "waiting" rather than a hole in the thread.
    let undecryptedReason = ''
    if (!displayText && !media && !contact && !interactiveData && !otp && !masked && !album && !location) {
      const stubType = Number((msg as any).messageStubType || 0)
      const stubParams = ((msg as any).messageStubParameters || []).map((value: any) => String(value)).filter(Boolean)
      const unknownKeys = Object.keys(getMessageContent(msg.message) || {})
      const onlyTransport = !unknownKeys.length || unknownKeys.every(key => isTransportMessage(key))
      if (stubType === proto.WebMessageInfo.StubType.CIPHERTEXT) {
        undecryptedReason = stubParams[0] || 'CIPHERTEXT'
        displayText = 'לא ניתן היה לפענח את ההודעה (מפתח חסר) — ממתין לניסיון חוזר'
        console.warn(`${this.label}: undecryptable message — keeping a placeholder`, {
          jid,
          id: msg.key.id,
          from: msg.key.participant || msg.key.remoteJid,
          addingMode: (msg.key as any).addressingMode || (msg as any).addressingMode || '',
          reason: undecryptedReason
        })
      } else if (onlyTransport && type === 'unknown') {
        return
      } else if (type === 'unknown') {
        console.warn(`${this.label}: unsupported message content — keeping a placeholder`, {
          jid,
          id: msg.key.id,
          keys: unknownKeys.join(',')
        })
        displayText = 'הודעה לא נתמכת'
      }
    }
    if (!displayText && !media && !contact && !interactiveData && !otp && !masked && !album && isTransportMessage(type)) return

    // Verified business name (e.g. cellular operators sending verification
    // codes) — prefer it over a bare phone number.
    const verifiedBusiness = String((msg as any).verifiedBizName || '')
    let sender = fromMe ? 'אני' : this.contactCache.senderDisplayName(msg.key, msg.pushName || jid)
    if (!fromMe && (!sender || /^\+?[\d\- ]+$/.test(sender)) && verifiedBusiness && !isMaskedPhoneName(verifiedBusiness)) sender = verifiedBusiness
    if (undecryptedReason) {
      this.health.undecryptable += 1
      this.health.recentUndecryptable = [
        { at: Date.now(), jid, id: msg.key.id || '', from: msg.key.participant || msg.key.remoteJid || '', reason: undecryptedReason },
        ...this.health.recentUndecryptable
      ].slice(0, 20)
    }

    const item: UiMessage = {
      id: msg.key.id || `${Date.now()}`,
      jid,
      key: { ...msg.key, remoteJid: jid } as WAMessageKey,
      raw: viewOnce ? (msg.message ? unwrapMessageForMedia(msg) : undefined) : msg,
      quoted: this.quotedFromIncomingMessage(msg, jid),
      contact,
      media,
      linkPreview,
      viewOnce,
      viewOnceType,
      forwarded: isForwardedMessage(msg.message),
      fromMe,
      sender,
      senderNumber: isJidGroup(jid) ? this.contactCache.participantPhone(msg) : '',
      text: displayText,
      type,
      interactiveData,
      location,
      otp,
      masked: masked ? { business: verifiedBusiness || undefined } : undefined,
      undecrypted: undecryptedReason || undefined,
      album,
      status: msg.status,
      timestamp: normalizeTimestamp(msg.messageTimestamp)
    }
    if (item.undecrypted) {
      // The recent-message cache may have evicted a decrypted copy of this ID.
      return this.messageStore.getStoredMessage(jid, item.id).then(existing => {
        if (!existing) this.recordUiMessage(item, options)
      }).catch((err: any) => {
        console.error(`${this.label}: failed checking for a stored copy of an undecryptable message`, err?.message || err)
      })
    }
    this.recordUiMessage(item, options)
  }

  // -------- Patch helpers --------

  reactionMessagePatch(msg: WAMessage): { jid: string; id: string; patch: MessagePatch } | undefined {
    const reaction = getMessageContent(msg.message)?.reactionMessage
    if (!reaction?.key?.id) return
    const jid = this.contactCache.keyRemoteJid(reaction.key) || this.contactCache.messageRemoteJid(msg)
    if (shouldIgnoreUiJid(jid)) return
    const userJid = msg.key.fromMe ? 'me' : ((msg.key as any).participantAlt || msg.key.participant || msg.key.remoteJid || '')
    return {
      jid,
      id: reaction.key.id,
      patch: {
        reaction: {
          userJid,
          sender: this.contactCache.senderDisplayName(msg.key, msg.pushName || userJid),
          text: reaction.text || '',
          timestamp: normalizeTimestamp(reaction.senderTimestampMs || msg.messageTimestamp || Date.now())
        }
      }
    }
  }

  quotedFromIncomingMessage(msg: WAMessage, jid: string) {
    const context = messageContext(msg.message)
    if (!context?.quotedMessage || !context?.stanzaId) return undefined
    const stored = (this.messages.get(jid) || []).find(message => message.id === context.stanzaId)
    if (stored) return this.quotedPreview(stored)

    const quotedText = messageText(context.quotedMessage)
    const quotedType = messageType(context.quotedMessage)
    const quotedMedia = messageMedia(context.quotedMessage, quotedType)
    return {
      id: context.stanzaId,
      sender: this.contactCache.senderDisplayName({ participant: context.participant }),
      text: quotedText,
      mediaKind: quotedMedia?.kind || viewOnceKindFromType(quotedType) || (quotedType === 'stickerMessage' ? 'sticker' : quotedType === 'albumMessage' ? 'album' : undefined)
    }
  }

  editedMessagePatch(msg: WAMessage): { jid: string; id: string; patch: MessagePatch } | undefined {
    const protocol = getMessageContent(msg.message)?.protocolMessage
    if (!protocol?.editedMessage || !protocol?.key?.id) return
    const jid = this.contactCache.keyRemoteJid(protocol.key) || this.contactCache.messageRemoteJid(msg)
    if (shouldIgnoreUiJid(jid)) return
    return {
      jid,
      id: protocol.key.id,
      patch: messagePatchFromContent(protocol.editedMessage)
    }
  }

  secretEncryptedMessagePatch(msg: WAMessage): { jid: string; id: string; patch: MessagePatch } | undefined {
    const secret = getMessageContent(msg.message)?.secretEncryptedMessage
    const targetKey = secret?.targetMessageKey
    if (!targetKey?.id) return
    const jid = this.contactCache.keyRemoteJid(targetKey) || this.contactCache.messageRemoteJid(msg)
    if (shouldIgnoreUiJid(jid)) return
    return {
      jid,
      id: targetKey.id,
      patch: {
        edited: true,
        type: 'secretEncryptedMessage'
      }
    }
  }

  /**
   * A photo/video sent in HD arrives twice: the standard copy, then the HD copy
   * wrapped in `associatedChildMessage` and linked to it by
   * `messageContextInfo.messageAssociation`. WhatsApp shows one bubble, so the
   * copy upgrades the parent we already hold (its raw payload is what the media
   * downloader reads, so the bubble gets the HD file) instead of adding a second
   * bubble with the same picture. Without a stored parent the copy is the only
   * thing we have, so it is recorded as a message of its own.
   */
  hdChildPatch(msg: WAMessage): { jid: string; id: string; patch: MessagePatch } | undefined {
    const parent = hdChildParent(msg.message)
    if (!parent) return
    const jid = this.contactCache.canonicalJid(parent.jid || this.contactCache.messageRemoteJid(msg))
    if (shouldIgnoreUiJid(jid)) return
    const stored = (this.messages.get(jid) || []).find(message => message.id === parent.id)
    if (!stored) return
    const type = messageType(msg.message)
    return {
      jid,
      id: parent.id,
      patch: {
        raw: { ...msg, key: { ...msg.key, remoteJid: jid } } as WAMessage,
        media: messageMedia(msg.message, type) || stored.media,
        text: messageText(msg.message) || stored.text
      }
    }
  }

  isRevokeProtocol(protocol: any) {
    return protocol?.type === 0 || protocol?.type === 'REVOKE'
  }

  /**
   * "Delete for everyone" (a revoke) keeps a tombstone in the group — the
   * message stays, flagged deleted, exactly as WhatsApp shows it. Local
   * deletes ("delete for me") are removed entirely via `messages.delete`.
   */
  deletedMessagePatch(msg: WAMessage): { jid: string; id: string; patch: MessagePatch } | undefined {
    const protocol = getMessageContent(msg.message)?.protocolMessage
    if (!this.isRevokeProtocol(protocol) || !protocol?.key?.id) return
    const jid = this.contactCache.keyRemoteJid(protocol.key) || this.contactCache.messageRemoteJid(msg)
    if (shouldIgnoreUiJid(jid)) return
    return {
      jid,
      id: protocol.key.id,
      patch: {
        deleted: true,
        deletedAt: normalizeTimestamp(protocol.timestampMs || msg.messageTimestamp || Date.now()),
        deletedBy: msg.key.participant || msg.key.remoteJid || ''
      }
    }
  }

  // -------- Message updates --------

  updateStoredMessage(jid: string, id: string, patch: MessagePatch) {
    jid = this.contactCache.canonicalJid(jid)
    patch = this.chatStore.normalizeMessagePatch(patch)
    // The raw payload is server-side only (media downloads, quoting); shipping it
    // to the UI would send a whole protobuf with every patch.
    const publicPatch = { ...patch }
    delete publicPatch.raw
    const messages = this.messages.get(jid) || []
    const index = messages.findIndex(message => message.id === id)
    if (index >= 0) {
      messages[index] = this.chatStore.mergeMessagePatch(messages[index], patch)
      this.messages.set(jid, messages)
      this.messageStore.persistSingleMessage(jid, messages[index])
      this.chatStore.updateChatFromEditedMessage(jid, messages[index])
      this.events.emit('event', { type: 'message-update', bot: this.authKey, jid, id, patch: publicPatch })
      return
    }

    this.redis.get(this.messagePayloadKey(jid, id)).then(raw => {
      if (!raw) {
        return this.updateStoredMessageById(id, patch)
      }
      const message = this.chatStore.mergeMessagePatch(JSON.parse(raw), patch)
      this.messageStore.persistSingleMessage(jid, message)
      this.chatStore.updateChatFromEditedMessage(jid, message)
      this.events.emit('event', { type: 'message-update', bot: this.authKey, jid, id, patch: publicPatch })
    }).catch(() => {})
  }

  async updateStoredMessageById(id: string, patch: MessagePatch): Promise<boolean> {
    const publicPatch = { ...patch }
    delete publicPatch.raw
    // First pass: search all in-memory chats (fast, no Redis)
    for (const [candidateJid, messages] of this.messages.entries()) {
      const index = messages.findIndex(message => message.id === id)
      if (index < 0) continue
      messages[index] = this.chatStore.mergeMessagePatch(messages[index], patch)
      this.messages.set(candidateJid, messages)
      this.messageStore.persistSingleMessage(candidateJid, messages[index])
      this.chatStore.updateChatFromEditedMessage(candidateJid, messages[index])
      this.events.emit('event', { type: 'message-update', bot: this.authKey, jid: candidateJid, id, patch: publicPatch })
      return true
    }

    // Second pass: scan ALL chat IDs in the index (not just top CHAT_LIMIT)
    const allChatIds = await this.redis.zrange(this.chatIndexKey, 0, -1)
    for (const candidateJid of allChatIds) {
      const raw = await this.redis.get(this.messagePayloadKey(candidateJid, id))
      if (!raw) continue
      const message = this.chatStore.mergeMessagePatch(JSON.parse(raw), patch)
      this.messageStore.persistSingleMessage(candidateJid, message)
      this.chatStore.updateChatFromEditedMessage(candidateJid, message)
      this.events.emit('event', { type: 'message-update', bot: this.authKey, jid: candidateJid, id, patch: publicPatch })
      return true
    }
    return false
  }

  // -------- Chat helpers --------

  persistChat(chat: UiChat) { this.chatStore.persistChat(chat) }
  trimChatCache() { this.chatStore.trimChatCache() }
  removeNonChat(jid: string) { this.chatStore.removeNonChat(jid) }
  async removeChatStore(jid: string) { await this.chatStore.removeChatStore(jid) }
  setChatUnread(jid: string, unread: number) { this.chatStore.setChatUnread(jid, unread) }

  async recordCallEvent(call: any) {
    const callId = String(call.id || '')
    let jid = callId ? this.callPeers.get(callId) : undefined
    if (!jid) {
      jid = await this.contactCache.callRemoteJid(call)
      if (jid && callId) this.callPeers.set(callId, jid)
    }
    if (!jid) return
    const status = String(call.status || 'call')
    const timestamp = call.date ? new Date(call.date).getTime() : Date.now()
    this.recordUiMessage({
      id: `call:${call.id}`,
      jid,
      key: { remoteJid: jid, id: `call:${call.id}`, fromMe: false } as WAMessageKey,
      call: {
        id: call.id,
        status,
        isVideo: Boolean(call.isVideo)
      },
      fromMe: false,
      sender: call.from || jid,
      senderNumber: isJidGroup(jid) && call.from ? displayPhone(this.contactCache.phoneForJid(call.from)) : '',
      text: this.chatStore.callStatusText(status, call.isVideo),
      type: 'callMessage',
      timestamp
    })
    if (callId && ['reject', 'timeout', 'terminate'].includes(status)) {
      this.callPeers.delete(callId)
    }
  }

  emitStatus() { this.events.emit('event', { type: 'connection', bot: this.authKey, status: this.status() }) }

  /** Coalesce bursts of chat events into one status push (~500ms trailing). */
  emitStatusDebounced() {
    if (this.statusTimer) return
    this.statusTimer = setTimeout(() => {
      this.statusTimer = undefined
      this.emitStatus()
    }, 500)
  }

  async syncExistingChatSettings() {
    if (!this.sock) return
    try {
      const lastSync = Number(await this.redis.get(this.chatSettingsSyncKey) || 0)
      const forceSnapshot = Date.now() - lastSync > CHAT_SETTINGS_RESYNC_INTERVAL_MS
      if (forceSnapshot) {
        await this.state.keys.set({ 'app-state-sync-version': { regular_high: null } })
      }
      await this.sock.resyncAppState(['regular_high'], true)
      await this.redis.set(this.chatSettingsSyncKey, String(Date.now()))
    } catch (err: any) {
      console.error(`${this.label}: failed syncing chat settings`, err.message)
    }
  }

  // -------- Resume / reconnect refresh --------

  /**
   * Called when the bot reconnects after a long disconnect (e.g. laptop sleep).
   * Invalidates caches, waits for history sync/read receipts to settle, then
   * recalculates unread counts and emits a refresh event to the UI.
   */
  async refreshAfterResume() {
    // Invalidate group metadata cache so participant lists and names are refetched
    await this.invalidateGroupMetadataCache()
    // Clear avatar failure backoffs so contact photos are re-fetched (they may have changed)
    this.avatarFailures.clear()
    // Wait for the history sync and read receipts from the phone to be processed
    await new Promise(resolve => setTimeout(resolve, RESUME_REFRESH_DELAY_MS))
    // Recalculate unread counts from the message store (WhatsApp's unreadCount is
    // intentionally ignored, so we must derive counts from stored messages)
    await this.recalculateUnreadCounts()
    // Tell the UI to reload its chat list
    this.events.emit('event', { type: 'refresh', bot: this.authKey })
  }

  /**
   * Clears the unread badge for chats whose incoming messages were marked read
   * by another device of this account (e.g. the phone). Baileys reports those
   * reads in messages.update as status bumps on the incoming (fromMe=false)
   * messages — message-receipt.update only fires for groups/status broadcast.
   * Without this, reading a 1:1 chat on the phone never clears the badge here
   * and in every open browser until a resume recalculation happens to fix it.
   */
  clearUnreadForDeviceReads(items: { key?: WAMessageKey, update?: { status?: proto.WebMessageInfo.Status } }[]) {
    const readJids = new Set<string>()
    for (const item of items) {
      if (item.key?.fromMe) continue
      if (messageStatusRank(item.update?.status) < 4) continue
      const jid = this.contactCache.keyRemoteJid(item.key)
      if (!jid || shouldIgnoreUiJid(jid)) continue
      readJids.add(jid)
    }
    for (const jid of readJids) {
      const chat = this.chats.get(jid)
      // Only broadcast when there is something to clear, so receipt echoes for
      // already-read chats do not spam every browser with chat events.
      if (chat && Number(chat.unread || 0) > 0) this.setChatUnread(jid, 0)
    }
  }

  /**
   * Recalculates unread counts for all chats by counting stored messages that
   * are not from-me and have not been read (status rank < 4).
   * This corrects stale counts after a disconnect where read receipts from the
   * phone were not received.
   */
  async recalculateUnreadCounts() {
    const chatJids = [...this.chats.keys()].filter(jid => !shouldIgnoreUiJid(jid))
    const results = await Promise.allSettled(
      chatJids.map(async jid => {
        const memory = this.messages.get(jid) || []
        let stored: UiMessage[] = []
        try {
          stored = await this.messageStore.getStoredMessages(jid, 200)
        } catch {}
        return { jid, messages: [...memory, ...stored] }
      })
    )
    const chatsToUpdate: UiChat[] = []
    for (const result of results) {
      if (result.status !== 'fulfilled') continue
      const { jid, messages } = result.value
      const chat = this.chats.get(jid)
      if (!chat) continue
      const seen = new Set<string>()
      let unread = 0
      for (const message of messages) {
        if (!message.id || seen.has(message.id)) continue
        seen.add(message.id)
        if (!message.fromMe && messageStatusRank(message.status) < 4) unread++
      }
      if (unread !== chat.unread) {
        chat.unread = unread
        chatsToUpdate.push(chat)
      }
    }
    for (const chat of chatsToUpdate) {
      this.persistChat(chat)
      this.events.emit('event', { type: 'chat', bot: this.authKey, chat })
    }
    if (chatsToUpdate.length) {
      console.log(`${this.label}: recalculated unread counts for ${chatsToUpdate.length} chats`)
    }
  }

  /**
   * Clears the Redis group-metadata cache so group info is refetched on next access.
   */
  async invalidateGroupMetadataCache() {
    await deleteRedisPattern(this.redis, `ui:${this.authKey}:group-metadata-fetched:*`).catch(() => {})
  }

  upsertChatFromBaileys(chatData: Partial<Chat>) { this.chatStore.upsertChatFromBaileys(chatData) }

  async applyChatUpdate(chatData: Partial<Chat>) {
    const sourceJid = chatData.id
    if (!isLidJid(sourceJid)) {
      this.upsertChatFromBaileys(chatData)
      return
    }
    const phoneJid = this.contactCache.findChatByLid(sourceJid) || await this.contactCache.resolveLidToPhone(sourceJid)
    if (phoneJid) {
      this.pendingChatSettings.delete(sourceJid)
      this.upsertChatFromBaileys({ ...chatData, id: phoneJid })
      return
    }
    if (this.chatStore.hasChatMuteInfo(chatData) || 'archived' in (chatData as any)) {
      this.pendingChatSettings.set(sourceJid, { ...(this.pendingChatSettings.get(sourceJid) || {}), ...chatData })
    }
  }

  processFullHistoryResponse(msg: WAMessage) {
    const response = getMessageContent(msg.message)?.protocolMessage?.peerDataOperationRequestResponseMessage
    if (response?.peerDataOperationRequestType !== proto.Message.PeerDataOperationRequestType.FULL_HISTORY_SYNC_ON_DEMAND) return
    for (const result of response.peerDataOperationResult || []) {
      const full = result.fullHistorySyncOnDemandRequestResponse
      if (!full || full.responseCode === undefined || full.responseCode === null) continue
      const code = Number(full.responseCode)
      const name = proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.FullHistorySyncOnDemandResponseCode[code]
      console.log(`${this.label}: full history phone response`, { code, name, requestId: full.requestMetadata?.requestId })
      this.messageStore.recordFullHistoryResponse(full.requestMetadata?.requestId || undefined, code, name || String(code))
      if (code !== 0) {
        console.error(`${this.label}: phone rejected history sync:`, name || code)
      }
    }
  }

  // -------- Socket lifecycle --------

  /**
   * UI: open a WhatsApp socket. When the stored session is linked this simply
   * reconnects; otherwise Baileys emits a QR (`status().qr`) to scan.
   */
  async connect() {
    this.enabled = true
    this.reconnectAttempts = 0
    this.cancelReconnect()
    await this.persistEnabled()
    if (['open', 'qr', 'connecting'].includes(this.connection) && this.sock) return this.status()
    this.connection = 'connecting'
    this.qr = ''
    this.emitStatus()
    await this.startSock()
    return this.status()
  }

  /**
   * UI: close the socket and stop reconnecting. The linked session is kept, so
   * {@link connect} resumes listening without another QR scan.
   */
  async disconnect() {
    this.enabled = false
    this.reconnectAttempts = 0
    this.cancelReconnect()
    this.qr = ''
    this.disconnectTime = Date.now()
    const sock = this.sock
    this.sock = undefined
    this.connection = 'disconnected'
    this.emitStatus()
    await this.persistEnabled()
    if (!sock) return this.status()
    // `destroy()` releases the socket for good, but first closes the connection the
    // way `disconnect()` does - which flushes what was buffered instead of dropping it.
    try { await sock.destroy() } catch (error: any) {
      console.error(`${this.label}: failed closing socket`, error?.message || error)
    }
    return this.status()
  }

  /**
   * UI: unlink this device from the WhatsApp account (same as "Log out" on the
   * phone) and drop its stored session, so the next connect needs a QR scan.
   */
  async unlink() {
    this.enabled = false
    this.reconnectAttempts = 0
    this.cancelReconnect()
    const sock = this.sock
    this.sock = undefined
    this.qr = ''
    this.connection = 'disconnected'
    this.emitStatus()
    if (sock) {
      // `logout()` removes the companion device on WhatsApp's side; it waits for
      // the socket to open, so never let a stalled connection block the request.
      const logout = Promise.resolve()
        .then(() => sock.logout('logged out from the web UI'))
        .catch((error: any) => console.error(`${this.label}: logout request failed`, error?.message || error))
      await Promise.race([logout, new Promise(resolve => setTimeout(resolve, LOGOUT_TIMEOUT_MS).unref())])
      try { await sock.destroy() } catch {}
    }
    // An explicit unlink is the one action that deletes the conversations with the
    // session: the device is gone and the next pairing may be a different account.
    await this.purgeAccountData('unlinked from the UI')
    // Persist after the purge: it wipes every `ui:<authKey>:*` key.
    await this.persistEnabled()
    this.connection = 'disconnected'
    this.emitStatus()
    return this.status()
  }

  /** Reconnect only when the UI (or startup default) still wants a live socket. */
  private cancelReconnect() {
    if (!this.currentWait) return
    clearTimeout(this.currentWait)
    this.currentWait = undefined
  }

  /** Remember the UI choice across restarts; Redis is best-effort here. */
  async persistEnabled() {
    try {
      await this.redis.set(this.connectionEnabledKey, this.enabled ? '1' : '0')
    } catch (error: any) {
      console.error(`${this.label}: failed saving connection state`, error?.message || error)
    }
  }

  async restoreEnabled() {
    try {
      const stored = await this.redis.get(this.connectionEnabledKey)
      if (stored === '1') return true
      if (stored === '0') return false
    } catch (error: any) {
      console.error(`${this.label}: failed restoring connection state`, error?.message || error)
    }
    return AUTO_CONNECT
  }

  /**
   * Wrap one Baileys method so a stalled socket is recognised at the seam we call,
   * not as `Cannot destructure property ...` three frames deep in a route handler.
   * The error is always re-thrown: this only observes and repairs.
   */
  private guardSocketMethod(sock: any, method: string) {
    const original = sock?.[method]
    if (typeof original !== 'function' || original.__guarded) return
    const bot = this
    const guarded = async function (this: any, ...args: any[]) {
      try {
        return await original.apply(this, args)
      } catch (error: any) {
        bot.noteSocketStall(method, error)
        throw error
      }
    }
    guarded.__guarded = true
    sock[method] = guarded
  }

  /**
   * Count a query that went unanswered and, if the socket has not just been recycled,
   * drop it so the close handler reconnects. Credentials are *not* touched: they are the
   * one thing we know to be fine, and a reconnect restores the sessions they prove.
   */
  noteSocketStall(operation: string, error: any) {
    const reason = stalledSocketReason(error)
    if (!reason) return false
    this.health.socketStalls += 1
    this.health.lastStall = { at: Date.now(), operation, reason }
    console.warn(`${this.label}: WhatsApp stopped answering (${operation}) - recycling the socket`, {
      reason,
      sinceLastRecycle: this.lastSocketRecycleAt ? Date.now() - this.lastSocketRecycleAt : undefined,
      queryTimeoutMs: WA_DEFAULT_QUERY_TIMEOUT_MS,
      stalls: this.health.socketStalls
    })
    this.recycleStalledSocket(`${operation}: ${reason}`)
    return true
  }

  private lastSocketRecycleAt = 0
  private socketRecycling = false

  /**
   * Drop the wedged connection but keep the socket: `closeConnection` flushes what
   * was buffered, and the close handler reconnects this same object with fresh
   * handshake keys.
   */
  async recycleStalledSocket(reason: string) {
    if (this.socketRecycling || !this.enabled || !this.sock) return false
    if (Date.now() - this.lastSocketRecycleAt < SOCKET_RECYCLE_COOLDOWN_MS) return false
    this.socketRecycling = true
    this.lastSocketRecycleAt = Date.now()
    this.health.socketRecycles += 1
    const sock = this.sock
    // Start the backoff from the bottom: this is a recovery, not a failure streak.
    this.reconnectAttempts = 0
    try {
      await sock.disconnect(new Error(`socket stalled: ${reason}`))
      return true
    } catch (error: any) {
      console.error(`${this.label}: failed recycling the stalled socket`, error?.message || error)
      return false
    } finally {
      this.socketRecycling = false
    }
  }

  /** Single-flight: two sockets sharing one auth state race the Signal session store. */
  async startSock() {
    if (!this.enabled) {
      console.log(`${this.label}: not connecting, WhatsApp is disconnected in the UI`)
      return
    }
    if (this.sockStarting) {
      console.log(`${this.label}: connect already in progress, skipping`)
      return
    }
    this.sockStarting = true
    try {
      if (this.rebuildSock) {
        // A 405 repair announced a newer WA Web revision, and the revision is baked
        // into a socket when it is created: release this one so the next is built with
        // the escalated version. This is the only close that needs a new socket.
        this.rebuildSock = false
        const stale = this.sock
        this.sock = undefined
        if (stale) await stale.destroy().catch((error: any) => console.error(`${this.label}: failed releasing the stale socket`, error?.message || error))
      }
      const sock = this.sock
      if (sock) {
        // The socket survives a close on this lifecycle, so reconnecting it keeps its
        // listeners, caches and event emitter - and with them the events that were
        // buffered when the connection dropped mid-catch-up.
        this.reconnectSock(sock)
        return
      }
      await this.openSock()
    } catch (error: any) {
      console.error(`${this.label}: failed opening socket`, error?.message || error)
      if (this.enabled) setTimeout(() => this.startSock(), RECONNECT_BASE_DELAY_MS)
    } finally {
      this.sockStarting = false
    }
  }

  /**
   * Open (or re-open) the connection on the socket we already have. `connect()`
   * rejects when the connection it opened ends, which on this lifecycle happens on
   * every close - the close handler already owns the next attempt, so the rejection
   * is dropped instead of being retried here (that would race it).
   */
  private reconnectSock(sock: any) {
    Promise.resolve()
      .then(() => sock.connect())
      .catch(() => {})
  }

  private async openSock() {
    if (!this.enabled) return
    // The slot may still hold another account's conversations (history is kept across an
    // automatic logout). Settle that before the socket exists, so nothing this
    // connection delivers can be written into a store that is about to be deleted. A
    // pairing from nothing has no identity to check yet, so its gate opens at `open`
    // instead - a gate held through the QR wait would block reads for minutes.
    const knownIdentity = this.state?.creds?.me?.id
    if (knownIdentity) {
      this.startHistoryOwnerGate()
      await this.adoptHistoryOwner(knownIdentity).catch(error =>
        this.recordHistoryOwnerFailure('checking the history owner before connecting', error))
      this.finishHistoryOwnerGate()
    } else {
      this.historyOwnerPending = true
    }
    const version = resolveWaVersion()
    const sock = makeWASocket({
      version,
      auth: this.state,
      defaultQueryTimeoutMs: WA_DEFAULT_QUERY_TIMEOUT_MS,
      shouldIgnoreJid: jid => shouldIgnoreChatJid(jid),
      shouldSyncHistoryMessage: () => true,
      syncFullHistory,
      // Managed lifecycle: nothing connects until `connect()` is called at the end of
      // this method, so every listener below is in place before the first byte arrives.
      // It also keeps a close from destroying the socket: the default lifecycle answers
      // every close with `end()`, which tears the event emitter down *without* flushing
      // the events buffered during an interrupted catch-up - messages WhatsApp had
      // already delivered to us were dropped before any handler saw them.
      autoConnect: false,
      // We schedule reconnects ourselves (backoff, 405 escalation, session-error
      // streaks) on this same socket; letting Baileys do it too would race that.
      reconnect: false as const,
      // Retry receipts ask us to re-send a message that already left the socket's
      // small in-memory send cache. Answer from the store - but only with what this
      // account sent: a retry receipt must never re-send a message it received.
      getMessage: async (key: WAMessageKey) => {
        const jid = this.contactCache.keyRemoteJid(key)
        if (!jid || !key.id) return undefined
        let stored = await this.messageStore.getStoredMessage(jid, key.id).catch(() => undefined)
        if (!stored && isLidJid(key.remoteJid)) {
          // The retry key may name the chat only by its LID form; the message was stored
          // under the phone jid, so try that before giving up.
          const phone = await this.contactCache.resolveLidToPhone(key.remoteJid!).catch(() => undefined)
          if (phone) stored = await this.messageStore.getStoredMessage(phone, key.id).catch(() => undefined)
        }
        return retryMessageContent(stored, key)
      }
    })

    this.sock = sock
    this.chatStoreSocket.current = sock
    this.id = sock.user?.id || this.id
    // Everything we send, read or archive goes through one of these; instrumenting
    // them here beats wrapping 30 call sites later.
    for (const method of ['sendMessage', 'readMessages', 'chatModify', 'groupMetadata']) {
      this.guardSocketMethod(sock, method)
    }

    sock.ev.on('connection.update', async ({ qr, connection, lastDisconnect }) => {
      if (qr) {
        // Ignore the stale socket the UI already dropped (disconnect/unlink).
        if (sock !== this.sock || !this.enabled) return
        this.connection = 'qr'
        this.qr = qr
        this.emitStatus()
        // The QR is rendered by the web UI (sidebar); nothing to print in the terminal.
        console.log(`${this.label}: waiting for the QR scan in the web UI`)
      }

      if (connection === 'open') {
        if (sock !== this.sock) return
        this.id = sock.user?.id || this.id
        // A pairing that starts from nothing is the one case where the identity only
        // exists now. Settle it here - awaited, and before the status says "open" - so a
        // flush carrying this connection's first messages finds the right store.
        if (this.historyOwnerPending) {
          this.historyOwnerPending = false
          // Closed now, for the time the check takes: the identity only exists at this point.
          this.startHistoryOwnerGate()
          await this.adoptHistoryOwner(sock.user?.id || this.state?.creds?.me?.id)
            .catch(err => this.recordHistoryOwnerFailure('checking the history owner on pairing', err))
          this.finishHistoryOwnerGate()
        }
        this.connection = 'open'
        this.qr = ''
        this.reconnectAttempts = 0
        this.sessionErrorTimes = []
        this.health.socketOpens += 1
        this.emitStatus()
        this.syncExistingChatSettings().catch(() => {})
        console.log(`${this.label}: connected to WhatsApp`)
        for (const chat of this.listChats()) {
          if (!chat.isGroup) {
            console.log(`${this.label}: subscribing to presence for (open)`, chat.jid)
            sock.presenceSubscribe(chat.jid).catch(err => console.error(`${this.label}: subscribe error`, err.message))
          } else {
            // Refresh group subjects/participants now that the socket is connected.
            // Group metadata requires a connected socket and cannot be fetched during
            // init() (before startSock), which is why this lives in the open handler.
            this.contactCache.rememberGroupParticipants(chat.jid).catch(err =>
              console.error(`${this.label}: group refresh error`, err?.message))
          }
        }

        const downtime = this.disconnectTime ? Date.now() - this.disconnectTime : 0
        if (downtime > RESUME_REFRESH_THRESHOLD_MS) {
          console.log(`${this.label}: long disconnect (${Math.round(downtime / 1000)}s), refreshing information`)
          this.refreshAfterResume().catch(err => console.error(`${this.label}: refresh after resume failed`, err.message))
        }
      }

      if (connection === 'close') {
        const err: any = lastDisconnect?.error
        // A superseded socket must never schedule another reconnect — or touch state:
        // two sockets on the same auth state race on the Signal session store, fail to
        // decrypt, and the server drops whatever we NACK. Its close must not clobber
        // the status of the socket that replaced it, either.
        if (this.sock && this.sock !== sock) {
          console.log(`${this.label}: ignoring close from a superseded socket (status ${err?.output?.statusCode || 'unknown'})`)
          return
        }
        this.qr = ''
        // A socket the UI dropped on purpose must not flash "reconnecting" first.
        if (this.enabled) {
          this.connection = 'close'
          this.emitStatus()
        }
        this.disconnectTime = Date.now()
        console.log(`${this.label}: connection closed`, lastDisconnect?.error)

        const status = err?.output?.statusCode || err?.status || err?.code || 'unknown'
        const statusCode = Number(status)
        // 401 is the only status that means *this device was unlinked*. It used to be
        // inferred from the message text too ("invalid session", "bad session",
        // "multi...auth"), which also matches transient stream/server errors: one of
        // those wiped the Signal state, and every message after it stayed
        // undecryptable until the account was paired again. The text of an error is
        // not evidence about the account, so it may no longer delete credentials.
        const unlinked = statusCode === DisconnectReason.loggedOut || statusCode === 401
        const sessionLooksBroken = !unlinked && (
          statusCode === DisconnectReason.badSession ||
          statusCode === DisconnectReason.multideviceMismatch ||
          /invalid session|bad session|multi.?device.*mismatch/i.test(String(err?.message || err))
        )

        // Note there is no `sock.end()` here: on the managed lifecycle the socket is
        // reusable, and ending it would destroy the emitter (dropping buffered events)
        // instead of letting the close handler reconnect it.
        // Nothing more can arrive on this connection: release anything waiting on the
        // owner check (a pairing that never opened would otherwise hold writes forever).
        this.finishHistoryOwnerGate()

        let shouldLogout = unlinked
        if (sessionLooksBroken) {
          // A really broken session fails again at once; a single 5xx or a dropped
          // connection does not. Wait for the streak instead of trusting one close.
          this.health.sessionErrors += 1
          const now = Date.now()
          this.sessionErrorTimes = this.sessionErrorTimes.filter(at => now - at < SESSION_ERROR_WINDOW_MS)
          this.sessionErrorTimes.push(now)
          shouldLogout = this.sessionErrorTimes.length >= SESSION_ERROR_LIMIT
          console.warn(`${this.label}: session error (${this.sessionErrorTimes.length}/${SESSION_ERROR_LIMIT} in ${Math.round(SESSION_ERROR_WINDOW_MS / 60000)}min) - ${shouldLogout ? 'purging the session' : 'keeping it and reconnecting'}`, {
            status: statusCode || String(status),
            message: String(err?.message || err)
          })
        }

        if (shouldLogout) {
          this.sessionErrorTimes = []
          try {
            // Credentials only: the conversations are not the session's to delete. An
            // automatic logout - including the 516 stream error that 7.2.0 reports as
            // `loggedOut` - keeps them, and the history owner decides on the next open
            // whether they belong to the account that pairs.
            await this.purgeAccountData(unlinked ? 'whatsapp-unlinked (401)' : 'repeated session errors', { keepHistory: true })
          } catch (purgeError: any) {
            console.error(`${this.label}: failed purging unlinked account data`, purgeError.message)
          }
          // The credentials were replaced. This socket still carries caches keyed to the
          // old session (send-retry counters, device lists, the media host), so it must
          // not be reused: the next attempt builds a new one. Ordinary transport drops
          // still reconnect in place.
          this.rebuildSock = true
        }

        // Closed from the UI on purpose: keep the session, but stop reconnecting.
        if (!this.enabled) {
          this.connection = 'disconnected'
          this.emitStatus()
          return
        }

        this.reconnectAttempts += 1
        // 405/403: the server is refusing this client, not dropping it. Only back off hard
        // while the refusal is unexplained — once we have a newer revision to announce,
        // reconnect promptly, because every second offline is a second of messages the
        // phone acks and we never receive.
        let delay: number
        if (shouldLogout) {
          delay = RECONNECT_BASE_DELAY_MS
        } else if (Number(status) === 405 || Number(status) === 403) {
          const escalated = Number(status) === 405 ? await escalateWaVersion(version) : undefined
          // Announcing a newer revision needs a socket built with it, so this close
          // rebuilds instead of reconnecting in place.
          this.rebuildSock = Boolean(escalated)
          delay = escalated
            ? RECONNECT_ESCALATED_DELAY_MS
            : Math.min(RECONNECT_REFUSED_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** (this.reconnectAttempts - 1))
        } else {
          delay = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** (this.reconnectAttempts - 1))
        }
        delay += Math.floor(Math.random() * 1000)
        console.log(`${this.label}: reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}, status ${status})`)

        if (this.currentWait) clearTimeout(this.currentWait)
        this.currentWait = setTimeout(() => {
          this.currentWait = undefined
          this.startSock()
        }, delay)
      }
    })

    sock.ev.on('creds.update', this.saveCreds)

    console.log(`${this.label}: WA Web version ${waVersionLabel(version)}${WA_WEB_VERSION_OVERRIDE ? ' (WA_WEB_VERSION)' : escalatedWaVersion ? ' (escalated after 405)' : ' (bundled)'}`)

    sock.ev.on('messaging-history.set', async ({ chats, contacts, messages, lidPnMappings, syncType, peerDataRequestSessionId }) => {
      // History chunks may arrive in the same flush as an account change: never write
      // them into a store that is still being deleted.
      if (!await this.waitForHistoryOwner()) {
        this.skipUnsettledHistory(messages.length, 'history chunk message(s)')
        return
      }
      for (const mapping of lidPnMappings || []) {
        if (!mapping.lid || !mapping.pn) continue
        const phone = normalizePhoneJid(mapping.pn)
        this.lidToPhone.set(mapping.lid, phone)
        this.contactCache.persistLidMapping(mapping.lid, phone)
        this.contactCache.mergeChatJid(mapping.lid, phone)
      }
      for (const contact of contacts) this.contactCache.upsertContact(contact)
      for (const chat of chats) {
        this.upsertChatFromBaileys(chat)
        if (chat?.id && isJidGroup(chat.id)) {
          // Re-link group chats to their participants+subject so names cached in
          // Redis don't stay stale after a restart/history sync.
          this.contactCache.rememberGroupParticipants(chat.id).catch(() => {})
        }
      }
      for (const message of messages) this.recordBaileysMessage(message)
      console.log(`${this.label}: history sync stored`, messages.length, 'messages', { syncType, peerDataRequestSessionId })
    })

    sock.ev.on('chats.upsert', items => {
      for (const chat of items) {
        this.upsertChatFromBaileys(chat)
        if (chat?.id && isJidGroup(chat.id)) {
          this.contactCache.rememberGroupParticipants(chat.id).catch(() => {})
        }
      }
    })

    sock.ev.on('chats.update', async items => {
      for (const chat of items) {
        await this.applyChatUpdate(chat)
        // Ignore WhatsApp's unreadCount — it may count non-displayable messages
        // (missed calls, system messages) that don't correspond to actual unread
        // messages in our store. Rely on our own counting from recordUiMessage
        // and clearing from message-receipt.update (read receipts).
      }
    })

    sock.ev.on('messages.update', items => {
      for (const item of items) {
        const jid = this.contactCache.keyRemoteJid(item.key)
        if (!jid || !item.key.id) continue
        const patch: MessagePatch = { ...(item.update as Record<string, any>) }
        let replacementMessage: WAMessage | undefined
        // Revoke (delete for everyone) arrives here as message:null + a REVOKE
        // stub — keep a tombstone (see deletedMessagePatch).
        if (patch.message === null || patch.messageStubType === 1 || patch.messageStubType === 'REVOKE') {
          patch.deleted = true
          patch.deletedAt = Date.now()
          delete (patch as any).message
          delete (patch as any).messageStubType
        }
        if ((item.update as any)?.message) {
          // A decrypted edit arrives as `{ editedMessage: { message } }`; without
          // unwrapping it the patch carries no text, so the message is marked edited
          // while the original text stays on screen.
          const updatedContent = unwrapEditedMessage((item.update as any).message)
          replacementMessage = { key: { ...item.key, remoteJid: jid }, message: updatedContent, messageTimestamp: (item.update as any).messageTimestamp || Date.now() } as WAMessage
          Object.assign(patch, messagePatchFromContent(updatedContent))
          delete (patch as any).message
        }
        if (replacementMessage) {
          const type = messageType(replacementMessage.message)
          const text = messageText(replacementMessage.message)
          const media = messageMedia(replacementMessage.message, type)
          const contact = messageContact(replacementMessage.message, type)
          const linkPreview = messageLinkPreview(replacementMessage.message)
          const viewOnce = isViewOnceBaileysMessage(replacementMessage)
          const viewOnceType = media?.kind || viewOnceKindFromType(type)
          patch.raw = viewOnce ? (replacementMessage.message ? unwrapMessageForMedia(replacementMessage) : undefined) : replacementMessage
          patch.viewOnce = viewOnce
          if (viewOnceType) patch.viewOnceType = viewOnceType
          if (media) patch.media = media
          if (contact) patch.contact = contact
          if (linkPreview) patch.linkPreview = linkPreview
          if (text || viewOnce || contact) patch.text = text || viewOnceLabel(viewOnceType) || (contact?.displayName || '')
          if (type !== 'unknown') patch.type = type
          if (type === 'audioMessage') this.handleAudioTranscription(replacementMessage).catch(() => {})
        }
        this.updateStoredMessage(jid, item.key.id, patch)
      }
      // 1:1 read receipts — including reads made on the phone — arrive here as
      // status bumps on the incoming messages (Baileys only emits
      // message-receipt.update for groups/status broadcast). Clear the unread
      // badge so reads made on another device sync to every browser.
      this.clearUnreadForDeviceReads(items)
    })

    // "Delete for me" (a local delete synced across our own devices through app
    // state) is not a revoke — drop the message from memory and Redis entirely.
    sock.ev.on('messages.delete', item => {
      const keys = Array.isArray((item as any)?.keys) ? (item as any).keys : []
      for (const key of keys) {
        const jid = this.contactCache.keyRemoteJid(key)
        if (!jid || !key?.id) continue
        this.removeStoredMessage(jid, key.id)
          .catch((err: any) => console.error(`${this.label}: failed removing locally deleted message`, err?.message || err))
      }
    })

    sock.ev.on('message-receipt.update', items => {
      for (const item of items) {
        const jid = this.contactCache.keyRemoteJid(item.key)
        if (!jid || !item.key.id) continue
        this.updateStoredMessage(jid, item.key.id, { receipt: item.receipt })
        const receipt = item.receipt || {}
        if (receipt.readTimestamp || receipt.playedTimestamp) {
          this.messageStore.getStoredMessage(jid, item.key.id)
            .then(message => {
              // Clear unread for incoming messages when a read receipt arrives,
              // regardless of which device generated the read (phone or own device).
              // The previous !isOwnReceipt check prevented clearing when the phone
              // read messages because isOwnReceipt only matches the bot's own JID.
              if (!message || message.fromMe) return
              this.setChatUnread(jid, 0)
            })
            .catch(() => {})
        }
      }
    })

    sock.ev.on('call', calls => {
      for (const call of calls) {
        this.recordCallEvent(call).catch(err => console.error(`${this.label}: failed recording call`, err.message))
      }
    })

    // Group events: keep the persisted group name in sync with the authoritative
    // subject (fixes stale/wrong group names cached in Redis), and refresh
    // participants so chat<->contact links stay connected.
    const applyGroupSubject = (jid: string, subject?: string | null, force = false): void => {
      const canonical = this.contactCache.canonicalJid(jid)
      if (!isJidGroup(canonical)) return
      const chat = this.chats.get(canonical)
      if (chat && subject) {
        // upsertGroupMetadata applies the authoritative subject (it only rejects
        // strings that are actually JIDs, not subjects containing '@').
        this.contactCache.upsertGroupMetadata(canonical, { subject })
      } else if (chat) {
        this.contactCache.upsertGroupMetadata(canonical, {})
      }
      // Refresh participants + subject from WhatsApp (subject already applied above
      // from the event, this just re-syncs participants/count when the throttle allows).
      // Force a refresh when the event carries an `announce` flag so the read-only
      // state (who may post) is re-evaluated immediately.
      this.contactCache.rememberGroupParticipants(canonical, { force }).catch(() => {})
    }

    sock.ev.on('groups.update', items => {
      for (const item of items || []) applyGroupSubject(item.id, item.subject, 'announce' in (item || {}))
    })

    sock.ev.on('groups.upsert', items => {
      for (const item of items || []) applyGroupSubject(item.id, item.subject)
    })

    // Admin promotions/demotions change whether this account may post in an
    // announcement group — refresh the read-only flag right away.
    sock.ev.on('group-participants.update', update => {
      for (const item of Array.isArray(update) ? update : [update]) {
        if (item?.id) this.contactCache.rememberGroupParticipants(item.id, { force: true }).catch(() => {})
      }
    })

    sock.ev.on('contacts.upsert', items => {
      for (const contact of items) this.contactCache.upsertContact(contact)
    })

    sock.ev.on('contacts.update', items => {
      for (const contact of items) this.contactCache.upsertContact(contact)
    })

    sock.ev.on('lid-mapping.update', ({ lid, pn }) => {
      if (!lid || !pn) return
      const phone = normalizePhoneJid(pn)
      this.lidToPhone.set(lid, phone)
      this.contactCache.persistLidMapping(lid, phone)
      this.contactCache.mergeChatJid(lid, phone)
      const pending = this.pendingChatSettings.get(lid)
      if (pending) {
        this.pendingChatSettings.delete(lid)
        this.upsertChatFromBaileys({ ...pending, id: phone })
      }
      const chat = this.chats.get(lid)
      if (!chat) return
      this.contactCache.enrichChat(chat)
      this.chats.set(chat.jid, chat)
      this.persistChat(chat)
      this.events.emit('event', { type: 'chat', bot: this.authKey, chat })
    })

    // Baileys reports the chat as `id` (the peer in a 1:1, the group in a group); it
    // used to also carry `to`, which upstream has dropped.
    sock.ev.on('presence.update', async ({ id, presences }) => {
      if (!id) return
      let chat = this.chats.get(id)
      if (!chat) {
        const phoneJid = this.contactCache.findChatByLid(id)
        if (phoneJid) chat = this.chats.get(phoneJid)
      }
      if (!chat) {
        const resolvedPhone = await this.contactCache.resolveLidToPhone(id)
        if (resolvedPhone) {
          chat = this.chats.get(resolvedPhone)
        }
      }
      if (!chat) {
        return
      }
      const presencesResolved: Record<string, any> = { ...presences }
      for (const [participant, data] of Object.entries(presences)) {
        if (isLidJid(participant)) {
          const phone = this.lidToPhone.get(participant) || await this.contactCache.resolveLidToPhone(participant)
          if (phone) {
            presencesResolved[phone] = data
          }
        }
      }
      if (chat.isGroup) {
        const hasParticipantContact = Object.keys(presencesResolved).some(p => {
          const contact = this.contactCache.contactForJid(p)
          return Boolean(contactName(contact))
        })
        if (!hasParticipantContact) {
          await this.contactCache.rememberGroupParticipants(chat.jid).catch(() => {})
        }
      }
      this.contactCache.processPresenceData(chat, presencesResolved)
    })

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      this.handleUpsertBatch(messages, type).catch(err =>
        console.error(`${this.label}: failed handling an incoming batch`, err?.message || err))
    })

    // Every listener is registered, so no connection event or message can arrive
    // before there is a handler for it. Only now does the socket connect.
    this.reconnectSock(sock)
  }

  /**
   * Store a whole incoming batch before doing anything slow with it. Transcription
   * downloads media and posts a reply, so doing it per message inside the loop held
   * every later message of an acknowledged batch out of the store until it finished -
   * and a restart during that wait lost the tail of the batch.
   */
  async handleUpsertBatch(messages: WAMessage[], type: string) {
    // Nothing may be recorded before the owning identity is settled (see adoptHistoryOwner):
    // a message written into a store that is about to be deleted is a message lost.
    if (!await this.waitForHistoryOwner()) {
      this.skipUnsettledHistory(messages.length, 'incoming message(s)')
      return
    }
    const withContent: WAMessage[] = []
    for (const m of messages) {
      this.processFullHistoryResponse(m)
      this.recordBaileysMessage(m, { countUnread: type === 'notify' })
      // An undecryptable stub has no content to transcribe; its retry will.
      if (m.message) withContent.push(m)
    }
    for (const m of withContent) {
      try { await this.handleAudioTranscription(m) } catch {}
    }
  }

  /**
   * Transcribe an audio/video message and attach the text to the message
   * (persisted in Redis, so it survives reloads and is visible in the UI).
   * Unless the chat is read-only, the transcript is also posted as a quoted
   * reply — announcement groups the account can't post to keep the text only
   * on the message.
   */
  async transcribeMessage(jid: string, messageId: string, options: { url?: string; model?: string; force?: boolean; post?: boolean } = {}) {
    jid = this.contactCache.canonicalJid(jid)
    const stored = await this.messageStore.getStoredMessage(jid, messageId)
    if (!stored) throw new Error('ההודעה לא נמצאה')
    const kind = stored.media?.kind || ''
    const mimetype = stored.media?.mimetype || ''
    const transcribable = ['audio', 'ptt', 'video'].includes(kind) || mimetype.startsWith('audio/') || mimetype.startsWith('video/')
    if (!transcribable) throw new Error('אפשר לתמלל רק הודעות קול או וידאו')

    const readOnly = Boolean(this.chats.get(jid)?.readOnly)
    if (stored.transcript && !options.force) {
      return { transcript: stored.transcript, posted: false, readOnly, message: this.publicMessage(stored) }
    }

    const media = await this.messageStore.getMedia(jid, messageId)
    const transcript = await transcribeBuffer(media.buffer, { url: options.url, model: options.model })
    this.updateStoredMessage(jid, messageId, { transcript })

    let posted = false
    if (options.post !== false && !readOnly && this.sock) {
      const text = transcript ? `📝 תמלול:\n${transcript}` : 'לא הצלחתי לתמלל.'
      try {
        await this.sock.sendMessage(jid, { text }, stored.raw ? { quoted: stored.raw as WAMessage } : undefined)
        posted = true
      } catch (err: any) {
        console.error(`${this.label}: failed posting transcript`, err?.message || err)
      }
    }

    const message = (await this.messageStore.getStoredMessage(jid, messageId)) || { ...stored, transcript }
    return { transcript, posted, readOnly, message: this.publicMessage(message) }
  }

  /**
   * Edit a previously sent (fromMe) text message. WhatsApp's edit is sent as
   * `{ edit: key, text }`; the stored message is patched with the new text and
   * `edited: true` so every browser updates live.
   */
  async editMessage(jid: string, messageId: string, text: string) {
    jid = this.contactCache.canonicalJid(jid)
    const nextText = String(text ?? '').trim()
    if (!nextText) throw new Error('אין טקסט לעריכה')
    const stored = await this.messageStore.getStoredMessage(jid, messageId)
    if (!stored) throw new Error('ההודעה לא נמצאה')
    if (!stored.fromMe) throw new Error('אפשר לערוך רק הודעות שנשלחו')
    if (!stored.text) throw new Error('אין טקסט לעריכה')
    // WhatsApp rejects edits past its window and Baileys does not surface that —
    // refuse locally instead of sending and then corrupting local history.
    if (!isMessageEditable(stored)) throw new Error('אפשר לערוך הודעה רק עד 15 דקות משליחתה')
    if (!this.sock) throw new Error('החיבור לא פעיל')
    const key = { ...(stored.key || {}), remoteJid: jid, id: messageId, fromMe: true } as WAMessageKey
    await this.sock.sendMessage(jid, { text: nextText, edit: key })
    this.updateStoredMessage(jid, messageId, { text: nextText, edited: true })
    const message = (await this.messageStore.getStoredMessage(jid, messageId)) || { ...stored, text: nextText, edited: true }
    return { message: this.publicMessage(message) }
  }

  async handleAudioTranscription(msg: any) {
    if (!msg.message) return
    const type = messageType(msg.message)
    if (type !== 'audioMessage') return
    const mediaMsg = unwrapMessageForMedia(msg)

    const remoteJid = msg.key.remoteJidAlt || msg.key.remoteJid!
    const fromGroup = isJidGroup(remoteJid)
    const id = msg.key.id
    console.log(`${this.label}: incoming audio ${id} from ${remoteJid}`)

    if (this.transcriptionCache.has(id)) return

    // Read-only (announcement) groups cannot be posted to — attach the transcript
    // to the message instead of sending the "מתמלל..." / "תמלול:" replies.
    const canonicalJid = this.contactCache.canonicalJid(remoteJid)
    if (this.chats.get(canonicalJid)?.readOnly) {
      this.transcribeMessage(canonicalJid, id, { post: false })
        .catch(err => console.error(`${this.label}: read-only audio transcription failed`, err?.message || err))
      return
    }

    const tryOnce = async () => {
      this.transcriptionCache.set(id, 'wait')
      const sentMsg = await this.sock!.sendMessage(remoteJid, { text: '📝 מתמלל...' }, { quoted: msg })
      const buffer = await downloadMediaMessage(
        mediaMsg,
        'buffer',
        {},
        { logger: this.sock!.logger!, reuploadRequest: this.sock!.updateMediaMessage }
      ) as Buffer

      const transcript = await transcribeBuffer(buffer)
      this.transcriptionCache.set(id, transcript)
      if (this.transcriptionCache.size > CACHE_LIMIT) {
        const oldestKey = this.transcriptionCache.keys().next().value
        if (oldestKey) this.transcriptionCache.delete(oldestKey)
      }

      await this.sock!.sendMessage(remoteJid, {
        edit: sentMsg.key,
        text: transcript ? `📝 תמלול:\n${transcript}` : 'לא הצלחתי לתמלל.'
      })
    }

    try {
      await tryOnce()
    } catch (e: any) {
      const msgTxt = String(e?.message || e)
      const stackTxt = String(e?.stack || '')
      const looksLikeGroupDecrypt =
        /InvalidMessageException|Bad MAC|No matching sessions/i.test(msgTxt) ||
        /sender-key-state|group_cipher|GroupCipher|reading 'push'/i.test(msgTxt + ' ' + stackTxt)

      if (fromGroup && looksLikeGroupDecrypt) {
        // Retry once: a sender-key distribution message may have landed while the
        // first attempt was running. Do NOT wipe `sender-key*` here — the sender
        // keys are the only material that can decrypt this group, and deleting
        // them (for every author) turned one transient failure into a permanent
        // "No session found to decrypt message".
        console.warn(`${this.label}: group decrypt failed, retrying once`, {
          jid: remoteJid,
          id: (mediaMsg?.key as any)?.id,
          error: msgTxt
        })
        try { await tryOnce() } catch (e2: any) {
          console.error(`${this.label}: retry failed`, String(e2?.message || e2))
        }
      } else {
        console.error(`${this.label}: audio transcription failed`, msgTxt)
      }
    }
  }

  /** Log the health of the Redis holding the Signal state, once per process. */
  async auditAuthStore() {
    if (authStoreAudited) return
    authStoreAudited = true
    const report = await this.diagnostics()
    if (this.health.redisErrors || !report.authStore.available) {
      console.warn(`${this.label}: cannot read the Signal state from Redis`, { error: (report.authStore as any).error })
    }
    console.log(`${this.label}: Signal state in Redis`, {
      hash: this.authStoreKey,
      ...report.authStore,
      redis: report.redis
    })
    for (const warning of describeWarnings(report.warnings)) console.warn(`${this.label}: ${warning}`)
  }

  async init() {
    await this.contactCache.restoreUiCache()
    // Self-heal personal chat names from the contact cache (contacts are restored
    // before chats). Group subjects are refreshed in the connection 'open' handler
    // because fetching group metadata requires the socket to be connected.
    for (const [, chat] of this.chats) {
      if (chat.isGroup) continue
      this.contactCache.enrichChat(chat, '')
      this.persistChat(chat)
    }
    // Recalculate unread counts from actual messages on restore.
    // Old chats persisted in Redis may have stale chat.unread values
    // (e.g., from WhatsApp's unreadCount override before the fix).
    // Reset unread to 0 for chats where no non-fromMe messages exist
    // in the restored message store, or no messages at all.
    for (const [jid, chat] of this.chats) {
      if (chat.unread > 0) {
        const msgs = this.messages.get(jid)
        // Reset if: no messages in store, OR all messages are fromMe
        if (!msgs || !msgs.some(m => !m.fromMe)) {
          chat.unread = 0
        }
      }
    }
    this.enabled = await this.restoreEnabled()
    // Audit the store the Signal state lives in *before* the first socket: a Redis
    // that is allowed to evict, or is nearly full, loses that state silently and the
    // symptom ("some messages, from some senders, on some days") has no other trace.
    await this.auditAuthStore()
    if (!this.enabled) {
      this.connection = 'disconnected'
      console.log(`${this.label}: WhatsApp is disconnected in the UI, waiting for the connect request`)
      return
    }
    await this.startSock()
  }
}

export async function createBot(authKey: string, label: string, botId = '') {
  const { state, saveCreds, redis } = await useRedisAuthStateWithHSet(redisOptions, authKey, console.log)
  // The adapter stores the whole key store in one hash and cannot enumerate it, so
  // Baileys could only delete the message secrets it still had in memory when a chat
  // was cleared - the persisted ones stayed in Redis for good.
  state.keys.listIds = (type: string) => listKeyStoreIds(redis, `${authKey}:auth`, type)

  const bot = new Bot(authKey, label, state, saveCreds, redis, botId)
  await bot.init()
  return bot
}
