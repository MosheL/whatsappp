import { Bot, createBot } from './bot.ts'
import type { BotStatus } from './types.ts'
import { ShareStore } from './share-store.ts'
import Busboy from 'busboy'
import crypto from 'crypto'
import { Redis } from 'ioredis'
import fs from 'fs'
import http from 'http'
import path from 'path'
import serveStatic from 'serve-static'
import { fileURLToPath } from 'url'
import { WebSocketServer } from 'ws'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const distDir = path.join(rootDir, 'dist')
const port = Number(process.env.PORT || 3000)
const uiPassword = process.env.WHATSAPP_UI_PASSWORD || process.env.UI_PASSWORD || process.env.WEB_PASSWORD || 'admin'
const sessionSecret = process.env.WHATSAPP_UI_SESSION_SECRET || crypto.createHmac('sha256', 'wa-ui-salt').update(uiPassword).digest('base64url')
const tokenTtlMs = Number(process.env.WHATSAPP_UI_TOKEN_TTL_MS || 30 * 24 * 60 * 60 * 1000)
const sessionCookieName = 'wa_ui_session'
const externalApiKey = process.env.WHATSAPP_EXTERNAL_API_KEY || ''
const maxFailedLogins = Number(process.env.MAX_FAILED_LOGINS || 10)
const loginBlockDurationMs = Number(process.env.LOGIN_BLOCK_DURATION_MS || 30 * 60 * 1000)
// Exported for API tests: tests run in API_TEST_MODE (no bots are created) and
// inject fake bots / a stubbed share-store Redis client.
export const bots = new Map<string, Bot>()
const apiTestMode = process.env.API_TEST_MODE === 'true'
// Public share tokens are anonymous read access to one chat's recent messages
// (a group or a private/1:1 conversation).
// They are independent of the UI session, so the read route is served before the
// auth guard below.
export const shareStore = new ShareStore(new Redis({
  host: process.env.REDIS_HOST ?? '127.0.0.1',
  port: Number(process.env.REDIS_PORT ?? 6379),
  password: process.env.REDIS_PASS || undefined,
  db: 6,
  lazyConnect: true,
  // Fail fast: sharing is a side feature and must never stall the HTTP server
  // (or tests) when Redis is unreachable.
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 3000,
  retryStrategy: () => null
}))
const shareReadLimit = Number(process.env.WHATSAPP_SHARE_LIMIT || 300)
// `?limit=all` streams the chat's whole stored history instead of the recent
// window. Off by default only when explicitly disabled; the optional max keeps
// one request from pulling an unbounded archive (0 = no cap).
const shareAllowAll = process.env.WHATSAPP_SHARE_ALLOW_ALL !== 'false'
const shareAllMax = Math.max(0, Number(process.env.WHATSAPP_SHARE_ALL_MAX || 0) || 0)

// ioredis emits 'error' events that would otherwise crash the process when no
// listener is attached. Log them once and move on.
let shareRedisErrorLogged = false
;(shareStore as any).redis.on('error', (err: Error) => {
  if (shareRedisErrorLogged) return
  shareRedisErrorLogged = true
  console.error('Share store Redis error:', err.message)
})

// Never let the share Redis socket keep the process alive on its own (tests and
// graceful shutdowns rely on the HTTP server being the only thing holding it).
function unrefShareRedis() {
  const stream = (shareStore as any).redis?.stream
  if (stream && typeof stream.unref === 'function') stream.unref()
}
unrefShareRedis()

// Only connect when a share route is actually used, so test runs and installs
// without Redis reachable don't crash at import time.
let shareRedisReady: Promise<void> | undefined
function ensureShareRedis() {
  const client = (shareStore as any).redis as Redis
  if (client.status === 'ready') return Promise.resolve()
  if (!shareRedisReady) {
    shareRedisReady = client.connect()
      .then(() => { unrefShareRedis() })
      .catch(err => {
        // Reset so a later request can retry after Redis comes back.
        shareRedisReady = undefined
        throw err
      })
  }
  return shareRedisReady
}

// IP tracking for failed login attempts
const loginAttempts = new Map<string, { count: number, blockedUntil: number }>()

async function readBotJson(req: http.IncomingMessage, res: http.ServerResponse): Promise<{ data: Record<string, any>; bot: Bot } | undefined> {
  let data: Record<string, any>
  try {
    data = await readBody(req)
  } catch {
    sendJson(res, 400, { error: 'בקשה לא תקינה' })
    return
  }
  const bot = bots.get(data.bot)
  if (!bot) {
    sendJson(res, 404, { error: 'לקוח לא נמצא' })
    return
  }
  return { data, bot }
}

function getClientIp(req: http.IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for']
  if (forwarded) {
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded.split(',')[0]
    return first.trim()
  }
  return req.socket.remoteAddress || 'unknown'
}

function checkIpBlocked(ip: string): boolean {
  const entry = loginAttempts.get(ip)
  if (!entry) return false
  if (entry.blockedUntil && Date.now() < entry.blockedUntil) return true
  if (entry.blockedUntil && Date.now() >= entry.blockedUntil) {
    loginAttempts.delete(ip)
    return false
  }
  return false
}

function recordFailedLogin(ip: string) {
  let entry = loginAttempts.get(ip)
  if (!entry) {
    entry = { count: 0, blockedUntil: 0 }
    loginAttempts.set(ip, entry)
  }
  entry.count += 1
  if (entry.count >= maxFailedLogins) {
    entry.blockedUntil = Date.now() + loginBlockDurationMs
  }
}

function resetLoginAttempts(ip: string) {
  loginAttempts.delete(ip)
}

if (!apiTestMode) {
  await Promise.all([
    createBot('auth', 'קבוצות', 'bot1').then(bot => bots.set('bot1', bot)),
    createBot('auth2', 'אישי', 'bot2').then(bot => bots.set('bot2', bot))
  ])
}

function sniffImageMime(buffer: Buffer): string {
  if (!buffer || buffer.length < 12) return 'application/octet-stream'
  if (buffer[0] === 0xFF && buffer[1] === 0xD8) return 'image/jpeg'
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return 'image/png'
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return 'image/gif'
  if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) return 'image/webp'
  return 'application/octet-stream'
}

function sendJson(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(JSON.stringify(data))
}

function readBody(req: http.IncomingMessage) {
  return new Promise<any>((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve(raw ? JSON.parse(raw) : {})
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function readMultipart(req: http.IncomingMessage) {
  return new Promise<{
    fields: Record<string, string>
    file?: { buffer: Buffer, fileName: string, mimeType: string }
  }>((resolve, reject) => {
    const fields: Record<string, string> = {}
    let file: { chunks: Buffer[], fileName: string, mimeType: string } | undefined
    const busboy = Busboy({ headers: req.headers, defParamCharset: 'utf8', limits: { files: 1, fileSize: 50 * 1024 * 1024 } })

    busboy.on('field', (name, value) => {
      fields[name] = value
    })
    busboy.on('file', (_name, stream, info) => {
      file = { chunks: [], fileName: normalizeUploadedFileName(info.filename || 'file'), mimeType: info.mimeType || 'application/octet-stream' }
      stream.on('data', chunk => file?.chunks.push(chunk))
    })
    busboy.on('error', reject)
    busboy.on('finish', () => {
      resolve({
        fields,
        file: file ? { buffer: Buffer.concat(file.chunks), fileName: file.fileName, mimeType: file.mimeType } : undefined
      })
    })
    req.pipe(busboy)
  })
}

function normalizeUploadedFileName(fileName: string) {
  const clean = fileName.replace(/[/\\]/g, '').trim() || 'file'
  if (!/[ÃÂ×�]/.test(clean)) return clean
  try {
    const repaired = Buffer.from(clean, 'latin1').toString('utf8')
    if (/[\u0590-\u05ff]/.test(repaired)) return repaired.replace(/[/\\]/g, '').trim() || clean
  } catch {}
  return clean
}

function contentDisposition(fileName: string, download = false) {
  const clean = (fileName || 'file').replace(/[\r\n"]/g, '').replace(/[/\\]/g, '').trim() || 'file'
  const fallback = clean.replace(/[^\x20-\x7e]/g, '_')
  return `${download ? 'attachment' : 'inline'}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(clean)}`
}

function getCookies(req: http.IncomingMessage): Record<string, string> {
  const cookies: Record<string, string> = {}
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const name = part.slice(0, index).trim()
    if (!name) continue
    cookies[name] = decodeURIComponent(part.slice(index + 1).trim())
  }
  return cookies
}

function getToken(req: http.IncomingMessage) {
  const header = req.headers.authorization || ''
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : ''
  return bearer || getCookies(req)[sessionCookieName] || ''
}

function sessionCookie(req: http.IncomingMessage, token: string, maxAgeSeconds: number) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
  const secure = forwardedProto === 'https' || Boolean((req.socket as any).encrypted)
  return `${sessionCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`
}

function isExternalAuthed(req: http.IncomingMessage) {
  if (!externalApiKey) return false
  const supplied = String(req.headers['x-api-key'] || '')
  const expected = Buffer.from(externalApiKey)
  const actual = Buffer.from(supplied)
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

function base64url(data: string | Buffer) {
  return Buffer.from(data).toString('base64url')
}

function sign(data: string) {
  return crypto.createHmac('sha256', sessionSecret).update(data).digest('base64url')
}

function createSessionToken() {
  const payload = base64url(JSON.stringify({ iat: Date.now(), exp: Date.now() + tokenTtlMs }))
  return `${payload}.${sign(payload)}`
}

function verifySessionToken(token: string) {
  const [payload, signature] = token.split('.')
  if (!payload || !signature) return false
  const expected = sign(payload)
  if (signature.length !== expected.length) return false
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return false

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return Number(data.exp || 0) > Date.now()
  } catch {
    return false
  }
}

function isAuthed(req: http.IncomingMessage) {
  return verifySessionToken(getToken(req))
}

function botPayload() {
  return [...bots.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, bot]) => {
    const status = bot.status()
    return { ...status, id, accountId: status.id }
  })
}

function getRequestedBot(id?: string | null) {
  if (id && bots.has(id)) return bots.get(id)
  return [...bots.entries()].sort(([a], [b]) => a.localeCompare(b))[0]?.[1]
}

function serveStaticMiddleware(req: http.IncomingMessage, res: http.ServerResponse) {
  serveStatic(distDir, {
    dotfiles: 'deny',
    index: ['index.html'],
    setHeaders: (res, path, stat) => {
      res.setHeader('Cache-Control', 'no-store')
    }
  })(req, res, () => {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('UI not built. Run npm run build.')
  })
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url || '/', `http://${req.headers.host}`)



  if (req.method === 'POST' && url.pathname === '/api/login') {
    try {
      const ip = getClientIp(req)
      
      if (checkIpBlocked(ip)) {
        sendJson(res, 429, { error: 'יותר מדי ניסיונות כניסה. נסה שוב מאוחר יותר.' })
        return
      }
      
      const data = await readBody(req)
      if (data.password !== uiPassword) {
        recordFailedLogin(ip)
        sendJson(res, 401, { error: 'סיסמה שגויה' })
        return
      }
      resetLoginAttempts(ip)
      const token = createSessionToken()
      res.setHeader('Set-Cookie', sessionCookie(req, token, Math.max(1, Math.floor(tokenTtlMs / 1000))))
      sendJson(res, 200, { bots: botPayload() })
    } catch {
      sendJson(res, 400, { error: 'בקשה לא תקינה' })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/send') {
    if (!isExternalAuthed(req)) {
      sendJson(res, 401, { error: 'External API key required' })
      return
    }
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      await parsed.bot.sendText(parsed.data.jid, parsed.data.text)
      res.end('OK')
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(err.message)
    }
    return
  }

  // Look up a group (by jid, or by name substring) and report when it was
  // last updated (the timestamp of its most recent message).
  if (req.method === 'POST' && url.pathname === '/group-last-updated') {
    if (!isExternalAuthed(req)) {
      sendJson(res, 401, { error: 'External API key required' })
      return
    }
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    const { data, bot } = parsed
    const jid = typeof data.jid === 'string' ? data.jid.trim() : ''
    const name = typeof data.name === 'string' ? data.name.trim() : ''
    if (!jid && !name) {
      sendJson(res, 400, { error: 'Missing jid or name' })
      return
    }
    const groups = bot.listChats().filter(chat => chat.isGroup)
    const matches = groups.filter(chat => {
      if (jid) {
        const canonical = bot.contactCache.canonicalJid(chat.jid)
        return chat.jid === jid || canonical === jid || canonical === bot.contactCache.canonicalJid(jid)
      }
      return String(chat.name || '').toLowerCase().includes(name.toLowerCase())
    })
    if (!matches.length) {
      sendJson(res, 404, { error: 'Group not found' })
      return
    }
    const results = matches.map(group => ({
      jid: group.jid,
      name: group.name,
      lastUpdated: group.timestamp || 0,
      lastUpdatedDate: group.timestamp ? new Date(group.timestamp).toISOString() : null,
      lastMessage: group.lastMessage,
      participantCount: group.participantCount
    }))
    if (jid) {
      sendJson(res, 200, results[0])
    } else {
      sendJson(res, 200, { results })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/logout') {
    res.setHeader('Set-Cookie', sessionCookie(req, '', 0))
    sendJson(res, 200, { ok: true })
    return
  }

  // -------- Public chat share (no login) --------
  // One token grants read access to a single chat — a group or a private
  // (1:1) conversation — so automation/AI consumers can poll both.
  //   GET /api/share/<token>[?limit=300]             last N messages (JSON)
  //   GET /api/share/<token>/attachments[?limit=300] attachment index + download URLs
  //   GET /api/share/<token>/media?id=<messageId>    attachment bytes
  if (req.method === 'GET' && url.pathname.startsWith('/api/share/')) {
    const rest = url.pathname.slice('/api/share/'.length)
    const slash = rest.indexOf('/')
    const token = decodeURIComponent(slash < 0 ? rest : rest.slice(0, slash))
    const action = slash < 0 ? '' : rest.slice(slash + 1).replace(/\/+$/, '')
    if (!token) {
      sendJson(res, 400, { error: 'Missing share token' })
      return
    }

    let link
    try {
      await ensureShareRedis()
      link = await shareStore.get(token)
    } catch {
      sendJson(res, 503, { error: 'Share store unavailable' })
      return
    }
    if (!link) {
      sendJson(res, 404, { error: 'Share link not found' })
      return
    }
    const bot = bots.get(link.bot)
    if (!bot) {
      sendJson(res, 404, { error: 'Client not found' })
      return
    }

    const jid = bot.contactCache.canonicalJid(link.jid)
    const chat = bot.chats.get(jid)
    const mediaBase = `/api/share/${encodeURIComponent(token)}/media`
    const chatInfo = {
      jid,
      name: chat?.name || '',
      phoneNumber: chat?.phoneNumber || '',
      participantCount: chat?.participantCount,
      isGroup: Boolean(chat?.isGroup)
    }

    // Download one attachment. The (optional) jid may only point at the chat the
    // token belongs to, so a token can never be used to pull media from elsewhere.
    if (action === 'media') {
      const messageId = url.searchParams.get('id') || ''
      const requestedJid = (url.searchParams.get('jid') || '').trim()
      if (!messageId) {
        sendJson(res, 400, { error: 'Missing message id' })
        return
      }
      if (requestedJid && bot.contactCache.canonicalJid(requestedJid) !== jid) {
        sendJson(res, 403, { error: 'Message is not part of this chat' })
        return
      }
      try {
        const media = await bot.getMedia(jid, messageId)
        res.writeHead(200, {
          'Content-Type': media.mimetype || 'application/octet-stream',
          'Content-Disposition': contentDisposition(media.fileName || messageId, true),
          'Cache-Control': 'private, max-age=86400'
        })
        res.end(media.buffer)
      } catch (err: any) {
        sendJson(res, 404, { error: err.message || 'Attachment not available' })
      }
      return
    }

    if (action && action !== 'attachments') {
      sendJson(res, 404, { error: 'Unknown share endpoint' })
      return
    }

    // `limit=all` (or `?all=1`) returns the whole stored history; numbers stay
    // capped by WHATSAPP_SHARE_LIMIT so one call can't accidentally pull it all.
    const limitParam = String(url.searchParams.get('limit') ?? '').trim().toLowerCase()
    const wantsAll = limitParam === 'all' || ['1', 'true', 'yes'].includes(String(url.searchParams.get('all') ?? '').toLowerCase())
    if (wantsAll && !shareAllowAll) {
      sendJson(res, 403, { error: 'Full history is disabled' })
      return
    }
    const requested = Number(limitParam || shareReadLimit)
    const limit = wantsAll ? 'all' : Math.max(1, Math.min(Number.isFinite(requested) ? requested : shareReadLimit, shareReadLimit))
    let messages
    try {
      messages = !wantsAll
        ? await bot.getMessages(jid, limit as number)
        : shareAllMax > 0
          ? await bot.getAllMessages(jid, shareAllMax)
          : await bot.getAllMessages(jid)
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
      return
    }

    // Attachment index: one entry per media message, with a ready-to-fetch URL.
    if (action === 'attachments') {
      const attachments = messages
        .filter(message => message.media)
        .map(message => ({
          id: message.id,
          timestamp: message.timestamp,
          fromMe: Boolean(message.fromMe),
          sender: message.sender,
          kind: message.media!.kind,
          mimetype: message.media!.mimetype,
          fileName: message.media!.fileName || '',
          caption: message.media!.caption || '',
          ready: Boolean(message.downloadable),
          url: `${mediaBase}?id=${encodeURIComponent(message.id)}`
        }))
      sendJson(res, 200, {
        token,
        chat: chatInfo,
        group: chatInfo,
        label: link.label || null,
        limit,
        count: attachments.length,
        attachments
      })
      return
    }

    sendJson(res, 200, {
      token,
      chat: chatInfo,
      group: chatInfo,
      label: link.label || null,
      limit,
      count: messages.length,
      messages: messages.map(message => message.media
        ? { ...message, mediaUrl: `${mediaBase}?id=${encodeURIComponent(message.id)}` }
        : message)
    })
    return
  }

  if (url.pathname.startsWith('/api/') && !isAuthed(req)) {
    sendJson(res, 401, { error: 'נדרש להתחבר' })
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/avatar') {
    try {
      const botId = url.searchParams.get('bot') || ''
      let jid = url.searchParams.get('jid') || ''
      const size = url.searchParams.get('size') === 'large' ? 'large' : 'default'
      const bot = bots.get(botId)
      if (!bot || !jid) {
        sendJson(res, 404, { error: 'לא נמצא' })
        return
      }
      jid = bot.contactCache.canonicalJid(jid)
      const cacheKey = Bot.avatarKey(bot.authKey, jid, size)
      const cached = await bot.redis.getBuffer(cacheKey)
      if (cached) {
        res.writeHead(200, {
          'Content-Type': sniffImageMime(cached),
          'Cache-Control': 'private, max-age=86400'
        })
        res.end(cached)
      } else {
        // Populate both small + large on the first fetch, then re-read the key.
        await bot.loadAvatar(jid)
        const refreshed = await bot.redis.getBuffer(cacheKey)
        if (refreshed) {
          res.writeHead(200, {
            'Content-Type': sniffImageMime(refreshed),
            'Cache-Control': 'private, max-age=86400'
          })
          res.end(refreshed)
        } else {
          sendJson(res, 404, { error: 'תמונה לא זמינה' })
        }
      }
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/session') {
    sendJson(res, 200, { bots: botPayload() })
    return
  }

  // Why a message did not arrive: socket state, decryption failures and the health
  // of the Redis that holds the Signal keys. Read-only, and cheap enough to poll.
  if (req.method === 'GET' && url.pathname === '/api/diagnostics') {
    try {
      const reports = []
      for (const [id, bot] of bots) {
        if (url.searchParams.get('bot') && url.searchParams.get('bot') !== id) continue
        reports.push({ id, ...(await (bot as any).diagnostics()) })
      }
      sendJson(res, 200, { bots: reports })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  // Link / unlink the WhatsApp device from the UI (the only place: the QR is
  // never printed to the terminal).
  if (req.method === 'POST' && ['/api/connect', '/api/disconnect', '/api/unlink'].includes(url.pathname)) {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      const action = url.pathname.slice('/api/'.length) as 'connect' | 'disconnect' | 'unlink'
      const status = await parsed.bot[action]()
      sendJson(res, 200, { ok: true, bot: parsed.data.bot, status, bots: botPayload() })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/chats') {
    const bot = getRequestedBot(url.searchParams.get('bot'))
    if (!bot) {
      sendJson(res, 404, { error: 'לקוח לא נמצא' })
      return
    }
    const chats = bot.listChats().filter(chat => chat.timestamp || chat.lastMessage)
    sendJson(res, 200, { chats })
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/contacts') {
    const bot = getRequestedBot(url.searchParams.get('bot'))
    if (!bot) {
      sendJson(res, 404, { error: 'לקוח לא נמצא' })
      return
    }
    const contacts = bot.listContacts()
    sendJson(res, 200, { contacts })
    return
  }

  // DEBUG: raw wire content of a stored message. Privileged — requires the UI session
  // cookie (checked below with the other /api routes) AND the external API key header,
  // because raw exposes full message internals.
  if (req.method === 'GET' && url.pathname === '/api/message-raw') {
    if (!isExternalAuthed(req)) {
      sendJson(res, 401, { error: 'External API key required' })
      return
    }
    const bot = bots.get(url.searchParams.get('bot') || '')
    const jid = url.searchParams.get('jid') || ''
    const id = url.searchParams.get('id') || ''
    if (!bot || !jid || !id) {
      sendJson(res, 400, { error: 'missing bot/jid/id' })
      return
    }
    const message = await bot.messageStore.getStoredMessage(jid, id)
    sendJson(res, 200, { raw: message?.raw ?? null })
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/messages') {
    const bot = bots.get(url.searchParams.get('bot') || '')
    const jid = url.searchParams.get('jid') || ''
    const before = Number(url.searchParams.get('before') || 0) || undefined
    const after = Number(url.searchParams.get('after') || 0) || undefined
    const limit = Number(url.searchParams.get('limit') || 200)
    if (!bot) {
      sendJson(res, 404, { error: 'לקוח לא נמצא' })
      return
    }
    sendJson(res, 200, { messages: await bot.getMessages(jid, limit, before, after) })
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/messages-around') {
    const jid = url.searchParams.get('jid') || ''
    const id = url.searchParams.get('id') || ''
    if (!jid || !id) {
      sendJson(res, 400, { error: 'חסר נמען או הודעה' })
      return
    }
    const bot = bots.get(url.searchParams.get('bot') || '')
    const limit = Number(url.searchParams.get('limit') || 40)
    if (!bot) {
      sendJson(res, 404, { error: 'לקוח לא נמצא' })
      return
    }
    try {
      sendJson(res, 200, await bot.getMessagesAround(jid, id, limit))
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/search') {
    const bot = getRequestedBot(url.searchParams.get('bot'))
    if (!bot) {
      sendJson(res, 404, { error: 'לקוח לא נמצא' })
      return
    }
    const q = url.searchParams.get('q') || ''
    const limit = Number(url.searchParams.get('limit') || 50)
    const chat = url.searchParams.get('chat') || undefined
    try {
      sendJson(res, 200, await bot.searchMessages(q, { chatJid: chat, limit }))
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/group-participants') {
    const bot = bots.get(url.searchParams.get('bot') || '')
    const jid = url.searchParams.get('jid') || ''
    if (!bot) {
      sendJson(res, 404, { error: 'לקוח לא נמצא' })
      return
    }
    try {
      const [participants, info] = await Promise.all([bot.groupParticipants(jid), bot.groupInfo(jid)])
      sendJson(res, 200, { participants, info })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  // Public join link for a group. Fails when the bot is not a group admin —
  // the UI treats any error as "link not available" and hides the section.
  if (req.method === 'GET' && url.pathname === '/api/group-invite') {
    const bot = bots.get(url.searchParams.get('bot') || '')
    const jid = url.searchParams.get('jid') || ''
    if (!bot || !jid) {
      sendJson(res, 400, { error: 'חסר לקוח או נמען' })
      return
    }
    try {
      sendJson(res, 200, { link: await bot.groupInviteLink(jid) })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  // -------- Groups the bot administers (for "add user to group" pickers) --------
  if (req.method === 'GET' && url.pathname === '/api/managed-groups') {
    const bot = bots.get(url.searchParams.get('bot') || '')
    if (!bot) {
      sendJson(res, 404, { error: 'לקוח לא נמצא' })
      return
    }
    try {
      sendJson(res, 200, { groups: await bot.managedGroups() })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  // -------- Share link management (UI session required) --------
  if (req.method === 'GET' && url.pathname === '/api/shares') {
    const bot = bots.get(url.searchParams.get('bot') || '')
    const jid = url.searchParams.get('jid') || ''
    if (!bot || !jid) {
      sendJson(res, 400, { error: 'חסר לקוח או נמען' })
      return
    }
    try {
      await ensureShareRedis()
      const links = await shareStore.list(bot.botId, bot.contactCache.canonicalJid(jid))
      sendJson(res, 200, { links })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/shares') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    const { data, bot } = parsed
    if (!data.jid) {
      sendJson(res, 400, { error: 'חסר נמען' })
      return
    }
    try {
      await ensureShareRedis()
      const link = await shareStore.create(
        bot.botId,
        bot.contactCache.canonicalJid(data.jid),
        typeof data.label === 'string' ? data.label : ''
      )
      sendJson(res, 200, { link })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'DELETE' && url.pathname.startsWith('/api/shares/')) {
    const token = decodeURIComponent(url.pathname.slice('/api/shares/'.length))
    if (!token) {
      sendJson(res, 400, { error: 'חסר מזהה קישור' })
      return
    }
    try {
      await ensureShareRedis()
      const removed = await shareStore.delete(token)
      sendJson(res, removed ? 200 : 404, removed ? { ok: true } : { error: 'קישור לא נמצא' })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/group-add') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    const { data, bot } = parsed
    try {
      await bot.groupAddParticipant(data.jid, data.phone)
      sendJson(res, 200, { ok: true })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/group-leave') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    const { data, bot } = parsed
    try {
      await bot.groupLeave(data.jid)
      sendJson(res, 200, { ok: true })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/group-update') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    const { data, bot } = parsed
    try {
      const subject = typeof data.subject === 'string' ? data.subject : undefined
      const description = typeof data.description === 'string' ? data.description : undefined
      await bot.groupUpdate(data.jid, subject, description)
      sendJson(res, 200, { ok: true })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/group-photo') {
    try {
      const data = await readMultipart(req)
      const bot = bots.get(data.fields.bot)
      if (!bot) {
        sendJson(res, 404, { error: 'לקוח לא נמצא' })
        return
      }
      const jid = data.fields.jid || ''
      if (!jid || !data.file) {
        sendJson(res, 400, { error: 'חסר מזהה קבוצה או קובץ' })
        return
      }
      if (!/^image\//i.test(data.file.mimeType) && !/\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(data.file.fileName)) {
        sendJson(res, 400, { error: 'אפשר להעלות רק תמונה' })
        return
      }
      await bot.setGroupPhoto(jid, data.file.buffer)
      sendJson(res, 200, { ok: true })
    } catch (err: any) {
      sendJson(res, 500, { error: err?.message || 'שינוי תמונת הקבוצה נכשל' })
    }
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/media') {
    try {
      const bot = bots.get(url.searchParams.get('bot') || '')
      const jid = url.searchParams.get('jid') || ''
      const id = url.searchParams.get('id') || ''
      if (!bot) {
        sendJson(res, 404, { error: 'לקוח לא נמצא' })
        return
      }
      if (!jid || !id) {
        sendJson(res, 400, { error: 'חסר מזהה מדיה' })
        return
      }
      const media = await bot.getMedia(jid, id)
      res.writeHead(200, {
        'Content-Type': media.mimetype,
        'Content-Disposition': contentDisposition(media.fileName || id),
        'Cache-Control': 'private, max-age=86400'
      })
      res.end(media.buffer)
    } catch (err: any) {
      sendJson(res, 404, { error: err.message })
    }
    return
  }

  // Transcribe (speech-to-text) an audio/video message. `url`/`model` let the
  // caller target a specific transcription server; read-only groups store the
  // text on the message instead of posting it.
  if (req.method === 'POST' && url.pathname === '/api/transcribe') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    const { data, bot } = parsed
    if (!data.jid || !data.id) {
      sendJson(res, 400, { error: 'חסר נמען או מזהה הודעה' })
      return
    }
    try {
      const result = await bot.transcribeMessage(data.jid, data.id, {
        url: typeof data.url === 'string' && data.url ? data.url : undefined,
        model: typeof data.model === 'string' && data.model ? data.model : undefined,
        force: Boolean(data.force),
        post: data.post !== false
      })
      sendJson(res, 200, { ok: true, ...result })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  // Edit a previously sent (fromMe) text message.
  if (req.method === 'POST' && url.pathname === '/api/edit-message') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    const { data, bot } = parsed
    if (!data.jid || !data.id || typeof data.text !== 'string') {
      sendJson(res, 400, { error: 'חסר נמען, מזהה או טקסט' })
      return
    }
    try {
      const result = await bot.editMessage(data.jid, data.id, data.text)
      sendJson(res, 200, { ok: true, ...result })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/sync-messages') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.jid) {
        sendJson(res, 400, { error: 'חסר נמען' })
        return
      }
      const result = await parsed.bot.syncOlderMessages(parsed.data.jid, Number(parsed.data.count || 50))
      sendJson(res, 200, { ok: true, ...result })
    } catch (err: any) {
      sendJson(res, Number(err.statusCode || 500), { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/mark-read') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.jid) {
        sendJson(res, 400, { error: 'חסר נמען' })
        return
      }
      const result = await parsed.bot.markRead(parsed.data.jid)
      sendJson(res, 200, { ok: true, ...result })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/mark-all-read') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      const result = await parsed.bot.markAllRead()
      sendJson(res, 200, { ok: true, ...result })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/local-read') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.jid) {
        sendJson(res, 400, { error: 'חסר נמען' })
        return
      }
      const result = await parsed.bot.markLocalRead(parsed.data.jid)
      sendJson(res, 200, { ok: true, ...result })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  // -------- Scheduled ("send later") messages --------
  if (req.method === 'POST' && url.pathname === '/api/schedule-message') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      const sendAt = Number(parsed.data.sendAt)
      if (!parsed.data.jid || !parsed.data.text || !Number.isFinite(sendAt) || sendAt <= Date.now()) {
        sendJson(res, 400, { error: 'חסר נמען, טקסט או זמן עתידי' })
        return
      }
      const result = await parsed.bot.scheduleMessage(parsed.data.jid, parsed.data.text, sendAt)
      sendJson(res, 200, { ok: true, ...result })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/scheduled-messages') {
    const bot = bots.get(url.searchParams.get('bot') || '')
    if (!bot) {
      sendJson(res, 404, { error: 'לקוח לא נמצא' })
      return
    }
    try {
      sendJson(res, 200, { messages: await bot.scheduledMessages(url.searchParams.get('jid') || undefined) })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/scheduled-update') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      const sendAt = Number(parsed.data.sendAt)
      if (!parsed.data.id || !parsed.data.text || !Number.isFinite(sendAt) || sendAt <= Date.now()) {
        sendJson(res, 400, { error: 'חסר מזהה, טקסט או זמן עתידי' })
        return
      }
      const result = await parsed.bot.updateScheduledMessage(String(parsed.data.id), String(parsed.data.text), sendAt)
      sendJson(res, 200, { ok: true, ...result })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/scheduled-cancel') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      await parsed.bot.cancelScheduledMessage(String(parsed.data.id || ''))
      sendJson(res, 200, { ok: true })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/send') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.jid || !parsed.data.text) {
        sendJson(res, 400, { error: 'חסר נמען או טקסט' })
        return
      }
      const mentions = Array.isArray(parsed.data.mentions) ? parsed.data.mentions.filter((value: any) => typeof value === 'string') : []
      const message = await parsed.bot.sendText(parsed.data.jid, parsed.data.text, parsed.data.quotedId || '', parsed.data.quotedJid || '', mentions)
      sendJson(res, 200, { ok: true, message })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/send-button-reply') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.jid || !parsed.data.text) {
        sendJson(res, 400, { error: 'חסר נמען או טקסט' })
        return
      }
      // Pick the wire format by the quoted message type: interactive (native-flow)
      // menus get interactiveResponseMessage, legacy templates keep
      // templateButtonReplyMessage. "native": true forces the interactive format.
      const message = await parsed.bot.sendButtonReply(
        parsed.data.jid,
        parsed.data.text,
        parsed.data.buttonId || '',
        Number.isFinite(parsed.data.selectedIndex) ? parsed.data.selectedIndex : -1,
        parsed.data.quotedId || '',
        parsed.data.quotedJid || '',
        parsed.data.native === true
      )
      sendJson(res, 200, { ok: true, message })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/link-preview') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      const preview = await parsed.bot.previewText(String(parsed.data.text || ''))
      sendJson(res, 200, { ok: true, preview: preview || null })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/delete-message') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.jid || !parsed.data.id) {
        sendJson(res, 400, { error: 'חסר נמען או הודעה' })
        return
      }
      const result = await parsed.bot.deleteMessage(parsed.data.jid, parsed.data.id, { local: Boolean(parsed.data.local) })
      sendJson(res, 200, { ok: true, ...result })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/react-message') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.jid || !parsed.data.id || typeof parsed.data.emoji !== 'string') {
        sendJson(res, 400, { error: 'חסר נמען, הודעה או אימוג׳י' })
        return
      }
      const result = await parsed.bot.reactMessage(parsed.data.jid, parsed.data.id, parsed.data.emoji)
      sendJson(res, 200, { ok: true, ...result })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/forward-message') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.sourceJid || !parsed.data.sourceId || !parsed.data.targetJid) {
        sendJson(res, 400, { error: 'חסר מקור, הודעה או יעד' })
        return
      }
      const result = await parsed.bot.forwardMessage(parsed.data.sourceJid, parsed.data.sourceId, parsed.data.targetJid)
      sendJson(res, 200, { ok: true, message: result })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/send-contact') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.jid || !parsed.data.displayName || !parsed.data.vcard) {
        sendJson(res, 400, { error: 'חסר נמען, שם או vCard' })
        return
      }
      const message = await parsed.bot.sendContact(parsed.data.jid, parsed.data.displayName, parsed.data.vcard)
      sendJson(res, 200, { ok: true, message })
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  // -------- Chat archive/mute --------

  if (req.method === 'POST' && url.pathname === '/api/chat-archive') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.jid || typeof parsed.data.archive !== 'boolean') {
        sendJson(res, 400, { error: 'חסר jid או ערך archive' })
        return
      }
      const result = await parsed.bot.archiveChat(parsed.data.jid, parsed.data.archive)
      // Emit chat update event to refresh UI
      const chat = parsed.bot.chats.get(parsed.bot.contactCache.canonicalJid(parsed.data.jid))
      if (chat) {
        parsed.bot.events.emit('event', { type: 'chat', bot: parsed.authKey, chat })
      }
      sendJson(res, 200, result)
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/chat-mute') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.jid || typeof parsed.data.muted !== 'boolean') {
        sendJson(res, 400, { error: 'חסר jid או ערך muted' })
        return
      }
      const result = await parsed.bot.muteChat(parsed.data.jid, parsed.data.muted)
      // Emit chat update event to refresh UI
      const chat = parsed.bot.chats.get(parsed.bot.contactCache.canonicalJid(parsed.data.jid))
      if (chat) {
        parsed.bot.events.emit('event', { type: 'chat', bot: parsed.authKey, chat })
      }
      sendJson(res, 200, result)
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/chat-clear') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.jid) {
        sendJson(res, 400, { error: 'חסר jid' })
        return
      }
      const scope = ['local', 'remote', 'both'].includes(parsed.data.scope) ? parsed.data.scope : 'both'
      const result = await parsed.bot.clearChat(parsed.data.jid, scope)
      sendJson(res, 200, result)
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/chat-delete') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      if (!parsed.data.jid) {
        sendJson(res, 400, { error: 'חסר jid' })
        return
      }
      const scope = ['local', 'remote', 'both'].includes(parsed.data.scope) ? parsed.data.scope : 'both'
      const result = await parsed.bot.deleteChat(parsed.data.jid, scope)
      sendJson(res, 200, result)
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/archive-clear') {
    const parsed = await readBotJson(req, res)
    if (!parsed) return
    try {
      const scope = ['local', 'remote', 'both'].includes(parsed.data.scope) ? parsed.data.scope : 'both'
      const result = await parsed.bot.clearArchivedChats({
        scope,
        deleteChats: parsed.data.deleteChats === true
      })
      sendJson(res, 200, result)
    } catch (err: any) {
      sendJson(res, 500, { error: err.message })
    }
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/send-file') {
    try {
      const data = await readMultipart(req)
      const bot = bots.get(data.fields.bot)
      if (!bot) {
        sendJson(res, 404, { error: 'לקוח לא נמצא' })
        return
      }
      if (!data.fields.jid || !data.file) {
        sendJson(res, 400, { error: 'חסר נמען או קובץ' })
        return
      }
      const message = await bot.sendFile(
        data.fields.jid,
        data.file.buffer,
        data.file.fileName,
        data.file.mimeType,
        data.fields.caption || '',
        data.fields.forwarded === 'true'
      )
      sendJson(res, 200, { ok: true, message })
    } catch (err: any) {
      // Audio that is not mp3/aac is transcoded with ffmpeg; surface a clear,
      // actionable message instead of the raw spawn error.
      const detail = String(err?.message || '')
      sendJson(res, 500, { error: /ffmpeg not found/i.test(detail) ? 'לא ניתן להמיר קובץ אודיו: ffmpeg חסר בשרת' : detail })
    }
    return
  }

  serveStaticMiddleware(req, res)
}

export const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(err => {
    console.error('HTTP request failed', err)
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' })
    else res.destroy()
  })
})

const wss = new WebSocketServer({ noServer: true })

function wsSend(ws: any, data: unknown) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(data))
}

wss.on('connection', ws => {
  ws.isAlive = true
  wsSend(ws, { type: 'init', bots: botPayload() })
  // App-level heartbeat: clients cannot send protocol pings from JS.
  ws.on('message', raw => {
    try {
      if (JSON.parse(String(raw))?.type === 'ping') wsSend(ws, { type: 'pong' })
    } catch { }
  })
  ws.on('pong', () => { ws.isAlive = true })
})

// Terminate clients that stopped answering protocol pings (client crash or
// lost network) so events stop flowing to dead sockets.
setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      client.terminate()
      continue
    }
    client.isAlive = false
    client.ping()
  }
}, 30000).unref()

for (const [id, bot] of bots) {
  bot.events.on('event', event => {
    for (const client of wss.clients) {
      wsSend(client, { ...event, bot: id })
    }
  })
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host}`)
  if (url.pathname !== '/ws' || !isAuthed(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
    socket.destroy()
    return
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req))
})

if (!apiTestMode) {
  server.listen(port, () => {
    console.log(`HTTP and WebSocket UI on http://localhost:${port}`)
    if (uiPassword === 'admin') console.log('Default UI password is admin. Set WHATSAPP_UI_PASSWORD in production.')
  })
}
