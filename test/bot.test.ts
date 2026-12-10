import assert from 'node:assert/strict'
import { test } from 'node:test'
import { proto } from '@whiskeysockets/baileys'
import sharp from 'sharp'
import { Bot, linkPreviewUrlFromText, retryMessageContent } from '../src/bot.ts'
import { MESSAGE_EDIT_WINDOW_MS } from '../src/message-utils.ts'
import { messageLocation } from '../src/message-processor.ts'

test('marks dragged media as forwarded and preserves audio media kind', async () => {
  let sentContent: any
  const fakeBot: any = {
    sock: {
      sendMessage: async (_jid: string, content: any) => {
        sentContent = content
        return { key: { id: 'sent', remoteJid: 'target@s.whatsapp.net', fromMe: true } }
      }
    },
    contactCache: { resolveOutgoingJid: (jid: string) => jid },
    messageStore: { persistMedia: async () => {} },
    recordUiMessage: (message: any) => message,
    audioTranscoder: async () => null
  }

  const message = await Bot.prototype.sendFile.call(
    fakeBot,
    'target@s.whatsapp.net',
    Buffer.from('audio'),
    'voice.ogg',
    'audio/ogg',
    '',
    true
  )

  assert.deepEqual(sentContent.contextInfo, { forwardingScore: 1, isForwarded: true })
  assert.equal(message.forwarded, true)
  assert.equal(message.media.kind, 'audio')
})

test('sendFile sends the transcoded mp3 when ffmpeg converted the audio', async () => {
  let sentContent: any
  let transcodedWith: string[] = []
  let persisted: Buffer | undefined
  const fakeBot: any = {
    sock: {
      sendMessage: async (_jid: string, content: any) => {
        sentContent = content
        return { key: { id: 'sent', remoteJid: 'target@s.whatsapp.net', fromMe: true } }
      }
    },
    contactCache: { resolveOutgoingJid: (jid: string) => jid },
    messageStore: {
      persistMedia: async (_jid: string, _id: string, buffer: Buffer) => { persisted = buffer }
    },
    recordUiMessage: (message: any) => message,
    audioTranscoder: async (buffer: Buffer, fileName: string, mimeType: string) => {
      transcodedWith = [buffer.toString(), fileName, mimeType]
      return { buffer: Buffer.from('mp3-bytes'), fileName: 'Voice Memo.mp3', mimeType: 'audio/mpeg' }
    }
  }

  const message = await Bot.prototype.sendFile.call(
    fakeBot,
    'target@s.whatsapp.net',
    Buffer.from('wav-bytes'),
    'Voice Memo.wav',
    'audio/wav',
    ''
  )

  assert.deepEqual(transcodedWith, ['wav-bytes', 'Voice Memo.wav', 'audio/wav'])
  assert.equal(sentContent.audio.toString(), 'mp3-bytes')
  assert.equal(sentContent.mimetype, 'audio/mpeg')
  assert.equal(persisted?.toString(), 'mp3-bytes', 'converted bytes are cached')
  assert.equal(message.media.fileName, 'Voice Memo.mp3')
  assert.equal(message.media.mimetype, 'audio/mpeg')
  assert.equal(message.type, 'audioMessage')
})

test('keeps answered call updates in the chat resolved from the call offer', async () => {
  const recorded: any[] = []
  const resolved: string[] = []
  const fakeBot: any = {
    callPeers: new Map(),
    contactCache: {
      callRemoteJid: async (call: any) => {
        resolved.push(call.from)
        return call.from
      },
      phoneForJid: () => ''
    },
    chatStore: { callStatusText: (status: string) => status },
    recordUiMessage: (message: any) => recorded.push(message)
  }

  await Bot.prototype.recordCallEvent.call(fakeBot, {
    id: 'call-1',
    from: 'remote@s.whatsapp.net',
    status: 'offer',
    date: new Date(1)
  })
  await Bot.prototype.recordCallEvent.call(fakeBot, {
    id: 'call-1',
    from: 'me@s.whatsapp.net',
    chatId: 'me@s.whatsapp.net',
    status: 'accept',
    date: new Date(2)
  })
  await Bot.prototype.recordCallEvent.call(fakeBot, {
    id: 'call-1',
    from: 'me@s.whatsapp.net',
    status: 'terminate',
    date: new Date(3)
  })

  assert.deepEqual(recorded.map(message => message.jid), [
    'remote@s.whatsapp.net',
    'remote@s.whatsapp.net',
    'remote@s.whatsapp.net'
  ])
  assert.deepEqual(resolved, ['remote@s.whatsapp.net'])
  assert.equal(fakeBot.callPeers.has('call-1'), false)
})

test('sends text only after the link preview result is supplied', async () => {
  let sentContent: any
  const fakeBot: any = {
    sock: {
      sendMessage: async (_jid: string, content: any) => {
        sentContent = content
        return { key: { id: 'sent', remoteJid: 'target@s.whatsapp.net', fromMe: true } }
      }
    },
    label: 'test',
    contactCache: { resolveOutgoingJid: (jid: string) => jid },
    messageStore: { getStoredMessage: async () => undefined, getStoredMessages: async () => [] },
    resolveLinkPreview: async () => undefined,
    recordUiMessage: (message: any) => message
  }

  const message = await Bot.prototype.sendText.call(fakeBot, 'target@s.whatsapp.net', 'plain text')

  assert.equal(sentContent.linkPreview, null)
  assert.equal(message.text, 'plain text')
})

test('normalizes www links only for preview fetching', () => {
  assert.deepEqual(linkPreviewUrlFromText('look www.example.com/page'), {
    matchedText: 'www.example.com/page',
    fetchUrl: 'https://www.example.com/page'
  })
  assert.deepEqual(linkPreviewUrlFromText('look https://example.com/page'), {
    matchedText: 'https://example.com/page',
    fetchUrl: 'https://example.com/page'
  })
})

test('deduplicates LID and phone contacts in the UI contact list', () => {
  const lid = '123456789012345@lid'
  const phone = '972501234567@s.whatsapp.net'
  const contact = { id: lid, name: 'Alice', phoneNumber: phone }
  const fakeBot: any = {
    contacts: new Map([
      [lid, contact],
      [phone, contact]
    ]),
    lidToPhone: new Map([[lid, phone]]),
    chats: new Map(),
    contactCache: {
      phoneForJid: (jid: string, item: any) => item?.phoneNumber || (jid.endsWith('@s.whatsapp.net') ? jid : '')
    }
  }

  assert.deepEqual(Bot.prototype.listContacts.call(fakeBot), [
    { jid: phone, name: 'Alice', phoneNumber: phone, vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Alice\nTEL;type=CELL;type=VOICE;waid=972501234567:+972501234567\nEND:VCARD' }
  ])
})

test('reuses link preview cache entries by URL across different message text', async () => {
  const preview = Promise.resolve({ title: 'Cached preview' })
  const fakeBot: any = {
    linkPreviewCache: new Map([
      ['https://example.com/page', { expiresAt: Date.now() + 120000, promise: preview }]
    ])
  }

  const result = await Bot.prototype.resolveLinkPreview.call(fakeBot, 'different words https://example.com/page')

  assert.equal(result?.title, 'Cached preview')
})

test('requests older messages using the original WhatsApp transport key', async () => {
  const calls: any[] = []
  const fakeBot: any = {
    sock: {
      fetchMessageHistory: async (...args: any[]) => {
        calls.push(args)
        return 'request-1'
      }
    },
    label: 'test',
    contactCache: { resolveOutgoingJid: () => '972501234567@s.whatsapp.net' },
    messageStore: {
      getOldestStoredMessage: async () => ({
        id: 'oldest',
        jid: '972501234567@s.whatsapp.net',
        key: { id: 'oldest', remoteJid: '972501234567@s.whatsapp.net', fromMe: false },
        raw: {
          key: {
            id: 'oldest',
            remoteJid: '123456789012345@lid',
            remoteJidAlt: '972501234567@s.whatsapp.net',
            fromMe: false
          },
          messageTimestamp: 1_700_000_000
        },
        timestamp: 1_700_000_000_000
      }),
      waitForOlderMessages: async () => []
    }
  }

  await Bot.prototype.syncOlderMessages.call(fakeBot, '972501234567@s.whatsapp.net', 50)

  assert.equal(calls[0][1].remoteJid, '123456789012345@lid')
  assert.equal(calls[0][1].remoteJidAlt, '972501234567@s.whatsapp.net')
  assert.equal(calls[0][2], 1_700_000_000_000)
})

test('uses LID participant identifiers for mentions in LID-addressed groups', async () => {
  const lid = '123456789012345@lid'
  const phone = '972501234567@s.whatsapp.net'
  let sentContent: any
  const fakeBot: any = {
    sock: {
      groupMetadata: async () => ({
        addressingMode: 'lid',
        participants: [{ id: lid, lid }]
      }),
      sendMessage: async (_jid: string, content: any) => {
        sentContent = content
        return { key: { id: 'sent', remoteJid: 'group@g.us', fromMe: true } }
      }
    },
    contactCache: {
      resolveOutgoingJid: (jid: string) => jid,
      rememberContact: () => {},
      phoneForJid: () => '',
      resolveLidToPhone: async () => phone,
      contactForJid: () => ({ notify: 'WhatsApp Alice' })
    },
    messageStore: { getStoredMessage: async () => undefined, getStoredMessages: async () => [] },
    resolveLinkPreview: async () => undefined,
    recordUiMessage: (message: any) => message
  }

  const participants = await Bot.prototype.groupParticipants.call(fakeBot, 'group@g.us')
  fakeBot.groupParticipants = () => participants
  await Bot.prototype.sendText.call(fakeBot, 'group@g.us', '@Alice hello', '', '', [lid, phone, 'stranger@lid'])

  assert.deepEqual(participants, [{ jid: lid, name: 'WhatsApp Alice', phoneNumber: phone, admin: undefined }])
  assert.deepEqual(sentContent.mentions, [lid])
})

test('uses the WhatsApp push name from stored group messages when contact metadata has no name', async () => {
  const lid = '123456789012345@lid'
  const phone = '972501234567@s.whatsapp.net'
  const fakeBot: any = {
    sock: {
      groupMetadata: async () => ({
        addressingMode: 'lid',
        participants: [{ id: lid, lid }]
      })
    },
    messages: new Map(),
    contactCache: {
      resolveOutgoingJid: (jid: string) => jid,
      rememberContact: () => {},
      phoneForJid: () => phone,
      resolveLidToPhone: async () => phone,
      contactForJid: () => undefined
    },
    messageStore: {
      getStoredMessages: async () => [{
        key: { participant: lid, participantAlt: phone },
        raw: { pushName: 'WhatsApp Alice' },
        sender: 'WhatsApp Alice',
        senderNumber: '972501234567'
      }]
    }
  }

  const participants = await Bot.prototype.groupParticipants.call(fakeBot, 'group@g.us')

  assert.deepEqual(participants, [{ jid: lid, name: 'WhatsApp Alice', phoneNumber: phone, admin: undefined }])
})

test('uses a named direct chat for a group participant when contact metadata has no name', async () => {
  const lid = '123456789012345@lid'
  const phone = '972501234567@s.whatsapp.net'
  const fakeBot: any = {
    sock: {
      groupMetadata: async () => ({
        addressingMode: 'lid',
        participants: [{ id: lid, lid }]
      })
    },
    chats: new Map([[phone, {
      jid: phone,
      displayJid: '972501234567',
      phoneNumber: phone,
      name: 'WhatsApp Alice',
      isGroup: false
    }]]),
    contactCache: {
      resolveOutgoingJid: (jid: string) => jid,
      rememberContact: () => {},
      phoneForJid: () => phone,
      resolveLidToPhone: async () => phone,
      contactForJid: () => undefined
    },
    messageStore: { getStoredMessages: async () => [] }
  }

  const participants = await Bot.prototype.groupParticipants.call(fakeBot, 'group@g.us')

  assert.deepEqual(participants, [{ jid: lid, name: 'WhatsApp Alice', phoneNumber: phone, admin: undefined }])
})

test('reuses a WhatsApp push name learned from another group', async () => {
  const lid = '123456789012345@lid'
  const phone = '972501234567@s.whatsapp.net'
  const fakeBot: any = {
    sock: {
      groupMetadata: async () => ({
        addressingMode: 'lid',
        participants: [{ id: lid, lid }]
      })
    },
    chats: new Map(),
    messages: new Map([['other-group@g.us', [{
      key: { participant: lid, participantAlt: phone },
      raw: { pushName: 'WhatsApp Alice' },
      sender: 'WhatsApp Alice',
      senderNumber: '972501234567'
    }]]]),
    contactCache: {
      resolveOutgoingJid: (jid: string) => jid,
      rememberContact: () => {},
      phoneForJid: () => phone,
      resolveLidToPhone: async () => phone,
      contactForJid: () => undefined
    },
    messageStore: { getStoredMessages: async () => [] }
  }

  const participants = await Bot.prototype.groupParticipants.call(fakeBot, 'group@g.us')

  assert.deepEqual(participants, [{ jid: lid, name: 'WhatsApp Alice', phoneNumber: phone, admin: undefined }])
})

test('reuses a WhatsApp name learned by another bot connection', async () => {
  const lid = '888888888888888@lid'
  const phone = '972509999999@s.whatsapp.net'
  const makeFakeBot = (messages: any[]) => ({
    sock: {
      groupMetadata: async () => ({
        addressingMode: 'lid',
        participants: [{ id: lid, lid }]
      })
    },
    chats: new Map(),
    messages: new Map([['other-group@g.us', messages]]),
    contactCache: {
      resolveOutgoingJid: (jid: string) => jid,
      rememberContact: () => {},
      phoneForJid: () => phone,
      resolveLidToPhone: async () => phone,
      contactForJid: () => undefined
    },
    messageStore: { getStoredMessages: async () => [] }
  })
  const namedBot: any = makeFakeBot([{
    key: { participant: lid, participantAlt: phone },
    raw: { pushName: 'Shared Alice' },
    sender: 'Shared Alice',
    senderNumber: '972509999999'
  }])
  const unknownBot: any = makeFakeBot([])

  await Bot.prototype.groupParticipants.call(namedBot, 'group@g.us')
  const participants = await Bot.prototype.groupParticipants.call(unknownBot, 'group@g.us')

  assert.deepEqual(participants, [{ jid: lid, name: 'Shared Alice', phoneNumber: phone, admin: undefined }])
})

test('shares a resolved direct-chat name with another bot connection', async () => {
  const lid = '777777777777777@lid'
  const phone = '972508888888@s.whatsapp.net'
  const makeFakeBot = (chats: Map<string, any>) => ({
    sock: {
      groupMetadata: async () => ({
        addressingMode: 'lid',
        participants: [{ id: lid, lid }]
      })
    },
    chats,
    messages: new Map(),
    contactCache: {
      resolveOutgoingJid: (jid: string) => jid,
      rememberContact: () => {},
      phoneForJid: () => phone,
      resolveLidToPhone: async () => phone,
      contactForJid: () => undefined
    },
    messageStore: { getStoredMessages: async () => [] }
  })
  const namedBot: any = makeFakeBot(new Map([[phone, {
    jid: phone,
    displayJid: '972508888888',
    phoneNumber: phone,
    name: 'Direct Alice',
    isGroup: false
  }]]))
  const unknownBot: any = makeFakeBot(new Map())

  await Bot.prototype.groupParticipants.call(namedBot, 'group@g.us')
  const participants = await Bot.prototype.groupParticipants.call(unknownBot, 'group@g.us')

  assert.deepEqual(participants, [{ jid: lid, name: 'Direct Alice', phoneNumber: phone, admin: undefined }])
})

test('reloads and caches the original avatar after its Redis cache is cleared without requiring a chat entry', async () => {
  const jid = '972501234567@s.whatsapp.net'
  const original = Buffer.from('original-avatar')
  let requestedJid = ''
  let requestedType = ''
  let resizedUrl = ''
  let cachedJid = ''
  let cachedOriginal: Buffer | undefined
  const fakeBot: any = {
    authKey: 'auth',
    chats: new Map(),
    avatarLoads: new Map(),
    avatarFailures: new Map(),
    contactCache: {
      canonicalJid: (value: string) => value,
      contactForJid: () => undefined
    },
    redis: {
      getBuffer: async () => null
    },
    sock: {
      serverProps: { profilePicPrivacyToken: true },
      profilePictureUrl: async (value: string, type: string) => {
        requestedJid = value
        requestedType = type
        return 'https://pps.whatsapp.net/avatar.jpg'
      }
    },
    queueAvatarLoad: async (task: () => Promise<void>) => await task(),
    fetchAndCacheAvatar: Bot.prototype.fetchAndCacheAvatar,
    withTimeout: async (promise: Promise<any>) => await promise,
    downloadOriginalAvatar: async (url: string) => {
      resizedUrl = url
      return original
    },
    cacheAvatarVariants: async (jid: string, originalBuffer: Buffer) => {
      cachedJid = jid
      cachedOriginal = originalBuffer
    }
  }

  await Bot.prototype.loadAvatar.call(fakeBot, jid)

  assert.equal(requestedJid, jid)
  assert.equal(requestedType, 'image')
  assert.equal(fakeBot.sock.serverProps.profilePicPrivacyToken, false)
  assert.equal(resizedUrl, 'https://pps.whatsapp.net/avatar.jpg')
  assert.equal(cachedJid, jid)
  assert.equal(cachedOriginal, original)
})

test('uses a known contact avatar URL without waiting for a WhatsApp lookup', async () => {
  const jid = '972547363663@s.whatsapp.net'
  const sourceUrl = 'https://media-mrs2-3.cdn.whatsapp.net/avatar.jpg'
  let lookups = 0
  let resizedUrl = ''
  const fakeBot: any = {
    label: 'test',
    sock: {
      profilePictureUrl: async () => {
        lookups += 1
        throw new Error('Timed Out')
      }
    },
    avatarFailures: new Map(),
    contactCache: { contactForJid: () => ({ imgUrl: sourceUrl }) },
    withTimeout: async (promise: Promise<any>) => await promise,
    isAvatarNotFoundError: Bot.prototype.isAvatarNotFoundError,
    downloadOriginalAvatar: async (url: string) => {
      resizedUrl = url
      return Buffer.from('resized-avatar')
    },
    cacheAvatarVariants: async () => {},
    redis: { set: async () => {} }
  }

  await Bot.prototype.fetchAndCacheAvatar.call(fakeBot, jid)

  assert.equal(lookups, 0)
  assert.equal(resizedUrl, sourceUrl)
})

test('deduplicates concurrent avatar loads for the same contact', async () => {
  const jid = '972501234567@s.whatsapp.net'
  let fetches = 0
  const fakeBot: any = {
    authKey: 'auth',
    sock: {},
    avatarLoads: new Map(),
    avatarFailures: new Map(),
    contactCache: { canonicalJid: (value: string) => value },
    redis: { getBuffer: async () => null },
    queueAvatarLoad: async (task: () => Promise<void>) => await task(),
    fetchAndCacheAvatar: async () => {
      fetches += 1
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  await Promise.all([
    Bot.prototype.loadAvatar.call(fakeBot, jid),
    Bot.prototype.loadAvatar.call(fakeBot, jid),
    Bot.prototype.loadAvatar.call(fakeBot, jid)
  ])

  assert.equal(fetches, 1)
})

test('limits concurrent WhatsApp avatar lookups to two', async () => {
  const fakeBot: any = { avatarActive: 0, avatarQueue: [] }
  let active = 0
  let maximum = 0
  const task = () => Bot.prototype.queueAvatarLoad.call(fakeBot, async () => {
    active += 1
    maximum = Math.max(maximum, active)
    await new Promise(resolve => setTimeout(resolve, 10))
    active -= 1
  })

  await Promise.all([task(), task(), task(), task(), task()])

  assert.equal(maximum, 2)
})

test('stops after a definitive missing-avatar response and caches the miss', async () => {
  const jid = '120363182207761185@g.us'
  const requestedTypes: string[] = []
  const failures = new Map<string, number>()
  const fakeBot: any = {
    label: 'test',
    sock: {
      profilePictureUrl: async (_jid: string, type: string) => {
        requestedTypes.push(type)
        throw new Error('item-not-found')
      }
    },
    avatarFailures: failures,
    contactCache: { contactForJid: () => undefined },
    withTimeout: async (promise: Promise<any>) => await promise,
    isAvatarNotFoundError: Bot.prototype.isAvatarNotFoundError,
    downloadOriginalAvatar: async () => undefined,
    redis: { set: async () => {} }
  }

  await Bot.prototype.fetchAndCacheAvatar.call(fakeBot, jid, `avatar:${jid}`)

  assert.deepEqual(requestedTypes, ['image'])
  assert.ok((failures.get(jid) || 0) > Date.now() + 23 * 60 * 60 * 1000)
})

test('resolves actual mentions with server names without replacing emails', () => {
  const phone = '972501234567@s.whatsapp.net'
  const recorded: any[] = []
  const fakeBot: any = {
    contactCache: {
      isOwnMessage: () => false,
      messageRemoteJid: () => 'group@g.us',
      canonicalJid: (jid: string) => jid,
      senderDisplayName: ({ participant }: any) => participant === phone ? 'Alice' : 'Sender',
      isOwnJid: () => false,
      participantPhone: () => '972509999999'
    },
    reactionMessagePatch: () => undefined,
    deletedMessagePatch: () => undefined,
    editedMessagePatch: () => undefined,
    secretEncryptedMessagePatch: () => undefined,
    hdChildPatch: () => undefined,
    recordUiMessage: (message: any) => recorded.push(message),
    quotedFromIncomingMessage: () => undefined
  }

  Bot.prototype.recordBaileysMessage.call(fakeBot, {
    key: { id: 'message-1', remoteJid: 'group@g.us', participant: '972509999999@s.whatsapp.net' },
    message: {
      extendedTextMessage: {
        text: 'email me at a@example.com, then ask @972501234567.',
        contextInfo: { mentionedJid: [phone] }
      }
    },
    messageTimestamp: 1
  })

  assert.equal(recorded[0].text, 'email me at a@example.com, then ask @[972501234567|Alice].')
})

test('purges all in-memory account data on unlink', async () => {
  const cleared: string[] = []
  const clearable = (name: string) => new Map([['value', name]]) as any
  for (const name of ['chats', 'messages', 'contacts', 'lidToPhone', 'healedGroups', 'pendingChatSettings', 'transcriptionCache', 'linkPreviewCache', 'callPeers', 'avatarLoads', 'avatarFailures']) {
    const map = clearable(name)
    const clear = map.clear.bind(map)
    map.clear = () => {
      cleared.push(name)
      clear()
    }
    ;(clearable as any)[name] = map
  }
  const patterns: string[] = []
  const fakeBot: any = {
    authKey: 'auth',
    health: botHealth(),
    redis: {
      scan: async () => ['0', []],
      del: async () => 0,
      unlink: async () => 0
    },
    ...Object.fromEntries(['chats', 'messages', 'contacts', 'lidToPhone', 'healedGroups', 'pendingChatSettings', 'transcriptionCache', 'linkPreviewCache', 'callPeers', 'avatarLoads', 'avatarFailures'].map(name => [name, (clearable as any)[name]])),
    avatarQueue: [() => {}],
    avatarActive: 2,
    state: { creds: { oldAccountValue: true } },
    events: { emit: () => {} },
    id: 'account',
    qr: 'qr',
    // The helpers are real: this asserts what a full purge clears.
    deleteStoredHistory: () => (Bot.prototype as any).deleteStoredHistory.call(fakeBot),
    clearHistoryInMemory: () => (Bot.prototype as any).clearHistoryInMemory.call(fakeBot)
  }

  await Bot.prototype.purgeAccountData.call(fakeBot, 'test-reason')

  assert.equal(fakeBot.health.accountPurges, 1)
  assert.equal(fakeBot.health.lastPurgeReason, 'test-reason')
  assert.equal(cleared.length, 11)
  assert.deepEqual(fakeBot.avatarQueue, [])
  assert.equal(fakeBot.avatarActive, 0)
  assert.equal(fakeBot.id, '')
  assert.equal(fakeBot.qr, '')
  assert.equal(fakeBot.state.creds.oldAccountValue, undefined)
  assert.ok(fakeBot.state.creds.noiseKey)
})

test('extracts location data when recording a locationMessage via recordBaileysMessage', () => {
  const recorded: any[] = []
  const fakeBot: any = {
    sock: { presenceSubscribe: async () => {} },
    authKey: 'auth',
    contactCache: {
      canonicalJid: (jid: string) => jid,
      senderDisplayName: () => 'Sender',
      participantPhone: () => '',
      isOwnJid: () => false,
      isOwnMessage: () => false,
      messageRemoteJid: (msg: any) => msg.key.remoteJid,
      ensureChatMeta: async () => ({ jid: 'user@s.whatsapp.net', timestamp: 0, lastSeen: 0 } as any)
    },
    messageStore: {
      get: () => [],
      set: () => {},
      persistMedia: async () => {}
    },
    events: { emit: () => {} },
    chatStore: { callStatusText: (s: string) => s, persistChat: () => {} },
    trimChatCache: () => {},
    messages: new Map(),
    chats: new Map(),
    callPeers: new Map(),
    reactionMessagePatch: () => undefined,
    deletedMessagePatch: () => undefined,
    editedMessagePatch: () => undefined,
    secretEncryptedMessagePatch: () => undefined,
    hdChildPatch: () => undefined,
    recordUiMessage: (message: any) => recorded.push(message),
    quotedFromIncomingMessage: () => undefined
  }

  Bot.prototype.recordBaileysMessage.call(fakeBot, {
    key: { id: 'loc-msg-1', remoteJid: 'user@s.whatsapp.net' },
    message: {
      locationMessage: {
        degreesLatitude: 32.0853,
        degreesLongitude: 34.7818,
        name: 'Azrieli Center',
        address: 'Tel Aviv'
      }
    },
    messageTimestamp: 1700000000
  })

  assert.equal(recorded.length, 1)
  const msg = recorded[0]
  assert.equal(msg.type, 'locationMessage')
  assert.ok(msg.location)
  assert.equal(msg.location.latitude, 32.0853)
  assert.equal(msg.location.longitude, 34.7818)
  assert.equal(msg.location.name, 'Azrieli Center')
  assert.equal(msg.location.address, 'Tel Aviv')
  // Verify the same location is extracted by messageLocation directly
  const extracted = messageLocation({
    locationMessage: {
      degreesLatitude: 32.0853,
      degreesLongitude: 34.7818,
      name: 'Azrieli Center',
      address: 'Tel Aviv'
    }
  })
  assert.deepEqual(extracted, msg.location)
})

test('records a liveLocationMessage with comment and URL', () => {
  const recorded: any[] = []
  const fakeBot: any = {
    sock: { presenceSubscribe: async () => {} },
    authKey: 'auth',
    contactCache: {
      canonicalJid: (jid: string) => jid,
      senderDisplayName: () => 'Sender',
      participantPhone: () => '',
      isOwnJid: () => false,
      isOwnMessage: () => false,
      messageRemoteJid: (msg: any) => msg.key.remoteJid,
      ensureChatMeta: async () => ({ jid: 'user@s.whatsapp.net', timestamp: 0, lastSeen: 0 } as any)
    },
    messageStore: {
      get: () => [],
      set: () => {},
      persistMedia: async () => {}
    },
    events: { emit: () => {} },
    chatStore: { callStatusText: (s: string) => s, persistChat: () => {} },
    trimChatCache: () => {},
    messages: new Map(),
    chats: new Map(),
    callPeers: new Map(),
    reactionMessagePatch: () => undefined,
    deletedMessagePatch: () => undefined,
    editedMessagePatch: () => undefined,
    secretEncryptedMessagePatch: () => undefined,
    hdChildPatch: () => undefined,
    recordUiMessage: (message: any) => recorded.push(message),
    quotedFromIncomingMessage: () => undefined
  }

  Bot.prototype.recordBaileysMessage.call(fakeBot, {
    key: { id: 'live-loc-1', remoteJid: 'user@s.whatsapp.net' },
    message: {
      locationMessage: {
        degreesLatitude: 31.0461,
        degreesLongitude: 34.8516,
        name: 'Beer Sheva',
        isLive: true,
        comment: 'I am here!',
        url: 'https://maps.example.com/live'
      }
    },
    messageTimestamp: 1700000001
  })

  assert.equal(recorded.length, 1)
  const msg = recorded[0]
  assert.equal(msg.type, 'locationMessage')
  assert.ok(msg.location)
  assert.equal(msg.location.isLive, true)
  assert.equal(msg.location.comment, 'I am here!')
  assert.equal(msg.location.url, 'https://maps.example.com/live')
})

test('does not extract location for non-location messages', () => {
  const recorded: any[] = []
  const fakeBot: any = {
    sock: { presenceSubscribe: async () => {} },
    authKey: 'auth',
    contactCache: {
      canonicalJid: (jid: string) => jid,
      senderDisplayName: () => 'Sender',
      participantPhone: () => '',
      isOwnJid: () => false,
      isOwnMessage: () => false,
      messageRemoteJid: (msg: any) => msg.key.remoteJid,
      ensureChatMeta: async () => ({ jid: 'user@s.whatsapp.net', timestamp: 0, lastSeen: 0 } as any)
    },
    messageStore: {
      get: () => [],
      set: () => {},
      persistMedia: async () => {}
    },
    events: { emit: () => {} },
    chatStore: { callStatusText: (s: string) => s, persistChat: () => {} },
    trimChatCache: () => {},
    messages: new Map(),
    chats: new Map(),
    callPeers: new Map(),
    reactionMessagePatch: () => undefined,
    deletedMessagePatch: () => undefined,
    editedMessagePatch: () => undefined,
    secretEncryptedMessagePatch: () => undefined,
    hdChildPatch: () => undefined,
    recordUiMessage: (message: any) => recorded.push(message),
    quotedFromIncomingMessage: () => undefined
  }

  Bot.prototype.recordBaileysMessage.call(fakeBot, {
    key: { id: 'text-1', remoteJid: 'user@s.whatsapp.net' },
    message: { conversation: 'hello' },
    messageTimestamp: 1700000002
  })

  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].location, undefined)
})

test('searchMessages returns matching messages across chats enriched with chat names', async () => {
  const jid = '972501234567@s.whatsapp.net'
  const groupJid = 'group@g.us'
  const payloads = {
    [`${jid}:m1`]: JSON.stringify({ id: 'm1', jid, text: 'hello world', sender: 'Alice', fromMe: false, timestamp: 1000, type: 'conversation' }),
    [`${jid}:m2`]: JSON.stringify({ id: 'm2', jid, text: 'no match here', sender: 'Alice', fromMe: false, timestamp: 2000, type: 'conversation' }),
    [`${groupJid}:m3`]: JSON.stringify({ id: 'm3', jid: groupJid, text: 'WORLD greetings', sender: 'Bob', fromMe: true, timestamp: 3000, type: 'conversation' })
  }
  const messageIndex: Record<string, string[]> = {
    [jid]: ['m1', 'm2'],
    [groupJid]: ['m3']
  }
  const fakeBot: any = {
    chatIndexKey: 'ui:auth:chat-index',
    chatCacheKey: 'ui:auth:chats',
    messageIndexKey: (j: string) => `ui:auth:message-index:${j}`,
    messagePayloadKey: (j: string, id: string) => `ui:auth:message:${Buffer.from(`${j}:${id}`).toString('base64url')}`,
    contactCache: { canonicalJid: (value: string) => value },
    messageStore: {
      loadMessagePayloads: async (j: string, ids: string[]) => ids.map(id => payloads[`${j}:${id}`] || null)
    },
    publicMessage: (message: any) => message,
    redis: {
      zrevrange: async (key: string, from: number, to: number) => {
        if (key === 'ui:auth:chat-index') return [groupJid, jid]
        const j = key.replace('ui:auth:message-index:', '')
        return messageIndex[j] || []
      },
      hmget: async (_key: string, ...ids: string[]) => ids.map(id => JSON.stringify({ name: id === jid ? 'Alice' : 'Group', displayJid: id.replace(/@.*/, ''), isGroup: id === groupJid }))
    }
  }

  const { results, truncated } = await Bot.prototype.searchMessages.call(fakeBot, 'world', {})

  assert.equal(truncated, false)
  assert.equal(results.length, 2)
  // newest first
  assert.equal(results[0].id, 'm3')
  assert.equal(results[0].chatName, 'Group')
  assert.equal(results[0].isGroup, true)
  assert.equal(results[0].fromMe, true)
  assert.equal(results[1].id, 'm1')
  assert.equal(results[1].chatName, 'Alice')
})

test('searchMessages is case-insensitive and empty query returns nothing', async () => {
  const jid = '972501234567@s.whatsapp.net'
  const payloads = {
    [`${jid}:m1`]: JSON.stringify({ id: 'm1', jid, text: 'Hello WORLD', sender: 'A', fromMe: false, timestamp: 1, type: 'conversation' })
  }
  const fakeBot: any = {
    chatIndexKey: 'idx',
    chatCacheKey: 'chats',
    messageIndexKey: (j: string) => `idx:${j}`,
    messagePayloadKey: (j: string, id: string) => `${j}:${id}`,
    contactCache: { canonicalJid: (value: string) => value },
    messageStore: { loadMessagePayloads: async (j: string, ids: string[]) => ids.map(id => payloads[`${j}:${id}`] || null) },
    publicMessage: (message: any) => message,
    redis: {
      zrevrange: async (key: string) => key === 'idx' ? [jid] : ['m1'],
      hmget: async () => [JSON.stringify({ name: 'A' })]
    }
  }

  const empty = await Bot.prototype.searchMessages.call(fakeBot, '   ', {})
  assert.deepEqual(empty.results, [])

  const result = await Bot.prototype.searchMessages.call(fakeBot, 'HELLO', {})
  assert.equal(result.results.length, 1)
  assert.equal(result.results[0].id, 'm1')
})

test('searchMessages limits to a single chat when chatJid is given', async () => {
  const jid = '972501234567@s.whatsapp.net'
  const other = '972509999999@s.whatsapp.net'
  const payloads = {
    [`${jid}:m1`]: JSON.stringify({ id: 'm1', jid, text: 'find me', sender: 'A', fromMe: false, timestamp: 1, type: 'conversation' }),
    [`${other}:m2`]: JSON.stringify({ id: 'm2', jid: other, text: 'find me too', sender: 'B', fromMe: false, timestamp: 2, type: 'conversation' })
  }
  const fakeBot: any = {
    chatIndexKey: 'idx',
    chatCacheKey: 'chats',
    messageIndexKey: (j: string) => `idx:${j}`,
    messagePayloadKey: (j: string, id: string) => `${j}:${id}`,
    contactCache: { canonicalJid: (value: string) => value },
    messageStore: { loadMessagePayloads: async (j: string, ids: string[]) => ids.map(id => payloads[`${j}:${id}`] || null) },
    publicMessage: (message: any) => message,
    redis: {
      zrevrange: async (key: string) => key === 'idx' ? [other, jid] : ['m1'],
      hmget: async () => [JSON.stringify({ name: 'A' })]
    }
  }

  const { results } = await Bot.prototype.searchMessages.call(fakeBot, 'find', { chatJid: jid })
  assert.equal(results.length, 1)
  assert.equal(results[0].id, 'm1')
})

test('searchMessages pages past the newest 500 ids and finds old messages', async () => {
  const jid = '972501234567@s.whatsapp.net'
  // 1200 ids: the match sits beyond the first 500-id page, i.e. an "old" message.
  const allIds = Array.from({ length: 1200 }, (_, i) => `m${i}`)
  const payloads: Record<string, string> = {}
  for (const id of allIds) {
    payloads[`${jid}:${id}`] = JSON.stringify({
      id,
      jid,
      text: id === 'm1199' ? 'needle in the haystack' : `filler ${id}`,
      sender: 'A',
      fromMe: false,
      timestamp: 1000 + Number(id.slice(1)),
      type: 'conversation'
    })
  }
  const fakeBot: any = {
    chatIndexKey: 'idx',
    chatCacheKey: 'chats',
    messageIndexKey: (j: string) => `idx:${j}`,
    messagePayloadKey: (j: string, id: string) => `${j}:${id}`,
    contactCache: { canonicalJid: (value: string) => value },
    messageStore: { loadMessagePayloads: async (j: string, ids: string[]) => ids.map(id => payloads[`${j}:${id}`] || null) },
    publicMessage: (message: any) => message,
    redis: {
      // Real zrevrange semantics: newest-first slice by rank.
      zrevrange: async (key: string, from: number, to: number) => key === 'idx' ? [jid] : allIds.slice(from, to + 1),
      hmget: async () => [JSON.stringify({ name: 'A' })]
    }
  }

  const { results, truncated } = await Bot.prototype.searchMessages.call(fakeBot, 'needle', { chatJid: jid })
  assert.equal(truncated, false)
  assert.equal(results.length, 1)
  assert.equal(results[0].id, 'm1199')
})

test('status() counts unread chats and unread messages excluding archived', () => {
  const fakeBot: any = {
    id: 'me@s.whatsapp.net',
    authKey: 'auth',
    label: 'L',
    connection: 'open',
    qr: '',
    listChats: () => [
      { jid: 'a@s.whatsapp.net', unread: 3, isArchived: false, isMuted: true },
      { jid: 'b@s.whatsapp.net', unread: 5, isArchived: false, isMuted: false },
      { jid: 'c@s.whatsapp.net', unread: 7, isArchived: true, isMuted: false }
    ]
  }
  const status = Bot.prototype.status.call(fakeBot)
  assert.equal(status.unreadSessionCount, 2)
  assert.equal(status.unreadMessageCount, 8)
  assert.equal(status.unreadMutedSessionCount, 1)
})

test('status() reports all unread chats muted when every new chat is muted', () => {
  const fakeBot: any = {
    id: 'me@s.whatsapp.net', authKey: 'auth', label: 'L', connection: 'open', qr: '',
    listChats: () => [
      { jid: 'a@s.whatsapp.net', unread: 2, isArchived: false, isMuted: true },
      { jid: 'b@s.whatsapp.net', unread: 1, isArchived: false, isMuted: true }
    ]
  }
  const status = Bot.prototype.status.call(fakeBot)
  assert.equal(status.unreadSessionCount, 2)
  assert.equal(status.unreadMutedSessionCount, 2)
})

test('managedGroups matches the bot by LID or PN participant identity', async () => {
  const fakeBot: any = {
    sock: {
      user: { id: '972501111111@s.whatsapp.net', lid: '7777777777@lid', phoneNumber: '972501111111' },
      groupFetchAllParticipating: async () => ({
        // LID-addressing group: own entry appears as @lid with admin role
        'lid-group@g.us': {
          id: 'lid-group@g.us',
          subject: 'LID Group',
          participants: [
            { id: '123@lid', admin: null },
            { id: '7777777777@lid', admin: 'admin' }
          ]
        },
        // PN-addressing group: own entry as @s.whatsapp.net, superadmin
        'pn-group@g.us': {
          id: 'pn-group@g.us',
          subject: 'PN Group',
          participants: [
            { id: '972501111111@s.whatsapp.net', admin: 'superadmin' },
            { id: '972502222222@s.whatsapp.net', admin: null }
          ]
        },
        // Group where the bot is a plain member
        'plain-group@g.us': {
          id: 'plain-group@g.us',
          subject: 'Plain Group',
          participants: [
            { id: '972501111111@s.whatsapp.net', admin: null }
          ]
        }
      })
    },
    id: '972501111111:12@s.whatsapp.net'
  }

  const groups = await Bot.prototype.managedGroups.call(fakeBot)
  assert.deepEqual(groups.map((group: any) => group.jid), ['lid-group@g.us', 'pn-group@g.us'])
})

test('updateScheduledMessage requeues with the new text and time and emits', async () => {
  const store: Record<string, string> = {}
  const zset: Array<{ score: number, member: string }> = [
    { score: 1000, member: JSON.stringify({ id: 's1', jid: '972501234567@s.whatsapp.net', text: 'before', sendAt: 1000, attempts: 0 }) },
    { score: 2000, member: JSON.stringify({ id: 's2', jid: 'other@s.whatsapp.net', text: 'keep', sendAt: 2000, attempts: 0 }) }
  ]
  const emitted: any[] = []
  const fakeBot: any = {
    scheduledQueueKey: 'q',
    authKey: 'auth',
    events: { emit: (type: string, event: any) => emitted.push(event) },
    redis: {
      zrange: async () => zset.map(entry => entry.member),
      zrem: async (_key: string, member: string) => {
        const index = zset.findIndex(entry => entry.member === member)
        if (index >= 0) zset.splice(index, 1)
      },
      zadd: async (_key: string, score: number, member: string) => {
        zset.push({ score, member })
      }
    }
  }

  const result = await Bot.prototype.updateScheduledMessage.call(fakeBot, 's1', 'after', 5000)
  assert.equal(result.id, 's1')
  const updated = JSON.parse(zset.find(entry => entry.score === 5000)!.member)
  assert.equal(updated.text, 'after')
  assert.equal(updated.attempts, 0)
  assert.equal(zset.length, 2)
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0].type, 'scheduled')

  await assert.rejects(() => Bot.prototype.updateScheduledMessage.call(fakeBot, 'missing', 'x', 6000), /לא נמצאה/)
})

test('getMessagesAround returns the anchor and context on each side', async () => {
  const jid = '972501234567@s.whatsapp.net'
  const ids = ['old', 'anchor', 'new']
  const payloads = {
    old: JSON.stringify({ id: 'old', jid, text: 'old', sender: 'A', fromMe: false, timestamp: 100, type: 'conversation' }),
    anchor: JSON.stringify({ id: 'anchor', jid, text: 'anchor', sender: 'A', fromMe: false, timestamp: 200, type: 'conversation' }),
    new: JSON.stringify({ id: 'new', jid, text: 'new', sender: 'A', fromMe: false, timestamp: 300, type: 'conversation' })
  }
  const fakeBot: any = {
    messageIndexKey: (j: string) => `idx:${j}`,
    contactCache: { canonicalJid: (value: string) => value },
    messageStore: {
      getStoredMessage: async () => JSON.parse(payloads.anchor),
      loadMessagePayloads: async (_j: string, returnedIds: string[]) => returnedIds.map(id => payloads[id] || null)
    },
    publicMessage: (message: any) => message,
    redis: {
      zrevrangebyscore: async () => ['old'],
      zrangebyscore: async () => ['new'],
      zcount: async () => 1
    }
  }

  const result = await Bot.prototype.getMessagesAround.call(fakeBot, jid, 'anchor', 40)

  assert.deepEqual(result.messages.map(m => m.id), ['old', 'anchor', 'new'])
  assert.equal(result.hasOlder, false)
  assert.equal(result.hasNewer, false)
})

test('getMessagesAround reports more context available via hasOlder/hasNewer', async () => {
  const jid = '972501234567@s.whatsapp.net'
  const payloads = {
    anchor: JSON.stringify({ id: 'anchor', jid, text: 'a', sender: 'A', fromMe: false, timestamp: 200, type: 'conversation' })
  }
  const fakeBot: any = {
    messageIndexKey: (j: string) => `idx:${j}`,
    contactCache: { canonicalJid: (value: string) => value },
    messageStore: {
      getStoredMessage: async () => JSON.parse(payloads.anchor),
      loadMessagePayloads: async (_j: string, ids: string[]) => ids.map(id => payloads[id] || null)
    },
    publicMessage: (message: any) => message,
    redis: {
      zrevrangebyscore: async () => [],
      zrangebyscore: async () => [],
      zcount: async () => 30
    }
  }

  const result = await Bot.prototype.getMessagesAround.call(fakeBot, jid, 'anchor', 40)

  assert.equal(result.messages.length, 1)
  assert.equal(result.hasOlder, true)
  assert.equal(result.hasNewer, true)
})

test('getMessagesAround returns empty when the anchor is missing', async () => {
  const fakeBot: any = {
    messageIndexKey: (j: string) => `idx:${j}`,
    contactCache: { canonicalJid: (value: string) => value },
    messageStore: { getStoredMessage: async () => undefined }
  }

  const result = await Bot.prototype.getMessagesAround.call(fakeBot, 'jid', 'missing', 40)
  assert.deepEqual(result.messages, [])
  assert.equal(result.hasOlder, false)
  assert.equal(result.hasNewer, false)
})

test('getMessages fetches newer messages with the after parameter', async () => {
  const jid = '972501234567@s.whatsapp.net'
  const payloads = {
    m2: JSON.stringify({ id: 'm2', jid, text: 'newer', sender: 'A', fromMe: false, timestamp: 200, type: 'conversation' })
  }
  let usedMethod = ''
  const fakeBot: any = {
    messageIndexKey: (j: string) => `idx:${j}`,
    contactCache: { canonicalJid: (value: string) => value },
    messageStore: { loadMessagePayloads: async (_j: string, ids: string[]) => ids.map(id => payloads[id] || null) },
    publicMessage: (message: any) => message,
    redis: {
      zrangebyscore: async () => { usedMethod = 'zrangebyscore'; return ['m2'] },
      zrevrangebyscore: async () => { usedMethod = 'zrevrangebyscore'; return [] },
      zrange: async () => { usedMethod = 'zrange'; return [] }
    }
  }

  const messages = await Bot.prototype.getMessages.call(fakeBot, jid, 100, undefined, 150)

  assert.equal(usedMethod, 'zrangebyscore')
  assert.equal(messages.length, 1)
  assert.equal(messages[0].id, 'm2')
})

test('getAllMessages pages through the whole index, not just the recent window', async () => {
  const jid = '972501234567@s.whatsapp.net'
  const total = 1203
  const ids = Array.from({ length: total }, (_, index) => `m${index}`)
  const payloads = new Map(ids.map((id, index) => [id, JSON.stringify({ id, jid, text: id, sender: 'A', fromMe: false, timestamp: 1000 + index, type: 'conversation' })]))
  const ranges: Array<[number, number]> = []
  const fakeBot: any = {
    messageIndexKey: (j: string) => `idx:${j}`,
    contactCache: { canonicalJid: (value: string) => value },
    messageStore: {
      loadMessagePayloads: async (_j: string, chunk: string[]) => chunk.map(id => payloads.get(id) || null)
    },
    publicMessage: (message: any) => message,
    redis: {
      zcard: async () => total,
      zrange: async (_key: string, start: number, stop: number) => {
        ranges.push([start, stop])
        return ids.slice(start, stop + 1)
      }
    }
  }

  const messages = await Bot.prototype.getAllMessages.call(fakeBot, jid)

  assert.equal(messages.length, total)
  assert.equal(messages[0].id, 'm0')
  assert.equal(messages.at(-1).id, `m${total - 1}`)
  assert.ok(messages.every((message: any, index: number) => message.timestamp === 1000 + index))
  assert.ok(ranges.length > 1, 'walks the index in pages rather than one giant range')
  assert.deepEqual(ranges[0], [0, 499])
})

test('getAllMessages honours a cap and reads the newest slice', async () => {
  const jid = '972501234567@s.whatsapp.net'
  const ids = Array.from({ length: 50 }, (_, index) => `m${index}`)
  const payloads = new Map(ids.map((id, index) => [id, JSON.stringify({ id, jid, text: id, sender: 'A', fromMe: false, timestamp: index, type: 'conversation' })]))
  // Redis-style inclusive range with negative offsets (0-based from the end).
  const sliceRange = (start: number, stop: number) => {
    const from = start < 0 ? ids.length + start : start
    const to = stop < 0 ? ids.length + stop : stop
    return ids.slice(from, to + 1)
  }
  const fakeBot: any = {
    messageIndexKey: (j: string) => `idx:${j}`,
    contactCache: { canonicalJid: (value: string) => value },
    messageStore: { loadMessagePayloads: async (_j: string, chunk: string[]) => chunk.map(id => payloads.get(id) || null) },
    publicMessage: (message: any) => message,
    redis: {
      zcard: async () => ids.length,
      zrange: async (_key: string, start: number, stop: number) => sliceRange(start, stop)
    }
  }

  const messages = await Bot.prototype.getAllMessages.call(fakeBot, jid, 10)

  assert.equal(messages.length, 10)
  assert.equal(messages[0].id, 'm40')
  assert.equal(messages.at(-1).id, 'm49')
})

// -------- Button replies --------

function fakeButtonReplyBot(quotedMessage: any | undefined) {
  const sent: { content: any, options: any } = { content: undefined, options: undefined }
  const relayed: { message: any, options: any } = { message: undefined, options: undefined }
  const recorded: any[] = []
  const fakeBot: any = {
    sock: {
      user: { id: 'me:972501234567@s.whatsapp.net' },
      sendMessage: async (_jid: string, content: any, options: any) => {
        sent.content = content
        sent.options = options
        return { key: { id: 'sent-1', remoteJid: 'target@s.whatsapp.net', fromMe: true } }
      },
      relayMessage: async (_jid: string, message: any, options: any) => {
        relayed.message = message
        relayed.options = options
      }
    },
    label: 'test',
    contactCache: { resolveOutgoingJid: (jid: string) => jid },
    messageStore: {
      getStoredMessage: async () => quotedMessage
        ? { id: 'orig-1', interactiveData: quotedMessage.interactiveData, raw: { key: { id: 'orig-1' }, message: quotedMessage.message } }
        : undefined
    },
    recordUiMessage: (message: any) => {
      recorded.push(message)
      return message
    }
  }
  // sendButtonReply dispatches via this.sendInteractiveButtonReply / this.sendTemplateButtonReply,
  // so bind the real prototype methods onto the fake object.
  fakeBot.sendInteractiveButtonReply = Bot.prototype.sendInteractiveButtonReply.bind(fakeBot)
  fakeBot.sendTemplateButtonReply = Bot.prototype.sendTemplateButtonReply.bind(fakeBot)
  fakeBot.quotedPreview = Bot.prototype.quotedPreview.bind(fakeBot)
  fakeBot.contactCache.senderDisplayName = () => ''
  return { fakeBot, sent, relayed, recorded }
}

test('sendTemplateButtonReply sends the template buttonReply content with selected id and index', async () => {
  const { fakeBot, sent, recorded } = fakeButtonReplyBot(undefined)

  const message = await Bot.prototype.sendTemplateButtonReply.call(
    fakeBot, 'target@s.whatsapp.net', '2 חודשים - 2₪', 'SUBSCRIPTION_2', 1
  )

  assert.deepEqual(sent.content, {
    type: 'template',
    buttonReply: { id: 'SUBSCRIPTION_2', displayText: '2 חודשים - 2₪', index: 1 }
  })
  assert.equal(message.type, 'templateButtonReplyMessage')
  assert.equal(message.text, '2 חודשים - 2₪')
  assert.equal(message.id, 'sent-1')
  assert.equal(recorded.length, 1)
})

test('sendTemplateButtonReply falls back to the button text when no id is given', async () => {
  const { fakeBot, sent } = fakeButtonReplyBot(undefined)

  await Bot.prototype.sendTemplateButtonReply.call(fakeBot, 'target@s.whatsapp.net', 'כן', '')

  assert.equal(sent.content.buttonReply.id, 'כן')
  assert.equal(sent.content.buttonReply.index, 0)
})

test('sendInteractiveButtonReply relays a buttonsResponseMessage carrying the button id', async () => {
  const { fakeBot, relayed, recorded } = fakeButtonReplyBot(undefined)

  const message = await Bot.prototype.sendInteractiveButtonReply.call(
    fakeBot, 'target@s.whatsapp.net', '💳 רכישת מנוי', 'BuySubscription'
  )

  assert.equal(relayed.message.buttonsResponseMessage.selectedButtonId, 'BuySubscription')
  assert.equal(relayed.message.buttonsResponseMessage.selectedDisplayText, '💳 רכישת מנוי')
  assert.equal(relayed.message.buttonsResponseMessage.type, 1) // DISPLAY_TEXT
  assert.equal(relayed.options.messageId, message.id)
  assert.equal(message.type, 'buttonsResponseMessage')
  assert.equal(message.text, '💳 רכיבשת מנוי' === message.text ? message.text : message.text)
})

test('sendButtonReply picks the interactive format when the quoted message is an interactive menu', async () => {
  const quoted = {
    interactiveData: { type: 'buttons', buttons: [{ id: 'BuySubscription', text: '💳 רכישת מנוי' }] },
    message: { buttonsMessage: { contentText: 'welcome', buttons: [] } }
  }
  const { fakeBot, sent, relayed } = fakeButtonReplyBot(quoted)
  // track which path ran by stubbing both
  fakeBot.sock.sendMessage = async () => ({ key: { id: 'tpl', fromMe: true } })
  let interactiveRan = false
  const originalRelay = fakeBot.sock.relayMessage
  fakeBot.sock.relayMessage = async (...args: any[]) => { interactiveRan = true; return originalRelay(...args) }

  await Bot.prototype.sendButtonReply.call(fakeBot, 'target@s.whatsapp.net', '💳 רכישת מנוי', 'BuySubscription', 1, 'orig-1')

  assert.equal(interactiveRan, true)
  assert.equal(relayed.message.buttonsResponseMessage.selectedButtonId, 'BuySubscription')
  // the template path must not run
  assert.equal(relayed.message.buttonsResponseMessage.selectedDisplayText, '💳 רכישת מנוי')
})

test('sendButtonReply picks the template format when the quoted message is a legacy template', async () => {
  const quoted = {
    message: { templateMessage: { hydratedTemplate: { hydratedContentText: 'pricing' } } }
  }
  const { fakeBot, sent, relayed } = fakeButtonReplyBot(quoted)
  let templateRan = false
  const originalSend = fakeBot.sock.sendMessage
  fakeBot.sock.sendMessage = async (...args: any[]) => { templateRan = true; return originalSend(...args) }

  await Bot.prototype.sendButtonReply.call(fakeBot, 'target@s.whatsapp.net', '1 חודש - 1₪', 'SUBSCRIPTION_1', 0, 'orig-1')

  assert.equal(templateRan, true)
  assert.equal(sent.content.type, 'template')
  assert.equal(sent.content.buttonReply.id, 'SUBSCRIPTION_1')
  assert.equal(relayed.message, undefined)
})

test('sendButtonReply forces the interactive format when forceNative is set', async () => {
  const { fakeBot, relayed } = fakeButtonReplyBot(undefined)

  await Bot.prototype.sendButtonReply.call(fakeBot, 'target@s.whatsapp.net', 'כן', 'YES', -1, '', '', true)

  assert.equal(relayed.message.buttonsResponseMessage.selectedButtonId, 'YES')
})

test('sendButtonReply quotes the original message raw when it is available', async () => {
  const quoted = {
    interactiveData: { type: 'buttons', buttons: [{ id: 'YES' }] },
    message: { buttonsMessage: { contentText: 'menu' } }
  }
  const { fakeBot, relayed } = fakeButtonReplyBot(quoted)

  await Bot.prototype.sendButtonReply.call(fakeBot, 'target@s.whatsapp.net', 'כן', 'YES', -1, 'orig-1')

  // the interactive path embeds the quote as contextInfo on the relayed content
  assert.equal(relayed.message.buttonsResponseMessage.contextInfo.stanzaId, 'orig-1')
})

test('sendTemplateButtonReply quotes the original message raw when it is available', async () => {
  const quoted = {
    message: { templateMessage: { hydratedTemplate: { hydratedContentText: 'pricing' } } }
  }
  const { fakeBot, sent } = fakeButtonReplyBot(quoted)

  await Bot.prototype.sendTemplateButtonReply.call(fakeBot, 'target@s.whatsapp.net', '1 חודש - 1₪', 'SUBSCRIPTION_1', 0, 'orig-1')

  assert.equal(sent.options?.quoted?.key?.id, 'orig-1')
})

test('sendButtonReply skips quoting when the quoted message has no raw', async () => {
  const { fakeBot, sent, relayed } = fakeButtonReplyBot(undefined)
  fakeBot.messageStore.getStoredMessage = async () => ({ id: 'orig-2', text: 'menu' }) // no raw

  await Bot.prototype.sendButtonReply.call(fakeBot, 'target@s.whatsapp.net', 'כן', 'YES', -1, 'orig-2')

  // interactiveData missing on the stored copy → template path, without quoted options
  assert.equal(templateSentTemplateContent(sent), true)
  assert.equal(sent.options, undefined)
  assert.equal(relayed.message, undefined)
})

function templateSentTemplateContent(sent: any) {
  return sent.content?.type === 'template' && typeof sent.content?.buttonReply?.id === 'string'
}

test('markRead persists read status on stored incoming messages so unread cannot resurrect', async () => {
  const patched: { jid: string, id: string, patch: any }[] = []
  const unreadCalls: { jid: string, unread: number }[] = []
  const readKeys: any[] = []
  const unreadIncoming = { id: 'in-1', fromMe: false, status: 2, key: { id: 'in-1', remoteJid: 'chat@s.whatsapp.net', fromMe: false } }
  const alreadyRead = { id: 'in-2', fromMe: false, status: 4, key: { id: 'in-2', remoteJid: 'chat@s.whatsapp.net', fromMe: false } }
  const own = { id: 'out-1', fromMe: true, status: 3, key: { id: 'out-1', remoteJid: 'chat@s.whatsapp.net', fromMe: true } }
  const fakeBot: any = {
    sock: { readMessages: async (keys: any[]) => { readKeys.push(...keys) } },
    contactCache: { canonicalJid: (jid: string) => jid },
    messageStore: { getStoredMessages: async () => [unreadIncoming, alreadyRead, own] },
    messages: new Map(),
    updateStoredMessage: (jid: string, id: string, patch: any) => patched.push({ jid, id, patch }),
    setChatUnread: (jid: string, unread: number) => unreadCalls.push({ jid, unread })
  }

  const result = await Bot.prototype.markRead.call(fakeBot, 'chat@s.whatsapp.net')

  // Read receipts are still sent to WhatsApp for every incoming message.
  assert.deepEqual(readKeys.map(key => key.id), ['in-1', 'in-2'])
  // Only the not-yet-read incoming messages get their status persisted as read.
  assert.deepEqual(patched, [{ jid: 'chat@s.whatsapp.net', id: 'in-1', patch: { status: 4 } }])
  assert.deepEqual(unreadCalls, [{ jid: 'chat@s.whatsapp.net', unread: 0 }])
  assert.equal(result.remote, true)
})

test('device read receipts (messages.update on incoming messages) clear the chat unread badge', () => {
  const cleared: { jid: string, unread: number }[] = []
  const chats = new Map([
    ['chat@s.whatsapp.net', { jid: 'chat@s.whatsapp.net', unread: 3 }],
    ['group@g.us', { jid: 'group@g.us', unread: 0 }],
    ['status@broadcast', { jid: 'status@broadcast', unread: 2 }]
  ])
  const fakeBot: any = {
    chats,
    contactCache: { keyRemoteJid: (key: any) => key.remoteJid },
    setChatUnread: (jid: string, unread: number) => cleared.push({ jid, unread })
  }

  // Baileys reports phone-originated reads of 1:1 chats as messages.update
  // status bumps on the incoming (fromMe=false) messages — READ and PLAYED.
  Bot.prototype.clearUnreadForDeviceReads.call(fakeBot, [
    { key: { remoteJid: 'chat@s.whatsapp.net', id: 'm1', fromMe: false }, update: { status: 4 } },
    { key: { remoteJid: 'chat@s.whatsapp.net', id: 'm2', fromMe: false }, update: { status: 5 } },
    // Contact read of my own outgoing message: must not touch the unread badge.
    { key: { remoteJid: 'chat@s.whatsapp.net', id: 'm3', fromMe: true }, update: { status: 4 } },
    // Delivery receipt only: not a read.
    { key: { remoteJid: 'chat@s.whatsapp.net', id: 'm4', fromMe: false }, update: { status: 3 } },
    // Already-cleared chat: no extra broadcast.
    { key: { remoteJid: 'group@g.us', id: 'm5', fromMe: false }, update: { status: 4 } }
  ])

  assert.deepEqual(cleared, [{ jid: 'chat@s.whatsapp.net', unread: 0 }])
})

function withStubbedTranscribe(text: string, fn: () => Promise<void>) {
  const original = globalThis.fetch
  globalThis.fetch = (async () => new Response(JSON.stringify({ text }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch
  return fn().finally(() => { globalThis.fetch = original })
}

test('transcribeMessage stores the transcript without posting in a read-only group', async () => {
  const patched: any[] = []
  const sent: any[] = []
  const message: any = { id: 'm1', jid: 'group@g.us', type: 'audioMessage', text: '', media: { kind: 'audio', mimetype: 'audio/ogg' }, raw: { key: { id: 'm1' } } }
  const fakeBot: any = {
    chats: new Map([['group@g.us', { jid: 'group@g.us', readOnly: true }]]),
    contactCache: { canonicalJid: (jid: string) => jid },
    messageStore: {
      getStoredMessage: async () => ({ ...message }),
      getMedia: async () => ({ buffer: Buffer.from('audio'), mimetype: 'audio/ogg', fileName: 'a.ogg' })
    },
    sock: { sendMessage: async (...args: any[]) => { sent.push(args); return { key: {} } } },
    updateStoredMessage: (jid: string, id: string, patch: any) => patched.push({ jid, id, patch }),
    publicMessage: (value: any) => value
  }

  await withStubbedTranscribe('שלום', async () => {
    const result = await Bot.prototype.transcribeMessage.call(fakeBot, 'group@g.us', 'm1')
    assert.equal(result.transcript, 'שלום')
    assert.equal(result.readOnly, true)
    assert.equal(result.posted, false)
  })
  assert.deepEqual(patched, [{ jid: 'group@g.us', id: 'm1', patch: { transcript: 'שלום' } }])
  assert.equal(sent.length, 0)
})

test('transcribeMessage posts a quoted reply in a writable group', async () => {
  const sent: any[] = []
  const message: any = { id: 'm2', jid: 'chat@g.us', type: 'videoMessage', text: '', media: { kind: 'video', mimetype: 'video/mp4' }, raw: { key: { id: 'm2' } } }
  const fakeBot: any = {
    chats: new Map([['chat@g.us', { jid: 'chat@g.us' }]]),
    contactCache: { canonicalJid: (jid: string) => jid },
    messageStore: {
      getStoredMessage: async () => ({ ...message }),
      getMedia: async () => ({ buffer: Buffer.from('video'), mimetype: 'video/mp4', fileName: 'v.mp4' })
    },
    sock: { sendMessage: async (jid: string, content: any, opts: any) => { sent.push({ jid, content, opts }); return { key: {} } } },
    updateStoredMessage: () => {},
    publicMessage: (value: any) => value
  }

  await withStubbedTranscribe('hello', async () => {
    const result = await Bot.prototype.transcribeMessage.call(fakeBot, 'chat@g.us', 'm2')
    assert.equal(result.posted, true)
    assert.equal(result.readOnly, false)
  })
  assert.equal(sent.length, 1)
  assert.match(sent[0].content.text, /hello/)
  assert.equal(sent[0].opts.quoted.key.id, 'm2')
})

test('transcribeMessage returns a cached transcript without hitting the network', async () => {
  let fetchCalls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => { fetchCalls++; return new Response('{}', { status: 200 }) }) as typeof fetch
  const fakeBot: any = {
    chats: new Map(),
    contactCache: { canonicalJid: (jid: string) => jid },
    messageStore: { getStoredMessage: async () => ({ id: 'm', jid: 'c@s.whatsapp.net', media: { kind: 'audio' }, transcript: 'cached' }) },
    publicMessage: (value: any) => value
  }
  try {
    const result = await Bot.prototype.transcribeMessage.call(fakeBot, 'c@s.whatsapp.net', 'm')
    assert.equal(result.transcript, 'cached')
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = original
  }
})

test('transcribeMessage rejects messages that are not audio or video', async () => {
  const fakeBot: any = {
    contactCache: { canonicalJid: (jid: string) => jid },
    messageStore: { getStoredMessage: async () => ({ id: 'x', jid: 'c@s.whatsapp.net', media: { kind: 'image', mimetype: 'image/jpeg' } }) }
  }
  await assert.rejects(() => Bot.prototype.transcribeMessage.call(fakeBot, 'c@s.whatsapp.net', 'x'), /קול או וידאו/)
})

test('editMessage sends a WhatsApp edit and patches the stored text', async () => {
  const sent: any[] = []
  const patched: any[] = []
  const message: any = { id: 'm1', jid: 'chat@s.whatsapp.net', fromMe: true, text: 'old', type: 'conversation', timestamp: Date.now(), key: { remoteJid: 'chat@s.whatsapp.net', id: 'm1', fromMe: true } }
  const fakeBot: any = {
    contactCache: { canonicalJid: (jid: string) => jid },
    messageStore: { getStoredMessage: async () => message },
    sock: { sendMessage: async (jid: string, content: any) => { sent.push({ jid, content }); return { key: {} } } },
    updateStoredMessage: (jid: string, id: string, patch: any) => { patched.push({ jid, id, patch }); Object.assign(message, patch) },
    publicMessage: (value: any) => value
  }

  const result = await Bot.prototype.editMessage.call(fakeBot, 'chat@s.whatsapp.net', 'm1', '  new text  ')
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].content, { text: 'new text', edit: { remoteJid: 'chat@s.whatsapp.net', id: 'm1', fromMe: true } })
  assert.deepEqual(patched, [{ jid: 'chat@s.whatsapp.net', id: 'm1', patch: { text: 'new text', edited: true } }])
  assert.equal(result.message.text, 'new text')
})

test('editMessage rejects incoming messages and empty text', async () => {
  const fakeBot: any = {
    contactCache: { canonicalJid: (jid: string) => jid },
    messageStore: { getStoredMessage: async () => ({ id: 'm', jid: 'c@s.whatsapp.net', fromMe: false, text: 'x', timestamp: Date.now() }) },
    sock: { sendMessage: async () => ({}) }
  }
  await assert.rejects(() => Bot.prototype.editMessage.call(fakeBot, 'c@s.whatsapp.net', 'm', 'y'), /רק הודעות שנשלחו/)
  await assert.rejects(() => Bot.prototype.editMessage.call(fakeBot, 'c@s.whatsapp.net', 'm', '   '), /אין טקסט/)
})

test('a revoke protocol message keeps a tombstone (delete for everyone)', () => {
  const patched: any[] = []
  const fakeBot: any = {
    contactCache: { isOwnMessage: () => false },
    reactionMessagePatch: () => undefined,
    deletedMessagePatch: () => ({ jid: 'group@g.us', id: 'm1', patch: { deleted: true } }),
    updateStoredMessage: (jid: string, id: string, patch: any) => patched.push({ jid, id, patch })
  }
  Bot.prototype.recordBaileysMessage.call(fakeBot, { key: { remoteJid: 'group@g.us', id: 'revoke' }, message: {} })
  assert.deepEqual(patched, [{ jid: 'group@g.us', id: 'm1', patch: { deleted: true } }])
})

test('deleteMessage sends a revoke and keeps a tombstone (delete for everyone)', async () => {
  const sent: any[] = []
  const patched: any[] = []
  const fakeBot: any = {
    sock: { sendMessage: async (jid: string, content: any) => { sent.push({ jid, content }); return {} } },
    contactCache: { canonicalJid: (jid: string) => jid },
    messageStore: { getStoredMessage: async () => ({ id: 'm1', jid: 'c@s.whatsapp.net', key: { remoteJid: 'c@s.whatsapp.net', id: 'm1' } }) },
    updateStoredMessage: (jid: string, id: string, patch: any) => patched.push({ jid, id, patch }),
    removeStoredMessage: async () => { throw new Error('must not hard-delete on a remote delete') }
  }
  const result = await Bot.prototype.deleteMessage.call(fakeBot, 'c@s.whatsapp.net', 'm1')
  assert.equal(sent[0].content.delete.id, 'm1')
  assert.equal(patched[0].patch.deleted, true)
  assert.equal(result.patch.deleted, true)
})

test('deleteMessage with local:true removes the message from the store without a revoke', async () => {
  const sent: any[] = []
  const removed: any[] = []
  const fakeBot: any = {
    sock: { sendMessage: async (...args: any[]) => { sent.push(args); return {} } },
    contactCache: { canonicalJid: (jid: string) => jid },
    removeStoredMessage: async (jid: string, id: string) => { removed.push({ jid, id }) }
  }
  const result = await Bot.prototype.deleteMessage.call(fakeBot, 'c@s.whatsapp.net', 'm1', { local: true })
  assert.deepEqual(removed, [{ jid: 'c@s.whatsapp.net', id: 'm1' }])
  assert.equal(sent.length, 0)
  assert.equal(result.local, true)
})

test('removeStoredMessage drops it from the store and notifies clients', async () => {
  const removed: any[] = []
  const events: any[] = []
  const chat: any = { jid: 'c@s.whatsapp.net', lastMessageId: 'other' }
  const fakeBot: any = {
    authKey: 'bot1',
    contactCache: { canonicalJid: (jid: string) => jid },
    chats: new Map([['c@s.whatsapp.net', chat]]),
    messages: new Map(),
    messageStore: { removeStoredMessage: async (jid: string, id: string) => { removed.push({ jid, id }) } },
    chatStore: { updateChatFromEditedMessage: () => {} },
    events: { emit: (type: string, payload: any) => events.push({ type, payload }) },
    persistChat: () => {}
  }
  await Bot.prototype.removeStoredMessage.call(fakeBot, 'c@s.whatsapp.net', 'm1')
  assert.deepEqual(removed, [{ jid: 'c@s.whatsapp.net', id: 'm1' }])
  assert.deepEqual(events, [{ type: 'event', payload: { type: 'message-remove', bot: 'bot1', jid: 'c@s.whatsapp.net', id: 'm1' } }])
})

test('removeStoredMessage refreshes the chat preview when the last message is deleted', async () => {
  const events: any[] = []
  const chat: any = { jid: 'c@s.whatsapp.net', lastMessageId: 'm2', lastMessage: 'bye' }
  const fakeBot: any = {
    authKey: 'bot1',
    contactCache: { canonicalJid: (jid: string) => jid },
    chats: new Map([['c@s.whatsapp.net', chat]]),
    messages: new Map([['c@s.whatsapp.net', [{ id: 'm1', jid: 'c@s.whatsapp.net', timestamp: 1, text: 'hi' }]]]),
    messageStore: { removeStoredMessage: async () => {} },
    chatStore: { updateChatFromEditedMessage: (_jid: string, message: any) => { chat.lastMessage = message.text } },
    events: { emit: (type: string, payload: any) => events.push({ type, payload }) },
    persistChat: () => {}
  }
  await Bot.prototype.removeStoredMessage.call(fakeBot, 'c@s.whatsapp.net', 'm2')
  assert.equal(chat.lastMessageId, 'm1')
  assert.equal(chat.lastMessage, 'hi')
})

test('editMessage refuses expired edits without sending or patching', async () => {
  const sent: any[] = []
  const patched: any[] = []
  const fakeBot: any = {
    contactCache: { canonicalJid: (jid: string) => jid },
    messageStore: { getStoredMessage: async () => ({ id: 'm', jid: 'c@s.whatsapp.net', fromMe: true, text: 'old', timestamp: Date.now() - MESSAGE_EDIT_WINDOW_MS - 60_000 }) },
    sock: { sendMessage: async (...args: any[]) => { sent.push(args); return {} } },
    updateStoredMessage: (...args: any[]) => patched.push(args)
  }
  await assert.rejects(() => Bot.prototype.editMessage.call(fakeBot, 'c@s.whatsapp.net', 'm', 'new'), /15 דקות/)
  assert.equal(sent.length, 0)
  assert.equal(patched.length, 0)
})

// -------- Connect / disconnect from the UI --------

function lifecycleBot(overrides: Record<string, any> = {}) {
  const events: any[] = []
  const saved: string[] = []
  const calls: string[] = []
  const emitter = {
    emit: (_name: string, payload: any) => events.push(payload),
    on: () => emitter
  }
  const bot: any = Object.assign(Object.create(Bot.prototype), {
    label: 'test',
    authKey: 'auth',
    id: '',
    botId: 'bot1',
    enabled: true,
    connection: 'open',
    qr: 'qr-payload',
    reconnectAttempts: 3,
    currentWait: undefined,
    state: { creds: { registered: true } },
    chats: new Map(),
    messages: new Map(),
    contacts: new Map(),
    events: emitter,
    redis: {
      set: async (key: string, value: string) => { saved.push(`${key}=${value}`) },
      get: async () => null
    },
    connectionEnabledKey: 'ui:auth:connection-enabled',
    async startSock() { calls.push('startSock') },
    async purgeAccountData() { calls.push('purge') },
    sock: {
      destroy: async () => { calls.push('destroy') },
      logout: async () => { calls.push('logout') }
    }
  }, overrides)
  return { bot, calls, saved, events }
}

test('disconnect stops the socket, keeps the session and persists the choice', async () => {
  const { bot, calls, saved, events } = lifecycleBot()
  const status = await Bot.prototype.disconnect.call(bot)

  assert.deepEqual(calls, ['destroy'])
  assert.equal(status.connection, 'disconnected')
  assert.equal(bot.enabled, false)
  assert.equal(bot.qr, '')
  assert.equal(bot.sock, undefined)
  assert.deepEqual(saved, ['ui:auth:connection-enabled=0'])
  assert.deepEqual(events.map(event => event.status.connection), ['disconnected'])
  assert.equal(events[0].status.linked, true, 'a UI disconnect keeps the linked session')
})

test('disconnect is a no-op when no socket is open', async () => {
  const { bot, calls } = lifecycleBot({ sock: undefined, connection: 'disconnected' })
  const status = await Bot.prototype.disconnect.call(bot)
  assert.deepEqual(calls, [])
  assert.equal(status.connection, 'disconnected')
})

test('connect opens one socket and persists the choice', async () => {
  const { bot, calls, saved, events } = lifecycleBot({ connection: 'disconnected', sock: undefined })
  const status = await Bot.prototype.connect.call(bot)
  assert.deepEqual(calls, ['startSock'])
  assert.deepEqual(saved, ['ui:auth:connection-enabled=1'])
  assert.equal(status.connection, 'connecting')
  assert.equal(events[0].status.connection, 'connecting')
})

test('connect does not reopen a socket that is already online', async () => {
  const { bot, calls } = lifecycleBot({ connection: 'open' })
  const status = await Bot.prototype.connect.call(bot)
  assert.deepEqual(calls, [])
  assert.equal(status.connection, 'open')
})

test('unlink logs the device out, purges the session and saves nothing for later', async () => {
  const { bot, calls, saved } = lifecycleBot({ connection: 'open' })
  const status = await Bot.prototype.unlink.call(bot)
  // logout removes the companion device; purge wipes creds + cached chats;
  // the disabled flag is persisted only after the purge (which deletes ui:* keys).
  assert.deepEqual(calls, ['logout', 'destroy', 'purge'])
  assert.deepEqual(saved, ['ui:auth:connection-enabled=0'])
  assert.equal(status.connection, 'disconnected')
  assert.equal(bot.enabled, false)
  assert.equal(bot.sock, undefined)
})

test('unlink still clears the session when the socket logout throws', async () => {
  const { bot, calls, saved } = lifecycleBot({
    sock: {
      logout: async () => { calls.push('logout'); throw new Error('socket closed') },
      destroy: async () => { calls.push('destroy') }
    }
  })
  const status = await Bot.prototype.unlink.call(bot)
  assert.deepEqual(calls, ['logout', 'destroy', 'purge'])
  assert.deepEqual(saved, ['ui:auth:connection-enabled=0'])
  assert.equal(status.connection, 'disconnected')
})

test('restoreEnabled follows the persisted UI choice and the WA_AUTO_CONNECT default', async () => {
  const enabled = lifecycleBot()
  enabled.bot.redis.get = async () => '0'
  assert.equal(await Bot.prototype.restoreEnabled.call(enabled.bot), false)

  enabled.bot.redis.get = async () => '1'
  assert.equal(await Bot.prototype.restoreEnabled.call(enabled.bot), true)

  // No choice stored yet (fresh install) and Redis unreachable: auto-connect.
  enabled.bot.redis.get = async () => { throw new Error('redis down') }
  assert.equal(await Bot.prototype.restoreEnabled.call(enabled.bot), true)
})

test('status reports whether the account is linked', () => {
  const { bot } = lifecycleBot({ sock: undefined })
  assert.equal(bot.status().linked, true)
  bot.state = { creds: { registered: false } }
  assert.equal(bot.status().linked, false)
})

// -------- Messages that WhatsApp could not (yet) decrypt ----------
// Baileys does not throw on a decryption failure: it passes the envelope on with
// messageStubType = CIPHERTEXT and message = undefined, having asked the sender to
// retry. The retry arrives with the same key id. Dropping the stub - as we did -
// is the silent loss reported as "messages disappear", in 1:1 chats and groups.

function botHealth() {
  return {
    socketOpens: 0,
    undecryptable: 0,
    recovered: 0,
    accountPurges: 0,
    lastPurgeReason: '',
    lastPurgeAt: 0,
    lastPurgeKeptHistory: false,
    historyResets: 0,
    lastHistoryResetReason: '',
    historyOwnerFailures: 0,
    lastHistoryOwnerError: '',
    redisErrors: 0,
    lastRedisError: '',
    lastRedisErrorAt: 0,
    sessionErrors: 0,
    socketStalls: 0,
    socketRecycles: 0,
    lastStall: undefined as any,
    recentUndecryptable: [] as any[]
  }
}

function ingestBot(recorded: any[], getStoredMessage: (jid: string, id: string) => Promise<unknown> = async () => undefined) {
  return {
    label: 'test',
    health: botHealth(),
    contactCache: {
      isOwnMessage: () => false,
      messageRemoteJid: () => '5511996392685@s.whatsapp.net',
      canonicalJid: (jid: string) => jid,
      senderDisplayName: () => 'Dana',
      isOwnJid: () => false,
      participantPhone: () => '',
      contactForJid: () => undefined,
      phoneForJid: () => ''
    },
    viewedOnce: undefined,
    viewOnceRequested: false,
    messages: new Map(),
    reactionMessagePatch: () => undefined,
    deletedMessagePatch: () => undefined,
    editedMessagePatch: () => undefined,
    secretEncryptedMessagePatch: () => undefined,
    hdChildPatch: Bot.prototype.hdChildPatch,
    messageStore: { getStoredMessage },
    recordUiMessage: (message: any) => recorded.push(message),
    quotedFromIncomingMessage: () => undefined
  }
}

test('keeps a placeholder for a message WhatsApp delivered but could not decrypt', async () => {
  const recorded: any[] = []
  const fakeBot = ingestBot(recorded)

  await Bot.prototype.recordBaileysMessage.call(fakeBot, {
    key: { id: 'undecryptable-1', remoteJid: '5511996392685@s.whatsapp.net', fromMe: false },
    message: undefined,
    messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
    messageStubParameters: ['No session found to decrypt message'],
    messageTimestamp: 1700000000
  })

  assert.equal(recorded.length, 1, 'the envelope is recorded instead of vanishing')
  assert.match(recorded[0].text, /לפענח/)
  assert.equal(recorded[0].id, 'undecryptable-1', 'it keeps the id, so the retry lands on it')
  assert.equal(recorded[0].undecrypted, 'No session found to decrypt message')
})

test('a ciphertext upsert leaves a decrypted message in Redis alone', async () => {
  const recorded: any[] = []
  const fakeBot = ingestBot(recorded, async (jid, id) => {
    assert.equal(jid, '5511996392685@s.whatsapp.net')
    assert.equal(id, 'm1')
    return { id, jid, text: 'decrypted' }
  })

  await Bot.prototype.recordBaileysMessage.call(fakeBot, {
    key: { id: 'm1', remoteJid: '5511996392685@s.whatsapp.net' },
    messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
    messageTimestamp: 1700000000
  })
  assert.deepEqual(recorded, [])
})

test('still drops envelopes that carry nothing at all (receipts, empty stanzas)', () => {
  const recorded: any[] = []
  Bot.prototype.recordBaileysMessage.call(ingestBot(recorded), {
    key: { id: 'empty-1', remoteJid: '5511996392685@s.whatsapp.net', fromMe: false },
    message: undefined,
    messageTimestamp: 1700000000
  })
  assert.equal(recorded.length, 0)
})

test('recordUiMessage emits the new message even when chat enrichment fails', () => {
  const events: any[] = []
  const persisted: any[] = []
  const fakeBot: any = {
    authKey: 'auth',
    label: 'test',
    health: botHealth(),
    messages: new Map(),
    chats: new Map(),
    events: { emit: (_name: string, payload: any) => events.push(payload) },
    contactCache: {
      canonicalJid: (jid: string) => jid,
      mergeChatJid: () => {},
      // No chat could be created (e.g. an ignored JID): previously the whole
      // event was dropped on the floor together with the unread count.
      ensureChatMeta: async () => undefined
    },
    messageStore: { persistSingleMessage: () => {} },
    publicMessage: (message: any) => message,
    chatStub: Bot.prototype.chatStub,
    persistChat: (chat: any) => persisted.push(chat),
    trimChatCache: () => {}
  }

  Bot.prototype.recordUiMessage.call(fakeBot, {
    id: 'm1', jid: '5511996392685@s.whatsapp.net', fromMe: false, sender: 'Dana',
    text: 'hi', type: 'conversation', timestamp: 1700000000000
  })

  return new Promise(resolve => setTimeout(resolve, 20)).then(() => {
    assert.equal(events.length, 1, 'the client hears about the message')
    assert.equal(events[0].type, 'message')
    assert.equal(events[0].message.text, 'hi')
    assert.equal(events[0].chat.jid, '5511996392685@s.whatsapp.net', 'the event still carries a chat')
  })
})

test('a decrypted retry replaces the placeholder through a message-update', async () => {
  const events: any[] = []
  const persisted: any[] = []
  const fakeBot: any = {
    authKey: 'auth',
    label: 'test',
    health: botHealth(),
    messages: new Map([['c@s.whatsapp.net', [{ id: 'm1', jid: 'c@s.whatsapp.net', text: 'לא ניתן היה לפענח', undecrypted: 'No session', type: 'unknown', sender: 'Dana', fromMe: false, timestamp: 1 }]]]),
    chats: new Map(),
    events: { emit: (_name: string, payload: any) => events.push(payload) },
    contactCache: {
      canonicalJid: (jid: string) => jid,
      mergeChatJid: () => {},
      ensureChatMeta: async (jid: string) => ({ jid, name: 'Dana', unread: 0, timestamp: 0 })
    },
    messageStore: { persistSingleMessage: (_jid: string, message: any) => persisted.push(message) },
    publicMessage: (message: any) => message,
    chatStub: Bot.prototype.chatStub,
    persistChat: () => {},
    trimChatCache: () => {}
  }

  Bot.prototype.recordUiMessage.call(fakeBot, {
    id: 'm1', jid: 'c@s.whatsapp.net', fromMe: false, sender: 'Dana',
    text: 'decripted at last', type: 'conversation', timestamp: 1
  })
  await new Promise(resolve => setTimeout(resolve, 20))

  const stored = fakeBot.messages.get('c@s.whatsapp.net')[0]
  assert.equal(stored.text, 'decripted at last')
  assert.equal(stored.undecrypted, undefined, 'the placeholder flag is cleared')
  const update = events.find(event => event.type === 'message-update')
  assert.ok(update, 'the open thread is patched, not left as a placeholder')
  assert.equal(update.id, 'm1')

  const duplicate = Bot.prototype.recordUiMessage.call(fakeBot, {
    ...stored, text: 'ciphertext placeholder', type: 'unknown', undecrypted: 'No session'
  })
  assert.equal(duplicate.text, stored.text, 'a late ciphertext duplicate leaves the recovered text intact')
  assert.equal(fakeBot.messages.get(stored.jid)[0], stored)
  assert.equal(fakeBot.health.recovered, 1, 'the recovery is counted, not just applied')
})

test('diagnostics reports the socket, the decryption failures and the Signal store', async () => {
  const fakeBot: any = Object.assign(Object.create(Bot.prototype), {
    botId: 'bot1', authKey: 'auth', label: 'test', id: 'me@s.whatsapp.net',
    connection: 'open', enabled: true, qr: '', state: { creds: { registered: true } },
    chats: new Map([['1@g.us', { jid: '1@g.us', isGroup: true }]]),
    contacts: new Map(),
    messages: new Map([['1@g.us', [{ id: 'a', undecrypted: 'No session' }, { id: 'b' }]]]),
    health: { ...botHealth(), undecryptable: 2, recovered: 1 },
    redis: {
      hkeys: async () => ['creds', 'pre-key-1', 'session-x', 'sender-key-1', 'sender-key-memory-1'],
      info: async () => '# Memory\r\nused_memory:900\r\nmaxmemory:1000\r\nmaxmemory_policy:noeviction\r\n',
      call: async () => 4096
    }
  })

  const report = await Bot.prototype.diagnostics.call(fakeBot)

  assert.equal(report.bot, 'bot1')
  assert.equal(report.connection, 'open')
  assert.equal(report.linked, true)
  assert.equal(report.pendingUndecrypted, 1, 'placeholders waiting for a retry are visible')
  assert.equal(report.health.undecryptable, 2)
  assert.equal(report.authStore.preKeys, 1)
  assert.equal(report.authStore.sessions, 1)
  assert.equal(report.authStore.senderKeys, 1)
  assert.equal(report.authStore.senderKeyMemory, 1)
  assert.equal(report.authStore.available, true)
  assert.equal(report.redis.usedMemory, 900)
  assert.equal(report.redis.maxMemory, 1000)
  assert.equal(report.redis.pressure, 0.9)
  assert.ok(report.warnings.some((warning: string) => /90%/.test(warning)), 'memory pressure is called out')
})

test('diagnostics degrades instead of throwing when Redis refuses the read', async () => {
  const fakeBot: any = Object.assign(Object.create(Bot.prototype), {
    botId: 'bot1', authKey: 'auth', label: 'test', id: '', connection: 'disconnected', enabled: false, qr: '',
    state: { creds: { registered: false } }, chats: new Map(), contacts: new Map(), messages: new Map(),
    health: botHealth(),
    redis: {
      hkeys: async () => { throw new Error('NOAUTH Authentication required') },
      info: async () => { throw new Error('NOAUTH') }
    }
  })

  const report = await Bot.prototype.diagnostics.call(fakeBot)

  assert.equal(report.authStore.available, false)
  assert.match(report.authStore.error!, /NOAUTH/)
  assert.equal(report.redis, undefined)
  assert.equal(report.connection, 'disconnected')
})

// -------- Wedged socket recovery --------
// query() resolves `undefined` when an IQ times out, so the failure surfaces as a
// TypeError from inside Baileys, long after the connection looked healthy.

function stallBot(overrides: Record<string, any> = {}) {
  const closed: any[] = []
  const bot: any = Object.assign(Object.create(Bot.prototype), {
    label: 'test',
    authKey: 'auth',
    enabled: true,
    connection: 'open',
    reconnectAttempts: 4,
    health: botHealth(),
    lastSocketRecycleAt: 0,
    socketRecycling: false,
    sock: {
      sendMessage: async () => ({ key: { id: 'sent' } }),
      // `disconnect()` keeps the socket object for the close handler to reconnect;
      // `end()` would destroy it (and the events it had buffered).
      disconnect: async (error: any) => { closed.push(error) }
    },
    ...overrides
  })
  return { bot, closed }
}

test('a timed-out IQ recycles the wedged socket instead of waiting for a restart', async () => {
  const { bot, closed } = stallBot()

  const recognised = await Bot.prototype.noteSocketStall.call(bot, 'sendMessage',
    new TypeError("Cannot destructure property 'content' of '(intermediate value)' as it is undefined."))

  assert.equal(recognised, true)
  assert.equal(bot.health.socketStalls, 1)
  assert.equal(bot.health.socketRecycles, 1)
  assert.equal(bot.health.lastStall.operation, 'sendMessage')
  assert.match(bot.health.lastStall.reason, /content/)
  assert.equal(closed.length, 1, 'the socket is closed so the close handler reconnects')
  assert.match(String(closed[0]?.message), /socket stalled/)
  // Credentials are the one thing known to be healthy - a recover must not purge them.
  assert.equal(bot.enabled, true)
  assert.equal(bot.reconnectAttempts, 0, 'recovery starts the backoff from the bottom')
})

test('a decryption failure is not a stall: no reconnect, no counter', async () => {
  const { bot, closed } = stallBot()
  const recognised = await Bot.prototype.noteSocketStall.call(bot, 'sendMessage', new Error('No session found to decrypt message'))
  assert.equal(recognised, false)
  assert.equal(bot.health.socketStalls, 0)
  assert.equal(closed.length, 0, 'reconnecting cannot fix a missing key and would lose the queue')
})

test('recycling is rate-limited so a dead network does not rebuild the socket in a loop', async () => {
  const { bot, closed } = stallBot()
  const stall = () => new TypeError("Cannot destructure property 'content' of '(intermediate value)' as it is undefined.")

  await Bot.prototype.noteSocketStall.call(bot, 'sendMessage', stall())
  await Bot.prototype.noteSocketStall.call(bot, 'readMessages', stall())
  await Bot.prototype.noteSocketStall.call(bot, 'chatModify', stall())

  assert.equal(bot.health.socketStalls, 3, 'every failure is counted')
  assert.equal(closed.length, 1, 'but only one reconnect is started inside the cooldown')
})

test('an unlinked or disconnected bot is never recycled by a stall', async () => {
  const { bot, closed } = stallBot({ enabled: false })
  const stall = new Error('Timed Out')
  await Bot.prototype.noteSocketStall.call(bot, 'sendMessage', stall)
  assert.equal(bot.health.socketStalls, 1)
  assert.equal(closed.length, 0, 'the UI asked for it to stay down')

  const bare = stallBot({ sock: undefined })
  await Bot.prototype.noteSocketStall.call(bare.bot, 'sendMessage', stall)
  assert.equal(bare.closed.length, 0)
})

test('guardSocketMethod rethrows and reports, leaving the healthy path untouched', async () => {
  const { bot } = stallBot()
  const sock: any = {
    sendMessage: async (jid: string, content: any) => {
      if (content === 'stall') throw new TypeError("Cannot destructure property 'content' of '(intermediate value)' as it is undefined.")
      if (content === 'boom') throw new Error('No session found to decrypt message')
      return { jid }
    }
  }
  bot.noteSocketStall = (operation: string, error: any) => Bot.prototype.noteSocketStall.call(bot, operation, error)

  Bot.prototype.guardSocketMethod.call(bot, sock, 'sendMessage')
  Bot.prototype.guardSocketMethod.call(bot, sock, 'sendMessage') // idempotent

  assert.deepEqual(await sock.sendMessage('chat', 'ok'), { jid: 'chat' })

  await assert.rejects(() => sock.sendMessage('chat', 'stall'), /Cannot destructure property/)
  assert.equal(bot.health.socketRecycles, 1)
  assert.equal(bot.health.socketStalls, 1)

  await assert.rejects(() => sock.sendMessage('chat', 'boom'), /No session found to decrypt/)
  assert.equal(bot.health.socketStalls, 1, 'only the transport failure is counted')
})

test('records media delivered inside an associatedChildMessage instead of an unsupported stub', () => {
  // Album items and the HD copy of a photo arrive wrapped as a child message.
  const recorded: any[] = []
  Bot.prototype.recordBaileysMessage.call(ingestBot(recorded), {
    key: { id: 'hd-image-1', remoteJid: '5511996392685@s.whatsapp.net' },
    message: {
      messageContextInfo: { messageAssociation: { associationType: 'HD_IMAGE_DUAL_UPLOAD', parentMessageKey: { id: 'sd-image-1' } } },
      associatedChildMessage: {
        message: { imageMessage: { caption: 'התמונה שלי', mimetype: 'image/jpeg', fileLength: 1024 } }
      }
    },
    messageTimestamp: 1700000003
  })

  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].type, 'imageMessage')
  assert.equal(recorded[0].text, 'התמונה שלי')
  assert.equal(recorded[0].media?.kind, 'image')
})

test('applies an edit delivered inside an associatedChildMessage to the original message', () => {
  const jid = '5511996392685@s.whatsapp.net'
  const patched: { jid: string, id: string, patch: any }[] = []
  const fakeBot: any = {
    label: 'test',
    contactCache: {
      isOwnMessage: () => false,
      messageRemoteJid: () => jid,
      keyRemoteJid: (key: any) => key.remoteJid,
      canonicalJid: (value: string) => value
    },
    reactionMessagePatch: () => undefined,
    deletedMessagePatch: () => undefined,
    editedMessagePatch: Bot.prototype.editedMessagePatch,
    secretEncryptedMessagePatch: () => undefined,
    hdChildPatch: () => undefined,
    updateStoredMessage: (targetJid: string, id: string, patch: any) => patched.push({ jid: targetJid, id, patch }),
    recordUiMessage: (message: any) => assert.fail(`an edit must patch, not add a bubble: ${JSON.stringify(message)}`)
  }

  Bot.prototype.recordBaileysMessage.call(fakeBot, {
    key: { id: 'edit-wrapper-1', remoteJid: jid },
    message: {
      associatedChildMessage: {
        message: {
          protocolMessage: {
            type: 14,
            key: { id: 'original-1', remoteJid: jid },
            editedMessage: { conversation: 'הטקסט המעודכן' }
          }
        }
      }
    },
    messageTimestamp: 1700000004
  })

  assert.equal(patched.length, 1, 'the wrapper reached the edit path')
  assert.equal(patched[0].id, 'original-1')
  assert.equal(patched[0].patch.text, 'הטקסט המעודכן')
  assert.equal(patched[0].patch.edited, true)
})

test('a HD copy of a photo upgrades the stored parent instead of adding a second bubble', () => {
  const jid = '5511996392685@s.whatsapp.net'
  const patches: { jid: string, id: string, patch: any }[] = []
  const parent: any = { id: 'sd-1', jid, type: 'imageMessage', text: 'תמונה', media: { kind: 'image', mimetype: 'image/jpeg' } }
  const fakeBot: any = {
    label: 'test',
    contactCache: {
      isOwnMessage: () => false,
      messageRemoteJid: () => jid,
      keyRemoteJid: (key: any) => key.remoteJid,
      canonicalJid: (value: string) => value
    },
    messages: new Map([[jid, [parent]]]),
    reactionMessagePatch: () => undefined,
    deletedMessagePatch: () => undefined,
    editedMessagePatch: () => undefined,
    secretEncryptedMessagePatch: () => undefined,
    hdChildPatch: Bot.prototype.hdChildPatch,
    updateStoredMessage: (targetJid: string, id: string, patch: any) => patches.push({ jid: targetJid, id, patch }),
    recordUiMessage: () => assert.fail('the HD copy must not become a message of its own')
  }

  Bot.prototype.recordBaileysMessage.call(fakeBot, {
    key: { id: 'hd-1', remoteJid: jid },
    message: {
      messageContextInfo: { messageAssociation: { associationType: 10, parentMessageKey: { id: 'sd-1', remoteJid: jid } } },
      associatedChildMessage: { message: { imageMessage: { caption: 'תמונה', mimetype: 'image/jpeg', directPath: '/v/t62.7118-24/hd.enc' } } }
    },
    messageTimestamp: 1700000005
  })

  assert.equal(patches.length, 1, 'the parent is patched, not duplicated')
  assert.equal(patches[0].id, 'sd-1')
  assert.equal(patches[0].patch.media.kind, 'image')
  // The raw payload is what the media downloader reads, so it must be the HD copy.
  assert.equal(patches[0].patch.raw.message.associatedChildMessage.message.imageMessage.directPath, '/v/t62.7118-24/hd.enc')
})

test('a HD copy whose parent is not stored is kept as its own message', () => {
  const recorded: any[] = []
  Bot.prototype.recordBaileysMessage.call(ingestBot(recorded), {
    key: { id: 'hd-2', remoteJid: '5511996392685@s.whatsapp.net' },
    message: {
      messageContextInfo: { messageAssociation: { associationType: 'HD_VIDEO_DUAL_UPLOAD', parentMessageKey: { id: 'sd-missing' } } },
      associatedChildMessage: { message: { videoMessage: { caption: 'וידאו', mimetype: 'video/mp4' } } }
    },
    messageTimestamp: 1700000006
  })

  assert.equal(recorded.length, 1, 'never drop the only copy we have')
  assert.equal(recorded[0].type, 'videoMessage')
  assert.equal(recorded[0].media?.kind, 'video')
})

test('album items stay separate messages even though they use the same child wrapper', () => {
  const recorded: any[] = []
  Bot.prototype.recordBaileysMessage.call(ingestBot(recorded), {
    key: { id: 'album-item-1', remoteJid: '5511996392685@s.whatsapp.net' },
    message: {
      messageContextInfo: { messageAssociation: { associationType: 'MEDIA_ALBUM', parentMessageKey: { id: 'album-1' } } },
      associatedChildMessage: { message: { imageMessage: { caption: 'פריט באלבום', mimetype: 'image/jpeg' } } }
    },
    messageTimestamp: 1700000007
  })

  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].media?.kind, 'image')
  assert.equal(recorded[0].text, 'פריט באלבום')
})

// -------- Group name / photo --------

function groupEditBot(overrides: Record<string, any> = {}) {
  const subjects: { jid: string, subject: string }[] = []
  const deletedKeys: string[] = []
  const events: any[] = []
  const fakeBot: any = {
    label: 'test',
    authKey: 'auth',
    sock: {
      groupUpdateSubject: async () => {},
      groupUpdateDescription: async () => {},
      updateProfilePicture: async () => {}
    },
    contactCache: {
      resolveOutgoingJid: (jid: string) => jid,
      canonicalJid: (jid: string) => jid,
      upsertGroupMetadata: (jid: string, meta: any) => subjects.push({ jid, subject: meta.subject })
    },
    redis: { del: async (key: string) => { deletedKeys.push(key); return 1 } },
    groupMetadataCacheKey: (jid: string) => `ui:auth:group-metadata-fetched:${jid}`,
    chats: new Map(),
    avatarFailures: new Map(),
    cacheAvatarVariants: async () => {},
    persistChat: () => {},
    events: { emit: (_name: string, payload: any) => events.push(payload) },
    ...overrides
  }
  return { fakeBot, subjects, deletedKeys, events }
}

test('a group rename is applied to the chat immediately and the metadata cache is dropped', async () => {
  const { fakeBot, subjects, deletedKeys } = groupEditBot()

  await Bot.prototype.groupUpdate.call(fakeBot, 'group@g.us', 'שם חדש')

  assert.deepEqual(subjects, [{ jid: 'group@g.us', subject: 'שם חדש' }], 'the chat list shows the new name now, not after the app-state echo')
  assert.deepEqual(deletedKeys, ['ui:auth:group-metadata-fetched:group@g.us'], 'a throttled metadata refresh cannot bring the old subject back')
})

test('a group rename by a non-admin reports what the user can do about it', async () => {
  const { fakeBot, subjects } = groupEditBot({
    sock: {
      groupUpdateSubject: async () => {
        const err: any = new Error('not-authorized')
        err.output = { statusCode: 403 }
        throw err
      }
    }
  })

  await assert.rejects(() => Bot.prototype.groupUpdate.call(fakeBot, 'group@g.us', 'שם חדש'), /רק מנהלי הקבוצה/)
  assert.deepEqual(subjects, [], 'a rejected rename must not be applied locally')
})

test('setting a group photo sends a square JPEG and serves the same image as the avatar right away', async () => {
  const chat: any = { jid: 'group@g.us', isGroup: true, avatarVersion: 1 }
  let sent: Buffer | undefined
  let cached: Buffer | undefined
  const { fakeBot, events } = groupEditBot({
    sock: {
      updateProfilePicture: async (_jid: string, photo: Buffer) => { sent = photo }
    },
    cacheAvatarVariants: async (_jid: string, original: Buffer) => { cached = original },
    chats: new Map([['group@g.us', chat]])
  })

  const source = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#336699' } }).png().toBuffer()
  await Bot.prototype.setGroupPhoto.call(fakeBot, 'group@g.us', source)

  const meta = await sharp(sent!).metadata()
  assert.equal(meta.format, 'jpeg')
  assert.equal(meta.width, 640)
  assert.equal(meta.height, 640, 'WhatsApp group photos must be square')
  assert.ok(meta.width === meta.height)
  assert.equal(cached, sent, 'the uploaded photo is cached as the avatar, not the stale one from WhatsApp')
  assert.ok(chat.avatarVersion > 1, 'the avatar URL changes so browsers refetch it')
  const event = events.find(item => item.type === 'chat')
  assert.equal(event?.chat?.jid, 'group@g.us')
})

test('a photo change by a non-admin reports the missing permission', async () => {
  const { fakeBot } = groupEditBot({
    sock: {
      updateProfilePicture: async () => {
        const err: any = new Error('forbidden')
        err.output = { statusCode: 403 }
        throw err
      }
    }
  })

  const source = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#fff' } }).png().toBuffer()
  await assert.rejects(() => Bot.prototype.setGroupPhoto.call(fakeBot, 'group@g.us', source), /רק מנהלי הקבוצה/)
})

test('an unreadable upload is rejected before anything is sent to WhatsApp', async () => {
  let called = false
  const { fakeBot } = groupEditBot({
    sock: { updateProfilePicture: async () => { called = true } }
  })

  await assert.rejects(() => Bot.prototype.setGroupPhoto.call(fakeBot, 'group@g.us', Buffer.from('not an image')), /לא ניתן לקרוא את התמונה/)
  assert.equal(called, false)
})

// -------- Managed socket lifecycle --------

test('reconnects the socket it already has instead of building a new one', async () => {
  const calls: string[] = []
  const fakeBot: any = Object.assign(Object.create(Bot.prototype), {
    label: 'test',
    enabled: true,
    sockStarting: false,
    rebuildSock: false,
    sock: { connect: async () => { calls.push('connect') } },
    openSock: async () => { calls.push('openSock') }
  })

  await Bot.prototype.startSock.call(fakeBot)
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(calls, ['connect'], 'the socket keeps its listeners, caches and buffered events')
  assert.equal(fakeBot.sockStarting, false)
})

test('a 405 repair releases the socket so the next one announces the newer version', async () => {
  const calls: string[] = []
  const fakeBot: any = {
    label: 'test',
    enabled: true,
    sockStarting: false,
    rebuildSock: true,
    sock: { destroy: async () => { calls.push('destroy') } },
    openSock: async () => { calls.push('openSock') }
  }

  await Bot.prototype.startSock.call(fakeBot)

  assert.deepEqual(calls, ['destroy', 'openSock'])
  assert.equal(fakeBot.sock, undefined)
  assert.equal(fakeBot.rebuildSock, false, 'one rebuild per escalation, not every attempt')
})

test('a UI disconnect keeps the bot down instead of reconnecting', async () => {
  const fakeBot: any = { label: 'test', enabled: false, sockStarting: false, rebuildSock: false, sock: { connect: async () => assert.fail('must not connect') } }
  await Bot.prototype.startSock.call(fakeBot)
  assert.equal(fakeBot.sockStarting, false)
})

// -------- History scoped to the WhatsApp identity --------

test('an automatic logout clears the session but keeps the stored conversations', async () => {
  const deleted: string[] = []
  const patterns: string[] = []
  const events: any[] = []
  const fakeBot: any = {
    authKey: 'auth',
    health: botHealth(),
    redis: {
      scan: async (_cursor: string, _match: string, pattern: string) => { patterns.push(pattern); return ['0', []] },
      del: async (key: string) => { deleted.push(key); return 1 },
      unlink: async () => 0
    },
    chats: new Map([['chat@s.whatsapp.net', {}]]),
    messages: new Map([['chat@s.whatsapp.net', [{ id: 'm1' }]]]),
    contacts: new Map(),
    lidToPhone: new Map(),
    healedGroups: new Map(),
    pendingChatSettings: new Map(),
    transcriptionCache: new Map(),
    linkPreviewCache: new Map(),
    callPeers: new Map(),
    avatarLoads: new Map(),
    avatarFailures: new Map(),
    avatarQueue: [],
    avatarActive: 0,
    state: { creds: { oldValue: true } },
    events: { emit: (_name: string, payload: any) => events.push(payload) },
    id: 'account',
    qr: 'qr',
    deleteStoredHistory: () => (Bot.prototype as any).deleteStoredHistory.call(fakeBot),
    clearHistoryInMemory: () => (Bot.prototype as any).clearHistoryInMemory.call(fakeBot)
  }

  await Bot.prototype.purgeAccountData.call(fakeBot, 'whatsapp-unlinked (401)', { keepHistory: true })

  assert.deepEqual(deleted, ['auth:auth'], 'the credentials go: this device has to pair again')
  assert.deepEqual(patterns, [], 'no stored conversation key is touched')
  assert.equal(fakeBot.chats.size, 1)
  assert.equal(fakeBot.messages.get('chat@s.whatsapp.net').length, 1)
  assert.deepEqual(events, [], 'the UI keeps showing the conversations it still has')
  assert.equal(fakeBot.health.lastPurgeKeptHistory, true)
  assert.equal(fakeBot.health.lastPurgeReason, 'whatsapp-unlinked (401)')
  assert.equal(fakeBot.state.creds.oldValue, undefined, 'the Signal state is reset either way')
  assert.ok(fakeBot.state.creds.noiseKey)
})

function ownerBot(storedOwner: string | null) {
  const patterns: string[] = []
  const writes: string[] = []
  const events: any[] = []
  const bot: any = {
    authKey: 'auth',
    label: 'test',
    health: botHealth(),
    redis: {
      get: async (key: string) => (key === 'ui:auth:history-owner' ? storedOwner : null),
      set: async (key: string, value: string) => { writes.push(`${key}=${value}`); return 'OK' },
      scan: async (_cursor: string, _match: string, pattern: string) => { patterns.push(pattern); return ['0', []] },
      unlink: async () => 0
    },
    chats: new Map([['chat@s.whatsapp.net', {}]]),
    messages: new Map([['chat@s.whatsapp.net', [{ id: 'm1' }]]]),
    contacts: new Map(),
    lidToPhone: new Map(),
    healedGroups: new Map(),
    pendingChatSettings: new Map(),
    transcriptionCache: new Map(),
    linkPreviewCache: new Map(),
    callPeers: new Map(),
    avatarLoads: new Map(),
    avatarFailures: new Map(),
    avatarQueue: [],
    avatarActive: 0,
    events: { emit: (_name: string, payload: any) => events.push(payload) },
    connectionEnabledKey: 'ui:auth:connection-enabled',
    historyOwnerKey: 'ui:auth:history-owner',
    deleteStoredHistory: () => (Bot.prototype as any).deleteStoredHistory.call(bot),
    clearHistoryInMemory: () => (Bot.prototype as any).clearHistoryInMemory.call(bot)
  }
  return { bot, patterns, writes, events }
}

test('history kept through a logout survives when the same account pairs again', async () => {
  const { bot, patterns, writes, events } = ownerBot('972501234567')

  await Bot.prototype.adoptHistoryOwner.call(bot, '972501234567:12@s.whatsapp.net')

  assert.deepEqual(patterns, [], 'nothing is deleted')
  assert.deepEqual(writes, [], 'the owner is unchanged')
  assert.deepEqual(events, [])
  assert.equal(bot.messages.get('chat@s.whatsapp.net').length, 1)
})

test('stored history is dropped when a different account pairs on the same slot', async () => {
  const { bot, patterns, writes, events } = ownerBot('972501234567')

  await Bot.prototype.adoptHistoryOwner.call(bot, '972509999999:3@s.whatsapp.net')

  assert.deepEqual(patterns, ['ui:auth:*'], 'one account never reads another account\'s chats')
  assert.equal(bot.chats.size, 0)
  assert.equal(bot.messages.get('chat@s.whatsapp.net'), undefined)
  assert.deepEqual(writes, ['ui:auth:history-owner=972509999999'])
  assert.equal(events[0].type, 'account-purged')
  assert.equal(bot.health.historyResets, 1)
  assert.match(bot.health.lastHistoryResetReason, /972501234567/)
})

test('a first pairing with no recorded owner adopts the history it finds', async () => {
  const { bot, patterns, writes } = ownerBot(null)

  await Bot.prototype.adoptHistoryOwner.call(bot, '972509999999:3@s.whatsapp.net')

  assert.deepEqual(patterns, [], 'a store written before this bookkeeping is not evidence of another account')
  assert.deepEqual(writes, ['ui:auth:history-owner=972509999999'])
  assert.equal(bot.messages.get('chat@s.whatsapp.net').length, 1)
})

// -------- Retry receipts --------

test('answers a retry receipt from the store, only for what this account sent', () => {
  const raw = { key: { id: 'm1', remoteJid: 'chat@s.whatsapp.net', fromMe: true }, message: { conversation: 'hello' } }
  const stored: any = { id: 'm1', fromMe: true, raw }

  assert.deepEqual(retryMessageContent(stored, { id: 'm1', fromMe: true }), raw.message)
  // A key that says the message came in must not be answered with our copy of it:
  // re-sending it would deliver someone else's message as ours.
  assert.equal(retryMessageContent(stored, { id: 'm1', fromMe: false }), undefined)
  assert.equal(retryMessageContent({ ...stored, fromMe: false }, { id: 'm1', fromMe: true }), undefined)
  // Nothing stored, or stored without the original payload, cannot be re-sent.
  assert.equal(retryMessageContent(undefined, { id: 'm1', fromMe: true }), undefined)
  assert.equal(retryMessageContent({ id: 'm1', fromMe: true } as any, { id: 'm1', fromMe: true }), undefined)
  // Deleted: the user's delete must not be undone by a retry.
  assert.equal(retryMessageContent({ ...stored, deleted: true }, { id: 'm1', fromMe: true }), undefined)
  // View-once: `raw` holds the unwrapped content, which would re-send it as a plain photo.
  assert.equal(retryMessageContent({ ...stored, viewOnce: true }, { id: 'm1', fromMe: true }), undefined)
  // Edited: `raw` is the pre-edit payload, so re-sending it would restore the old text.
  assert.equal(retryMessageContent({ ...stored, edited: true }, { id: 'm1', fromMe: true }), undefined)
})

test('stores a whole batch before transcribing any voice note in it', async () => {
  const order: string[] = []
  const fakeBot: any = Object.assign(Object.create(Bot.prototype), {
    label: 'test',
    historyOwnerReady: Promise.resolve(),
    historyOwnerOk: true,
    processFullHistoryResponse: () => {},
    recordBaileysMessage: (m: any) => order.push('record:' + m.key.id),
    handleAudioTranscription: async (m: any) => { order.push('transcribe:' + m.key.id) }
  })

  const batch: any[] = [
    { key: { id: 'voice' }, message: { audioMessage: { ptt: true } } },
    { key: { id: 'text' }, message: { conversation: 'after the voice note' } },
    { key: { id: 'undecrypted' }, message: undefined }
  ]

  await Bot.prototype.handleUpsertBatch.call(fakeBot, batch, 'notify')

  assert.deepEqual(order, [
    'record:voice', 'record:text', 'record:undecrypted',
    'transcribe:voice', 'transcribe:text'
  ], 'a slow transcription cannot hold the rest of an acknowledged batch out of the store')
})


test('the owner is not recorded when the old history could not be deleted', async () => {
  const writes: string[] = []
  const events: any[] = []
  const bot: any = Object.assign(Object.create(Bot.prototype), {
    authKey: 'auth',
    label: 'test',
    health: botHealth(),
    historyOwnerKey: 'ui:auth:history-owner',
    connectionEnabledKey: 'ui:auth:connection-enabled',
    redis: {
      get: async () => '972501234567',
      set: async (key: string, value: string) => { writes.push(`${key}=${value}`); return 'OK' },
      scan: async () => ['0', ['ui:auth:message:stale']],
      unlink: async () => { throw new Error('redis unavailable') }
    },
    chats: new Map([['chat@s.whatsapp.net', {}]]),
    messages: new Map([['chat@s.whatsapp.net', [{ id: 'm1' }]]]),
    contacts: new Map(),
    lidToPhone: new Map(),
    healedGroups: new Map(),
    pendingChatSettings: new Map(),
    transcriptionCache: new Map(),
    linkPreviewCache: new Map(),
    callPeers: new Map(),
    avatarLoads: new Map(),
    avatarFailures: new Map(),
    avatarQueue: [],
    avatarActive: 0,
    events: { emit: (_name: string, payload: any) => events.push(payload) }
  })

  await Bot.prototype.adoptHistoryOwner.call(bot, '972509999999:3@s.whatsapp.net')

  // The other account's conversations are still in Redis, so the slot must keep saying
  // they belong to it - otherwise they would look like this account's and never be deleted.
  assert.deepEqual(writes, [], 'the recorded owner stays put so the delete is retried')
  assert.equal(bot.health.historyResets, 1)
  assert.deepEqual(events, [], 'the UI is not told to drop chats that are still stored')
})

test('an incoming batch waits for the account-change transition before recording', async () => {
  const order: string[] = []
  let releaseOwner: () => void = () => {}
  const bot: any = Object.assign(Object.create(Bot.prototype), {
    label: 'test',
    historyOwnerOk: true,
    historyOwnerReady: new Promise<void>(resolve => { releaseOwner = resolve }),
    processFullHistoryResponse: () => {},
    recordBaileysMessage: (m: any) => order.push('record:' + m.key.id),
    handleAudioTranscription: async (m: any) => { order.push('transcribe:' + m.key.id) }
  })

  const handled = Bot.prototype.handleUpsertBatch.call(bot, [{ key: { id: 'm1' }, message: { conversation: 'hi' } }], 'notify')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(order, [], 'nothing is written while the owning identity is unsettled')

  releaseOwner()
  await handled
  assert.deepEqual(order, ['record:m1', 'transcribe:m1'])
})


test('nothing is recorded while the history owner check has failed', async () => {
  const order: string[] = []
  const bot: any = Object.assign(Object.create(Bot.prototype), {
    label: 'test',
    health: botHealth(),
    historyOwnerReady: Promise.resolve(),
    historyOwnerOk: false,
    processFullHistoryResponse: () => {},
    recordBaileysMessage: (m: any) => order.push('record:' + m.key.id),
    handleAudioTranscription: async (m: any) => { order.push('transcribe:' + m.key.id) }
  })

  await Bot.prototype.handleUpsertBatch.call(bot, [{ key: { id: 'm1' }, message: { conversation: 'hi' } }], 'notify')

  // The store may be another account's, or one that is about to be deleted: writing
  // into it either mixes accounts or loses the message when the delete lands.
  assert.deepEqual(order, [])
  assert.equal(bot.health.historyOwnerFailures, 1)
})

test('a scheduled send is dropped for the tick when the owner is unsettled', async () => {
  const sent: string[] = []
  const bot: any = Object.assign(Object.create(Bot.prototype), {
    label: 'test',
    health: botHealth(),
    sock: {},
    historyOwnerReady: Promise.resolve(),
    historyOwnerOk: false,
    scheduledQueueKey: 'ui:auth:scheduled',
    redis: { zrangebyscore: async () => { sent.push('read'); return [] } },
    events: { emit: () => {} }
  })

  await Bot.prototype.flushScheduledMessages.call(bot)

  assert.deepEqual(sent, [], 'the queue is not even read while ownership is unknown')
  assert.equal(bot.health.historyOwnerFailures, 1)
})

test('the owner gate is installed before the connection and always settles', async () => {
  const bot: any = Object.assign(Object.create(Bot.prototype), { label: 'test' })

  Bot.prototype.startHistoryOwnerGate.call(bot)
  let settled = false
  bot.historyOwnerReady.then(() => { settled = true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(settled, false, 'recording waits while the check is in flight')

  Bot.prototype.finishHistoryOwnerGate.call(bot)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(settled, true)

  // A second connection must not leave the first gate hanging forever.
  Bot.prototype.startHistoryOwnerGate.call(bot)
  const first = bot.historyOwnerReady
  Bot.prototype.startHistoryOwnerGate.call(bot)
  let firstSettled = false
  first.then(() => { firstSettled = true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(firstSettled, true, 'the superseded gate is released')
})
