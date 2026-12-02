import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ChatStore } from '../src/chat-store.ts'

function makeStore(chats: Map<string, any>, emitted: any[] = []) {
  return new ChatStore({
    redis: { multi: () => ({ hset() { return this }, zadd() { return this }, zremrangebyrank() { return this }, exec: async () => [] }) },
    label: 'test',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    messagePayloadKey: () => '',
    chatSettingsSyncKey: 'chat-settings-sync',
    CHAT_LIMIT: 500,
    CHAT_SETTINGS_RESYNC_INTERVAL_MS: 1000,
    canonicalJid: value => value,
    isOwnReceipt: () => false,
    chats,
    listChats: () => [...chats.values()],
    sock: { current: null },
    onChatEvent: chat => emitted.push({ ...chat })
  })
}

test('template messages mark the chat preview with a template label', () => {
  const makeChat = (jid: string) => [jid, {
    jid,
    displayJid: jid,
    phoneNumber: '',
    name: 'Driver',
    lastMessage: 'old',
    lastMessageFromMe: false,
    timestamp: 100,
    unread: 0,
    avatarUrl: '',
    isGroup: false
  }] as const

  // A template message with body text previews the body.
  const jidA = '972501234567@s.whatsapp.net'
  const chatsA = new Map([makeChat(jidA)])
  makeStore(chatsA).updateChatFromEditedMessage(jidA, {
    id: 'tpl1',
    jid: jidA,
    key: { id: 'tpl1', remoteJid: jidA },
    fromMe: false,
    sender: 'them',
    text: '',
    type: 'templateMessage',
    timestamp: 200,
    interactiveData: { type: 'template', body: 'ההזמנה שלך אושרה', buttons: [] }
  })
  const chatA = chatsA.get(jidA)
  assert.equal(chatA?.lastMessage, 'ההזמנה שלך אושרה')
  assert.equal(chatA?.lastMessageFromMe, false)
  assert.equal(chatA?.lastMessageId, 'tpl1', 'template message becomes the tracked last message')

  // A template message without body/title falls back to the template label.
  const jidB = '972501234568@s.whatsapp.net'
  const chatsB = new Map([makeChat(jidB)])
  makeStore(chatsB).updateChatFromEditedMessage(jidB, {
    id: 'tpl2',
    jid: jidB,
    key: { id: 'tpl2', remoteJid: jidB },
    fromMe: true,
    sender: 'me',
    text: '',
    type: 'templateMessage',
    timestamp: 200,
    interactiveData: { type: 'template', buttons: [] }
  })
  const chatB = chatsB.get(jidB)
  assert.equal(chatB?.lastMessage, 'תבנית')
  assert.equal(chatB?.lastMessageId, 'tpl2')

  // A receipt for that template message updates the preview status.
  const receipt: any = { userJid: 'them', readTimestamp: 9 }
  makeStore(chatsB).updateChatFromEditedMessage(jidB, {
    id: 'tpl2',
    jid: jidB,
    key: { id: 'tpl2', remoteJid: jidB },
    fromMe: true,
    sender: 'me',
    text: '',
    type: 'templateMessage',
    timestamp: 200,
    status: 4,
    receipt,
    userReceipt: [receipt],
    interactiveData: { type: 'template', buttons: [] }
  })
  assert.equal(chatB?.lastMessageStatus, 4, 'receipt marks the template message read')
})

test('persists and emits archive changes received from WhatsApp', () => {
  const jid = '972501234567@s.whatsapp.net'
  const chats = new Map()
  const persisted: any[] = []
  const emitted: any[] = []
  const redis = {
    multi: () => ({
      hset(_key: string, _jid: string, value: string) {
        persisted.push(JSON.parse(value))
        return this
      },
      zadd() { return this },
      zremrangebyrank() { return this },
      exec: async () => []
    })
  }
  const store = new ChatStore({
    redis,
    label: 'test',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    messagePayloadKey: () => '',
    chatSettingsSyncKey: 'chat-settings-sync',
    CHAT_LIMIT: 500,
    CHAT_SETTINGS_RESYNC_INTERVAL_MS: 1000,
    canonicalJid: value => value,
    isOwnReceipt: () => false,
    chats,
    listChats: () => [...chats.values()],
    sock: { current: null },
    onChatEvent: chat => emitted.push({ ...chat })
  })

  store.upsertChatFromBaileys({ id: jid, archived: true })
  assert.equal(chats.get(jid)?.isArchived, true)

  store.upsertChatFromBaileys({ id: jid, archived: false })
  assert.equal(chats.get(jid)?.isArchived, false)
  assert.deepEqual(persisted.map(chat => chat.isArchived), [true, false])
  assert.deepEqual(emitted.map(chat => chat.isArchived), [true, false])
})

test('keeps the latest message status and receipts on the chat preview', () => {
  const jid = 'group@g.us'
  const chats = new Map([[jid, {
    jid,
    displayJid: jid,
    phoneNumber: '',
    name: 'Group',
    lastMessage: 'hello',
    timestamp: 1,
    unread: 0,
    avatarUrl: '',
    isGroup: true
  }]])
  const store = new ChatStore({
    redis: { multi: () => ({ hset() { return this }, zadd() { return this }, zremrangebyrank() { return this }, exec: async () => [] }) },
    label: 'test',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    messagePayloadKey: () => '',
    chatSettingsSyncKey: 'chat-settings-sync',
    CHAT_LIMIT: 500,
    CHAT_SETTINGS_RESYNC_INTERVAL_MS: 1000,
    canonicalJid: value => value,
    isOwnReceipt: () => false,
    chats,
    listChats: () => [...chats.values()],
    sock: { current: null },
    onChatEvent: () => {}
  })
  const receipt: any = { userJid: 'one', readTimestamp: 2 }

  store.updateChatFromEditedMessage(jid, {
    id: 'message',
    jid,
    key: { id: 'message', remoteJid: jid },
    fromMe: true,
    sender: 'me',
    text: 'hello',
    type: 'conversation',
    timestamp: 2,
    status: 4,
    receipt,
    userReceipt: [receipt]
  })

  assert.equal(chats.get(jid)?.lastMessageStatus, 4)
  assert.deepEqual(chats.get(jid)?.lastMessageReceipt, receipt)
  assert.deepEqual(chats.get(jid)?.lastMessageUserReceipt, [receipt])
})

test('interactive (cta_url) messages without text pop the chat to the top of the list', () => {
  const jid = '972501234567@s.whatsapp.net'
  const chats = new Map([[jid, {
    jid,
    displayJid: jid,
    phoneNumber: '',
    name: 'Driver',
    lastMessage: 'older message',
    timestamp: 100,
    unread: 0,
    avatarUrl: '',
    isGroup: false
  }]])
  const emitted: any[] = []
  const redis = {
    multi: () => ({
      hset() { return this },
      zadd() { return this },
      zremrangebyrank() { return this },
      exec: async () => []
    })
  }
  const store = new ChatStore({
    redis,
    label: 'test',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    messagePayloadKey: () => '',
    chatSettingsSyncKey: 'chat-settings-sync',
    CHAT_LIMIT: 500,
    CHAT_SETTINGS_RESYNC_INTERVAL_MS: 1000,
    canonicalJid: value => value,
    isOwnReceipt: () => false,
    chats,
    listChats: () => [...chats.values()],
    sock: { current: null },
    onChatEvent: chat => emitted.push({ ...chat })
  })

  // A cta_url interactive message with no body/header text — only a button.
  // Before the fix this was treated as non-displayable, so the chat timestamp
  // was not advanced and the chat stayed put in the list.
  store.updateChatFromEditedMessage(jid, {
    id: 'cta',
    jid,
    key: { id: 'cta', remoteJid: jid },
    fromMe: false,
    sender: 'Bot',
    text: '',
    type: 'interactiveMessage',
    timestamp: 200,
    interactiveData: {
      type: 'interactive',
      body: '',
      title: '',
      footer: 'סדרן: משה',
      buttons: [{ text: 'ניווט ליעד', type: 'url', url: 'https://waze.com/ul?ll=32,34', name: 'cta_url' }]
    }
  })

  const chat = chats.get(jid)
  assert.equal(chat?.timestamp, 200, 'chat timestamp advances so the chat pops to the top')
  assert.equal(chat?.lastMessage, 'הודעה אינטראקטיבית', 'preview falls back to an interactive label, not the raw type')
})

test('a read receipt updates the last-message preview even when the chat timestamp is newer', () => {
  const jid = '972501234567@s.whatsapp.net'
  const chats = new Map([[jid, {
    jid,
    displayJid: jid,
    phoneNumber: '',
    name: 'Driver',
    lastMessage: 'hello',
    lastMessageFromMe: true,
    lastMessageId: 'message',
    timestamp: 90000,
    unread: 0,
    avatarUrl: '',
    isGroup: false
  }]])
  const emitted: any[] = []
  const store = new ChatStore({
    redis: { multi: () => ({ hset() { return this }, zadd() { return this }, zremrangebyrank() { return this }, exec: async () => [] }) },
    label: 'test',
    chatCacheKey: 'chats',
    chatIndexKey: 'chat-index',
    messagePayloadKey: () => '',
    chatSettingsSyncKey: 'chat-settings-sync',
    CHAT_LIMIT: 500,
    CHAT_SETTINGS_RESYNC_INTERVAL_MS: 1000,
    canonicalJid: value => value,
    isOwnReceipt: () => false,
    chats,
    listChats: () => [...chats.values()],
    sock: { current: null },
    onChatEvent: chat => emitted.push({ ...chat })
  })

  const receipt: any = { userJid: 'them', readTimestamp: 9 }
  // Message is the same last message but older than chat.timestamp by more than
  // the 10s tolerance (chat timestamp was pushed by a non-displayable system
  // message). The receipt/status must still be applied to the preview.
  store.updateChatFromEditedMessage(jid, {
    id: 'message',
    jid,
    key: { id: 'message', remoteJid: jid },
    fromMe: true,
    sender: 'me',
    text: 'hello',
    type: 'conversation',
    timestamp: 70000,
    status: 3,
    receipt,
    userReceipt: [receipt]
  })

  const chat = chats.get(jid)
  assert.equal(chat?.lastMessageStatus, 3)
  assert.deepEqual(chat?.lastMessageReceipt, receipt)
  assert.equal(chat?.lastMessage, 'hello', 'preview text stays the same')
  assert.equal(emitted.length, 1, 'a chat event is emitted so the UI refreshes')
  assert.equal(chat?.timestamp, 90000, 'receipts must not move the chat backwards')

  store.updateChatFromEditedMessage(jid, {
    id: 'older-message', jid, key: { id: 'older-message', remoteJid: jid },
    fromMe: true, sender: 'me', text: 'hello', type: 'conversation',
    timestamp: 89000, status: 2
  })
  assert.equal(chat?.lastMessageStatus, 3, 'identical text on a different message must not overwrite the preview receipt')
  assert.equal(emitted.length, 1)

  store.updateChatFromEditedMessage(jid, {
    id: 'message', jid, key: { id: 'message', remoteJid: jid },
    fromMe: true, sender: 'me', text: 'edited hello', type: 'conversation',
    timestamp: 70000, status: 3
  })
  assert.equal(chat?.lastMessage, 'edited hello', 'edits to the identified preview bypass timestamp tolerance')
})

test('unsupported message types show the notice in the preview, not the raw type', () => {
  const jid = '972501234567@s.whatsapp.net'
  const chats = new Map([[jid, {
    jid,
    displayJid: jid,
    phoneNumber: '',
    name: 'Driver',
    lastMessage: 'old',
    lastMessageId: 'event1',
    timestamp: 100,
    unread: 0,
    avatarUrl: '',
    isGroup: false
  }]])

  makeStore(chats).updateChatFromEditedMessage(jid, {
    id: 'event1',
    jid,
    key: { id: 'event1', remoteJid: jid },
    fromMe: false,
    sender: 'them',
    text: '',
    type: 'eventMessage',
    timestamp: 200
  })
  assert.equal(chats.get(jid)?.lastMessage, 'הודעה לא נתמכת')

  // Known types without dedicated renderers keep their type label
  makeStore(chats).updateChatFromEditedMessage(jid, {
    id: 'event1',
    jid,
    key: { id: 'event1', remoteJid: jid },
    fromMe: false,
    sender: 'them',
    text: '',
    type: 'locationMessage',
    timestamp: 300
  })
  assert.equal(chats.get(jid)?.lastMessage, 'locationMessage')
})

test('masked OTP (placeholderMessage) messages bump the chat with a hidden-code label', () => {
  const jid = '972553055847@s.whatsapp.net'
  const chats = new Map([[jid, {
    jid,
    displayJid: jid,
    phoneNumber: '',
    name: 'Time',
    lastMessage: 'old',
    lastMessageId: 'otp1',
    timestamp: 100,
    unread: 0,
    avatarUrl: '',
    isGroup: false
  }]])

  makeStore(chats).updateChatFromEditedMessage(jid, {
    id: 'otp1',
    jid,
    key: { id: 'otp1', remoteJid: jid },
    fromMe: false,
    sender: 'Time',
    text: '',
    type: 'placeholderMessage',
    timestamp: 200
  })
  assert.equal(chats.get(jid)?.lastMessage, 'קוד אימות (מוסתר)')
  assert.equal(chats.get(jid)?.lastMessageId, 'otp1')
})


test('album placeholder messages bump the chat with an album label', () => {
  const jid = '972523238984@g.us'
  const chats = new Map([[jid, {
    jid,
    displayJid: jid,
    phoneNumber: '',
    name: 'Album chat',
    lastMessage: 'old',
    lastMessageId: 'alb1',
    timestamp: 100,
    unread: 0,
    avatarUrl: '',
    isGroup: true
  }]])

  makeStore(chats).updateChatFromEditedMessage(jid, {
    id: 'alb1',
    jid,
    key: { id: 'alb1', remoteJid: jid },
    fromMe: false,
    sender: 'them',
    text: '',
    type: 'albumMessage',
    album: { imageCount: 2, videoCount: 0 },
    timestamp: 200
  })
  assert.equal(chats.get(jid)?.lastMessage, 'אלבום (2 תמונות)')
})

test('captures the moment of a 1:1 status update as statusTimestamp', () => {
  const store = makeStore(new Map())

  // Direct chats receive { status, messageTimestamp } (epoch seconds) with no
  // receipt object — Baileys only emits message-receipt.update for groups.
  const read = store.normalizeMessagePatch({ status: 4, messageTimestamp: 1_700_000_000 } as any)
  assert.equal(read.status, 4)
  assert.equal(read.statusTimestamp, 1_700_000_000_000)
  assert.equal('messageTimestamp' in read, false)

  // Already-millisecond values and Long-like objects pass through unchanged.
  assert.equal(store.normalizeMessagePatch({ status: 4, messageTimestamp: 1_700_000_000_000 } as any).statusTimestamp, 1_700_000_000_000)
  assert.equal(store.normalizeMessagePatch({ status: 4, messageTimestamp: { low: 1_700_000_000, high: 0 } } as any).statusTimestamp, 1_700_000_000_000)

  // Patches that carry no status moment (edits, deletes, receipts) stay as-is.
  const edited = store.normalizeMessagePatch({ edited: true } as any)
  assert.equal(edited.statusTimestamp, undefined)
  assert.equal(store.normalizeMessagePatch({ status: 4 } as any).statusTimestamp, undefined)
  assert.equal('messageTimestamp' in store.normalizeMessagePatch({ edited: true } as any), false)
})

test('a chat addressed only by LID is stored (privacy addressing) instead of dropped', () => {
  const lid = '167993417978058@lid'
  const chats = new Map<string, any>()
  const emitted: any[] = []
  const store = makeStore(chats, emitted)

  store.upsertChatFromBaileys({ id: lid, timestamp: 1700000000 } as any)

  const chat = chats.get(lid)
  assert.ok(chat, 'the LID chat is stored, not filtered out')
  assert.equal(chat.displayJid, '167993417978058', 'no "@lid" leaks into the UI')
  assert.equal(emitted.length, 1)
})
