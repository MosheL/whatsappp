import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isStalledSocketError, stalledSocketReason } from '../src/socket-health.ts'

test('recognises the V8 TypeError Baileys throws when an IQ times out', () => {
  // The exact shape seen in production: query() resolved `undefined` after the
  // privacy IQ went unanswered, and the caller destructured it.
  const error = new TypeError("Cannot destructure property 'content' of '(intermediate value)' as it is undefined.")
  assert.equal(isStalledSocketError(error), true)
  assert.match(stalledSocketReason(error), /content/)
})

test('recognises the same failure for any destructured IQ field', () => {
  for (const property of ['content', 'id', 'attrs', 'tag']) {
    const error = new TypeError(`Cannot destructure property '${property}' of '(intermediate value)' as it is undefined.`)
    assert.equal(isStalledSocketError(error), true, property)
  }
  // A resolved-but-empty reply shows up as a read on undefined instead.
  assert.equal(isStalledSocketError(new TypeError("Cannot read properties of undefined (reading 'content')")), true)
  assert.equal(isStalledSocketError(new TypeError("Cannot read properties of undefined (reading 'attrs')")), true)
})

test('recognises the Boom wrappers around a timeout', () => {
  assert.equal(isStalledSocketError(new Error('Timed Out')), true)
  assert.equal(isStalledSocketError({ message: 'Connection Closed' }), true)
  assert.equal(isStalledSocketError({ message: 'Connection Terminated' }), true)
  assert.equal(isStalledSocketError({ message: 'Stream Errored (conflict)' }), true)
  assert.equal(isStalledSocketError({ message: 'timed out waiting for message' }), true)
  assert.equal(isStalledSocketError({ message: 'Socket not connected' }), true)
  // Boom style: output.statusCode
  assert.equal(isStalledSocketError({ message: 'nope', output: { statusCode: 408 } }), true)
  assert.equal(isStalledSocketError({ message: 'nope', output: { statusCode: 428 } }), true)
})

test('a decryption problem is not a dead socket and must not trigger a reconnect', () => {
  assert.equal(isStalledSocketError(new Error('No session found to decrypt message')), false)
  assert.equal(isStalledSocketError(new Error('Bad MAC')), false)
  assert.equal(isStalledSocketError(new Error('Invalid prekey id')), false)
  assert.equal(isStalledSocketError(new Error('MessageCounterError')), false)
})

test('ordinary application errors and rejections stay untouched', () => {
  assert.equal(isStalledSocketError(new Error('חסר נמען או טקסט')), false)
  assert.equal(isStalledSocketError(new TypeError("Cannot read properties of undefined (reading 'text')")), false)
  assert.equal(isStalledSocketError(new Error('not-authorized')), false)
  assert.equal(isStalledSocketError({ output: { statusCode: 401 }, message: 'Unauthorized' }), false)
  assert.equal(isStalledSocketError(undefined), false)
  assert.equal(isStalledSocketError(null), false)
  assert.equal(isStalledSocketError('boom'), false)
  assert.equal(stalledSocketReason(undefined), '')
})
