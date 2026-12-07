/**
 * Recognising a wedged-but-open WhatsApp socket.
 *
 * Baileys' `waitForMessage()` swallows its own timeout:
 *
 *     catch (error) {
 *       // Catch timeout and return undefined instead of throwing
 *       if (error instanceof Boom && error.output?.statusCode === DisconnectReason.timedOut)
 *         logger?.warn?.({ msgId }, 'timed out waiting for message')
 *         return undefined
 *       throw error
 *     }
 *
 * and `query()` then returns that `undefined` as if it were a server reply. Every
 * caller that destructures the reply throws a plain `TypeError` from *somewhere in
 * the library*, e.g.
 *
 *     Cannot destructure property 'content' of '(intermediate value)' as it is undefined.
 *
 * (the privacy-settings IQ behind `sendMessage`/`readMessages`), or a `Boom: Timed
 * Out` when the caller checks first. The socket stays "open", the close handler
 * never fires, and nothing reconnects: from the outside this looks exactly like
 * "messages just stopped" until someone restarts the process by hand.
 *
 * These helpers name that family of failures so the bot can recycle the socket
 * itself. They classify *transport* failure only - a message we cannot decrypt is
 * a different thing and must not trigger a reconnect.
 */

/** Boom status codes that mean "this socket is not answering any more". */
const STALL_STATUS_CODES = new Set([
  408, // timedOut / connectionLost
  428, // connectionClosed
  515  // restartRequired (the server asked us to start over)
])

const STALL_TEXT_PATTERNS: RegExp[] = [
  // query() resolved `undefined` and a caller destructured it - the whole family.
  /cannot destructure property '.*' of '(?:\(intermediate value\)|undefined)' as it is undefined/i,
  /cannot read properties of undefined \(reading '(?:content|attrs|tag)'\)/i,
  /timed out waiting for message/i,
  /timed out/i,
  /connection closed/i,
  /connection terminated/i,
  /connection lost/i,
  /connection failure/i,
  /stream errored/i,
  /query cancelled/i,
  /socket not connected/i,
  /websocket is not open/i,
  /write after end/i
]

function errorText(error: any): string {
  if (!error) return ''
  if (typeof error === 'string') return error
  return [error.message, error.name].filter(value => typeof value === 'string' && value).join(' ')
}

function statusCodeOf(error: any): number | undefined {
  const raw = error?.output?.statusCode ?? error?.statusCode ?? error?.status ?? error?.code
  const code = Number(raw)
  return Number.isFinite(code) && code > 0 ? code : undefined
}

/**
 * Short reason when `error` means "the socket stopped answering", `''` otherwise.
 * Deliberately narrow: a decryption failure, a rate limit or a rejected recipient
 * must not be read as a dead connection.
 */
export function stalledSocketReason(error: any): string {
  if (!error) return ''

  const text = errorText(error)
  if (/No session found to decrypt|Bad MAC|Invalid prekey|MessageCounterError|no matching sessions/i.test(text)) {
    return ''
  }

  const code = statusCodeOf(error)
  if (code && STALL_STATUS_CODES.has(code)) {
    // 404/406-ish Boom errors carry their own statusCode; only take 4xx/5xx that
    // are protocol-level here, which the set above already limits us to.
    return `status ${code}: ${text || 'connection error'}`
  }
  for (const pattern of STALL_TEXT_PATTERNS) {
    if (pattern.test(text)) return text
  }
  return ''
}

export function isStalledSocketError(error: any): boolean {
  return Boolean(stalledSocketReason(error))
}
