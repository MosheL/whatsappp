// Shared message rendering helpers used by both App.vue and ChatThread.vue
// Extracted to eliminate duplication between the two components

import { formatStatusTime } from './helpers.js'

/**
 * Build the media download URL for a message.
 */
export function mediaUrl(message, selectedBot) {
  return `/api/media?bot=${encodeURIComponent(selectedBot)}&jid=${encodeURIComponent(message.jid)}&id=${encodeURIComponent(message.id)}`
}

/**
 * Human-readable label for the media type.
 */
export function mediaLabel(message) {
  const prefix = message.viewOnce ? 'חד-פעמי: ' : ''
  const kind = mediaKind(message)
  if (kind === 'image') return `${prefix}תמונה`
  if (kind === 'video') return `${prefix}וידאו`
  if (kind === 'ptt') return `${prefix}הקלטה`
  if (kind === 'audio') return `${prefix}קול`
  if (kind === 'document') return `${prefix}מסמך`
  if (kind === 'sticker') return 'סטיקר'
  return `${prefix}מדיה`
}

/**
 * Determine the media kind from message data.
 */
export function mediaKind(message) {
  return message.media?.kind || message.viewOnceType || ''
}

/**
 * Guess media kind from MIME type.
 */
export function mediaKindFromMime(mimeType) {
  if (!mimeType) return ''
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType.startsWith('video/')) return 'video'
  if (mimeType.startsWith('audio/')) return mimeType.includes('ogg') ? 'ptt' : 'audio'
  if (mimeType.startsWith('application/')) return 'document'
  return ''
}

/**
 * Whether the message has downloadable media.
 */
export function isDownloadableMedia(message) {
  if (message.viewOnce && !message.downloadable) return false
  return ['image', 'video', 'document', 'sticker', 'audio', 'ptt'].includes(mediaKind(message))
}

/**
 * Whether a message's audio track can be transcribed (voice notes, audio, video).
 */
export function canTranscribe(message) {
  if (message.deleted) return false
  return ['audio', 'ptt', 'video'].includes(mediaKind(message))
}

/**
 * Whether the media has been loaded into the component.
 */
export function loadedMediaUrl(message, loadedMedia) {
  return loadedMedia[message.id] || ''
}

/**
 * Get the file name for a media message.
 */
export function mediaFileName(message) {
  return message.media?.fileName || message.text || mediaLabel(message)
}

/**
 * CSS style for media preview (thumbnail background).
 */
export function mediaPreviewStyle(message) {
  const media = message.media || {}
  const width = Number(media.width || 0)
  const height = Number(media.height || 0)
  const style = {}
  if (width > 0 && height > 0) style.aspectRatio = `${width} / ${height}`
  if (media.thumbnail) {
    style.backgroundImage = `linear-gradient(rgba(8, 15, 20, 0.28), rgba(8, 15, 20, 0.38)), url("${media.thumbnail}")`
  }
  return style
}

/**
 * CSS style for media size (aspect ratio only).
 */
export function mediaSizeStyle(message) {
  const width = Number(message.media?.width || 0)
  const height = Number(message.media?.height || 0)
  return width > 0 && height > 0 ? { aspectRatio: `${width} / ${height}` } : {}
}

/**
 * Whether the message has a thumbnail preview.
 */
export function hasMediaPreview(message) {
  return Boolean(message.media?.thumbnail)
}

/**
 * Label for the media action button.
 */
export function mediaActionLabel(message) {
  return `טען ${mediaLabel(message)}`
}

/**
 * Get the sender number suffix for group messages.
 */
export function senderNumberLabel(message) {
  const number = String(message.senderNumber || '').replace(/[^\d]/g, '')
  if (!number || String(message.senderNumber || '').includes('@lid')) return ''
  return `@${number}`
}

/**
 * Whether the "@number" suffix adds anything to the sender line. A sender
 * without a saved name already renders as its number, so repeating it is noise.
 */
export function showsSenderNumber(message) {
  const label = senderNumberLabel(message || {})
  if (!label) return false
  return String(message?.sender || '').replace(/[^\d]/g, '') !== label.slice(1)
}

/**
 * Whether a message is a call message.
 */
export function isCallMessage(message) {
  return message.type === 'callMessage' || Boolean(message.call)
}

/**
 * Whether a message is a contact (vCard) message.
 */
export function isContactMessage(message) {
  return message.type === 'contactMessage' || message.type === 'contactsArrayMessage' || Boolean(message.contact)
}

/**
 * Extract display name from vCard FN field (client-side fallback).
 */
function displayNameFromVcard(vcard) {
  if (!vcard) return ''
  const lines = String(vcard).split(/[\r\n]+/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^FN/i.test(trimmed)) {
      const value = trimmed.split(':')[1]?.trim() || ''
      if (value) return value
    }
  }
  return ''
}

/**
 * Get the display name for a contact message.
 */
export function contactDisplayName(message) {
  return message?.contact?.displayName || displayNameFromVcard(message?.contact?.vcard) || message?.text || 'איש קשר'
}

/**
 * Whether a contact message has multiple contacts.
 */
export function hasMultipleContacts(message) {
  return Array.isArray(message?.contact?.contacts) && message.contact.contacts.length > 1
}

/**
 * Get the phone number from a contact message (first contact's phone).
 */
export function contactPhone(message) {
  return message?.contact?.phone || ''
}

/**
 * Get the phone number from a specific contact entry in a contacts array.
 */
export function contactEntryPhone(entry) {
  return entry?.phone || ''
}

/**
 * Check if a message was forwarded.
 */
export function isForwardedMessage(message) {
  return Boolean(message?.forwarded)
}

export function linkPreviewHref(message) {
  const value = String(message?.linkPreview?.url || message?.linkPreview?.matchedText || '')
  try {
    const url = new URL(value.startsWith('www.') ? `https://${value}` : value)
    return ['http:', 'https:'].includes(url.protocol) ? url.href : ''
  } catch {
    return ''
  }
}

export function linkPreviewHost(message) {
  const href = linkPreviewHref(message)
  if (!href) return ''
  return new URL(href).hostname.replace(/^www\./, '')
}

export function linkPreviewImageStyle(preview) {
  const width = Number(preview?.thumbnailWidth || 0)
  const height = Number(preview?.thumbnailHeight || 0)
  return width > 0 && height > 0 ? { aspectRatio: `${width} / ${height}` } : {}
}

export function hasLinkCandidate(value) {
  return /(?:https?:\/\/|www\.|(?:[a-z0-9-]+\.)+[a-z]{2,})(?:[^\s<>"']*)/i.test(String(value || ''))
}

/**
 * Determine delivery state for a message.
 */
export function messageDeliveryState(message, isGroupMessage, participantCount) {
  if (!message.fromMe || isCallMessage(message)) return 'delivered'
  const receipt = message.receipt || {}
  const receipts = Array.isArray(message.userReceipt) ? message.userReceipt : []
  const participantReceipts = receipts.filter(item => !item?.own)
  const status = message.status
  const statusText = String(status || '').toLowerCase()
  const hasReadReceipt = participantReceipts.some(item => item?.readTimestamp || item?.playedTimestamp)
  const hasDeliveryReceipt = participantReceipts.some(item => item?.receiptTimestamp || item?.deliveryTimestamp)
  const hasOwnReadReceipt = Boolean(receipt.own && (receipt.readTimestamp || receipt.playedTimestamp)) || receipts.some(item => item?.own && (item.readTimestamp || item.playedTimestamp))
  const receiptReadByOther = !receipt.own && (receipt.readTimestamp || receipt.playedTimestamp)
  const receiptDeliveredToOther = !receipt.own && (receipt.receiptTimestamp || receipt.deliveryTimestamp)
  const statusRead = (statusText.includes('read') || status === 4 || status === 5) && !hasOwnReadReceipt
  if (isGroupMessage) {
    const requiredReads = participantCount > 1 ? participantCount - 1 : 0
    // When participantCount is available and enough participants have read, show 'read'
    if (requiredReads && readReceiptCount(participantReceipts) >= requiredReads) return 'read'
    if (hasReadReceipt || hasDeliveryReceipt || receiptDeliveredToOther || statusRead || statusText.includes('deliver') || status === 3) return 'delivered'
    return 'sent'
  }
  if (receiptReadByOther || hasReadReceipt || statusRead) return 'read'
  if (receiptDeliveredToOther || hasDeliveryReceipt || statusText.includes('deliver') || status === 3) return 'delivered'
  if (statusText.includes('server_ack') || statusText.includes('sent') || status === 1 || status === 2) return 'sent'
  return 'sent'
}

function readReceiptCount(receipts) {
  const readUsers = new Set()
  for (const receipt of receipts) {
    if (receipt?.own) continue
    if (receipt?.readTimestamp || receipt?.playedTimestamp) {
      const userId = receipt?.userJid || receipt?.participant || receipt?.jid || ''
      if (userId) readUsers.add(userId)
    }
  }
  return readUsers.size
}

/**
 * Receipt timestamps arrive as proto int64 values: usually epoch seconds, but
 * anything large enough to only make sense in milliseconds is passed through.
 * Returns milliseconds (0 when missing/invalid).
 */
export function receiptTime(value) {
  const num = Number(value || 0)
  if (!Number.isFinite(num) || num <= 0) return 0
  return num < 1e12 ? num * 1000 : num
}

/** Non-own receipts attached to a message (the single latest one plus the list). */
function otherReceipts(message) {
  const list = []
  if (message?.receipt) list.push(message.receipt)
  if (Array.isArray(message?.userReceipt)) list.push(...message.userReceipt)
  return list.filter(receipt => receipt && !receipt.own)
}

/**
 * When the message reached its current state, in milliseconds: the read time
 * if anyone read it, else the delivery time, else the time it was sent.
 */
export function messageStatusTimestamp(message) {
  const receipts = otherReceipts(message)
  const readAt = Math.max(0, ...receipts.map(receipt => receiptTime(receipt.readTimestamp || receipt.playedTimestamp)))
  if (readAt) return readAt
  const deliveredAt = Math.max(0, ...receipts.map(receipt => receiptTime(receipt.receiptTimestamp || receipt.deliveryTimestamp)))
  if (deliveredAt) return deliveredAt
  // 1:1 chats get no receipt objects, only { status, messageTimestamp } updates.
  const statusAt = receiptTime(message?.statusTimestamp)
  if (statusAt) return statusAt
  return receiptTime(message?.timestamp)
}

/**
 * Candidate lookup keys for a JID: the full JID, its user part, the phone JID
 * built from it and a display form with a leading plus.
 */
export function jidNameKeys(jid) {
  const raw = String(jid || '').trim()
  if (!raw) return []
  const user = raw.split('@')[0].split(':')[0] || ''
  const digits = user.replace(/[^\d]/g, '')
  // A LID's digits are not a phone number, so never invent a phone JID from them.
  const phoneKeys = String(jid).includes('@lid') ? [] : [digits && `${digits}@s.whatsapp.net`]
  return [...new Set([raw, user, ...phoneKeys, digits && `+${digits}`].filter(Boolean))]
}

// Meta key on the index Map: LID user part → phone digits, so a participant's
// LID receipt and phone receipt collapse into one identity.
const LID_PHONE_MAP = Symbol('lidPhoneMap')

function nameLooksLikePhone(name) {
  return /^[+\d\s()-]+$/.test(String(name || ''))
}

// The server labels participants it cannot name this way; it is not a name.
const PLACEHOLDER_NAMES = new Set(['unknown participant', 'unknown', 'לא ידוע'])

function isPlaceholderName(name) {
  const value = String(name || '').trim().toLowerCase()
  return !value || PLACEHOLDER_NAMES.has(value)
}

function phoneLabel(jid) {
  const raw = String(jid || '')
  if (!raw || raw.includes('@lid')) return ''
  return `+${raw.split('@')[0].split(':')[0].replace(/[^\d]/g, '')}`
}

/**
 * Build a JID → display-name index out of contact/participant entries
 * ({ jid, name, phoneNumber }). Entries are given in priority order: a real
 * name always overrides a phone-number-shaped placeholder registered earlier.
 *
 * Participants the server could not name (`Unknown participant`) still get a
 * phone label under their JID, so an unnamed reader is never dropped and its
 * LID-only receipt can be shown as a number.
 */
export function buildJidNameIndex(entries) {
  const index = new Map()
  index[LID_PHONE_MAP] = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    const name = String(entry?.name || entry?.subject || '').trim()
    const display = isPlaceholderName(name) ? phoneLabel(entry?.phoneNumber) : name
    if (!display) continue
    const lidUser = String(entry?.jid || '').split('@')[0].split(':')[0]
    const phone = String(entry?.phoneNumber || '').replace(/[^\d]/g, '')
    if (phone && String(entry?.jid || '').endsWith('@lid') && lidUser) index[LID_PHONE_MAP].set(lidUser, phone)
    for (const jid of [entry.jid, entry.phoneNumber, entry.subject]) {
      for (const key of jidNameKeys(jid)) {
        const existing = index.get(key)
        if (!existing || nameLooksLikePhone(existing)) index.set(key, display)
      }
    }
  }
  return index
}

function lookupJidName(index, key) {
  if (!index || !key) return ''
  return String((typeof index.get === 'function' ? index.get(key) : index[key]) || '')
}

/**
 * Display name for a JID, falling back to the phone number (never to a raw
 * `@lid` id, which is meaningless to the user).
 */
export function displayNameForJid(jid, index) {
  const raw = String(jid || '')
  if (!raw) return ''
  for (const key of jidNameKeys(raw)) {
    const name = lookupJidName(index, key)
    if (name && !isPlaceholderName(name)) return name
  }
  const user = raw.split('@')[0].split(':')[0]
  if (!user || raw.includes('@lid') || !/\d/.test(user)) return ''
  return `+${user.replace(/[^\d]/g, '')}`
}

/**
 * Names of the participants who read an outgoing group message (own devices
 * excluded, deduplicated).
 */
function receiptJids(receipt) {
  return [receipt?.userJid, receipt?.participant, receipt?.participantPn, receipt?.participantAlt]
    .filter(jid => jid && !String(jid).endsWith('@g.us'))
}

/**
 * Identity of a reader: a participant can show up once as a phone JID and once
 * as a LID, so prefer the phone form and only fall back to the LID. Names are
 * display-only — two different people may share one.
 */
function readerIdentity(jids, nameIndex) {
  const lidToPhone = nameIndex?.[LID_PHONE_MAP]
  const user = jid => String(jid).split('@')[0].split(':')[0].replace(/[^\d]/g, '')
  const phone = jids.find(jid => !String(jid).endsWith('@lid'))
  if (phone && user(phone)) return `phone:${user(phone)}`
  const lid = jids.find(jid => String(jid).endsWith('@lid'))
  if (!lid || !user(lid)) return ''
  const mapped = lidToPhone?.get(user(lid))
  return mapped ? `phone:${mapped}` : `lid:${user(lid)}`
}

/**
 * Names of the participants who read an outgoing group message (own devices
 * excluded, one entry per participant).
 */
export function messageReadBy(message, nameIndex) {
  const names = []
  const seen = new Set()
  for (const receipt of otherReceipts(message)) {
    if (!(receipt.readTimestamp || receipt.playedTimestamp)) continue
    const jids = receiptJids(receipt)
    const identity = readerIdentity(jids, nameIndex)
    if (!identity || seen.has(identity)) continue
    seen.add(identity)
    const name = jids.map(jid => displayNameForJid(jid, nameIndex)).find(Boolean) || ''
    if (name) names.push(name)
  }
  return names
}

/**
 * Tooltip for the status tick: who read a group message, or when a direct
 * message reached its state.
 */
export function messageStatusTitle(message, isGroupMessage, nameIndex) {
  if (!message?.fromMe) return ''
  if (!isGroupMessage) return formatStatusTime(messageStatusTimestamp(message))
  const names = messageReadBy(message, nameIndex)
  if (!names.length) return ''
  // Big groups would produce an unusably long tooltip.
  const shown = names.slice(0, READ_LIST_LIMIT)
  const rest = names.length - shown.length
  return `נקרא על ידי: ${shown.join(', ')}${rest ? ` ועוד ${rest}` : ''}`
}

const READ_LIST_LIMIT = 6

/**
 * Whether the message status icon should be shown.
 */
export function shouldShowMessageStatus(message) {
  if (isCallMessage(message)) return false
  if (message.scheduled) return false
  return Boolean(message.fromMe)
}

/**
 * Whether the tick icon should be double (delivered or read).
 */
export function isDoubleTick(message, isGroupMessage, participantCount) {
  const state = messageDeliveryState(message, isGroupMessage, participantCount)
  return state === 'delivered' || state === 'read'
}

/**
 * Whether the user sent this reaction.
 */
export function isMyReaction(reaction) {
  return reaction.userJid === 'me' || reaction.sender === 'אני'
}

/**
 * Get deduplicated reactions for a message.
 */
export function messageReactions(message) {
  if (!Array.isArray(message.reactions)) return []
  const byUser = new Map()
  for (const reaction of message.reactions) {
    if (!reaction?.text) continue
    byUser.set(reactionUserKey(reaction), reaction)
  }
  return [...byUser.values()]
}

/**
 * Get a unique key for a reaction.
 */
export function reactionUserKey(reaction) {
  if (!reaction) return ''
  if (reaction.userJid === 'me' || reaction.sender === 'אני') return 'me'
  return reaction.userJid || reaction.participant || reaction.sender || ''
}

/**
 * First word of a reaction sender's display name ("Moshe Cohen" -> "Moshe").
 */
function reactionFirstName(sender) {
  const name = String(sender || '').trim()
  if (!name || name === 'אני') return 'אני'
  return name.split(/\s+/)[0]
}

/**
 * Reactions grouped per emoji, for the reaction pills: each entry carries the
 * emoji, the first names of everyone who used it, and whether one of them is
 * the user. `showNames` is set only while there are fewer than 3 distinct
 * emojis — with more, pills fall back to emoji-only (compact).
 */
export function groupedReactions(message) {
  const reactions = messageReactions(message)
  if (!reactions.length) return []
  const byEmoji = new Map()
  for (const reaction of reactions) {
    const entry = byEmoji.get(reaction.text) || { text: reaction.text, names: [], mine: false }
    if (isMyReaction(reaction)) entry.mine = true
    entry.names.push(reactionFirstName(reaction.sender))
    byEmoji.set(reaction.text, entry)
  }
  const showNames = byEmoji.size < 3
  return [...byEmoji.values()].map(entry => ({ ...entry, showNames }))
}

/**
 * Format message text with bold, monospace, strikethrough, links, emails and mentions.
 *
 * Inline markers:
 *   *text*      → bold
 *   ~text~      → strikethrough (renders as <del>)
 *   ```text```  → monospace (renders as <code>); content is literal
 *
 * Auto-detected:
 *   https://… / www.…                     → http(s) link
 *   wa.me/…  / chat.whatsapp.com/…        → WhatsApp link (no scheme needed)
 *   user@host.tld                         → mailto: link (excluded from @mention)
 *   @[phone|name] / @jid / @972…          → mention
 */
export function formatMessageText(value) {
  const textValue = String(value || '')
  return formatInlineText(textValue, false, false)
}

function formatInlineText(textValue, bold, strike) {
  if (!textValue) return []
  const tokens = []
  let cursor = 0

  while (cursor < textValue.length) {
    const nextMono = textValue.indexOf('```', cursor)
    const nextStar = textValue.indexOf('*', cursor)
    const nextTilde = textValue.indexOf('~', cursor)

    let open = -1
    let marker = ''
    // The earliest marker wins; on a tie the code fence wins so ```` ```*x*``` ````
    // keeps the stars literal instead of treating them as bold.
    const candidates = [
      { index: nextMono, marker: '```' },
      { index: nextStar, marker: '*' },
      { index: nextTilde, marker: '~' }
    ].filter(candidate => candidate.index >= 0)
    if (!candidates.length) {
      tokens.push(...linkifyText(textValue.slice(cursor), bold, strike))
      break
    }
    candidates.sort((a, b) => a.index - b.index || (a.marker === '```' ? -1 : 1))
    open = candidates[0].index
    marker = candidates[0].marker

    if (marker === '```') {
      const close = textValue.indexOf('```', open + 3)
      const inner = close < 0 ? '' : textValue.slice(open + 3, close)
      if (close < 0 || !inner.trim()) {
        tokens.push(...linkifyText(textValue.slice(cursor), bold, strike))
        break
      }
      tokens.push(...linkifyText(textValue.slice(cursor, open), bold, strike))
      // Monospace content is literal — no nested bold/strike/link parsing.
      tokens.push({ type: 'mono', text: inner, bold, strike })
      cursor = close + 3
      continue
    }

    // If we're already inside this marker type, the new occurrence is literal text.
    const alreadyInside = (marker === '*' && bold) || (marker === '~' && strike)
    const close = alreadyInside ? -1 : findInlineClose(textValue, open + 1, marker)
    if (close < 0) {
      tokens.push(...linkifyText(textValue.slice(cursor), bold, strike))
      break
    }

    tokens.push(...linkifyText(textValue.slice(cursor, open), bold, strike))
    const innerBold = bold || marker === '*'
    const innerStrike = strike || marker === '~'
    tokens.push(...formatInlineText(textValue.slice(open + 1, close), innerBold, innerStrike))
    cursor = close + 1
  }

  return tokens.filter(token => token.text)
}

function findInlineClose(textValue, from, marker) {
  let close = textValue.indexOf(marker, from)
  while (close >= 0) {
    const inner = textValue.slice(from, close)
    const next = textValue[close + 1] || ''
    if (inner.trim() && (!next || /[\s.,!?;:)\]}"']/.test(next))) return close
    close = textValue.indexOf(marker, close + 1)
  }
  return -1
}

// Email: local@domain.tld. Must contain at least one dot in the domain
// followed by a 2+ letter TLD, so plain @phones and @jids don't match.
const emailPattern = /\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g

// WhatsApp links without scheme: wa.me/<digits> or chat.whatsapp.com/...
const waLinkPattern = /\b(?:wa\.me\/[A-Za-z0-9/?#&=._~%\-]+|chat\.whatsapp\.com\/[A-Za-z0-9/?#&=._~%\-]+|whatsapp\.com\/[A-Za-z0-9/?#&=._~%\-]+)/gi

// Generic http(s) and www. URLs.
const urlPattern = /\b(?:https?:\/\/|www\.)[^\s<>"']+[^\s<>"'.,!?;:)\]}]/gi

// @[phone|name] structured mentions and plain @mention. Excludes emails —
// emails are matched first and their ranges are removed before this runs.
const mentionPattern = /@(?:\[(\d+)\|([^\]]+)\]|([^\s<>"'.]+))/gi

function linkifyText(textValue, bold, strike) {
  const tokens = []
  let cursor = 0

  // Collect every match (URL, WhatsApp link, email, mention) and resolve overlaps.
  const ranges = []
  for (const m of textValue.matchAll(urlPattern)) {
    ranges.push({ type: 'url', index: m.index, length: m[0].length, url: m[0] })
  }
  for (const m of textValue.matchAll(waLinkPattern)) {
    ranges.push({ type: 'wa', index: m.index, length: m[0].length, url: m[0] })
  }
  for (const m of textValue.matchAll(emailPattern)) {
    ranges.push({ type: 'email', index: m.index, length: m[0].length, address: m[0] })
  }
  for (const m of textValue.matchAll(mentionPattern)) {
    const isStructured = Boolean(m[1])
    ranges.push({
      type: 'mention',
      index: m.index,
      length: m[0].length,
      text: isStructured ? m[2] : m[0],
      jid: isStructured ? m[1] : m[3]
    })
  }

  // Keep the longest/earliest match when ranges overlap. Emails override mentions,
  // URLs override emails inside the URL, etc. — sort by index then length desc.
  ranges.sort((a, b) => a.index - b.index || b.length - a.length)
  const used = []
  const filtered = []
  for (const range of ranges) {
    const end = range.index + range.length
    const overlaps = used.some(u => range.index < u.end && end > u.start)
    if (overlaps) continue
    filtered.push(range)
    used.push({ start: range.index, end })
  }
  filtered.sort((a, b) => a.index - b.index)

  for (const match of filtered) {
    if (match.index < cursor) continue
    if (match.index > cursor) {
      tokens.push({ type: 'text', text: textValue.slice(cursor, match.index), bold, strike })
    }
    if (match.type === 'url') {
      const href = match.url.startsWith('www.') ? `https://${match.url}` : match.url
      tokens.push({ type: 'link', text: match.url, href, bold, strike })
    } else if (match.type === 'wa') {
      tokens.push({ type: 'link', text: match.url, href: `https://${match.url}`, bold, strike })
    } else if (match.type === 'email') {
      tokens.push({ type: 'email', text: match.address, href: `mailto:${match.address}`, bold, strike })
    } else {
      tokens.push({ type: 'mention', text: match.text, jid: match.jid, bold, strike })
    }
    cursor = match.index + match.length
  }

  if (cursor < textValue.length) {
    tokens.push({ type: 'text', text: textValue.slice(cursor), bold, strike })
  }
  return tokens
}

/**
 * Wrap an inline text run with the markup for its bold/strike flags.
 * <b> wraps <del> so bold + strike renders both weight and line-through.
 */
function wrapInline(text, bold, strike) {
  let out = text
  if (strike) out = `<del>${out}</del>`
  if (bold) out = `<b>${out}</b>`
  return out
}

/**
 * Short preview text for a message.
 */
function renderTokens(tokens) {
  return tokens.map(token => {
    const inner = (() => {
      if (token.type === 'link') {
        const href = token.href || token.text
        const linkText = wrapInline(escapeHtml(token.text), token.bold, token.strike)
        return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener">${linkText}</a>`
      }
      if (token.type === 'email') {
        const linkText = wrapInline(escapeHtml(token.text), token.bold, token.strike)
        return `<a href="${escapeHtml(token.href)}" target="_blank" rel="noopener">${linkText}</a>`
      }
      if (token.type === 'mention') {
        const text = wrapInline(escapeHtml(token.text), token.bold, token.strike)
        return `<a href="#mention-${escapeHtml(token.jid)}" class="mention-link" data-jid="${escapeHtml(token.jid)}">${text}</a>`
      }
      if (token.type === 'mono') {
        return wrapInline(`<code class="mono">${escapeHtml(token.text)}</code>`, token.bold, token.strike)
      }
      return wrapInline(escapeHtml(token.text), token.bold, token.strike)
    })()
    return inner
  }).join('')
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Check if a message has interactive data (templates, buttons, lists, etc.).
 */
export function isInteractiveMessage(message) {
  return Boolean(message?.interactiveData)
}

/**
 * Whether a message is a location message (OpenStreetMap rendering).
 */
export function isLocationMessage(message) {
  return message?.type === 'locationMessage' || message?.type === 'liveLocationMessage' || Boolean(message?.location)
}

/**
 * Whether a message carries an extracted one-time password (authentication
 * template sent through the WhatsApp Business API).
 */
export function isOtpMessage(message) {
  return Boolean(message?.otp?.code)
}

/**
 * Whether the message content is hidden by WhatsApp — verification-code (OTP)
 * messages are masked for linked devices: only a placeholder arrives, the code
 * itself is shown on the primary phone only.
 */
export function isMaskedMessage(message) {
  return Boolean(message?.masked) || message?.type === 'placeholderMessage'
}

/**
 * Whether the message is an album placeholder. WhatsApp sends one albumMessage
 * announcing the media counts, followed by the individual media messages as
 * separate messages (they carry no album id, so no grouping is possible).
 */
export function isAlbumMessage(message) {
  return Boolean(message?.album) || message?.type === 'albumMessage'
}

/**
 * Label for the album bubble / preview, e.g. 'אלבום (2 תמונות, 1 וידאו)'.
 */
export function albumCountLabel(message) {
  const album = message?.album
  const images = Number(album?.imageCount || 0)
  const videos = Number(album?.videoCount || 0)
  const parts = []
  if (images === 1) parts.push('תמונה אחת')
  else if (images > 1) parts.push(`${images} תמונות`)
  if (videos === 1) parts.push('וידאו אחד')
  else if (videos > 1) parts.push(`${videos} סרטונים`)
  return parts.join(', ')
}

/**
 * Get the interactive type label for display.
 */
export function interactiveTypeLabel(message) {
  const data = message?.interactiveData
  if (!data) return ''
  if (data.type === 'template') return 'תבנית'
  if (data.type === 'buttons') return 'כפתורים'
  if (data.type === 'list') return 'רשימה'
  if (data.type === 'interactive') return 'הודעה אינטראקטיבית'
  return ''
}

/**
 * Message types the UI can render with dedicated UI. Anything not in this set
 * and lacking text/media/contact/interactive/call/viewOnce content is shown as
 * an "unsupported message" placeholder.
 */
const SUPPORTED_MESSAGE_TYPES = new Set([
  'conversation',
  'extendedTextMessage',
  'imageMessage',
  'videoMessage',
  'documentMessage',
  'audioMessage',
  'pttMessage',
  'stickerMessage',
  'contactMessage',
  'contactsArrayMessage',
  'buttonsResponseMessage',
  'listResponseMessage',
  'templateButtonReplyMessage',
  'interactiveResponseMessage',
  'callMessage',
  'callLogMesssage',
  'callLogMessage',
  'locationMessage',
  'liveLocationMessage',
  'unknown'
])

/**
 * Whether a message has any renderable content the UI knows how to display.
 */
function hasRenderableContent(message) {
  return Boolean(
    message?.text ||
    message?.media?.kind ||
    message?.contact ||
    message?.interactiveData ||
    message?.call ||
    message?.viewOnce ||
    message?.linkPreview ||
    message?.location ||
    message?.otp?.code ||
    message?.masked ||
    isAlbumMessage(message)
  )
}

/**
 * Whether a message is unsupported (no renderable content and an unknown type).
 * Deleted messages are not unsupported — they have their own placeholder.
 */
export function isUnsupportedMessage(message) {
  if (!message || message.deleted) return false
  if (hasRenderableContent(message)) return false
  return !SUPPORTED_MESSAGE_TYPES.has(String(message.type || ''))
}

/**
 * Short preview text for a message (returns HTML for text messages).
 */
export function messagePreview(message) {
  if (!message) return ''
  if (message.deleted) return 'הודעה נמחקה'
  if (message.viewOnce && !message.media?.kind) return mediaLabel(message)
  if (message.media?.kind) return mediaLabel(message)
  if (isContactMessage(message)) {
    return hasMultipleContacts(message) ? 'אנשי קשר' : 'איש קשר'
  }
  if (isMaskedMessage(message)) return 'קוד אימות (מוסתר)'
  if (isAlbumMessage(message)) {
    const counts = albumCountLabel(message)
    return counts ? `אלבום (${counts})` : 'אלבום'
  }
  if (isOtpMessage(message)) return `קוד אימות: ${message.otp.code}`
  if (isInteractiveMessage(message)) {
    const data = message.interactiveData
    return data.body || data.title || interactiveTypeLabel(message) || 'הודעה אינטראקטיבית'
  }
  if (isLocationMessage(message)) {
    const loc = message.location
    return loc?.name ? `מיקום: ${loc.name}` : 'מיקום'
  }
  if (isUnsupportedMessage(message)) return 'הודעה לא נתמכת'
  const text = message.text || message.type || ''
  return renderTokens(formatMessageText(text))
}

/**
 * Chat subtitle (address) for a chat.
 */
export function chatSubtitle(chat) {
  const address = chat.displayJid || chat.phoneNumber || chat.jid
  return chat.isMuted ? `${address} (x)` : address
}

/**
 * Chat title fallback.
 */
export function chatTitle(chat) {
  return chat?.name || chat?.jid || 'בחרו שיחה'
}

/**
 * Get initials for a chat avatar.
 */
export function initials(chat) {
  return (chat?.name || chat?.jid || '?').slice(0, 2)
}

/**
 * Preview text for a chat in the sidebar.
 */
export function chatPreview(chat) {
  return chat.lastMessage || ''
}

/**
 * Determine the tick status for a chat preview.
 * Returns 'read' (blue vv), 'delivered' (gray vv), or 'sent' (single gray tick).
 */
export function chatPreviewStatus(chat) {
  if (!chat.lastMessageFromMe) return ''
  return messageDeliveryState({
    fromMe: true,
    status: chat.lastMessageStatus,
    receipt: chat.lastMessageReceipt,
    userReceipt: chat.lastMessageUserReceipt
  }, Boolean(chat.isGroup), Number(chat.participantCount || 0))
}
