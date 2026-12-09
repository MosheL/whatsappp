import assert from 'node:assert/strict'
import { test } from 'node:test'
import { albumPreviewLabel, isForwardedMessage, isSupportedMessageType, isTransportMessage, hdChildParent, isViewOnceMessage, messageAlbum, messageContext, messageLinkPreview, messageMasked, messageOtpData, messagePatchFromContent, messageText, messageType, messageInteractiveData, messageLocation, messageMedia, quotedFromIncomingMessage, unwrapMessageForMedia } from '../src/message-processor.ts'

// -------- OTP (authentication template) messages --------

test('extracts OTP code from auth-template copy_code and otp_select buttons', () => {
  const content: any = {
    interactiveMessage: {
      body: { text: '*123-456* הוא קוד האימות שלך.' },
      nativeFlowMessage: {
        buttons: [
          { name: 'otp_select', buttonParamsJson: JSON.stringify({ otp_type: 'SMS', visual_type: 'notification', text: 'קבלת קוד אוטומטית' }) },
          { name: 'copy_code', buttonParamsJson: JSON.stringify({ copy_code: '123-456', id: 'otp1' }) }
        ]
      }
    }
  }

  const otp = messageOtpData(content)
  assert.equal(otp?.code, '123-456')
  assert.equal(otp?.otpType, 'SMS')

  // Interactive rendering: copy button works and the autofill button is passive
  const data = messageInteractiveData(content)
  const [otpBtn, copyBtn] = data?.buttons || []
  assert.equal(otpBtn?.type, 'otp')
  assert.equal(otpBtn?.text, 'קבלת קוד אוטומטית')
  assert.equal(copyBtn?.type, 'copy_code')
  assert.equal(copyBtn?.code, '123-456')

  const patch = messagePatchFromContent(content)
  assert.equal(patch.otp?.code, '123-456')
})

test('extracts OTP code from bold-wrapped body text when buttons carry no code', () => {
  const content: any = {
    interactiveMessage: {
      body: { text: '*654321* הוא קוד האימות שלך.' },
      nativeFlowMessage: {
        buttons: [
          { name: 'otp_select', buttonParamsJson: JSON.stringify({ otp_type: 'ONE_TAP' }) }
        ]
      }
    }
  }
  assert.equal(messageOtpData(content)?.code, '654321')
})

test('falls back to a bare number in the body of an autofill-only OTP template', () => {
  const content: any = {
    interactiveMessage: {
      body: { text: 'הקוד שלך הוא 987654 והוא תקף ל-10 דקות' },
      nativeFlowMessage: {
        buttons: [
          { name: 'otp_select', buttonParamsJson: JSON.stringify({ otp_type: 'SMS' }) }
        ]
      }
    }
  }
  assert.equal(messageOtpData(content)?.code, '987654')
})

test('regular messages are never detected as OTP', () => {
  // No interactive wrapper
  assert.equal(messageOtpData({ conversation: 'הקוד שלך הוא 987654' } as any), undefined)
  // Interactive message without OTP buttons and without a bold-wrapped number
  assert.equal(messageOtpData({
    interactiveMessage: { body: { text: 'הזמנה 987654 אושרה' } }
  } as any), undefined)
})

test('textless auth-template OTP messages are kept and typed as interactive (not transport)', () => {
  // Real wire shape: messageContextInfo precedes the interactive payload and
  // the template carries no body text — only the code in the buttons.
  const content: any = {
    messageContextInfo: { deviceListMetadata: { recipientKeyHash: 'abc==' } },
    interactiveMessage: {
      nativeFlowMessage: {
        buttons: [
          { name: 'otp_select', buttonParamsJson: JSON.stringify({ otp_type: 'SMS', visual_type: 'notification' }) },
          { name: 'copy_code', buttonParamsJson: JSON.stringify({ copy_code: '123456', id: 'x' }) }
        ]
      }
    }
  }

  // The type must not fall back to messageContextInfo (a transport type) —
  // that made recordBaileysMessage drop the whole message.
  assert.equal(messageType(content), 'interactiveMessage')
  assert.equal(isTransportMessage(messageType(content)), false)

  const data = messageInteractiveData(content)
  assert.equal(data?.type, 'interactive')
  assert.equal(data?.buttons?.length, 2)

  const otp = messageOtpData(content)
  assert.equal(otp?.code, '123456')
  assert.equal(otp?.otpType, 'SMS')

  const patch = messagePatchFromContent(content)
  assert.equal(patch.otp?.code, '123456')
})

test('extracts album placeholder counts and labels them', () => {
  const content: any = {
    messageContextInfo: {},
    albumMessage: { expectedImageCount: 2, expectedVideoCount: 1 }
  }
  const album = messageAlbum(content)
  assert.equal(album?.imageCount, 2)
  assert.equal(album?.videoCount, 1)
  assert.equal(messageType(content), 'albumMessage')
  assert.equal(albumPreviewLabel(album), 'אלבום (2 תמונות, וידאו אחד)')
  assert.equal(albumPreviewLabel({ imageCount: 1, videoCount: 0 }), 'אלבום (תמונה אחת)')
  assert.equal(albumPreviewLabel(undefined), 'אלבום')
  // no counts on the wire -> still an album, just without counts
  assert.deepEqual(messageAlbum({ albumMessage: {} } as any), { imageCount: 0, videoCount: 0 })
  // regular messages are not albums
  assert.equal(messageAlbum({ conversation: 'hi' } as any), undefined)
  // the patch carries the album data
  assert.equal(messagePatchFromContent(content).album?.imageCount, 2)
})

test('quoted album messages show the album badge', () => {
  const quoted = quotedFromIncomingMessage({
    key: { id: 'outer' },
    message: {
      extendedTextMessage: {
        text: 'רואה את האלבום?',
        contextInfo: {
          stanzaId: 'quoted',
          participant: '972501234567@s.whatsapp.net',
          quotedMessage: { albumMessage: {} }
        }
      }
    }
  } as any)

  assert.equal(quoted?.text, '')
  assert.equal(quoted?.mediaKind, 'album')
})

test('messageType skips transport wrappers for regular content too', () => {
  assert.equal(messageType({ messageContextInfo: {}, imageMessage: { mimetype: 'image/jpeg' } } as any), 'imageMessage')
  assert.equal(messageType({ messageContextInfo: {} } as any), 'messageContextInfo')
})

test('detects OTP messages masked for linked devices (placeholderMessage)', () => {
  // Real wire shape of a masked verification code (Time carrier OTP)
  const maskedContent: any = {
    messageContextInfo: { deviceListMetadataVersion: 2 },
    placeholderMessage: { type: 'MASK_LINKED_DEVICES' }
  }
  assert.deepEqual(messageMasked(maskedContent), {})
  // No code to extract — the content never reaches linked devices
  assert.equal(messageOtpData(maskedContent), undefined)
  assert.equal(messageText(maskedContent), '')
  // Other placeholder types are not masked OTPs
  assert.equal(messageMasked({ placeholderMessage: { type: 'SOMETHING_ELSE' } } as any), undefined)
  assert.equal(messageMasked({ conversation: 'hi' } as any), undefined)
})


test('detects and preserves forwarded message metadata', () => {
  const content: any = {
    extendedTextMessage: {
      text: 'forwarded text',
      contextInfo: { forwardingScore: 1 }
    }
  }

  assert.equal(isForwardedMessage(content), true)
  assert.equal(messagePatchFromContent(content).forwarded, true)
})

test('preserves quoted media as media instead of exposing its protocol type', () => {
  const quoted = quotedFromIncomingMessage({
    key: { id: 'outer' },
    message: {
      extendedTextMessage: {
        text: 'reply',
        contextInfo: {
          stanzaId: 'quoted',
          participant: '972501234567@s.whatsapp.net',
          quotedMessage: { imageMessage: { mimetype: 'image/jpeg' } }
        }
      }
    }
  } as any)

  assert.equal(quoted?.text, '')
  assert.equal(quoted?.mediaKind, 'image')
})

test('extracts link preview metadata from extended text messages', () => {
  const preview = messageLinkPreview({
    extendedTextMessage: {
      text: 'https://example.com',
      matchedText: 'https://example.com',
      title: 'Example',
      description: 'Example description',
      jpegThumbnail: Buffer.from('image')
    }
  })

  assert.equal(preview?.url, 'https://example.com')
  assert.equal(preview?.title, 'Example')
  assert.match(preview?.thumbnail || '', /^data:image\/jpeg;base64,/)
})

test('normalizes directPath-only media for the Baileys media downloader', () => {
  const original: any = {
    key: { id: 'image-1' },
    message: {
      ephemeralMessage: {
        message: {
          imageMessage: {
            directPath: '/v/t62.7118-24/image.enc',
            mediaKey: Buffer.from('key')
          }
        }
      }
    }
  }

  const normalized: any = unwrapMessageForMedia(original)

  assert.equal(normalized.message.imageMessage.directPath, '/v/t62.7118-24/image.enc')
  assert.equal(normalized.message.imageMessage.url, '')
  assert.equal('url' in original.message.ephemeralMessage.message.imageMessage, false)
})

test('parses WhatsApp Cloud API cta_url interactive message into a clickable url button', () => {
  // Mirrors how Softel/Cloud API `cta_url` messages arrive via Baileys:
  // an interactiveMessage.nativeFlowMessage with a button whose name is 'cta_url'
  // and whose buttonParamsJson holds { display_text, url }.
  const content: any = {
    interactiveMessage: {
      header: { title: 'https://www.waze.com/ul?ll=32.096334,34.883147' },
      body: { text: '🚚 הגעה *5.7 דק\'*\n*פת ים 121 פוגל*' },
      footer: { text: 'סדרן: משה | 0546713955' },
      nativeFlowMessage: {
        buttons: [
          {
            name: 'cta_url',
            buttonParamsJson: JSON.stringify({
              display_text: 'ניווט ליעד',
              url: 'https://www.waze.com/ul?ll=32.096334,34.883147&navigate=yes&zoom=17'
            })
          }
        ]
      }
    }
  }

  const data = messageInteractiveData(content)
  assert.equal(data?.type, 'interactive')
  assert.equal(data?.body, '🚚 הגעה *5.7 דק\'*\n*פת ים 121 פוגל*')
  assert.equal(data?.footer, 'סדרן: משה | 0546713955')
  assert.equal(data?.title, 'https://www.waze.com/ul?ll=32.096334,34.883147')
  assert.equal(data?.buttons?.length, 1)
  const btn = data?.buttons?.[0]
  assert.equal(btn?.text, 'ניווט ליעד')
  assert.equal(btn?.type, 'url')
  assert.equal(btn?.name, 'cta_url')
  assert.equal(btn?.url, 'https://www.waze.com/ul?ll=32.096334,34.883147&navigate=yes&zoom=17')
})

test('parses WhatsApp Cloud API interactive button (reply buttons) into display-only buttons', () => {
  // Cloud API `interactive.type: "button"` with reply buttons arrives via
  // Baileys as a buttonsMessage. The button label lives in
  // buttonText.displayText (ButtonText proto field 1), the body in contentText,
  // the footer in footerText, and the header text in `text`.
  const content: any = {
    buttonsMessage: {
      text: 'כותרת',
      contentText: '*שלום נהג!\nמנוי בתוקף עד 27/07/2026*',
      footerText: 'כמ-אל | שום קש לא ישבור אותך',
      buttons: [
        { buttonId: 'Instructions', buttonText: { displayText: '📖 הוראות שימוש' }, type: 1 },
        { buttonId: 'BuySubscription', buttonText: { displayText: '💳 רכישת מנוי' }, type: 1 }
      ]
    }
  }

  const data = messageInteractiveData(content)
  assert.equal(data?.type, 'buttons')
  assert.equal(data?.title, 'כותרת')
  assert.equal(data?.body, '*שלום נהג!\nמנוי בתוקף עד 27/07/2026*')
  assert.equal(data?.footer, 'כמ-אל | שום קש לא ישבור אותך')
  assert.equal(data?.buttons?.length, 2)
  assert.equal(data?.buttons?.[0]?.text, '📖 הוראות שימוש')
  assert.equal(data?.buttons?.[0]?.id, 'Instructions')
  assert.equal(data?.buttons?.[0]?.type, 'quick_reply')
  assert.equal(data?.buttons?.[1]?.text, '💳 רכישת מנוי')
  assert.equal(data?.buttons?.[1]?.id, 'BuySubscription')
  // Body text is extracted for the chat-list preview (no more empty / unsupported fallback)
  assert.equal(messageText(content), '*שלום נהג!\nמנוי בתוקף עד 27/07/2026*')
})

test('parses native-flow call_action and copy_code buttons', () => {
  const content: any = {
    interactiveMessage: {
      body: { text: 'פעולות' },
      nativeFlowMessage: {
        buttons: [
          {
            name: 'call_action',
            buttonParamsJson: JSON.stringify({ display_text: 'חייג', phone_number: '972546713955' })
          },
          {
            name: 'copy_code',
            buttonParamsJson: JSON.stringify({ display_text: 'העתק קוד', code: 'ABC123' })
          }
        ]
      }
    }
  }

  const data = messageInteractiveData(content)
  const [callBtn, copyBtn] = data?.buttons || []
  assert.equal(callBtn?.type, 'call')
  assert.equal(callBtn?.phone, '972546713955')
  assert.equal(callBtn?.text, 'חייג')
  assert.equal(copyBtn?.type, 'copy_code')
  assert.equal(copyBtn?.code, 'ABC123')
  assert.equal(copyBtn?.text, 'העתק קוד')
})

test('falls back to button name when buttonParamsJson is missing or invalid', () => {
  const content: any = {
    interactiveMessage: {
      body: { text: 'x' },
      nativeFlowMessage: {
        buttons: [
          { name: 'quick_reply' },
          { name: 'cta_url', buttonParamsJson: 'not-json' }
        ]
      }
    }
  }
  const data = messageInteractiveData(content)
  assert.equal(data?.buttons?.length, 2)
  assert.equal(data?.buttons?.[0]?.text, 'quick_reply')
  assert.equal(data?.buttons?.[0]?.type, 'quick_reply')
  // No display_text -> falls back to name; url missing so still typed as url but no href
  assert.equal(data?.buttons?.[1]?.text, 'cta_url')
  assert.equal(data?.buttons?.[1]?.type, 'url')
  assert.equal(data?.buttons?.[1]?.url, undefined)
})

test('extracts body text from interactiveResponseMessage (CTA button reply)', () => {
  const content: any = {
    interactiveResponseMessage: {
      body: { text: 'ניווט ליעד נלחץ' },
      nativeFlowResponseMessage: { name: 'cta_url', paramsJson: '{"display_text":"ניווט ליעד","url":"https://waze.com/ul?ll=32,34"}' }
    }
  }
  assert.equal(messageText(content), 'ניווט ליעד נלחץ')
  assert.equal(isSupportedMessageType(messageType(content) as string), true)
})

test('isSupportedMessageType flags known renderable types and rejects unknown ones', () => {
  assert.equal(isSupportedMessageType('conversation'), true)
  assert.equal(isSupportedMessageType('imageMessage'), true)
  assert.equal(isSupportedMessageType('interactiveResponseMessage'), true)
  assert.equal(isSupportedMessageType('unknown'), true)
  // Supported location message types
  assert.equal(isSupportedMessageType('locationMessage'), true)
  assert.equal(isSupportedMessageType('liveLocationMessage'), true)
  // Unsupported message types the UI has no dedicated renderer for
  assert.equal(isSupportedMessageType('orderMessage'), false)
  assert.equal(isSupportedMessageType('productMessage'), false)
  assert.equal(isSupportedMessageType('groupInviteMessage'), false)
  assert.equal(isSupportedMessageType('eventMessage'), false)
})

test('extracts basic location data from a locationMessage', () => {
  const loc = messageLocation({
    locationMessage: {
      degreesLatitude: 32.0853,
      degreesLongitude: 34.7818,
      name: 'Azrieli Center',
      address: 'Tel Aviv, Israel'
    }
  })

  assert.equal(loc?.latitude, 32.0853)
  assert.equal(loc?.longitude, 34.7818)
  assert.equal(loc?.name, 'Azrieli Center')
  assert.equal(loc?.address, 'Tel Aviv, Israel')
})

test('extracts live location with comment and URL', () => {
  const loc = messageLocation({
    locationMessage: {
      degreesLatitude: 31.0461,
      degreesLongitude: 34.8516,
      name: 'Beer Sheva',
      isLive: true,
      comment: 'I am here!',
      url: 'https://maps.example.com/location'
    }
  })

  assert.equal(loc?.latitude, 31.0461)
  assert.equal(loc?.longitude, 34.8516)
  assert.equal(loc?.name, 'Beer Sheva')
  assert.equal(loc?.isLive, true)
  assert.equal(loc?.comment, 'I am here!')
  assert.equal(loc?.url, 'https://maps.example.com/location')
})

test('returns undefined for messages without location content', () => {
  assert.equal(messageLocation({}), undefined)
  assert.equal(messageLocation(null), undefined)
  assert.equal(messageLocation(undefined), undefined)
  assert.equal(messageLocation({ conversation: 'hello' }), undefined)
})

test('returns undefined when both coordinates are zero (no valid location)', () => {
  const loc = messageLocation({
    locationMessage: {
      degreesLatitude: 0,
      degreesLongitude: 0,
      name: 'Nowhere'
    }
  })
  assert.equal(loc, undefined)
})

test('handles location message wrapped in ephemeral message', () => {
  const loc = messageLocation({
    ephemeralMessage: {
      message: {
        locationMessage: {
          degreesLatitude: 32.0693,
          degreesLongitude: 34.7885,
          name: 'Sarona'
        }
      }
    }
  })

  assert.equal(loc?.latitude, 32.0693)
  assert.equal(loc?.longitude, 34.7885)
  assert.equal(loc?.name, 'Sarona')
})

test('handles location message wrapped in view-once message', () => {
  const loc = messageLocation({
    viewOnceMessage: {
      message: {
        locationMessage: {
          degreesLatitude: 32.1093,
          degreesLongitude: 34.8647,
          name: 'Petah Tikva'
        }
      }
    }
  })

  assert.equal(loc?.latitude, 32.1093)
  assert.equal(loc?.longitude, 34.8647)
  assert.equal(loc?.name, 'Petah Tikva')
})

// -------- Associated child messages (albums, HD copies, motion photos, edits) --------

test('unwraps associatedChildMessage so album items and HD copies render as their real content', () => {
  // WhatsApp delivers album items and the HD copy of a photo/video as a child
  // message tied to a parent: the real media sits inside associatedChildMessage.
  const content: any = {
    messageContextInfo: {
      messageAssociation: { associationType: 'HD_IMAGE_DUAL_UPLOAD', parentMessageKey: { id: 'parent-1' } }
    },
    associatedChildMessage: {
      message: {
        imageMessage: { caption: 'התמונה באיכות גבוהה', mimetype: 'image/jpeg', fileLength: 10 }
      }
    }
  }

  assert.equal(messageType(content), 'imageMessage')
  assert.equal(messageText(content), 'התמונה באיכות גבוהה')
  assert.equal(isSupportedMessageType(messageType(content) as string), true)
  assert.equal(messageMedia(content, 'imageMessage')?.kind, 'image')
})

test('keeps the caption and quoted context of a child message', () => {
  const content: any = {
    associatedChildMessage: {
      message: {
        videoMessage: {
          caption: 'סרטון',
          mimetype: 'video/mp4',
          contextInfo: { stanzaId: 'quoted-1', participant: '972501234567@s.whatsapp.net', quotedMessage: { conversation: 'מה זה?' } }
        }
      }
    }
  }

  assert.equal(messageType(content), 'videoMessage')
  assert.equal(messageText(content), 'סרטון')
  assert.equal(messageContext(content)?.stanzaId, 'quoted-1')
})

test('peels associatedChildMessage for the Baileys media downloader', () => {
  const original: any = {
    key: { id: 'hd-copy' },
    message: {
      associatedChildMessage: {
        message: { imageMessage: { directPath: '/v/t62.7118-24/hd.enc', mediaKey: Buffer.from('key') } }
      }
    }
  }

  const normalized: any = unwrapMessageForMedia(original)
  assert.equal(normalized.message.imageMessage.directPath, '/v/t62.7118-24/hd.enc')
  assert.equal(normalized.message.imageMessage.url, '')
})

test('detects view-once media behind an associatedChildMessage wrapper', () => {
  const content: any = {
    associatedChildMessage: {
      message: { viewOnceMessageV2: { message: { imageMessage: { viewOnce: true, mimetype: 'image/jpeg' } } } }
    }
  }

  assert.equal(isViewOnceMessage(content), true)
})

test('hdChildParent links a HD copy to its parent, and only for HD dual uploads', () => {
  const hdImage: any = {
    messageContextInfo: { messageAssociation: { associationType: 'HD_IMAGE_DUAL_UPLOAD', parentMessageKey: { id: 'sd-1', remoteJid: 'chat@s.whatsapp.net' } } },
    associatedChildMessage: { message: { imageMessage: { mimetype: 'image/jpeg' } } }
  }
  assert.deepEqual(hdChildParent(hdImage), { jid: 'chat@s.whatsapp.net', id: 'sd-1' })
  // Association ids also arrive as numbers.
  assert.deepEqual(hdChildParent({ messageContextInfo: { messageAssociation: { associationType: 19, parentMessageKey: { id: 'sd-2' } } } } as any), { jid: undefined, id: 'sd-2' })
  // Album items, motion-photo clips and plain messages are not HD copies.
  assert.equal(hdChildParent({ messageContextInfo: { messageAssociation: { associationType: 'MEDIA_ALBUM', parentMessageKey: { id: 'album-1' } } } } as any), undefined)
  assert.equal(hdChildParent({ messageContextInfo: { messageAssociation: { associationType: 'HD_IMAGE_DUAL_UPLOAD' } } } as any), undefined)
  assert.equal(hdChildParent({ conversation: 'hi' } as any), undefined)
  assert.equal(hdChildParent(undefined), undefined)
})

// -------- Decrypted edits --------

test('a decrypted edit is read through its editedMessage wrapper', () => {
  // 7.2.0 emits an edit as `{ editedMessage: { message } }` inside messages.update.
  // Without peeling that wrapper the patch has no text, so the message is marked
  // edited while the original text stays on screen.
  const content: any = { editedMessage: { message: { conversation: 'הטקסט החדש' } } }

  assert.equal(messageType(content), 'conversation')
  assert.equal(messageText(content), 'הטקסט החדש')
  const patch = messagePatchFromContent(content)
  assert.equal(patch.edited, true)
  assert.equal(patch.text, 'הטקסט החדש')
})

test('an edit of a media message keeps the replacement media and caption', () => {
  const content: any = {
    editedMessage: {
      message: { imageMessage: { caption: 'כיתוב חדש', mimetype: 'image/jpeg', fileLength: 20 } }
    }
  }

  const patch = messagePatchFromContent(content)
  assert.equal(patch.type, 'imageMessage')
  assert.equal(patch.text, 'כיתוב חדש')
  assert.equal(patch.media?.kind, 'image')
})
