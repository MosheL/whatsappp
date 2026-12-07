/**
 * Health of the Redis that holds one account's Signal state.
 *
 * This file exists because of a specific failure mode: the bot receives fine for
 * days, then messages start being silently unreadable until the socket is
 * re-created, and no application log says why. The Signal material lives in a
 * single Redis hash (`<authKey>:auth`, written by baileys-redis-auth) that the
 * process cannot reconstruct — if fields disappear or a write fails, decryption
 * fails for the affected senders and nothing on the WhatsApp side will ever tell
 * us. The checks here are the cheap, honest question "is that state still there,
 * and can Redis still store it?", answered without guessing.
 *
 * Everything in this module is pure so it can be tested against real numbers.
 */

/** Keys baileys-redis-auth stores in `<sessionId>:auth`, by field prefix. */
const AUTH_FIELD_PREFIXES = {
  preKeys: 'pre-key-',
  sessions: 'session-',
  senderKeys: 'sender-key-',
  senderKeyMemory: 'sender-key-memory-',
  appStateKeys: 'app-state-sync-key-',
  appStateVersion: 'app-state-sync-version-'
} as const

export type AuthStoreSummary = {
  /** False when the hash could not be read at all (Redis down, ACL, wrong db). */
  available: boolean
  /** Total hash fields. */
  fields: number
  /** Unconsumed X3DH pre-keys - a sender needs one to open a *new* session with us. */
  preKeys: number
  /** Signal sessions (Double Ratchet) per contact device. */
  sessions: number
  /** Group sender keys per (group, author, epoch). */
  senderKeys: number
  /** Which authors/groups we already hold keys for. */
  senderKeyMemory: number
  /** App-state (mute/archive/read) sync keys. */
  appStateKeys: number
  /** Whether the account credentials themselves are present. */
  creds: boolean
  /** `MEMORY USAGE` of the hash, when Redis allows it. */
  bytes?: number
}

export type RedisMemory = {
  usedMemory?: number
  maxMemory?: number
  policy: string
  /** used / max, or undefined when no maxmemory is configured (unbounded). */
  pressure?: number
}

/** Parse the `key:value` body of an INFO reply. Numbers stay numbers. */
export function parseRedisInfo(text: string): Record<string, string | number> {
  const result: Record<string, string | number> = {}
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf(':')
    if (separator <= 0) continue
    const key = trimmed.slice(0, separator)
    const value = trimmed.slice(separator + 1)
    result[key] = /^-?\d+$/.test(value) ? Number(value) : value
  }
  return result
}

export function readRedisMemory(info: Record<string, string | number>): RedisMemory {
  const usedMemory = Number(info.used_memory)
  const maxMemory = Number(info.maxmemory)
  const policy = String(info.maxmemory_policy || '').trim()
  const valid = (value: number) => Number.isFinite(value) && value > 0
  return {
    usedMemory: valid(usedMemory) ? usedMemory : undefined,
    maxMemory: valid(maxMemory) ? maxMemory : undefined,
    policy,
    pressure: valid(usedMemory) && valid(maxMemory) ? usedMemory / maxMemory : undefined
  }
}

/**
 * `noeviction` (or no maxmemory at all) is the only safe answer for an account's
 * Signal state: under every other policy Redis is allowed to delete keys on its
 * own, and this state is not reconstructible — it has to be re-paired by hand.
 */
export function isRiskyMaxmemoryPolicy(policy?: string | null): boolean {
  const value = String(policy || '').trim().toLowerCase()
  if (!value) return false
  return value !== 'noeviction'
}

/** Count the Signal material in `<sessionId>:auth` by field name. */
export function classifyAuthFields(fields: Iterable<string>): AuthStoreSummary {
  const summary: AuthStoreSummary = {
    available: true,
    fields: 0,
    preKeys: 0,
    sessions: 0,
    senderKeys: 0,
    senderKeyMemory: 0,
    appStateKeys: 0,
    creds: false
  }
  for (const field of fields) {
    const name = String(field)
    summary.fields += 1
    if (name === 'creds') summary.creds = true
    else if (name.startsWith(AUTH_FIELD_PREFIXES.senderKeyMemory)) summary.senderKeyMemory += 1
    else if (name.startsWith(AUTH_FIELD_PREFIXES.senderKeys)) summary.senderKeys += 1
    else if (name.startsWith(AUTH_FIELD_PREFIXES.sessions)) summary.sessions += 1
    else if (name.startsWith(AUTH_FIELD_PREFIXES.preKeys)) summary.preKeys += 1
    else if (name.startsWith(AUTH_FIELD_PREFIXES.appStateKeys)) summary.appStateKeys += 1
  }
  return summary
}

function megabytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '?'
  const mb = bytes / 1024 / 1024
  return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`
}

/**
 * Turn the measurements into sentences an operator can act on. Empty array means
 * "nothing points at this cause" - not "everything is fine", since a limited
 * view of Redis cannot prove that.
 */
export function authStoreWarnings(input: {
  policy?: string
  usedMemory?: number
  maxMemory?: number
  store?: AuthStoreSummary
  /** Group chats known to the UI: no sender keys at all is only odd if we are in groups. */
  groupChats?: number
  /** Placeholders currently waiting for a retry (undecryptable messages). */
  pendingUndecrypted?: number
  /** Messages decrypted since the last successful send, for a crude "is it flowing" read. */
  lastDecryptFailureAt?: number
} = {}): string[] {
  const warnings: string[] = []
  const { policy, usedMemory, maxMemory, store } = input

  if (isRiskyMaxmemoryPolicy(policy)) {
    warnings.push(`maxmemory_policy=${policy} lets Redis evict keys on its own: the account's Signal state (sessions, pre-keys, sender keys) is one hash Redis is free to delete, and it cannot be reconstructed. Set maxmemory_policy=noeviction.`)
  }

  if (usedMemory && maxMemory) {
    const percent = Math.round((usedMemory / maxMemory) * 100)
    if (percent >= 85) {
      const consequence = policy === 'noeviction' || !policy
        ? 'writes will start failing with OOM, so incoming messages cannot be decrypted (and are then lost)'
        : 'Redis will start evicting keys, possibly the Signal state'
      warnings.push(`Redis is ${percent}% full (${megabytes(usedMemory)} of ${megabytes(maxMemory)}, maxmemory_policy=${policy || 'unknown'}): ${consequence}. Media is cached in the same Redis - lower UI_MEDIA_CACHE_TTL_SECONDS or raise maxmemory.`)
    }
  }

  if (store?.available) {
    if (!store.creds) {
      warnings.push('The auth hash has no `creds` field: the account is no longer linked, a QR scan is required.')
    }
    if (store.creds && store.preKeys === 0) {
      warnings.push('No pre-keys stored: senders that do not already have a session with this device cannot start one, so their messages fail to decrypt until a new pre-key batch is uploaded (reconnect).')
    }
    if (store.creds && store.sessions === 0 && store.preKeys > 0) {
      warnings.push('No Signal sessions stored although the account is linked: every incoming ciphertext will fail to decrypt until sessions are re-established.')
    }
    if ((input.groupChats || 0) > 0 && store.senderKeys === 0) {
      warnings.push(`No group sender keys stored although ${input.groupChats} group chat(s) are known: group messages will fail to decrypt until the keys are re-received.`)
    }
    if (store.senderKeyMemory === 0 && store.senderKeys > 0) {
      warnings.push('Sender keys exist without the `sender-key-memory` bookkeeping: the same key will be re-requested or skipped inconsistently.')
    }
  }

  return warnings
}

/** One line per warning, for `console.warn`, without the label prefix. */
export function describeWarnings(warnings: string[]): string[] {
  return warnings.map(warning => `redis/signal: ${warning}`)
}
