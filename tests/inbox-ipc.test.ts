import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  isInsideDir,
  parseCreate,
  parseEntryDelete,
  parseEntryRef,
  parseGib,
  parseIdArg,
  parseRenew,
  parseTtl,
  parseUpdate,
  resolveInboxDir,
  toEntryView,
  toInboxView
} from '../src/main/inbox-ipc'

const GiB = 1024 ** 3
const DAY = 24 * 3_600_000
const defaults = { ttlMs: 7 * DAY, maxBytes: 10 * GiB }
const B = 'abcDEF1234'
const E = 'zyxWVU9876'

test('parseTtl: nur die festen Auswahlwerte und null', () => {
  assert.deepEqual(parseTtl(DAY), { ok: true, value: DAY })
  assert.deepEqual(parseTtl(null), { ok: true, value: null })
  for (const x of [0, 1, DAY + 1, -DAY, NaN, Infinity, '86400000', undefined, {}]) assert.equal(parseTtl(x).ok, false, String(x))
})

test('parseGib: ganze Zahl 1 bis 100, in GiB-Bytes', () => {
  assert.deepEqual(parseGib(1), { ok: true, value: GiB })
  assert.deepEqual(parseGib(100), { ok: true, value: 100 * GiB })
  for (const x of [0, 101, -1, 1.5, NaN, Infinity, '5', null, undefined]) assert.equal(parseGib(x).ok, false, String(x))
})

test('parseCreate: Standardwerte, Text bereinigt und gekürzt, Fremdes abgelehnt', () => {
  const r = parseCreate({ title: ' Fotos\u202E\n vom Fest ', note: 'x'.repeat(900) }, defaults)
  assert.ok(r.ok)
  if (r.ok) {
    assert.equal(r.value.title, 'Fotos vom Fest')
    assert.equal(r.value.note.length, 500)
    assert.equal(r.value.ttlMs, defaults.ttlMs)
    assert.equal(r.value.maxBytes, defaults.maxBytes)
  }
  const n = parseCreate({ ttlMs: null, maxGiB: 50 }, defaults)
  assert.deepEqual(n.ok && [n.value.ttlMs, n.value.maxBytes], [null, 50 * GiB])
  for (const bad of [null, 'x', [], { title: 5 }, { title: 'a'.repeat(5000) }, { ttlMs: 5 }, { maxGiB: 0 }, { maxGiB: 1000 }]) {
    assert.equal(parseCreate(bad, defaults).ok, false, JSON.stringify(bad))
  }
})

test('parseUpdate: ID Pflicht, nur gesetzte Felder kommen durch', () => {
  assert.equal(parseUpdate({ title: 'x' }).ok, false)
  assert.equal(parseUpdate({ id: '../etc/passwd' }).ok, false)
  assert.deepEqual(parseUpdate({ id: B }), { ok: true, value: { id: B } })
  const r = parseUpdate({ id: B, title: 'Neu', ttlMs: null, maxGiB: 2, extra: 'weg' })
  assert.deepEqual(r, { ok: true, value: { id: B, title: 'Neu', ttlMs: null, maxBytes: 2 * GiB } })
  assert.equal(parseUpdate({ id: B, ttlMs: 7 }).ok, false)
})

test('parseRenew / parseIdArg / parseEntryRef: nur gültige IDs', () => {
  assert.deepEqual(parseRenew({ id: B }), { ok: true, value: { id: B } })
  assert.deepEqual(parseRenew({ id: B, ttlMs: DAY }), { ok: true, value: { id: B, ttlMs: DAY } })
  assert.equal(parseRenew({ id: B, ttlMs: 3 }).ok, false)
  assert.equal(parseIdArg({ id: B }).ok, true)
  assert.equal(parseIdArg(B).ok, false)
  assert.equal(parseIdArg({ id: B + 'x' }).ok, false)
  assert.equal(parseEntryRef({ inboxId: B, entryId: E }).ok, true)
  for (const bad of [null, {}, { inboxId: B }, { inboxId: B, entryId: '..\\..\\x' }, { inboxId: 'C:\\x', entryId: E }, { inboxId: B, entryId: E + 1 }]) {
    assert.equal(parseEntryRef(bad).ok, false, JSON.stringify(bad))
  }
})

test('parseEntryDelete: Datei bleibt, außer removeFile ist ausdrücklich true', () => {
  assert.deepEqual(parseEntryDelete({ inboxId: B, entryId: E }), { ok: true, value: { inboxId: B, entryId: E, removeFile: false } })
  const t = parseEntryDelete({ inboxId: B, entryId: E, removeFile: true })
  assert.ok(t.ok && t.value.removeFile)
  assert.equal(parseEntryDelete({ inboxId: B, entryId: E, removeFile: 'ja' }).ok, false)
})

test('isInsideDir: nur echte Unterpfade', () => {
  const base = join(tmpdir(), 'foldwing-inbox-test', 'Briefkasten')
  assert.equal(isInsideDir(base, join(base, 'a.txt')), true)
  assert.equal(isInsideDir(base, join(base, 'sub', 'a.txt')), true)
  assert.equal(isInsideDir(base, base), false)
  assert.equal(isInsideDir(base, join(base, '..', 'x.txt')), false)
  assert.equal(isInsideDir(base, base + '-fremd'), false)
  assert.equal(isInsideDir(base, join(base, '..', 'Briefkasten-fremd', 'a')), false)
})

test('resolveInboxDir: absolut übernehmen, sonst Downloads/Foldwing', () => {
  const dl = join(tmpdir(), 'dl')
  const abs = join(tmpdir(), 'mein-ziel')
  assert.equal(resolveInboxDir('', dl), join(dl, 'Foldwing'))
  assert.equal(resolveInboxDir('   ', dl), join(dl, 'Foldwing'))
  assert.equal(resolveInboxDir('relativ/ordner', dl), join(dl, 'Foldwing'))
  assert.equal(resolveInboxDir(abs, dl), abs)
})

test('toEntryView / toInboxView: kein Pfad, kein Schlüssel-Hash nach draußen', () => {
  const entry = {
    id: E, inboxId: B, name: 'a.exe', diskName: 'a.exe', size: 5, sha256: 'ab', startedAt: 1, state: 'receiving' as const,
    scan: 'pending' as const, risky: true, root: 'C:\\geheim\\Ziel', upload: { keyHash: 'GEHEIM', declaredSize: 5, committed: 3, lastActivity: 2 }
  }
  const v = toEntryView(entry)
  const json = JSON.stringify(v)
  assert.ok(!json.includes('geheim') && !json.includes('GEHEIM') && !json.includes('root') && !json.includes('keyHash'))
  assert.equal(v.received, 3)
  const box = toInboxView(
    { id: B, title: 't', note: '', createdAt: 1, expiresAt: null, limits: { maxTotalBytes: 1, maxFileBytes: 1, maxFiles: 1 } },
    [entry], { usedBytes: 0, fileCount: 1, running: 1 }, 'open', 'https://x/y'
  )
  assert.equal(box.entries.length, 1)
  assert.equal(box.url, 'https://x/y')
  assert.ok(!('closedAt' in box))
})
