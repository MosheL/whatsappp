import assert from 'node:assert/strict'
import { test } from 'node:test'
import { idsFromFields, listKeyStoreIds } from '../src/auth-key-ids.ts'

test('lists message-secret ids for one chat out of the shared auth hash', () => {
  // Field names are `<type>-<fixFileName(id)>`, the way baileys-redis-auth writes them.
  const fields = [
    'creds',
    'message-secret-972501234567%40s.whatsapp.net_972501234567%40s.whatsapp.net_ABC123',
    'message-secret-972501234567%40s.whatsapp.net_972501234567%40s.whatsapp.net_DEF456',
    'message-secret-120363025555555555-1600000000%40g.us_972509999999%40s.whatsapp.net_XYZ789',
    'pre-key-12',
    'session-972501234567.0',
    'app-state-sync-key-AbC/dEf='
  ]

  const ids = idsFromFields('message-secret', fields)
  assert.deepEqual(ids, [
    '972501234567%40s.whatsapp.net_972501234567%40s.whatsapp.net_ABC123',
    '972501234567%40s.whatsapp.net_972501234567%40s.whatsapp.net_DEF456',
    // A group id keeps its literal `-`, which the sanitizer does not mangle.
    '120363025555555555-1600000000%40g.us_972509999999%40s.whatsapp.net_XYZ789'
  ])
  assert.deepEqual(idsFromFields('pre-key', fields), ['12'])
  assert.deepEqual(idsFromFields('creds', fields), [])
})

test('yields ids as an async iterable so Baileys can stream them', async () => {
  const redis = { hkeys: async (key: string) => (key === 'auth2:auth' ? ['message-secret-chat_sender_M1', 'session-a.0'] : []) }
  const listed: string[] = []
  for await (const id of listKeyStoreIds(redis, 'auth2:auth', 'message-secret')) listed.push(id)
  assert.deepEqual(listed, ['chat_sender_M1'])
})

test('does not claim a longer type that shares the prefix', () => {
  // `sender-key-memory` records start with `sender-key-`; they belong to the other type.
  const fields = [
    'sender-key-120363025555555555-1600000000@g.us--972501234567.0',
    'sender-key-memory-120363025555555555-1600000000@g.us'
  ]

  // The `::` of a SenderKeyName comes back as `--`, since the sanitizer mangles it.
  assert.deepEqual(idsFromFields('sender-key', fields), ['120363025555555555-1600000000@g.us::972501234567.0'])
  assert.deepEqual(idsFromFields('sender-key-memory', fields), ['120363025555555555-1600000000@g.us'])
})

test('restores the slashes of an app-state-sync-key id', () => {
  assert.deepEqual(idsFromFields('app-state-sync-key', ['app-state-sync-key-AbC__dEf=']), ['AbC/dEf='])
})
