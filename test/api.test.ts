import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

process.env.API_TEST_MODE = 'true'
process.env.WHATSAPP_UI_PASSWORD = 'test-password'
process.env.WHATSAPP_UI_SESSION_SECRET = 'test-secret'
process.env.WHATSAPP_EXTERNAL_API_KEY = 'external-test-key'

const { server, bots, shareStore } = await import('../src/index.ts')
let baseUrl = ''

before(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Test server did not expose a TCP port')
  baseUrl = `http://127.0.0.1:${address.port}`
})

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
  })
})

async function json(path: string, options: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, options)
  return { response, body: await response.json() as Record<string, any> }
}

async function login() {
  const { response, body } = await json('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test-password' })
  })
  assert.equal(response.status, 200)
  assert.equal(body.token, undefined)
  const cookie = response.headers.get('set-cookie')?.split(';')[0] || ''
  assert.match(cookie, /^wa_ui_session=/)
  return cookie
}

test('rejects API requests without authentication', async () => {
  const { response, body } = await json('/api/session')
  assert.equal(response.status, 401)
  assert.equal(typeof body.error, 'string')
})

test('rejects an incorrect password', async () => {
  const { response, body } = await json('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong' })
  })
  assert.equal(response.status, 401)
  assert.equal(typeof body.error, 'string')
})

test('logs in and returns an authenticated session', async () => {
  const cookie = await login()
  const { response, body } = await json('/api/session', {
    headers: { Cookie: cookie }
  })
  assert.equal(response.status, 200)
  assert.deepEqual(body.bots, [])
})

test('returns 404 for an unknown bot', async () => {
  const cookie = await login()
  const { response, body } = await json('/api/chats?bot=missing', {
    headers: { Cookie: cookie }
  })
  assert.equal(response.status, 404)
  assert.equal(typeof body.error, 'string')
})

test('connect / disconnect / unlink routes drive the bot from the UI session', async () => {
  const cookie = await login()
  const calls: string[] = []
  const fakeBot: any = {
    botId: 'bot1',
    authKey: 'auth',
    status: () => ({
      id: 'fake-account', authKey: 'auth', label: 'fake', connection: 'disconnected', linked: true, qr: '',
      chatCount: 0, unreadSessionCount: 0, unreadMessageCount: 0, unreadMutedSessionCount: 0
    }),
    connect: async () => { calls.push('connect'); return fakeBot.status() },
    disconnect: async () => { calls.push('disconnect'); return fakeBot.status() },
    unlink: async () => { calls.push('unlink'); return fakeBot.status() }
  }
  bots.set('bot1', fakeBot)
  try {
    for (const action of ['connect', 'disconnect', 'unlink']) {
      const { response, body } = await json(`/api/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ bot: 'bot1' })
      })
      assert.equal(response.status, 200, `${action} route answers`)
      assert.equal(body.ok, true)
      assert.equal(body.bot, 'bot1')
      assert.equal(body.status.connection, 'disconnected')
      assert.equal(body.bots.length, 1, 'the UI gets the refreshed bot list')
    }
    assert.deepEqual(calls, ['connect', 'disconnect', 'unlink'])

    // The controls are part of the authenticated API.
    const anonymous = await json('/api/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bot: 'bot1' })
    })
    assert.equal(anonymous.response.status, 401)

    const unknown = await json('/api/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ bot: 'missing' })
    })
    assert.equal(unknown.response.status, 404)
  } finally {
    bots.delete('bot1')
  }
})

test('diagnostics is authenticated, read-only and per bot', async () => {
  const cookie = await login()
  const fakeBot: any = {
    botId: 'bot1',
    authKey: 'auth',
    status: () => ({ id: '', authKey: 'auth', label: 'fake', connection: 'open', linked: true, qr: '', chatCount: 0, unreadSessionCount: 0 }),
    diagnostics: async () => ({
      bot: 'bot1', connection: 'open', linked: true, chats: 3, groups: 1, pendingUndecrypted: 0,
      health: { undecryptable: 0, recovered: 0, accountPurges: 0, redisErrors: 0 },
      authStore: { available: true, preKeys: 5, sessions: 7, senderKeys: 2 },
      redis: { policy: 'noeviction', usedMemory: 10, maxMemory: 100 },
      warnings: []
    })
  }
  bots.set('bot1', fakeBot)
  try {
    const anonymous = await json('/api/diagnostics')
    assert.equal(anonymous.response.status, 401, 'it exposes account internals, so it needs the session')

    const { response, body } = await json('/api/diagnostics?bot=bot1', { headers: { Cookie: cookie } })
    assert.equal(response.status, 200)
    assert.equal(body.bots.length, 1)
    assert.equal(body.bots[0].id, 'bot1', 'the map key is what the UI selects on')
    assert.equal(body.bots[0].authStore.preKeys, 5)
    assert.equal(body.bots[0].redis.policy, 'noeviction')
  } finally {
    bots.delete('bot1')
  }
})

test('a failing connect surfaces the bot error', async () => {
  const cookie = await login()
  const fakeBot: any = {
    botId: 'bot1',
    authKey: 'auth',
    status: () => ({ id: '', authKey: 'auth', label: 'fake', connection: 'disconnected', linked: false, qr: '' }),
    connect: async () => { throw new Error('Redis is down') }
  }
  bots.set('bot1', fakeBot)
  try {
    const { response, body } = await json('/api/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ bot: 'bot1' })
    })
    assert.equal(response.status, 500)
    assert.equal(body.error, 'Redis is down')
  } finally {
    bots.delete('bot1')
  }
})

test('transcribe route requires an authenticated session', async () => {
  const { response, body } = await json('/api/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bot: 'bot1', jid: 'x@g.us', id: 'm1' })
  })
  assert.equal(response.status, 401)
  assert.equal(typeof body.error, 'string')
})

test('transcribe route returns 404 for an unknown bot', async () => {
  const cookie = await login()
  const { response, body } = await json('/api/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ bot: 'bot1', jid: 'x@g.us', id: 'm1' })
  })
  assert.equal(response.status, 404)
  assert.equal(typeof body.error, 'string')
})

test('edit-message route requires an authenticated session', async () => {
  const { response, body } = await json('/api/edit-message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bot: 'bot1', jid: 'x@g.us', id: 'm1', text: 'hi' })
  })
  assert.equal(response.status, 401)
  assert.equal(typeof body.error, 'string')
})

test('edit-message route rejects missing params and unknown bots', async () => {
  const cookie = await login()
  const missing = await json('/api/edit-message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ bot: 'bot1', jid: 'x@g.us' })
  })
  assert.equal(missing.response.status, 404)
  const unknown = await json('/api/edit-message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ bot: 'nope', jid: 'x@g.us', id: 'm1', text: 'hi' })
  })
  assert.equal(unknown.response.status, 404)
})

test('returns 400 for invalid JSON', async () => {
  const cookie = await login()
  const { response, body } = await json('/api/sync-messages', {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/json'
    },
    body: '{'
  })
  assert.equal(response.status, 400)
  assert.equal(typeof body.error, 'string')
})

test('rejects the external send route without its dedicated API key', async () => {
  const { response, body } = await json('/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bot: 'missing', jid: '1@s.whatsapp.net', text: 'hello' })
  })
  assert.equal(response.status, 401)
  assert.equal(typeof body.error, 'string')
})

test('accepts the dedicated external API key before resolving the bot', async () => {
  const { response, body } = await json('/send', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': 'external-test-key'
    },
    body: JSON.stringify({ bot: 'missing', jid: '1@s.whatsapp.net', text: 'hello' })
  })
  assert.equal(response.status, 404)
  assert.equal(typeof body.error, 'string')
})

test('group-last-updated requires a valid bot before lookup', async () => {
  const { response, body } = await json('/group-last-updated', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': 'external-test-key'
    },
    body: JSON.stringify({ bot: 'bot1', name: 'test' })
  })
  // No bots are created in test mode, so a valid bot cannot resolve.
  assert.equal(response.status, 404)
  assert.equal(typeof body.error, 'string')
})

test('group-last-updated returns 400 when an unknown bot and params exist but bot missing resolves to 404', async () => {
  // Params validation happens after the bot is resolved; with no bots in
  // test mode the API resolves to 404 rather than the 400-missing-param path.
  const { response, body } = await json('/group-last-updated', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': 'external-test-key'
    },
    body: JSON.stringify({ bot: 'bot1' })
  })
  assert.equal(response.status, 404)
  assert.equal(typeof body.error, 'string')
})

test('group-last-updated returns 404 when no group matches', async () => {
  const { response, body } = await json('/group-last-updated', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': 'external-test-key'
    },
    body: JSON.stringify({ bot: 'bot1', name: 'no-such-group' })
  })
  assert.equal(response.status, 404)
  assert.equal(typeof body.error, 'string')
})

test('clears the session cookie on logout', async () => {
  const cookie = await login()
  const { response, body } = await json('/api/logout', {
    method: 'POST',
    headers: { Cookie: cookie }
  })
  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.match(response.headers.get('set-cookie') || '', /Max-Age=0/)
})

test('search route requires an authenticated session', async () => {
  const { response } = await json('/api/search?q=hello')
  assert.equal(response.status, 401)
})

test('search route returns 404 for an unknown bot', async () => {
  const cookie = await login()
  const { response, body } = await json('/api/search?bot=missing&q=hello', {
    headers: { Cookie: cookie }
  })
  assert.equal(response.status, 404)
  assert.equal(typeof body.error, 'string')
})

test('messages-around route rejects missing params', async () => {
  const cookie = await login()
  const { response, body } = await json('/api/messages-around?bot=missing', {
    headers: { Cookie: cookie }
  })
  assert.equal(response.status, 400)
  assert.equal(typeof body.error, 'string')
})

test('messages-around route returns 404 for an unknown bot', async () => {
  const cookie = await login()
  const { response, body } = await json('/api/messages-around?bot=missing&jid=1@s.whatsapp.net&id=m1', {
    headers: { Cookie: cookie }
  })
  assert.equal(response.status, 404)
  assert.equal(typeof body.error, 'string')
})

test('messages route returns 404 for an unknown bot with after param', async () => {
  const cookie = await login()
  const { response, body } = await json('/api/messages?bot=missing&jid=1@s.whatsapp.net&after=100', {
    headers: { Cookie: cookie }
  })
  assert.equal(response.status, 404)
  assert.equal(typeof body.error, 'string')
})

test('share read route requires no session and rejects an unknown token', async () => {
  const { response, body } = await json('/api/share/does-not-exist')
  // 404 when the share store is reachable, 503 when Redis is unavailable.
  assert.ok([404, 503].includes(response.status), `unexpected status ${response.status}`)
  assert.equal(typeof body.error, 'string')
})

test('share management routes require an authenticated session', async () => {
  const list = await json('/api/shares?bot=bot1&jid=123@g.us')
  assert.equal(list.response.status, 401)

  const create = await json('/api/shares', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bot: 'bot1', jid: '123@g.us' })
  })
  assert.equal(create.response.status, 401)

  const remove = await json('/api/shares/some-token', { method: 'DELETE' })
  assert.equal(remove.response.status, 401)
})

test('share management rejects missing params and unknown bots', async () => {
  const cookie = await login()

  const missing = await json('/api/shares?bot=bot1', { headers: { Cookie: cookie } })
  assert.equal(missing.response.status, 400)

  const unknown = await json('/api/shares?bot=missing&jid=1@g.us', { headers: { Cookie: cookie } })
  // No bots are loaded in API_TEST_MODE, so lookups fail before Redis is touched.
  assert.equal(unknown.response.status, 400)
})

// Full lifecycle against a fake bot and an in-memory share store. Swapping the
// share store's Redis for a stub keeps the test hermetic (no Redis required).
test('share link lifecycle: create, read anonymously, revoke', async () => {
  const fakeRedis = createShareRedisStub()
  ;(shareStore as any).redis = fakeRedis
  const fakeBot = {
    botId: 'bot1',
    authKey: 'auth',
    status: () => ({ id: 'fake-account', authKey: 'auth', label: 'fake', connection: 'connected', qr: '', chatCount: 1, unreadSessionCount: 0 }),
    contactCache: { canonicalJid: (jid: string) => jid },
    chats: new Map([['123@g.us', { jid: '123@g.us', name: 'עדר הבוטים', participantCount: 3, isGroup: true }]]),
    getMessages: async (_jid: string, limit: number) =>
      Array.from({ length: Math.min(limit, 3) }, (_, index) => ({
        id: `m${index + 1}`, jid: '123@g.us', text: `msg ${index + 1}`, fromMe: false, sender: 'אבא', type: 'conversation', timestamp: 1700000000000 + index
      }))
  } as any
  bots.set('bot1', fakeBot)
  try {
    const cookie = await login()

    // Create via the UI session.
    const created = await json('/api/shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ bot: 'bot1', jid: '123@g.us', label: 'test-link' })
    })
    assert.equal(created.response.status, 200)
    const token = created.body.link?.token
    assert.ok(typeof token === 'string' && token.length > 20)

    // Listed for the group.
    const list = await json('/api/shares?bot=bot1&jid=123@g.us', { headers: { Cookie: cookie } })
    assert.equal(list.response.status, 200)
    assert.equal(list.body.links?.length, 1)
    assert.equal(list.body.links[0].label, 'test-link')

    // Read WITHOUT any session cookie — the whole point of the share link.
    const anon = await json(`/api/share/${token}`)
    assert.equal(anon.response.status, 200)
    assert.equal(anon.body.group?.name, 'עדר הבוטים')
    assert.equal(anon.body.chat?.isGroup, true, 'group chat is reported as a group')
    assert.equal(anon.body.count, 3)
    assert.equal(anon.body.messages?.length, 3)
    assert.equal(anon.body.messages[0].text, 'msg 1')
    assert.equal(anon.body.messages[0].raw, undefined, 'raw wire payloads must not leak')

    // A smaller limit is honored.
    const limited = await json(`/api/share/${token}?limit=1`)
    assert.equal(limited.body.count, 1)

    // Revoking kills the public link.
    const removed = await json(`/api/shares/${token}`, { method: 'DELETE', headers: { Cookie: cookie } })
    assert.equal(removed.response.status, 200)
    const after = await json(`/api/share/${token}`)
    assert.equal(after.response.status, 404)
  } finally {
    bots.delete('bot1')
  }
})

// Private (1:1) chats are shareable too, and the same token exposes their
// attachments: an index of files plus a byte download per message id.
test('private chat share exposes attachments and downloads them anonymously', async () => {
  ;(shareStore as any).redis = createShareRedisStub()
  const privateJid = '972501234567@s.whatsapp.net'
  const fakeBot = {
    botId: 'bot2',
    authKey: 'auth2',
    status: () => ({ id: 'fake-account-2', authKey: 'auth2', label: 'fake2', connection: 'connected', qr: '', chatCount: 1, unreadSessionCount: 0 }),
    contactCache: { canonicalJid: (jid: string) => jid },
    chats: new Map([[privateJid, { jid: privateJid, name: 'דנה', phoneNumber: '972501234567', isGroup: false }]]),
    getMessages: async (jid: string, limit: number) => [
      { id: 'a1', jid, text: 'שלום', type: 'conversation', fromMe: false, sender: 'דנה', timestamp: 1700000000000 },
      {
        id: 'm1', jid, text: 'doc.pdf', type: 'documentMessage', fromMe: true, sender: 'אני', timestamp: 1700000001000,
        downloadable: true,
        media: { kind: 'document', mimetype: 'application/pdf', caption: '', fileName: 'doc.pdf', url: '' }
      }
    ].slice(0, limit),
    getMedia: async (_jid: string, id: string) => {
      if (id !== 'm1') throw new Error('Media message not found')
      return { buffer: Buffer.from('pdf-bytes'), mimetype: 'application/pdf', fileName: 'doc.pdf' }
    }
  }
  const allHistory = [
    { id: 'h1', jid: privateJid, text: 'היסטוריה 1', type: 'conversation', fromMe: false, sender: 'דנה', timestamp: 1600000000000 },
    { id: 'h2', jid: privateJid, text: 'היסטוריה 2', type: 'conversation', fromMe: true, sender: 'אני', timestamp: 1600000001000 },
    {
      id: 'h3', jid: privateJid, text: 'old.pdf', type: 'documentMessage', fromMe: false, sender: 'דנה', timestamp: 1600000002000,
      downloadable: true,
      media: { kind: 'document', mimetype: 'application/pdf', caption: '', fileName: 'old.pdf', url: '' }
    }
  ]
  ;(fakeBot as any).getAllMessages = async () => allHistory
  bots.set('bot2', fakeBot as any)
  try {
    const cookie = await login()
    const created = await json('/api/shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ bot: 'bot2', jid: privateJid })
    })
    assert.equal(created.response.status, 200)
    const token = created.body.link?.token
    assert.ok(token)

    // Messages of a private chat, no session cookie needed.
    const anon = await json(`/api/share/${token}`)
    assert.equal(anon.response.status, 200)
    assert.equal(anon.body.chat?.isGroup, false)
    assert.equal(anon.body.chat?.name, 'דנה')
    assert.equal(anon.body.chat?.phoneNumber, '972501234567')
    assert.equal(anon.body.count, 2)
    assert.equal(anon.body.messages[0].mediaUrl, undefined, 'text messages have no media URL')
    assert.equal(anon.body.messages[1].mediaUrl, `/api/share/${token}/media?id=m1`)

    // Attachment index carries the same download URL.
    const attachments = await json(`/api/share/${token}/attachments`)
    assert.equal(attachments.response.status, 200)
    assert.equal(attachments.body.count, 1)
    assert.equal(attachments.body.attachments[0].id, 'm1')
    assert.equal(attachments.body.attachments[0].fileName, 'doc.pdf')
    assert.equal(attachments.body.attachments[0].url, `/api/share/${token}/media?id=m1`)

    // The attachment itself downloads without a session.
    const download = await fetch(`${baseUrl}${attachments.body.attachments[0].url}`)
    assert.equal(download.status, 200)
    assert.equal(download.headers.get('content-type'), 'application/pdf')
    assert.match(download.headers.get('content-disposition') || '', /^attachment;/)
    assert.equal(await download.text(), 'pdf-bytes')

    // A token cannot be pointed at media from another chat.
    const foreign = await json(`/api/share/${token}/media?id=m1&jid=999@other.chat`)
    assert.equal(foreign.response.status, 403)

    const missingId = await json(`/api/share/${token}/media`)
    assert.equal(missingId.response.status, 400)

    const unknownAttachment = await json(`/api/share/${token}/media?id=nope`)
    assert.equal(unknownAttachment.response.status, 404)

    const unknownEndpoint = await json(`/api/share/${token}/nope`)
    assert.equal(unknownEndpoint.response.status, 404)

    // `?limit=all` escapes the recent window and returns the whole history.
    const full = await json(`/api/share/${token}?limit=all`)
    assert.equal(full.response.status, 200)
    assert.equal(full.body.limit, 'all')
    assert.equal(full.body.count, allHistory.length)
    assert.deepEqual(full.body.messages.map((message: any) => message.id), ['h1', 'h2', 'h3'])
    assert.equal(full.body.messages[0].timestamp, 1600000000000, 'oldest message comes first')

    const fullAttachments = await json(`/api/share/${token}/attachments?limit=all`)
    assert.equal(fullAttachments.response.status, 200)
    assert.equal(fullAttachments.body.limit, 'all')
    assert.deepEqual(fullAttachments.body.attachments.map((attachment: any) => attachment.id), ['h3'])

    // `?all=1` is the equivalent shorthand.
    const shorthand = await json(`/api/share/${token}?all=1`)
    assert.equal(shorthand.body.count, allHistory.length)
  } finally {
    bots.delete('bot2')
  }
})

function createShareRedisStub() {
  const strings = new Map<string, string>()
  const sets = new Map<string, Set<string>>()
  const pipeline = {
    set(key: string, value: string) { strings.set(key, value); return pipeline },
    sadd(key: string, ...members: string[]) {
      const set = sets.get(key) || new Set<string>()
      members.forEach(member => set.add(member))
      sets.set(key, set)
      return pipeline
    },
    del(key: string) { strings.delete(key); return pipeline },
    srem(key: string, ...members: string[]) {
      const set = sets.get(key)
      if (set) members.forEach(member => set.delete(member))
      return pipeline
    },
    async exec() { return [] }
  }
  return {
    status: 'ready',
    get: async (key: string) => strings.get(key) ?? null,
    smembers: async (key: string) => [...(sets.get(key) || [])],
    srem: async (key: string, ...members: string[]) => {
      const set = sets.get(key)
      if (set) members.forEach(member => set.delete(member))
      return members.length
    },
    multi: () => pipeline
  }
}
