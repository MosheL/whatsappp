import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  authStoreWarnings, classifyAuthFields, describeWarnings, isRiskyMaxmemoryPolicy, parseRedisInfo, readRedisMemory
} from '../src/redis-health.ts'

test('isRiskyMaxmemoryPolicy: only noeviction may delete keys on its own', () => {
  assert.equal(isRiskyMaxmemoryPolicy('noeviction'), false)
  assert.equal(isRiskyMaxmemoryPolicy(' NOEVICTION '), false)
  // Anything else may drop the account's Signal state, which cannot be rebuilt.
  assert.equal(isRiskyMaxmemoryPolicy('allkeys-lru'), true)
  assert.equal(isRiskyMaxmemoryPolicy('allkeys-random'), true)
  assert.equal(isRiskyMaxmemoryPolicy('volatile-lru'), true)
  assert.equal(isRiskyMaxmemoryPolicy('volatile-ttl'), true)
  assert.equal(isRiskyMaxmemoryPolicy(''), false, 'unknown is not an accusation')
  assert.equal(isRiskyMaxmemoryPolicy(undefined), false)
})

test('parseRedisInfo/readRedisMemory read INFO memory without exploding on odd lines', () => {
  const info = parseRedisInfo([
    '# Memory',
    'used_memory:104857600',
    'used_memory_human:100.00M',
    'maxmemory:0',
    'maxmemory_policy:noeviction',
    'mem_fragmentation_ratio:1.07',
    '',
    'no-colon-here'
  ].join('\r\n'))

  assert.equal(info.used_memory, 104857600)
  assert.equal(info.used_memory_human, '100.00M')
  assert.equal(info.maxmemory_policy, 'noeviction')
  assert.equal(info['no-colon-here'], undefined)

  const unbounded = readRedisMemory(info)
  assert.equal(unbounded.maxMemory, undefined, '0 means "no limit", not "full"')
  assert.equal(unbounded.pressure, undefined)
  assert.equal(unbounded.policy, 'noeviction')

  const bounded = readRedisMemory({ used_memory: 50, maxmemory: 200, maxmemory_policy: 'noeviction' })
  assert.equal(bounded.pressure, 0.25)
})

test('classifyAuthFields counts the Signal material by field name', () => {
  const summary = classifyAuthFields([
    'creds',
    'pre-key-1', 'pre-key-2', 'pre-key-3',
    'session-972500000001.0', 'session-972500000002.0',
    'sender-key-1203@g.us::972500000001::1',
    'sender-key-memory-1203@g.us',
    'app-state-sync-key-AAAAAA', 'app-state-sync-version-regular',
    'something-else'
  ])
  assert.deepEqual(
    { ...summary, fields: undefined },
    { available: true, fields: undefined, preKeys: 3, sessions: 2, senderKeys: 1, senderKeyMemory: 1, appStateKeys: 1, creds: true }
  )
  assert.equal(summary.fields, 11)
  // sender-key-memory- must not be counted as a sender key
  assert.equal(classifyAuthFields(['sender-key-memory-1@g.us']).senderKeys, 0)
})

test('authStoreWarnings names the risky eviction policy instead of staying silent', () => {
  const warnings = authStoreWarnings({ policy: 'allkeys-lru', usedMemory: 10, maxMemory: 100 })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /allkeys-lru/)
  assert.match(warnings[0], /noeviction/)
  assert.deepEqual(describeWarnings(warnings), [`redis/signal: ${warnings[0]}`])

  assert.deepEqual(authStoreWarnings({ policy: 'noeviction', usedMemory: 10, maxMemory: 100 }), [])
})

test('authStoreWarnings warns when Redis is too full to accept writes', () => {
  const warnings = authStoreWarnings({ policy: 'noeviction', usedMemory: 95, maxMemory: 100 })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /95%/)
  assert.match(warnings[0], /OOM/)
  // Under an evicting policy the consequence is worse than a failed write.
  assert.match(authStoreWarnings({ policy: 'allkeys-lru', usedMemory: 95, maxMemory: 100 })[1], /evict/)
})

test('authStoreWarnings flags missing pre-keys, sessions and group sender keys', () => {
  const bare = { available: true, fields: 1, preKeys: 0, sessions: 0, senderKeys: 0, senderKeyMemory: 0, appStateKeys: 0, creds: true }
  const warnings = authStoreWarnings({ store: bare, groupChats: 1 })
  assert.ok(warnings.some(warning => /pre-key/i.test(warning)), 'no pre-keys: new senders cannot open a session')
  assert.ok(warnings.some(warning => /sender key/i.test(warning)), 'groups exist but no sender keys')

  // A linked account with no sessions at all is the more alarming shape.
  const linked = authStoreWarnings({ store: { ...bare, preKeys: 5 }, groupChats: 0 })
  assert.ok(linked.some(warning => /Signal sessions/i.test(warning)))

  const healthy = authStoreWarnings({
    store: { available: true, fields: 9, preKeys: 5, sessions: 3, senderKeys: 2, senderKeyMemory: 2, appStateKeys: 1, creds: true },
    groupChats: 1,
    policy: 'noeviction'
  })
  assert.deepEqual(healthy, [])
})

test('authStoreWarnings reports an unreachable/unlinked store plainly', () => {
  const missing = authStoreWarnings({
    store: { available: true, fields: 0, preKeys: 0, sessions: 0, senderKeys: 0, senderKeyMemory: 0, appStateKeys: 0, creds: false }
  })
  assert.ok(missing.some(warning => /no `creds` field/.test(warning)))
  assert.ok(!missing.some(warning => /pre-key/i.test(warning)), 'an unlinked account has no pre-keys by definition')

  // A store we could not read is not evidence of anything: no key warnings.
  assert.deepEqual(authStoreWarnings({
    store: { available: false, fields: 0, preKeys: 0, sessions: 0, senderKeys: 0, senderKeyMemory: 0, appStateKeys: 0, creds: false }
  }), [])
})
