import test from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import {
  CACHE_SCHEMA_VERSION,
  createCacheBundle,
  createFileCache,
  deserializeCacheBundle,
  hashDedupKey,
  signatureEquals,
  statSignature
} from './cache.ts'
import type { CachedFile } from './types.ts'

function entry(input = 10): CachedFile {
  return {
    sig: statSignature({ size: 100, mtimeMs: 200, ctimeMs: 300, ino: 400 }, 'wal:1'),
    rows: [{
      agent: 'codex',
      model: 'gpt-test',
      time: 1_760_000_000_000,
      input,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
      reasoning: 5,
      messages: 1,
      workspace: '/repo/app',
      dedupKey: hashDedupKey('raw-session-content')
    }],
    stats: { files: 1 }
  }
}

test('hashDedupKey is deterministic, truncated SHA-256 hex, and does not expose plaintext', () => {
  const raw = '敏感会话正文 secret-session-content'
  const hash = hashDedupKey(raw)
  assert.equal(hash, hashDedupKey(raw))
  assert.match(hash, /^[0-9a-f]{24}$/)
  assert.equal(hash.includes(raw), false)
  assert.notEqual(hash, raw.slice(0, 24))
})

test('signatureEquals compares exact stat fields and treats missing wal as empty', () => {
  const stat = { size: 1, mtimeMs: 2, ctimeMs: 3, ino: 4 }
  const base = statSignature(stat, 'wal-a')
  assert.equal(signatureEquals(base, statSignature(stat, 'wal-a')), true)
  assert.equal(signatureEquals(base, statSignature(stat, 'wal-b')), false)
  assert.equal(signatureEquals(base, statSignature({ ...stat, size: 2 }, 'wal-a')), false)
  assert.equal(signatureEquals(statSignature(stat), statSignature(stat, '')), true)
})

test('file cache prunes inactive paths and reports removed entries', () => {
  const cache = createFileCache()
  cache.set('/a.jsonl', entry())
  cache.set('/b.jsonl', entry())
  cache.set('/c.jsonl', entry())
  assert.equal(cache.prune(new Set(['/a.jsonl', '/c.jsonl'])), 1)
  assert.deepEqual(cache.keys(), ['/a.jsonl', '/c.jsonl'])
  cache.delete('/a.jsonl')
  assert.equal(cache.get('/a.jsonl'), undefined)
  assert.equal(cache.prune(new Set(['/a.jsonl', '/c.jsonl'])), 0)
})

test('cache bundle keeps file caches isolated across agents', () => {
  const bundle = createCacheBundle()
  bundle.forAgent('codex').set('/shared-name.jsonl', entry(10))
  bundle.forAgent('claude').set('/shared-name.jsonl', {
    ...entry(20),
    rows: entry(20).rows.map((row) => ({ ...row, agent: 'claude' as const }))
  })

  assert.equal(bundle.forAgent('codex').prune(new Set()), 1)
  assert.equal(bundle.forAgent('codex').keys().length, 0)
  assert.equal(bundle.forAgent('claude').keys().length, 1)
  assert.equal(bundle.entryCount(), 1)
})

test('cache bundle serializes and restores a gzip round trip', () => {
  const bundle = createCacheBundle()
  bundle.forAgent('codex').set('/codex.jsonl', entry(10))
  bundle.forAgent('devin-cli').set('/devin/log.jsonl', {
    ...entry(30),
    rows: entry(30).rows.map((row) => ({ ...row, agent: 'devin-cli' as const }))
  })
  bundle.forAgent('pi').set('/pi/session.jsonl', {
    ...entry(40),
    rows: entry(40).rows.map((row) => ({ ...row, agent: 'pi' as const }))
  })

  const packed = bundle.serialize()
  assert.equal(Buffer.byteLength(packed, 'utf8'), bundle.byteEstimate())
  const restored = deserializeCacheBundle(packed)
  assert.equal(restored.restored, true)
  assert.equal(restored.bundle.entryCount(), 3)
  assert.deepEqual(restored.bundle.forAgent('codex').get('/codex.jsonl'), bundle.forAgent('codex').get('/codex.jsonl'))
  assert.deepEqual(restored.bundle.forAgent('devin-cli').get('/devin/log.jsonl'), bundle.forAgent('devin-cli').get('/devin/log.jsonl'))
  assert.deepEqual(restored.bundle.forAgent('pi').get('/pi/session.jsonl'), bundle.forAgent('pi').get('/pi/session.jsonl'))
})

test('deserializeCacheBundle safely falls back for version mismatch and malformed payloads', () => {
  const versionMismatch = gzipSync(JSON.stringify({
    version: CACHE_SCHEMA_VERSION + 1,
    agents: { codex: {}, claude: {}, antigravity: {}, 'devin-cli': {}, pi: {} }
  })).toString('base64')
  for (const packed of [
    versionMismatch,
    'not a gzip payload',
    gzipSync('{"version":1').toString('base64'),
    gzipSync(JSON.stringify({ version: CACHE_SCHEMA_VERSION, agents: { codex: [] } })).toString('base64')
  ]) {
    const result = deserializeCacheBundle(packed)
    assert.equal(result.restored, false)
    assert.equal(result.bundle.entryCount(), 0)
  }
})

test('deserializeCacheBundle safely falls back for non-string input and invalid cached files', () => {
  for (const packed of [undefined, null, 42, {}, '']) {
    const result = deserializeCacheBundle(packed)
    assert.equal(result.restored, false)
    assert.equal(result.bundle.entryCount(), 0)
  }

  const invalidFile = gzipSync(JSON.stringify({
    version: CACHE_SCHEMA_VERSION,
    agents: {
      codex: {
        '/bad.jsonl': {
          sig: { size: '100', mtimeMs: 2, ctimeMs: 3, ino: 4 },
          rows: [],
          stats: {}
        }
      },
      claude: {},
      antigravity: {},
      'devin-cli': {},
      pi: {}
    }
  })).toString('base64')
  const result = deserializeCacheBundle(invalidFile)
  assert.equal(result.restored, false)
  assert.equal(result.bundle.entryCount(), 0)
})
