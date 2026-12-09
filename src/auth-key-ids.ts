/**
 * Enumeration for the Baileys key store that `baileys-redis-auth` writes.
 *
 * Baileys asks the key store for `listIds(type)` whenever it has to act on records
 * it cannot name itself. Clearing or deleting a chat is one: WhatsApp drops the
 * `message-secret` records of that chat, and Baileys finds them by listing the
 * `message-secret` ids and matching the chat prefix (see `MessageSecretStore.findIds`).
 *
 * The adapter keeps the whole key store in one Redis hash, one field per record,
 * and implements only `get` and `set` - so without `listIds` Baileys can delete
 * only the secrets it still holds in memory, and the persisted ones stay in Redis
 * forever (they outlive the chat, the account's clear action, and the message).
 */

/**
 * Mirrors `fixFileName` in baileys-redis-auth, which is what names the hash field:
 * the field is `<type>-<fixFileName(id)>`. It has to mirror the *adapter's* version,
 * not upstream's newer one, because the adapter is what wrote the fields.
 */
const fixFileName = (id: string) => id.replace(/\//g, '__').replace(/:/g, '-')

/**
 * Types whose name is a prefix of another type's name. `sender-key` must not claim
 * `sender-key-memory` records.
 */
const TYPES_WITH_PREFIX_COLLISIONS = ['sender-key', 'sender-key-memory']

/**
 * Undo `fixFileName` for the two id spaces that use the characters it mangles, using
 * the same reasoning as Baileys' own multi-file store:
 *   - `sender-key` ids are `${groupId}::${signalAddr}`; the only `--` in a field is
 *     the mangled `::`, since neither part can contain a doubled `-`
 *   - `app-state-sync-key` ids are standard base64, where `_` never appears, so `__`
 *     is unambiguously a mangled `/`
 *   - every other type's ids never contain `/` or `:` (message-secret ids are escaped
 *     so they cannot), which makes the mangling an identity for them
 */
function decodeKeyStoreId(type: string, encodedId: string): string {
  if (type === 'sender-key') return encodedId.replace(/--/g, '::')
  if (type === 'app-state-sync-key') return encodedId.replace(/__/g, '/')
  return encodedId
}

/** Ids belonging to `type` among the given hash fields, decoded back to their original form. */
export function idsFromFields(type: string, fields: string[]): string[] {
  const prefix = `${fixFileName(type)}-`
  const longerPrefixes = TYPES_WITH_PREFIX_COLLISIONS
    .filter(other => other !== type && other.startsWith(`${type}-`))
    .map(other => `${fixFileName(other)}-`)
  const ids: string[] = []
  for (const field of fields) {
    if (!field.startsWith(prefix)) continue
    if (longerPrefixes.some(longer => field.startsWith(longer))) continue
    ids.push(decodeKeyStoreId(type, field.slice(prefix.length)))
  }
  return ids
}

/**
 * `listIds` for a key store held in one Redis hash. The hash is read once per call,
 * on first iteration; Baileys only lists when it is about to change many records at
 * once, so this is not on a hot path.
 */
export async function* listKeyStoreIds(redis: { hkeys(key: string): Promise<string[]> }, hashKey: string, type: string): AsyncIterable<string> {
  const fields = await redis.hkeys(hashKey)
  for (const id of idsFromFields(type, fields)) yield id
}
