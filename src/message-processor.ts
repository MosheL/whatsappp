import type { WAMessage, WAMessageContent } from '@whiskeysockets/baileys/lib/Types/Message.js'
import type { MediaData, LinkPreviewData, ContactData, LocationData, QuotedMessage, CallData, MessagePatch, OtpData, MaskedMessageData, AlbumData } from './types.ts'
import { displayPhoneForJidLike } from './contact-cache.ts'

// -------- Timestamp normalization --------

export function normalizeTimestamp(value: any): number {
  const raw = typeof value === 'object' && value?.low ? value.low : Number(value || 0)
  return raw > 10_000_000_000 ? raw : raw * 1000
}

// -------- Message content unwrapping --------

export function getMessageContent(message: WAMessageContent | null | undefined): WAMessageContent | null | undefined {
  const content =
    message?.ephemeralMessage?.message ||
    message?.viewOnceMessage?.message ||
    message?.viewOnceMessageV2?.message ||
    message?.viewOnceMessageV2Extension?.message ||
    message?.documentWithCaptionMessage?.message ||
    // A child message tied to a parent: album items, the HD copy of a photo/video
    // (paired media), the video clip of a motion photo, and edits of those. The
    // real content sits one level down, so without peeling it the message has no
    // text/media and lands in the "unsupported" placeholder.
    message?.associatedChildMessage?.message ||
    // A decrypted edit arrives as `{ editedMessage: { message } }` (see the
    // messages.update handler): the replacement content is one level down, so
    // without peeling it an edit has no text and the message keeps the old one.
    message?.editedMessage?.message ||
    message
  return content === message ? content : getMessageContent(content)
}

/** The replacement content of a decrypted edit; anything else is returned as is. */
export function unwrapEditedMessage(message: WAMessageContent | null | undefined): WAMessageContent | null | undefined {
  const edited = message?.editedMessage?.message
  return edited ? unwrapEditedMessage(edited) : message
}

export function unwrapMessageForMedia(msg: WAMessage): WAMessage {
  const content = getMessageContent(msg.message)
  if (!content) return msg

  const type = messageType(content)
  const media = content[type]
  const normalizedContent = media && typeof media === 'object' && media.directPath && !('url' in media)
    ? { ...content, [type]: { ...media, url: '' } }
    : content

  return normalizedContent !== msg.message ? { ...msg, message: normalizedContent } : msg
}

// -------- View once --------

export function isViewOnceMessage(message: WAMessageContent | null | undefined): boolean {
  const content = getMessageContent(message)
  return Boolean(
    message?.viewOnceMessage ||
    message?.viewOnceMessageV2 ||
    message?.viewOnceMessageV2Extension ||
    content?.imageMessage?.viewOnce ||
    content?.videoMessage?.viewOnce ||
    content?.audioMessage?.viewOnce ||
    (message?.ephemeralMessage?.message && isViewOnceMessage(message.ephemeralMessage.message)) ||
    (message?.documentWithCaptionMessage?.message && isViewOnceMessage(message.documentWithCaptionMessage.message)) ||
    (message?.associatedChildMessage?.message && isViewOnceMessage(message.associatedChildMessage.message))
  )
}

export function isViewOnceBaileysMessage(msg: WAMessage): boolean {
  return Boolean((msg.key as any)?.isViewOnce || isViewOnceMessage(msg.message))
}

export function viewOnceKindFromType(type: string): string {
  if (type === 'imageMessage') return 'image'
  if (type === 'videoMessage') return 'video'
  if (type === 'audioMessage') return 'audio'
  if (type === 'documentMessage') return 'document'
  return ''
}

export function viewOnceLabel(kind = ''): string {
  if (kind === 'image') return 'חד-פעמי: תמונה'
  if (kind === 'video') return 'חד-פעמי: וידאו'
  if (kind === 'audio') return 'חד-פעמי: אודיו'
  if (kind === 'document') return 'חד-פעמי: קובץ'
  return 'הודעה חד-פעמית'
}

// -------- Message text --------

export function messageText(message: WAMessageContent | null | undefined): string {
  const content = getMessageContent(message)
  if (!content) return ''
  const type = messageType(message)
  // Contact messages have no actual text content — displayName is metadata, shown in contact block
  if (content.contactMessage || content.contactsArrayMessage) return ''

  // Template / buttons / list / interactive messages: extract body text
  if (content.templateMessage) {
    const tm = content.templateMessage
    const h4rt = tm.hydratedFourRowTemplate || tm.hydratedTemplate
    if (h4rt) return h4rt.hydratedContentText || h4rt.hydratedTitleText || ''
    if (tm.fourRowTemplate) {
      const frt = tm.fourRowTemplate
      return frt.content?.text || frt.footer?.text || ''
    }
    return ''
  }
  if (content.buttonsMessage) {
    return content.buttonsMessage.contentText || content.buttonsMessage.text || ''
  }
  if (content.listMessage) {
    return content.listMessage.description || content.listMessage.title || ''
  }
  if (content.interactiveMessage) {
    return content.interactiveMessage.body?.text || content.interactiveMessage.header?.title || ''
  }
  if (content.interactiveResponseMessage) {
    // Reply to an interactive (native-flow) message, e.g. a CTA button tap.
    // The user-visible text lives in body.text.
    return content.interactiveResponseMessage.body?.text || ''
  }

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.documentMessage?.fileName ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.listResponseMessage?.title ||
    content.templateButtonReplyMessage?.selectedDisplayText ||
    (isViewOnceMessage(message) ? viewOnceLabel(viewOnceKindFromType(type)) : '') ||
    (content.secretEncryptedMessage ? 'הודעה מוצפנת' : '') ||
    ''
  )
}

// -------- Message type --------

export function messageType(message: WAMessageContent | null | undefined): string {
  const content = getMessageContent(message)
  if (!content) return 'unknown'
  const preferredTypes = [
    'conversation',
    'extendedTextMessage',
    'imageMessage',
    'videoMessage',
    'documentMessage',
    'audioMessage',
    'stickerMessage',
    'buttonsResponseMessage',
    'listResponseMessage',
    'templateButtonReplyMessage',
    'contactMessage',
    'contactsArrayMessage',
    'interactiveResponseMessage'
  ]
  const preferred = preferredTypes.find(type => content[type])
  if (preferred) return preferred
  // Metadata/transport wrappers (messageContextInfo, senderKeyDistributionMessage,
  // …) often precede the real content on the wire. Picking them as the type made
  // e.g. interactive/OTP messages look like transport traffic and get dropped —
  // so skip them when choosing the fallback type.
  const real = Object.keys(content).find(key => !isTransportMessage(key))
  return real || Object.keys(content)[0] || 'unknown'
}

// -------- Media --------

export function jpegThumbnailDataUrl(thumbnail: any): string {
  if (!thumbnail) return ''
  if (typeof thumbnail === 'string') {
    if (thumbnail.startsWith('data:image/')) return thumbnail
    return `data:image/jpeg;base64,${thumbnail}`
  }
  if (Buffer.isBuffer(thumbnail) || thumbnail instanceof Uint8Array || Array.isArray(thumbnail)) {
    return `data:image/jpeg;base64,${Buffer.from(thumbnail).toString('base64')}`
  }
  return ''
}

export function messageMedia(message: WAMessageContent | null | undefined, type: string): MediaData | undefined {
  const content = getMessageContent(message)
  const media = content?.[type]
  if (!media) return undefined
  if (type === 'imageMessage' || type === 'videoMessage' || type === 'documentMessage' || type === 'stickerMessage' || type === 'audioMessage') {
    const thumbnail = jpegThumbnailDataUrl(media.jpegThumbnail)
    return {
      kind: type === 'imageMessage' ? 'image' : type === 'videoMessage' ? 'video' : type === 'stickerMessage' ? 'sticker' : type === 'audioMessage' ? 'audio' : 'document',
      mimetype: media.mimetype || (type === 'imageMessage' ? 'image/jpeg' : type === 'videoMessage' ? 'video/mp4' : type === 'stickerMessage' ? 'image/webp' : type === 'audioMessage' ? 'audio/ogg' : 'application/octet-stream'),
      caption: media.caption || '',
      fileName: media.fileName || media.title || '',
      thumbnail,
      width: Number(media.width || 0) || undefined,
      height: Number(media.height || 0) || undefined,
      url: ''
    }
  }
  return undefined
}

/** Extract display name from a vCard string (FN field) */
export function displayNameFromVcard(vcard?: string | null): string {
  if (!vcard) return ''
  const lines = vcard.split(/[\r\n]+/)
  // Try to find FN line (display name in vCard)
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^FN/i.test(trimmed)) {
      const value = trimmed.split(':')[1]?.trim() || ''
      if (value) return value
    }
  }
  // Fallback: try N field (structured name)
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^N/i.test(trimmed)) {
      const parts = trimmed.split(':')[1]?.split(';').filter(Boolean) || []
      // N format: Family;Given;Additional;Prefix;Suffix
      const given = parts[1] || ''
      const family = parts[0] || ''
      if (given && family) return `${family} ${given}`.trim()
      if (given) return given
      if (family) return family
    }
  }
  return ''
}

/** Extract phone number from a vCard string */
export function phoneFromVcard(vcard?: string | null): string {
  if (!vcard) return ''
  const lines = vcard.split(/[\r\n]+/)
  // Try to find any line containing TEL (case-insensitive)
  const telLine = lines.find(line => /^.*TEL/i.test(line.trim()))
  if (!telLine) return ''
  // Prefer waid parameter (WhatsApp ID) which gives the clean number
  const waidMatch = telLine.match(/waid=(\d+)/)
  if (waidMatch) return waidMatch[1]
  // Otherwise extract all digits from the number part after the colon
  const numPart = telLine.split(':')[1] || ''
  const digits = numPart.replace(/[^\d]/g, '')
  return digits || ''
}

export function messageContact(message: WAMessageContent | null | undefined, type: string): ContactData | undefined {
  const content = getMessageContent(message)

  // Handle single contact (contactMessage) — also check contactsArrayMessage with 1 item
  if (type === 'contactMessage' || (type === 'contactsArrayMessage' && content?.contactsArrayMessage?.contacts?.length === 1)) {
    let displayName = ''
    let vcard: string | undefined
    // Try contactMessage first, then fall back to contactsArrayMessage with single item
    const directContact = content?.contactMessage
    if (directContact) {
      displayName = directContact.displayName || ''
      vcard = directContact.vcard || undefined
    }
    // If no direct contact data, try extracting from contactsArrayMessage (WhatsApp may echo as this)
    if (!displayName && !vcard) {
      const arrContacts = content?.contactsArrayMessage?.contacts
      if (arrContacts?.length === 1) {
        const single = arrContacts[0]
        displayName = single.displayName || ''
        vcard = single.vcard || undefined
      }
    }
    // Extract from vCard FN field as last resort
    if (!displayName) {
      displayName = displayNameFromVcard(vcard)
    }
    // Return undefined only if we have absolutely nothing to show
    if (!displayName && !vcard) return undefined
    return {
      displayName,
      vcard,
      phone: phoneFromVcard(vcard) || undefined
    }
  }
  if (type === 'contactsArrayMessage') {
    const contacts = content?.contactsArrayMessage
    const contactList = contacts?.contacts || []
    if (!contactList.length && !contacts?.displayName) return undefined
    const items = contactList.map(c => ({
      displayName: c.displayName || '',
      vcard: c.vcard || undefined,
      phone: phoneFromVcard(c.vcard) || undefined
    }))
    return {
      displayName: contacts?.displayName || items.map(c => c.displayName).filter(Boolean).join(', '),
      contacts: items.length ? items : undefined
    }
  }
  return undefined
}

export function messageLinkPreview(message: WAMessageContent | null | undefined): LinkPreviewData | undefined {
  const preview = getMessageContent(message)?.extendedTextMessage
  const matchedText = String(preview?.matchedText || '')
  const title = String(preview?.title || '')
  if (!matchedText || !title) return undefined
  return {
    url: matchedText,
    matchedText,
    title,
    description: String(preview?.description || '') || undefined,
    thumbnail: jpegThumbnailDataUrl(preview?.jpegThumbnail) || undefined,
    thumbnailWidth: Number(preview?.thumbnailWidth || 0) || undefined,
    thumbnailHeight: Number(preview?.thumbnailHeight || 0) || undefined
  }
}

// -------- Location --------

export function messageLocation(message: WAMessageContent | null | undefined): LocationData | undefined {
  const content = getMessageContent(message)
  const loc = content?.locationMessage
  if (!loc) return undefined
  const lat = Number(loc.degreesLatitude || 0)
  const lng = Number(loc.degreesLongitude || 0)
  if (!lat && !lng) return undefined
  return {
    latitude: lat,
    longitude: lng,
    name: loc.name || undefined,
    address: loc.address || undefined,
    url: loc.url || undefined,
    isLive: loc.isLive || undefined,
    comment: loc.comment || undefined
  }
}

// -------- Interactive message extraction (templates, buttons, lists, interactive) --------

import type { InteractiveData, InteractiveButton, InteractiveSection, InteractiveRow } from './types.ts'

/**
 * Extract interactive data from a template message.
 */
export function messageTemplateData(content: any): InteractiveData | undefined {
  if (!content?.templateMessage) return undefined
  const tm = content.templateMessage

  // Helper: extract button text from a HighlyStructuredMessage (which has .text or .hydratedHsm)
  function hsmText(hsm: any): string {
    if (!hsm) return ''
    return hsm.text || (hsm.hydratedHsm?.hydratedContentText) || ''
  }

  // Helper: extract button info from hydrated or non-hydrated button objects
  function extractButton(b: any): InteractiveButton | null {
    // Hydrated buttons (hydratedFourRowTemplate)
    const hqr = b.quickReplyButton
    if (hqr) return { text: hqr.displayText || '', id: hqr.id || '', type: 'quick_reply' }
    const hur = b.urlButton
    if (hur) return { text: hur.displayText || '', url: hur.url || '', type: 'url' }
    const hca = b.callButton
    if (hca) return { text: hca.displayText || '', phone: hca.phoneNumber || '', type: 'call' }

    // Non-hydrated buttons (fourRowTemplate) — displayText is a HighlyStructuredMessage
    const qr = b.quickReplyButton
    if (qr) return { text: hsmText(qr.displayText), id: qr.id || '', type: 'quick_reply' }
    const ur = b.urlButton
    if (ur) return { text: hsmText(ur.displayText), url: hsmText(ur.url), type: 'url' }
    const ca = b.callButton
    if (ca) return { text: hsmText(ca.displayText), phone: hsmText(ca.phoneNumber), type: 'call' }

    return null
  }

  // Hydrated four-row template
  const h4rt = tm.hydratedFourRowTemplate || tm.hydratedTemplate
  if (h4rt) {
    const buttons: InteractiveButton[] = (h4rt.hydratedButtons || []).map(extractButton).filter((b): b is InteractiveButton => b !== null && !!b.text)
    return {
      type: 'template',
      title: h4rt.hydratedTitleText || '',
      body: h4rt.hydratedContentText || '',
      footer: h4rt.hydratedFooterText || '',
      buttons: buttons.length ? buttons : undefined
    }
  }

  // Four-row template (non-hydrated)
  const frt = tm.fourRowTemplate
  if (frt) {
    const buttons: InteractiveButton[] = (frt.buttons || []).map(extractButton).filter((b): b is InteractiveButton => b !== null && !!b.text)
    return {
      type: 'template',
      title: '',
      body: hsmText(frt.content) || '',
      footer: hsmText(frt.footer) || '',
      buttons: buttons.length ? buttons : undefined
    }
  }

  return undefined
}

/**
 * Extract interactive data from a buttons message.
 */
export function messageButtonsData(content: any): InteractiveData | undefined {
  if (!content?.buttonsMessage) return undefined
  const bm = content.buttonsMessage
  const buttons: InteractiveButton[] = (bm.buttons || []).map((b: any) => {
    // RESPONSE buttons carry their label in buttonText.displayText + buttonId.
    // (Baileys' ButtonText proto field is `displayText`, not `text`.)
    const text = b.buttonText?.displayText || ''
    const id = b.buttonId || ''
    // NATIVE_FLOW buttons carry their action in nativeFlowInfo (name + paramsJson).
    if (b.nativeFlowInfo?.name) {
      const native = nativeFlowButtonData({
        name: b.nativeFlowInfo.name,
        buttonParamsJson: b.nativeFlowInfo.paramsJson
      })
      if (native) return { ...native, text: text || native.text, id: id || native.id }
    }
    return { text, type: 'quick_reply', url: '', id }
  }).filter((b: InteractiveButton) => b.text)
  return {
    type: 'buttons',
    title: bm.text || '',
    body: bm.contentText || '',
    footer: bm.footerText || '',
    buttons: buttons.length ? buttons : undefined
  }
}

/**
 * Extract interactive data from a list message.
 */
export function messageListData(content: any): InteractiveData | undefined {
  if (!content?.listMessage) return undefined
  const lm = content.listMessage
  const sections: InteractiveSection[] = (lm.sections || []).map((s: any) => ({
    title: s.title || '',
    rows: (s.rows || []).map((r: any) => ({
      title: r.title || '',
      description: r.description || '',
      rowId: r.rowId || ''
    })).filter((r: InteractiveRow) => r.title)
  })).filter((s: InteractiveSection) => s.rows.length)
  return {
    type: 'list',
    title: lm.title || '',
    body: lm.description || '',
    footer: lm.footerText || '',
    buttonText: lm.buttonText || '',
    sections: sections.length ? sections : undefined
  }
}

/**
 * Parse a native-flow button (`name` + `buttonParamsJson`) into a renderable
 * InteractiveButton. WhatsApp Cloud API `cta_url` messages arrive this way:
 *   name = 'cta_url', buttonParamsJson = '{"display_text":"...","url":"..."}'
 * Other known types: 'call_action' (display_text + phone_number),
 * 'copy_code' (display_text + code), 'quick_reply' (display_text + id).
 */
function nativeFlowButtonData(b: any): InteractiveButton | null {
  if (!b) return null
  const name = String(b.name || '')
  let params: any = {}
  if (b.buttonParamsJson) {
    try {
      params = JSON.parse(b.buttonParamsJson)
    } catch {
      params = {}
    }
  }
  const displayText = String(params.display_text || params.title || '')
  const text = displayText || name
  if (!text) return null
  const button: InteractiveButton = { text, name }
  if (name === 'cta_url') {
    const url = String(params.url || '')
    button.type = 'url'
    if (url) button.url = url
  } else if (name === 'call_action') {
    const phone = String(params.phoneNumber || params.phone_number || params.phone || '')
    button.type = 'call'
    if (phone) button.phone = phone
  } else if (name === 'copy_code') {
    // Authentication templates carry the code under `copy_code`; generic
    // copy-code buttons use `code` / `copied_code`.
    const code = String(params.copy_code || params.code || params.copied_code || '')
    button.type = 'copy_code'
    if (code) button.code = code
    if (params.id) button.id = String(params.id)
  } else if (name === 'otp_select') {
    // Authentication-template autofill button (one-tap / SMS). Nothing the UI
    // can invoke — rendered as a passive button with its display text.
    button.type = 'otp'
    if (!displayText && params.text) button.text = String(params.text)
    if (params.id) button.id = String(params.id)
  } else if (name === 'quick_reply') {
    button.type = 'quick_reply'
    if (params.id) button.id = String(params.id)
  } else if (params.url) {
    // Unknown type but it carries a URL — render as a link.
    button.type = 'url'
    button.url = String(params.url)
  } else {
    button.type = name || 'quick_reply'
  }
  return button
}

// -------- OTP (authentication template) extraction --------

/**
 * Parse a single native-flow button's params JSON safely.
 */
function buttonParams(button: any): any {
  if (!button?.buttonParamsJson) return {}
  try {
    return JSON.parse(button.buttonParamsJson)
  } catch {
    return {}
  }
}

/**
 * Extract one-time-password data from an authentication-template message sent
 * through the WhatsApp Business API ("123-456 is your verification code").
 *
 * These arrive as an `interactiveMessage` whose native-flow buttons are
 * `otp_select` (one-tap autofill) and/or `copy_code` (copy the code). The code
 * itself usually sits in the copy-code button params and is echoed in the body
 * wrapped in bold markers (`*123-456*`).
 */
export function messageOtpData(message: WAMessageContent | null | undefined): OtpData | undefined {
  const content = getMessageContent(message)
  const im = (content as any)?.interactiveMessage
  if (!im) return undefined

  let code = ''
  let otpType = ''
  let hasOtpButton = false
  const buttons = im.nativeFlowMessage?.buttons || []
  for (const b of buttons) {
    const name = String(b?.name || '')
    if (name !== 'otp_select' && name !== 'copy_code') continue
    hasOtpButton = hasOtpButton || name === 'otp_select'
    const params = buttonParams(b)
    if (name === 'otp_select') {
      otpType = String(params.otp_type || '') || otpType
    }
    code = String(params.copy_code || params.code || params.otp_code || params.copied_code || '').trim() || code
  }

  const bodyText = String(im.body?.text || im.header?.title || im.footer?.text || '')
  if (!code && bodyText) {
    // The code is typically wrapped in bold markers: "*123-456* הוא קוד האימות".
    const bold = bodyText.match(/\*\s*(\d{3}(?:[ \-]\d{3,4})?|\d{4,8})\s*\*/)
    if (bold) code = bold[1].trim()
  }
  if (!code && (otpType || hasOtpButton)) {
    // Autofill-only template: the code may be echoed anywhere in the template
    // (body, footer or a button's display text). Look for a standalone
    // 3-4+3 or 6-8 digit number — excludes years/counts (4-5 digits).
    const sources = [
      bodyText,
      ...buttons.map(b => {
        const params = buttonParams(b)
        return String(params.display_text || params.title || params.text || '')
      })
    ]
    for (const source of sources) {
      const bare = source.match(/(?<![\d\-])(\d{3}[ \-]\d{3}|\d{6,8})(?![\d\-])/)
      if (bare) {
        code = bare[1].trim()
        break
      }
    }
  }

  if (!code) return undefined
  return { code, otpType: otpType || undefined }
}

// -------- Masked (hidden) message detection --------

/**
 * WhatsApp hides verification-code (OTP) messages from linked devices: the
 * primary phone receives the real message, companions only get a
 * `placeholderMessage` with type MASK_LINKED_DEVICES and no content.
 */
export function messageMasked(message: WAMessageContent | null | undefined): MaskedMessageData | undefined {
  const content = getMessageContent(message)
  const placeholder = (content as any)?.placeholderMessage
  if (!placeholder || placeholder.type !== 'MASK_LINKED_DEVICES') return undefined
  return {}
}

// -------- Album (multi-photo/video post) --------

/**
 * Album placeholder: WhatsApp sends one `albumMessage` announcing the media
 * counts, followed by the individual image/video messages as separate
 * messages (they carry no album id — `pairedMediaType` is always
 * `NOT_PAIRED_MEDIA` — so no grouping is possible).
 */
export function messageAlbum(message: WAMessageContent | null | undefined): AlbumData | undefined {
  const content = getMessageContent(message)
  const album = (content as any)?.albumMessage
  if (!album) return undefined
  return {
    imageCount: Number(album.expectedImageCount || 0),
    videoCount: Number(album.expectedVideoCount || 0)
  }
}

// -------- HD (paired) media copies --------

const HD_DUAL_UPLOAD_ASSOCIATIONS = new Set(['HD_IMAGE_DUAL_UPLOAD', 'HD_VIDEO_DUAL_UPLOAD', 'HEVC_VIDEO_DUAL_UPLOAD', '5', '10', '19'])

/**
 * The parent a HD photo/video copy belongs to. WhatsApp sends media in HD as two
 * messages: the standard copy, then the HD copy wrapped in
 * `associatedChildMessage` and linked to the first by
 * `messageContextInfo.messageAssociation` (HD_*_DUAL_UPLOAD + parentMessageKey).
 * WhatsApp shows a single bubble, so the copy is an upgrade of the parent rather
 * than a message of its own. Album items and motion-photo clips use the same
 * wrapper without a HD association, so they stay separate messages.
 */
export function hdChildParent(message: WAMessageContent | null | undefined): { jid?: string; id: string } | undefined {
  const association = (message as any)?.messageContextInfo?.messageAssociation || (getMessageContent(message) as any)?.messageContextInfo?.messageAssociation
  if (!association || !HD_DUAL_UPLOAD_ASSOCIATIONS.has(String(association.associationType))) return undefined
  const parentId = association.parentMessageKey?.id
  if (!parentId) return undefined
  return { jid: association.parentMessageKey?.remoteJid || undefined, id: parentId }
}

/** Chat-list / album-bubble label for an album, e.g. 'אלבום (2 תמונות, 1 וידאו)'. */
export function albumPreviewLabel(album: { imageCount?: number; videoCount?: number } | undefined | null): string {
  const images = Number(album?.imageCount || 0)
  const videos = Number(album?.videoCount || 0)
  const parts: string[] = []
  if (images === 1) parts.push('תמונה אחת')
  else if (images > 1) parts.push(`${images} תמונות`)
  if (videos === 1) parts.push('וידאו אחד')
  else if (videos > 1) parts.push(`${videos} סרטונים`)
  return parts.length ? `אלבום (${parts.join(', ')})` : 'אלבום'
}

/**
 * Extract interactive data from an interactive message (native flow / shop / collection / carousel).
 */
export function messageInteractiveMsgData(content: any): InteractiveData | undefined {
  if (!content?.interactiveMessage) return undefined
  const im = content.interactiveMessage
  const header = im.header?.title || ''
  const body = im.body?.text || ''
  const footer = im.footer?.text || ''

  // Native flow message (modern buttons). Each button has a `name` (the action
  // type, e.g. 'cta_url', 'call_action', 'copy_code', 'quick_reply') and a
  // `buttonParamsJson` string holding the real display text + action payload.
  if (im.nativeFlowMessage) {
    const buttons: InteractiveButton[] = (im.nativeFlowMessage.buttons || [])
      .map((b: any) => nativeFlowButtonData(b))
      .filter((b: InteractiveButton) => b.text)
    return {
      type: 'interactive',
      title: header,
      body,
      footer,
      buttons: buttons.length ? buttons : undefined
    }
  }

  // Shop / collection / carousel — just show the body/header as text
  if (im.shopStorefrontMessage || im.collectionMessage || im.carouselMessage) {
    return {
      type: 'interactive',
      title: header,
      body,
      footer
    }
  }

  // Fallback: show body/header as plain text
  if (body || header) {
    return {
      type: 'interactive',
      title: header,
      body,
      footer
    }
  }

  return undefined
}

/**
 * Extract interactive data from any content. Checks template > buttons > list > interactive.
 */
export function messageInteractiveData(content: any): InteractiveData | undefined {
  return messageTemplateData(content) || messageButtonsData(content) || messageListData(content) || messageInteractiveMsgData(content)
}

// -------- Message context (quotes) --------

export function messageContext(message: WAMessageContent | null | undefined): Record<string, any> | null | undefined {
  const content = getMessageContent(message)
  const type = messageType(message)
  return content?.[type]?.contextInfo || content?.extendedTextMessage?.contextInfo || content?.contextInfo
}

export function isForwardedMessage(message: WAMessageContent | null | undefined): boolean {
  return Number(messageContext(message)?.forwardingScore || 0) > 0
}

export function quotedFromIncomingMessage(msg: WAMessage): QuotedMessage | undefined {
  const context = messageContext(msg.message)
  if (!context?.quotedMessage || !context?.stanzaId) return undefined
  const quotedText = messageText(context.quotedMessage)
  const quotedType = messageType(context.quotedMessage)
  const quotedMedia = messageMedia(context.quotedMessage, quotedType)
  return {
    id: context.stanzaId,
    sender: context.participant ? displayPhoneForJidLike(context.participant) || context.participant : '',
    text: quotedText,
    mediaKind: quotedMedia?.kind || viewOnceKindFromType(quotedType) || (quotedType === 'stickerMessage' ? 'sticker' : quotedType === 'albumMessage' ? 'album' : undefined)
  }
}

// -------- Call --------

export function callOutcomeLabel(value: number | string | undefined | null): string {
  const text = String(value ?? '').toLowerCase()
  if (value === 0 || text.includes('connected')) return 'הסתיימה'
  if (value === 1 || text.includes('missed')) return 'לא נענתה'
  if (value === 2 || text.includes('failed')) return 'נכשלה'
  if (value === 3 || text.includes('reject')) return 'נדחתה'
  if (value === 4 || text.includes('accepted_elsewhere')) return 'נענתה במכשיר אחר'
  if (value === 5 || text.includes('ongoing')) return 'פעילה'
  if (value === 6 || text.includes('dnd')) return 'הושתקה'
  if (value === 7 || text.includes('unknown')) return 'הושתקה ממספר לא מוכר'
  return ''
}

// Preview fallback for interactive/template messages, matching the client's
// interactiveTypeLabel: prefer body/title text, then a type-specific label.
export function interactivePreviewLabel(data: { type?: string; body?: string; title?: string } | undefined | null): string {
  if (!data) return ''
  if (data.body || data.title) return data.body || data.title || ''
  if (data.type === 'template') return 'תבנית'
  if (data.type === 'buttons') return 'כפתורים'
  if (data.type === 'list') return 'רשימה'
  return 'הודעה אינטראקטיבית'
}

export function callTypeLabel(isVideo?: boolean): string {
  return isVideo ? 'שיחת וידאו' : 'שיחה קולית'
}

export function formatCallDuration(seconds: number | undefined | null): string {
  const total = typeof seconds === 'object' && seconds?.low ? seconds.low : Number(seconds || 0)
  if (!total) return ''
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return minutes ? `${minutes}:${String(rest).padStart(2, '0')}` : `${rest} שניות`
}

export function callInfoFromMessage(msg: WAMessage): { id: string; text: string; call: CallData } | undefined {
  const content = getMessageContent(msg.message)
  const log = content?.callLogMesssage || content?.callLogMessage
  if (log) {
    const outcome = callOutcomeLabel(log.callOutcome)
    const duration = formatCallDuration(log.durationSecs)
    const details = [outcome, duration].filter(Boolean).join(', ')
    return {
      id: msg.key.id || `call:${normalizeTimestamp(msg.messageTimestamp)}`,
      text: details ? `${callTypeLabel(log.isVideo)} - ${details}` : callTypeLabel(log.isVideo),
      call: {
        id: msg.key.id || '',
        status: outcome || 'log',
        isVideo: Boolean(log.isVideo),
        durationSecs: typeof log.durationSecs === 'object' && log.durationSecs?.low ? log.durationSecs.low : Number(log.durationSecs || 0),
        outcome: log.callOutcome
      }
    }
  }

  const stubType = (msg as any).messageStubType
  const isMissedCall = [40, 41, 45, 46, 'CALL_MISSED_VOICE', 'CALL_MISSED_VIDEO', 'CALL_MISSED_GROUP_VOICE', 'CALL_MISSED_GROUP_VIDEO'].includes(stubType)
  if (!isMissedCall) return
  const isVideo = stubType === 41 || stubType === 46 || stubType === 'CALL_MISSED_VIDEO' || stubType === 'CALL_MISSED_GROUP_VIDEO'
  return {
    id: msg.key.id || `call:${normalizeTimestamp(msg.messageTimestamp)}`,
    text: `${callTypeLabel(isVideo)} - לא נענתה`,
    call: {
      id: msg.key.id || '',
      status: 'missed',
      isVideo,
      outcome: 'missed'
    }
  }
}

// -------- Patch from content --------

export function messagePatchFromContent(message: WAMessageContent | null | undefined): MessagePatch {
  const type = messageType(message)
  const text = messageText(message)
  const media = messageMedia(message, type)
  const linkPreview = messageLinkPreview(message)
  const contact = messageContact(message, type)
  const interactiveData = messageInteractiveData(message)
  const otp = messageOtpData(message)
  const album = messageAlbum(message)
  const patch: Record<string, any> = { edited: true, forwarded: isForwardedMessage(message) }
  if (type !== 'unknown') patch.type = type
  if (text || media || contact) patch.text = text
  if (media) patch.media = media
  if (linkPreview) patch.linkPreview = linkPreview
  if (contact) patch.contact = contact
  if (interactiveData) patch.interactiveData = interactiveData
  if (otp) patch.otp = otp
  if (album) patch.album = album
  return patch
}

// -------- Transport message detection --------

export function isTransportMessage(type: string) {
  return [
    'senderKeyDistributionMessage',
    'protocolMessage',
    'deviceSentMessage',
    'messageContextInfo',
    'keepInChatMessage',
    'reactionMessage',
    'pollUpdateMessage'
  ].includes(type)
}

// -------- Supported message detection --------

/**
 * Message types the web UI knows how to render with dedicated UI (text, media,
 * contact, call, view-once, link preview, or interactive data). Anything else
 * falls back to the "unsupported message" placeholder.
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
  'unknown' // text-only / stub messages handled by the text path
])

/**
 * Whether a message type is something the UI can render. Note that interactive
 * messages (template/buttons/list/interactive) carry their own `interactiveData`
 * and are detected separately via `messageInteractiveData`.
 */
export function isSupportedMessageType(type: string): boolean {
  return SUPPORTED_MESSAGE_TYPES.has(type)
}
