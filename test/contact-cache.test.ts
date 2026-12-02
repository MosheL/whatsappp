import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ContactCache, contactName, normalizePhoneJid, looksLikeJid, whatsappName, isMaskedPhoneName, shouldIgnoreUiJid, lidNumber } from '../src/contact-cache.ts'
import type { ContactCacheDeps } from '../src/types.ts'

test('looksLikeJid distinguishes JIDs from real names that contain @', () => {
  assert.equal(looksLikeJid('123456789012345@s.whatsapp.net'), true)
  assert.equal(looksLikeJid('123456789@g.us'), true)
  assert.equal(looksLikeJid('Work @ Home'), false)
  assert.equal(looksLikeJid('Friends & Family'), false)
  assert.equal(looksLikeJid('123-456@example.com'), false)
  assert.equal(looksLikeJid(''), false)
})

test('upserting group metadata keeps a subject containing @ and overwrites a stale name', () => {
  const jid = '9725000000000-1234@g.us'
  const chats = new Map([[jid, { jid, name: 'Old Name', isGroup: true, timestamp: 1 }]])
  const persisted: any[] = []
  const emitted: any[] = []
  const cache = new ContactCache({
    redis: {},
    label: 'test',
    contactCacheKey: 'contacts',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    groupMetadataCacheKey: value => value,
    groupMetadataCacheMs: 1000,
    getSock: () => undefined,
    getOwnId: () => '',
    contacts: new Map(),
    lidToPhone: new Map(),
    chats,
    onChatEvent: chat => emitted.push(chat),
    onChatMerge: () => {},
    loadAvatar: async () => {},
    persistChat: chat => persisted.push(chat),
    trimChatCache: () => {},
    removeNonChat: () => {},
    restoreMessages: async () => {}
  })

  cache.upsertGroupMetadata(jid, { subject: 'Work @ Home', participantCount: 12 })
  assert.equal(chats.get(jid)?.name, 'Work @ Home')
  assert.equal(chats.get(jid)?.participantCount, 12)
  assert.equal(persisted.length, 1)
  assert.equal(emitted.length, 1)
})

test('enrichChat keeps a group name that contains @', () => {
  const jid = '919123000000-77@g.us'
  const chat: any = { jid, displayJid: jid, name: 'Design @ Home', isGroup: true }
  const cache = new ContactCache({
    redis: {},
    label: 'test',
    contactCacheKey: 'contacts',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    groupMetadataCacheKey: value => value,
    groupMetadataCacheMs: 1000,
    getSock: () => undefined,
    getOwnId: () => '',
    contacts: new Map(),
    lidToPhone: new Map(),
    chats: new Map(),
    onChatEvent: () => {},
    onChatMerge: () => {},
    loadAvatar: async () => {},
    persistChat: () => {},
    trimChatCache: () => {},
    removeNonChat: () => {},
    restoreMessages: async () => {}
  })
  cache.enrichChat(chat, '')
  assert.equal(chat.name, 'Design @ Home')
})

test('normalizes device-qualified phone JIDs to the base phone JID', () => {
  assert.equal(normalizePhoneJid('972506212172:0@s.whatsapp.net'), '972506212172@s.whatsapp.net')
  assert.equal(normalizePhoneJid('972506212172:12'), '972506212172@s.whatsapp.net')
  assert.equal(normalizePhoneJid('972506212172@s.whatsapp.net'), '972506212172@s.whatsapp.net')
})

test('prefers a saved contact name and falls back to the WhatsApp profile name', () => {
  assert.equal(contactName({ name: 'Saved Alice', notify: 'WhatsApp Alice' }), 'Saved Alice')
  assert.equal(contactName({ notify: 'WhatsApp Alice' }), 'WhatsApp Alice')
  assert.equal(whatsappName({ username: 'alice' }), 'alice')
})

test('restored device-qualified chat is merged into its base phone chat', async () => {
  const deviceJid = '972506212172:0@s.whatsapp.net'
  const phoneJid = '972506212172@s.whatsapp.net'
  const chats = new Map()
  const removed: string[] = []
  const chat = {
    jid: deviceJid,
    displayJid: '9725062121720',
    phoneNumber: deviceJid,
    name: 'Ilan Solomon',
    lastMessage: 'hello',
    timestamp: 10,
    unread: 0,
    avatarUrl: '',
    isGroup: false,
    isMuted: true,
    isArchived: true
  }
  const redis = {
    hgetall: async (key: string) => key === 'chats' ? { [deviceJid]: JSON.stringify(chat) } : {},
    hdel: async () => 0,
    zrevrange: async () => [deviceJid],
    hmget: async () => [JSON.stringify(chat)]
  }
  const cache = new ContactCache({
    redis,
    label: 'test',
    contactCacheKey: 'contacts',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    groupMetadataCacheKey: jid => jid,
    groupMetadataCacheMs: 1000,
    getSock: () => undefined,
    getOwnId: () => '',
    contacts: new Map(),
    lidToPhone: new Map(),
    chats,
    onChatEvent: () => {},
    onChatMerge: async fromJid => {
      await new Promise(resolve => setImmediate(resolve))
      removed.push(fromJid)
    },
    loadAvatar: async () => {},
    persistChat: () => {},
    trimChatCache: () => {},
    removeNonChat: () => {},
    restoreMessages: async () => { assert.deepEqual(removed, [deviceJid]) }
  })

  await cache.restoreUiCache()

  assert.equal(chats.has(deviceJid), false)
  assert.equal(chats.get(phoneJid)?.name, 'Ilan Solomon')
  assert.equal(chats.get(phoneJid)?.isMuted, true)
  assert.equal(chats.get(phoneJid)?.isArchived, true)
  assert.deepEqual(removed, [deviceJid])
})

test('call events from another device are routed to the remote caller', async () => {
  const ownLid = '123456789012345@lid'
  const remoteLid = '987654321098765@lid'
  const remotePhone = '972546713955@s.whatsapp.net'
  const cache = new ContactCache({
    redis: {},
    label: 'test',
    contactCacheKey: 'contacts',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    groupMetadataCacheKey: jid => jid,
    groupMetadataCacheMs: 1000,
    getSock: () => ({ user: { id: '972500000000:1@s.whatsapp.net', lid: ownLid } }),
    getOwnId: () => '972500000000:1@s.whatsapp.net',
    contacts: new Map(),
    lidToPhone: new Map([[remoteLid, remotePhone]]),
    chats: new Map(),
    onChatEvent: () => {},
    onChatMerge: () => {},
    loadAvatar: async () => {},
    persistChat: () => {},
    trimChatCache: () => {},
    removeNonChat: () => {},
    restoreMessages: async () => {}
  })

  assert.equal(await cache.callRemoteJid({
    chatId: ownLid,
    from: remoteLid,
    callerPn: remotePhone,
    status: 'accept'
  }), remotePhone)
})

test('does not wipe the saved name when a later sync carries only the WhatsApp profile name', () => {
  const phone = '972548018400@s.whatsapp.net'
  const lid = '199137128540258@lid'
  const contacts = new Map<string, any>()
  const written: Record<string, any> = {}
  const redis: any = {
    hset: async () => {},
    multi: () => ({
      hset: (key: string, id: string, value: string) => { written[id] = value },
      hdel: () => {},
      exec: async () => []
    })
  }
  const cache = new ContactCache({
    redis,
    label: 'test',
    contactCacheKey: 'contacts',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    groupMetadataCacheKey: jid => jid,
    groupMetadataCacheMs: 1000,
    getSock: () => undefined,
    getOwnId: () => '',
    contacts,
    lidToPhone: new Map(),
    chats: new Map(),
    onChatEvent: () => {},
    onChatMerge: () => {},
    loadAvatar: async () => {},
    persistChat: () => {},
    trimChatCache: () => {},
    removeNonChat: () => {},
    restoreMessages: async () => {}
  })

  // First: an address-book entry with a real name.
  cache.rememberContact({ id: phone, phoneNumber: phone, name: 'חיים ישראלי' })
  assert.equal(contacts.get(phone)?.name, 'חיים ישראלי')

  // Then: a WhatsApp-only sync arrives with ONLY the profile username (no name).
  // Old code used to clobber the stored name here — the whole reason old users
  // lose their names. It must be preserved.
  cache.rememberContact({ id: lid, lid, phoneNumber: phone, notify: 'HaimY' })
  assert.equal(contacts.get(phone)?.name, 'חיים ישראלי')
  assert.equal(contacts.get(phone)?.notify, 'HaimY')
  assert.equal(contactName(contacts.get(phone)!), 'חיים ישראלי')
})

test('prefers a named contact over a non-mapped LID contact when the LID version is unnamed', () => {
  const lid = '987654321098765@lid'
  const phone = '972546713955@s.whatsapp.net'
  const namedContact = { id: phone, name: 'Alice' }
  const cache = new ContactCache({
    redis: {},
    label: 'test',
    contactCacheKey: 'contacts',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    groupMetadataCacheKey: jid => jid,
    groupMetadataCacheMs: 1000,
    getSock: () => undefined,
    getOwnId: () => '',
    contacts: new Map([[lid, { id: lid }], [phone, namedContact]]),
    lidToPhone: new Map([[lid, phone]]),
    chats: new Map(),
    onChatEvent: () => {},
    onChatMerge: () => {},
    loadAvatar: async () => {},
    persistChat: () => {},
    trimChatCache: () => {},
    removeNonChat: () => {},
    restoreMessages: async () => {}
  })

  assert.equal(cache.contactForJid(lid)?.name, 'Alice')
})

test('rememberGroupParticipants does nothing before the socket is connected (the startup-order guard)', async () => {
  let redisSetCalls = 0
  const jid = '9725000000000-999@g.us'
  const cache = new ContactCache({
    redis: { set: async () => { redisSetCalls++ } },
    label: 'test',
    contactCacheKey: 'contacts',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    groupMetadataCacheKey: value => value,
    groupMetadataCacheMs: 1000,
    getSock: () => undefined, // no connected socket yet (before startSock)
    getOwnId: () => '',
    contacts: new Map(),
    lidToPhone: new Map(),
    chats: new Map(),
    onChatEvent: () => {},
    onChatMerge: () => {},
    loadAvatar: async () => {},
    persistChat: () => {},
    trimChatCache: () => {},
    removeNonChat: () => {},
    restoreMessages: async () => {}
  })
  // This mirrors the call sites made from init() before startSock(): it must be a
  // safe no-op (redis.set throttling the metadata fetch must not even be touched),
  // which is why the actual refresh is deferred to the connection 'open' handler.
  await cache.rememberGroupParticipants(jid)
  assert.equal(redisSetCalls, 0, 'no connected socket -> no metadata fetch attempt')
})

test('clears and emits stale typing presence when no stop event arrives', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const jid = '972501234567@s.whatsapp.net'
  const chat: any = {
    jid,
    displayJid: '972501234567',
    phoneNumber: jid,
    name: 'Contact',
    lastMessage: 'hello',
    timestamp: 10,
    unread: 0,
    avatarUrl: '',
    isGroup: false
  }
  const emitted: any[] = []
  const cache = new ContactCache({
    redis: {},
    label: 'test',
    contactCacheKey: 'contacts',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    groupMetadataCacheKey: value => value,
    groupMetadataCacheMs: 1000,
    getSock: () => undefined,
    getOwnId: () => '',
    contacts: new Map(),
    lidToPhone: new Map(),
    chats: new Map([[jid, chat]]),
    onChatEvent: value => emitted.push({ ...value }),
    onChatMerge: () => {},
    loadAvatar: async () => {},
    persistChat: () => {},
    trimChatCache: () => {},
    removeNonChat: () => {},
    restoreMessages: async () => {}
  })

  cache.processPresenceData(chat, { [jid]: { lastKnownPresence: 'composing' } })
  assert.equal(chat.typing, 'typing')

  context.mock.timers.tick(10_000)

  assert.equal(chat.typing, null)
  assert.equal(chat.typingTimestamp, undefined)
  assert.equal(emitted.length, 2)
  assert.equal(emitted[1].typing, null)
})

test('groupReadOnly marks announcement groups read-only unless the account is an admin', () => {
  const jid = '9725000000000-1234@g.us'
  const chats = new Map([[jid, { jid, isGroup: true, name: 'Announcements' } as any]])
  const sock = { user: { id: '972500000001@s.whatsapp.net' } }
  const cache = new ContactCache({
    redis: {},
    label: 'test',
    contactCacheKey: 'contacts',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    groupMetadataCacheKey: value => value,
    groupMetadataCacheMs: 1000,
    getSock: () => sock,
    getOwnId: () => '972500000001@s.whatsapp.net',
    contacts: new Map(),
    lidToPhone: new Map(),
    chats,
    onChatEvent: () => {},
    onChatMerge: () => {},
    loadAvatar: async () => {},
    persistChat: () => {},
    trimChatCache: () => {},
    removeNonChat: () => {},
    restoreMessages: async () => {}
  })

  // Announcement group, account is a plain member -> read-only.
  assert.equal(cache.groupReadOnly({ announce: true, participants: [{ id: '972500000001@s.whatsapp.net' }] }), true)
  // Announcement group, account is an admin -> may post.
  assert.equal(cache.groupReadOnly({ announce: true, participants: [{ id: '972500000001@s.whatsapp.net', admin: 'admin' }] }), false)
  // Regular group -> not read-only.
  assert.equal(cache.groupReadOnly({ announce: false, participants: [{ id: '972500000001@s.whatsapp.net' }] }), false)

  cache.upsertGroupMetadata(jid, { readOnly: true })
  assert.equal(chats.get(jid)?.readOnly, true)
})

test('signals a profile-photo change only when the image actually changed', () => {
  const jid = '9725000000002@s.whatsapp.net'
  const chats = new Map([[jid, { jid, name: 'Alice', isGroup: false, timestamp: 1 } as any]])
  const changed: string[] = []
  const tx = { hset() { return this }, hdel() { return this }, zrem() { return this }, zadd() { return this }, zremrangebyrank() { return this }, exec: async () => [] }
  const cache = new ContactCache({
    redis: { multi: () => tx },
    label: 'test',
    contactCacheKey: 'contacts',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    groupMetadataCacheKey: value => value,
    groupMetadataCacheMs: 1000,
    getSock: () => undefined,
    getOwnId: () => '',
    contacts: new Map(),
    lidToPhone: new Map(),
    chats,
    onChatEvent: () => {},
    onChatMerge: () => {},
    loadAvatar: async () => {},
    onAvatarChanged: value => changed.push(value),
    persistChat: () => {},
    trimChatCache: () => {},
    removeNonChat: () => {},
    restoreMessages: async () => {}
  })

  // First sighting of a contact is not a change.
  cache.upsertContact({ id: jid, phoneNumber: jid, name: 'Alice', imgUrl: 'https://cdn/a.jpg' })
  assert.deepEqual(changed, [])

  // Re-syncing the same image is not a change either.
  cache.upsertContact({ id: jid, phoneNumber: jid, name: 'Alice', imgUrl: 'https://cdn/a.jpg' })
  assert.deepEqual(changed, [])

  // WhatsApp signals a new photo with imgUrl 'changed'.
  cache.upsertContact({ id: jid, phoneNumber: jid, name: 'Alice', imgUrl: 'changed' })
  assert.deepEqual(changed, [jid])

  // Another 'changed' without a fresh image is a repeat, not a new change.
  cache.upsertContact({ id: jid, phoneNumber: jid, name: 'Alice', imgUrl: 'changed' })
  assert.deepEqual(changed, [jid])

  // A direct new URL also counts as a change.
  cache.upsertContact({ id: jid, phoneNumber: jid, name: 'Alice', imgUrl: 'https://cdn/b.jpg' })
  assert.deepEqual(changed, [jid, jid])
})

// WhatsApp hands linked devices a *masked* phone number as the display name of
// some accounts ("+972∙∙∙∙∙∙∙29"); it must never win over the real number we know.
function plainCache(contacts: Map<string, any>, chats = new Map<string, any>(), overrides: Partial<ContactCacheDeps> = {}) {
  return new ContactCache({
    redis: {},
    label: 'test',
    contactCacheKey: 'contacts',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    groupMetadataCacheKey: value => value,
    groupMetadataCacheMs: 1000,
    getSock: () => undefined,
    getOwnId: () => '',
    contacts,
    lidToPhone: new Map(),
    chats,
    onChatEvent: () => {},
    onChatMerge: () => {},
    loadAvatar: async () => {},
    persistChat: () => {},
    trimChatCache: () => {},
    removeNonChat: () => {},
    restoreMessages: async () => {},
    ...overrides
  })
}

test('isMaskedPhoneName recognises a masked number and nothing else', () => {
  assert.equal(isMaskedPhoneName('+972∙∙∙∙∙∙∙29'), true)
  assert.equal(isMaskedPhoneName('+972•••••••29'), true)
  assert.equal(isMaskedPhoneName('972 50 •••• 29'), true)
  assert.equal(isMaskedPhoneName('+972●●●29'), true)
  assert.equal(isMaskedPhoneName('+972 50 584 70 29'), false)
  assert.equal(isMaskedPhoneName('972584709929'), false)
  assert.equal(isMaskedPhoneName('Saved Alice'), false)
  assert.equal(isMaskedPhoneName('Alice ∙ Bob'), false)
  assert.equal(isMaskedPhoneName('Mom ••••'), false)
  assert.equal(isMaskedPhoneName(''), false)
  assert.equal(isMaskedPhoneName(undefined), false)
})

test('name helpers skip a masked number and keep the real name', () => {
  assert.equal(contactName({ name: '+972∙∙∙∙∙∙∙29', notify: 'Dana' }), 'Dana')
  assert.equal(whatsappName({ verifiedName: '+972∙∙∙∙∙∙∙29', notify: 'Dana' }), 'Dana')
  assert.equal(contactName({ name: 'Dana', notify: '+972∙∙∙∙∙∙∙29' }), 'Dana')
  // Only masked values: no name at all, so the caller falls back to the number.
  assert.equal(contactName({ name: '+972∙∙∙∙∙∙∙29' }), '')
  assert.equal(whatsappName({ verifiedName: '+972∙∙∙∙∙∙∙29' }), '')
})

test('senderDisplayName falls back to the full number instead of a masked name', () => {
  const phone = '972584709929@s.whatsapp.net'
  const cache = plainCache(new Map([[phone, { id: phone, phoneNumber: phone, name: '+972∙∙∙∙∙∙∙29' }]]))
  const groupKey = { remoteJid: '123@g.us', participant: phone }
  assert.equal(cache.senderDisplayName(groupKey, '+972∙∙∙∙∙∙∙29'), '972584709929')
  // A real address-book name still wins.
  const named = plainCache(new Map([[phone, { id: phone, phoneNumber: phone, name: 'Dana' }]]))
  assert.equal(named.senderDisplayName(groupKey, '+972∙∙∙∙∙∙∙29'), 'Dana')
})

test('enrichChat replaces a persisted masked name with the phone number', () => {
  const jid = '972584709929@s.whatsapp.net'
  const chat: any = { jid, name: '+972∙∙∙∙∙∙∙29', displayJid: jid, isGroup: false }
  const cache = plainCache(new Map())
  cache.enrichChat(chat, '+972∙∙∙∙∙∙∙29')
  assert.equal(chat.name, '972584709929')
})

test('a LID chat is real: it is kept, shown by its digits and merged later', async () => {
  const lid = '167993417978058@lid'
  const phone = '5511996392685@s.whatsapp.net'
  const chats = new Map<string, any>()
  const cache = plainCache(new Map(), chats)

  // WhatsApp addresses some 1:1 chats by LID only (privacy). Dropping those JIDs
  // discarded messages that had decrypted fine - the "losing messages" report.
  assert.equal(shouldIgnoreUiJid(lid), false)
  assert.equal(shouldIgnoreUiJid(phone), false)
  assert.equal(shouldIgnoreUiJid('status@broadcast'), true)
  assert.equal(shouldIgnoreUiJid('123@newsletter'), true)
  assert.equal(lidNumber(lid), '167993417978058')
  assert.equal(lidNumber(phone), '')

  const chat = await cache.ensureChatMeta(lid, '')
  assert.equal(chat?.jid, lid)
  assert.equal(chat?.displayJid, '167993417978058', 'no "@lid" leaks into the UI')
  assert.equal(chat?.name, '167993417978058')

  // Once the LID -> phone mapping is learned the chat is folded into the number.
  cache.mergeChatJid(lid, phone)
  assert.equal(chats.has(lid), false)
  assert.equal(chats.get(phone)?.displayJid, '5511996392685')
})

test('restores a LID-only chat and loads its history from the original JID', async () => {
  const lid = '167993417978058@lid'
  const chats = new Map()
  const messages = new Map([[lid, ['hello']]])
  let restored: string[] = []
  const cache = plainCache(new Map(), chats, {
    redis: {
      hgetall: async () => ({}),
      zrevrange: async () => [lid],
      hmget: async () => [JSON.stringify({ jid: lid, lastMessage: 'hello', timestamp: 10 })]
    },
    lidCacheKey: 'lids',
    restoreMessages: async () => {
      restored = [...chats.keys()].flatMap(jid => messages.get(jid) || [])
    }
  })

  await cache.restoreUiCache()

  assert.equal(chats.get(lid)?.displayJid, '167993417978058')
  assert.equal(chats.get(lid)?.phoneNumber, '')
  assert.deepEqual(restored, ['hello'])
})
