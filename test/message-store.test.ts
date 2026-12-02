import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MessageStore } from '../src/message-store.ts'

function createRedis(messages: any[] = []) {
  const payloads = new Map(messages.map(message => [`payload:${message.jid}:${message.id}`, JSON.stringify(message)]))
  const indexes = new Map<string, string[]>()
  for (const message of messages) {
    const ids = indexes.get(message.jid) || []
    ids.push(message.id)
    indexes.set(message.jid, ids)
  }
  return {
    payloads,
    indexes,
    zrange: async (key: string, start: number, end: number) => {
      const ids = indexes.get(key.replace('index:', '')) || []
      const from = start < 0 ? Math.max(0, ids.length + start) : start
      const to = end < 0 ? ids.length + end : end
      return ids.slice(from, to + 1)
    },
    zrevrangebyscore: async (_key: string, before: string, _min: string, _limit: string, _offset: number, limit: number) => {
      const timestamp = Number(before.slice(1))
      return messages.filter(message => message.timestamp < timestamp).reverse().slice(0, limit).map(message => message.id)
    },
    mget: async (...keys: string[]) => keys.map(key => payloads.get(key) || null),
    get: async (key: string) => payloads.get(key) || null,
    zrem: async () => 0,
    multi: () => {
      const operations: (() => unknown)[] = []
      const tx = {
        set(key: string, value: string, mode?: 'NX') {
          operations.push(() => {
            if (mode === 'NX' && payloads.has(key)) return null
            payloads.set(key, value)
            return 'OK'
          })
          return tx
        },
        zadd(key: string, scoreOrMode: number | 'NX', scoreOrId: number | string, member?: string) {
          const id = scoreOrMode === 'NX' ? member! : String(scoreOrId)
          operations.push(() => {
            const jid = key.replace('index:', '')
            const ids = indexes.get(jid) || []
            if (!ids.includes(id)) ids.push(id)
            indexes.set(jid, ids)
          })
          return tx
        },
        zrem(key: string, ...ids: string[]) {
          operations.push(() => {
            const jid = key.replace('index:', '')
            const list = indexes.get(jid)
            if (list) indexes.set(jid, list.filter(id => !ids.includes(id)))
          })
          return tx
        },
        del(key: string) {
          operations.push(() => {
            if (key.startsWith('index:')) indexes.delete(key.replace('index:', ''))
            else payloads.delete(key)
          })
          return tx
        },
        exec: async () => operations.map(operation => [null, operation()])
      }
      return tx
    }
  }
}

function createStore(options: { messages?: any[]; sock?: any; memory?: any[] } = {}) {
  const stored = options.messages || []
  const memory = new Map<string, any[]>()
  for (const message of options.memory || []) {
    const recent = memory.get(message.jid) || []
    recent.push(message)
    memory.set(message.jid, recent)
  }
  return new MessageStore({
    redis: createRedis(stored),
    label: 'test',
    messageIndexKey: jid => `index:${jid}`,
    messagePayloadKey: (jid, id) => `payload:${jid}:${id}`,
    mediaCacheKey: (jid, id) => `media:${jid}:${id}`,
    MEDIA_CACHE_TTL_SECONDS: 60,
    STORED_MESSAGE_LIMIT: 0,
    MEMORY_MESSAGE_LIMIT: 300,
    HISTORY_SYNC_WAIT_MS: 120000,
    canonicalJid: jid => jid,
    messages: memory,
    chats: new Map(),
    listChats: () => [],
    getSock: () => options.sock,
    publicMessage: message => {
      const { raw, ...safe } = message
      return safe
    },
    onMessageEvent: () => {}
  })
}

test('full-history sync uses the live socket and deduplicates requests', async () => {
  let calls = 0
  const store = createStore({
    sock: {
      sendPeerDataOperationMessage: async () => {
        calls++
        return 'request-1'
      }
    }
  })

  const [first, second] = await Promise.all([store.requestFullHistorySync(), store.requestFullHistorySync()])
  assert.equal(first, 'request-1')
  assert.equal(second, 'request-1')
  assert.equal(await store.requestFullHistorySync(), 'request-1')
  assert.equal(calls, 1)
})

test('phone rejection immediately fails a full-history wait', async () => {
  const store = createStore({ sock: { sendPeerDataOperationMessage: async () => 'request-1' } })
  await store.requestFullHistorySync()
  store.recordFullHistoryResponse(undefined, 1, 'REJECTED')
  await assert.rejects(store.waitForStoredMessages('chat', 1000), /Phone rejected history sync: REJECTED/)
})

test('getMessages loads the requested amount from Redis and sanitizes messages', async () => {
  const stored = Array.from({ length: 400 }, (_, index) => ({
    id: String(index),
    jid: 'chat',
    timestamp: index,
    raw: { secret: true },
    text: String(index)
  }))
  const store = createStore({ messages: stored, memory: stored.slice(-300) })
  const result = await store.getMessages('chat', 400)

  assert.equal(result.length, 400)
  assert.equal('raw' in result[0], false)
})

test('removeStoredMessage deletes the payload and index entry', async () => {
  const store = createStore({
    messages: [
      { id: 'keep', jid: 'chat', timestamp: 1, text: 'keep' },
      { id: 'gone', jid: 'chat', timestamp: 2, text: 'gone' }
    ]
  })

  assert.equal((await store.getStoredMessages('chat', 10)).length, 2)
  await store.removeStoredMessage('chat', 'gone')

  const remaining = await store.getStoredMessages('chat', 10)
  assert.deepEqual(remaining.map(message => message.id), ['keep'])
  assert.equal(await store.getStoredMessage('chat', 'gone'), undefined)
})

test('mergeMessageStore moves orphaned messages to the canonical chat', async () => {
  const fromJid = '972506212172:0@s.whatsapp.net'
  const toJid = '972506212172@s.whatsapp.net'
  const store = createStore({
    messages: [{ id: 'morning', jid: fromJid, key: { remoteJid: fromJid }, timestamp: 10, text: 'morning' }]
  })

  await store.mergeMessageStore(fromJid, toJid)
  const result = await store.getMessages(toJid, 10)

  assert.equal(result.length, 1)
  assert.equal(result[0].jid, toJid)
  assert.equal(result[0].key.remoteJid, toJid)
})

test('a ciphertext write cannot replace a decrypted payload already in Redis', async () => {
  const message = { jid: 'chat', id: 'm1', text: 'decrypted', timestamp: 10 }
  const store = createStore({ messages: [message] })
  store.persistSingleMessage('chat', { ...message, text: 'placeholder', undecrypted: 'No session' } as any, { ifAbsent: true })

  assert.deepEqual(await store.getStoredMessage('chat', 'm1'), message)
})

test('merging a LID chat keeps decrypted copies already stored under the phone JID', async () => {
  const lid = '167993417978058@lid'
  const phone = '5511996392685@s.whatsapp.net'
  const decrypted = { jid: phone, id: 'm1', text: 'decrypted', timestamp: 10 }
  const placeholder = { ...decrypted, jid: lid, text: 'placeholder', undecrypted: 'No session' }
  const store = createStore({ messages: [decrypted, placeholder], memory: [placeholder] })

  await store.mergeMessageStore(lid, phone)

  assert.deepEqual(await store.getStoredMessage(phone, 'm1'), decrypted)
  assert.deepEqual(await store.getStoredMessages(phone, 10), [decrypted])
})
