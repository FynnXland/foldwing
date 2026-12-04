import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import {
  PROTOCOL_VERSION,
  CHUNK_MIN,
  CHUNK_START,
  CHUNK_MAX,
  CHUNK_SERVER_MAX,
  nextChunkSize,
  retryStep,
  isInboxId,
  isEntryId,
  isUploadKey,
  isChunkHash,
  normalizeSha256,
  parseInboxInfo,
  isAllowedUploadOrigin,
  tunnelOrigin,
  INBOX_ERROR_STATUS,
  isInboxErrorCode,
  EINWURF_CSP,
  MAX_TITLE_CHARS,
  MAX_NOTE_CHARS,
  MAX_FILENAME_CHARS,
  MAX_UPLOAD_NOTE_CHARS
} from '../src/einwurf/protocol'

const KiB = 1024
const MiB = 1024 * KiB
const SEC = 1000
const MIN = 60 * SEC

test('Version 1', () => {
  assert.equal(PROTOCOL_VERSION, 1)
})

// --- Teilgröße (Bauplan 2.5, Punkt 6) ---------------------------------------------------

test('Teilgrößen: Start 1 MiB, Minimum 256 KiB, Maximum 32 MiB, Server lehnt über 64 MiB ab', () => {
  assert.equal(CHUNK_START, 1 * MiB)
  assert.equal(CHUNK_MIN, 256 * KiB)
  assert.equal(CHUNK_MAX, 32 * MiB)
  assert.equal(CHUNK_SERVER_MAX, 64 * MiB)
})

test('nextChunkSize: schnell -> verdoppeln bis 32 MiB, nie darüber', () => {
  let size = CHUNK_START
  const seen: number[] = []
  for (let i = 0; i < 10; i++) {
    size = nextChunkSize(size, { ok: true, ms: 100 })
    seen.push(size)
  }
  assert.equal(seen[0], 2 * MiB)
  assert.equal(seen[1], 4 * MiB)
  assert.equal(size, CHUNK_MAX)
  assert.ok(seen.every((s) => s <= CHUNK_MAX))
})

test('nextChunkSize: Fehler halbiert, nie unter 256 KiB', () => {
  assert.equal(nextChunkSize(4 * MiB, { ok: false, ms: 0 }), 2 * MiB)
  let size = CHUNK_START
  for (let i = 0; i < 10; i++) size = nextChunkSize(size, { ok: false, ms: 0 })
  assert.equal(size, CHUNK_MIN)
})

test('nextChunkSize: rund 4 s je Teil bleibt gleich, sehr langsam halbiert', () => {
  assert.equal(nextChunkSize(8 * MiB, { ok: true, ms: 4000 }), 8 * MiB)
  assert.ok(nextChunkSize(8 * MiB, { ok: true, ms: 30_000 }) < 8 * MiB)
  assert.ok(nextChunkSize(CHUNK_MIN, { ok: true, ms: 30_000 }) >= CHUNK_MIN)
})

test('nextChunkSize: Obergrenze des Servers aus der Auskunft gilt', () => {
  assert.equal(nextChunkSize(1 * MiB, { ok: true, ms: 10 }, 1 * MiB), 1 * MiB)
  // Ein Server, der mehr erlaubt als 32 MiB, hebt die Grenze des Skripts nicht an.
  assert.equal(nextChunkSize(32 * MiB, { ok: true, ms: 10 }, 1024 * MiB), CHUNK_MAX)
  // Unsinnige Grenze -> nie unter das Minimum.
  assert.ok(nextChunkSize(1 * MiB, { ok: true, ms: 10 }, 1) >= CHUNK_MIN)
})

// --- Wiederholplan (Bauplan 2.5, „Fortsetzen“) -----------------------------------------

test('retryStep: 2 s bis 60 s, nach 10 Minuten alle 5 Minuten, nach 2 Stunden Stopp', () => {
  assert.deepEqual(retryStep(0, 0), { action: 'wait', delayMs: 2 * SEC })
  assert.deepEqual(retryStep(1, 3 * SEC), { action: 'wait', delayMs: 4 * SEC })
  // Steigt, aber nie über 60 s.
  let prev = 0
  for (let a = 0; a < 30; a++) {
    const s = retryStep(a, 0)
    assert.equal(s.action, 'wait')
    if (s.action === 'wait') {
      assert.ok(s.delayMs >= prev && s.delayMs <= 60 * SEC && s.delayMs >= 2 * SEC)
      prev = s.delayMs
    }
  }
  assert.equal(prev, 60 * SEC)
  assert.deepEqual(retryStep(3, 10 * MIN), { action: 'wait', delayMs: 5 * MIN })
  assert.deepEqual(retryStep(50, 119 * MIN), { action: 'wait', delayMs: 5 * MIN })
  assert.deepEqual(retryStep(0, 2 * 60 * MIN), { action: 'stop' })
  assert.deepEqual(retryStep(99, 5 * 60 * MIN), { action: 'stop' })
})

test('retryStep: unsinnige Zählung führt nicht zu riesigen oder kaputten Wartezeiten', () => {
  for (const a of [-5, NaN, Infinity, 1e9]) {
    const s = retryStep(a, 0)
    assert.equal(s.action, 'wait')
    if (s.action === 'wait') assert.ok(Number.isFinite(s.delayMs) && s.delayMs >= 2 * SEC && s.delayMs <= 60 * SEC)
  }
})

// --- Formate (Bauplan 2.2) ------------------------------------------------------------

test('IDs: Briefkasten 10, Eintrag 10, Upload-Schlüssel 22 Zeichen base62', () => {
  assert.equal(isInboxId('Ab3dE6gH9k'), true)
  assert.equal(isInboxId('Ab3dE6gH9'), false)
  assert.equal(isInboxId('Ab3dE6gH9kL'), false)
  assert.equal(isEntryId('0123456789'), true)
  assert.equal(isUploadKey('a'.repeat(22)), true)
  assert.equal(isUploadKey('a'.repeat(21)), false)
  for (const bad of ['../../etc/', 'Ab3dE6gH9-', 'Ab3dE6gH9_', 'Ab3dE6gH9.', 'Ab3dE6gH9/', 'Ab3dE6gH9 ', 'Äb3dE6gH9k', null, undefined, 1234567890, {}]) {
    assert.equal(isInboxId(bad), false, String(bad))
  }
  // Ein Zeilenumbruch am Ende darf nicht durchrutschen.
  assert.equal(isInboxId('Ab3dE6gH9' + String.fromCharCode(10)), false)
  assert.equal(isInboxId('Ab3dE6gH9k' + String.fromCharCode(10)), false)
})

test('Teil-Hash: echter SHA-256 als base64url ohne Füllzeichen wird angenommen, alles andere nicht', () => {
  for (let i = 0; i < 200; i++) {
    const h = createHash('sha256').update(randomBytes(i)).digest('base64url')
    assert.equal(isChunkHash(h), true, h)
  }
  const good = createHash('sha256').update('x').digest('base64url')
  assert.equal(isChunkHash(good + '='), false)
  assert.equal(isChunkHash(good.slice(0, 42)), false)
  // Normales base64 hat 44 Zeichen mit Füllzeichen.
  assert.equal(isChunkHash(createHash('sha256').update('x').digest('base64')), false)
  assert.equal(isChunkHash(good.replace(/.$/, 'B')), false, 'letztes Zeichen trägt nur 4 Bit')
  assert.equal(isChunkHash(createHash('sha256').update('x').digest('hex')), false)
  assert.equal(isChunkHash(null), false)
  assert.equal(isChunkHash('/'.repeat(43)), false)
})

test('normalizeSha256: Hex (auch groß) und base64url -> kleines Hex, sonst null', () => {
  const data = randomBytes(1234)
  const hex = createHash('sha256').update(data).digest('hex')
  const b64 = createHash('sha256').update(data).digest('base64url')
  assert.equal(normalizeSha256(hex), hex)
  assert.equal(normalizeSha256(hex.toUpperCase()), hex)
  assert.equal(normalizeSha256(b64), hex)
  for (let i = 0; i < 50; i++) {
    const d = randomBytes(i)
    assert.equal(normalizeSha256(createHash('sha256').update(d).digest('base64url')), createHash('sha256').update(d).digest('hex'))
  }
  for (const bad of [hex.slice(1), hex + '0', 'g'.repeat(64), b64 + '=', '', null, 42, undefined]) {
    assert.equal(normalizeSha256(bad), null, String(bad))
  }
})

// --- Auskunft (Bauplan 2.5, Punkt 2) ----------------------------------------------------

function info(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    app: 'Foldwing',
    kind: 'inbox',
    open: true,
    title: 'Fotos vom Ausflug',
    maxFileBytes: 10 * 1024 ** 3,
    freeBytes: 5 * 1024 ** 3,
    filesLeft: 100,
    chunkMax: 32 * MiB,
    ...over
  }
}

test('parseInboxInfo: gültige Auskunft wird übernommen', () => {
  const p = parseInboxInfo(info())
  assert.ok(p)
  assert.equal(p!.open, true)
  assert.equal(p!.title, 'Fotos vom Ausflug')
  assert.equal(p!.filesLeft, 100)
  assert.equal(p!.reason, undefined)
  const closed = parseInboxInfo(info({ open: false, reason: 'closed' }))
  assert.equal(closed!.reason, 'closed')
})

test('parseInboxInfo: fremde Version, fremde Kennung, falsche Typen -> null', () => {
  assert.equal(parseInboxInfo(null), null)
  assert.equal(parseInboxInfo([]), null)
  assert.equal(parseInboxInfo('x'), null)
  assert.equal(parseInboxInfo(info({ v: 2 })), null)
  assert.equal(parseInboxInfo(info({ app: 'Other' })), null)
  assert.equal(parseInboxInfo(info({ kind: 'share' })), null)
  assert.equal(parseInboxInfo(info({ open: 'yes' })), null)
  assert.equal(parseInboxInfo(info({ title: 7 })), null)
  assert.equal(parseInboxInfo(info({ title: 'x'.repeat(10_000) })), null)
  assert.equal(parseInboxInfo(info({ freeBytes: -1 })), null)
  assert.equal(parseInboxInfo(info({ filesLeft: 1.5 })), null)
  assert.equal(parseInboxInfo(info({ maxFileBytes: '1' })), null)
  assert.equal(parseInboxInfo(info({ chunkMax: 0 })), null)
  assert.equal(parseInboxInfo(info({ reason: 5 })), null)
  const missing = info()
  delete missing.freeBytes
  assert.equal(parseInboxInfo(missing), null)
})

test('parseInboxInfo: Zusatzfelder fallen weg, chunkMax nie über 32 MiB', () => {
  const p = parseInboxInfo(info({ chunkMax: 1024 * MiB, extra: '<script>', __proto__x: 1 }))
  assert.ok(p)
  assert.equal(p!.chunkMax, CHUNK_MAX)
  assert.equal((p as unknown as Record<string, unknown>).extra, undefined)
})

// --- Herkunft (Bauplan 2.3) ------------------------------------------------------------------

test('Upload-Herkunft: nur Quick Tunnel oder die eigene Herkunft des Dokuments', () => {
  const doc = 'https://foldwing.online'
  assert.equal(isAllowedUploadOrigin('https://brave-otter-12.trycloudflare.com', 'null'), true)
  assert.equal(isAllowedUploadOrigin('http://127.0.0.1:8787', 'http://127.0.0.1:8787'), true)
  assert.equal(isAllowedUploadOrigin(doc, doc), true)
  for (const bad of [
    'http://brave-otter-12.trycloudflare.com',
    'https://a.b.trycloudflare.com',
    'https://trycloudflare.com',
    'https://x.trycloudflare.com.example.com',
    'https://x.trycloudflare.com:8443',
    'https://example.com',
    'null',
    ''
  ]) {
    assert.equal(isAllowedUploadOrigin(bad, 'null'), false, bad)
  }
  // Eine leere Herkunft des Dokuments (Sandbox) erlaubt nicht die Herkunft „null“.
  assert.equal(isAllowedUploadOrigin('null', 'null'), false)
})

test('tunnelOrigin: Herkunft nach der Weiterleitung, nur wenn erlaubt', () => {
  assert.equal(
    tunnelOrigin('https://brave-otter-12.trycloudflare.com/Ab3dE6gHAb3dE6gH9k/e', 'null'),
    'https://brave-otter-12.trycloudflare.com'
  )
  assert.equal(tunnelOrigin('https://BRAVE-otter.trycloudflare.com/x', 'null'), 'https://brave-otter.trycloudflare.com')
  assert.equal(tunnelOrigin('https://user:pw@brave-otter.trycloudflare.com/x', 'null'), null)
  assert.equal(tunnelOrigin('https://evil.example.com/x', 'null'), null)
  assert.equal(tunnelOrigin('kein url', 'null'), null)
  assert.equal(tunnelOrigin('http://127.0.0.1:8787/x', 'http://127.0.0.1:8787'), 'http://127.0.0.1:8787')
  assert.equal(tunnelOrigin('http://127.0.0.1:9999/x', 'http://127.0.0.1:8787'), null)
})

// --- Fehlercodes (Bauplan 2.5) -------------------------------------------------------------------

test('Fehlercodes haben die Status aus dem Bauplan', () => {
  assert.equal(INBOX_ERROR_STATUS.closed, 403)
  assert.equal(INBOX_ERROR_STATUS.expired, 403)
  assert.equal(INBOX_ERROR_STATUS.blocked, 403)
  assert.equal(INBOX_ERROR_STATUS.too_large, 413)
  assert.equal(INBOX_ERROR_STATUS.too_many_files, 409)
  assert.equal(INBOX_ERROR_STATUS.no_space, 507)
  assert.equal(INBOX_ERROR_STATUS.rate_limited, 429)
  assert.equal(INBOX_ERROR_STATUS.offset, 409)
  assert.equal(INBOX_ERROR_STATUS.hash, 422)
  assert.equal(INBOX_ERROR_STATUS.final, 422)
  assert.equal(INBOX_ERROR_STATUS.not_found, 404)
  assert.equal(INBOX_ERROR_STATUS.method, 405)
  assert.equal(INBOX_ERROR_STATUS.length_required, 411)
  // Für das spätere Kennwort freigehalten.
  assert.equal(INBOX_ERROR_STATUS.auth_required, 401)
  assert.equal(isInboxErrorCode('hash'), true)
  assert.equal(isInboxErrorCode('toString'), false)
  assert.equal(isInboxErrorCode('__proto__'), false)
})

// --- CSP (Bauplan 2.7) -------------------------------------------------------------------------------

test('EINWURF_CSP ist wortgleich mit dem Bauplan', () => {
  assert.equal(
    EINWURF_CSP,
    "sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' https://*.trycloudflare.com; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
  )
  assert.doesNotMatch(EINWURF_CSP, /unsafe|blob:|wasm|worker-src|allow-same-origin/)
})

test('Längen aus dem Bauplan: Titel 80, Hinweis 500, Dateiname 200, Notiz 300', () => {
  assert.equal(MAX_TITLE_CHARS, 80)
  assert.equal(MAX_NOTE_CHARS, 500)
  assert.equal(MAX_FILENAME_CHARS, 200)
  assert.equal(MAX_UPLOAD_NOTE_CHARS, 300)
})

test('parseInboxInfo: Füllstand ist optional, wird übernommen und bei ungültigen Werten weggelassen', () => {
  const plain = parseInboxInfo(info())!
  assert.equal(plain.usedBytes, undefined)
  assert.equal(plain.fileCount, undefined)
  const full = parseInboxInfo(info({ usedBytes: 4_718_592, maxTotalBytes: 100 * 1024 ** 3, fileCount: 3 }))!
  assert.equal(full.usedBytes, 4_718_592)
  assert.equal(full.maxTotalBytes, 100 * 1024 ** 3)
  assert.equal(full.fileCount, 3)
  assert.equal(full.v, 1)
  for (const bad of [
    { usedBytes: -1, maxTotalBytes: 10, fileCount: 1 },
    { usedBytes: 1.5, maxTotalBytes: 10, fileCount: 1 },
    { usedBytes: '1', maxTotalBytes: 10, fileCount: 1 },
    { usedBytes: 1, maxTotalBytes: 0, fileCount: 1 },
    { usedBytes: 1, maxTotalBytes: 10 },
    { usedBytes: 1, fileCount: 1 }
  ]) {
    const p = parseInboxInfo(info(bad))
    assert.ok(p, 'Auskunft bleibt gültig')
    assert.equal(p!.usedBytes, undefined)
    assert.equal(p!.maxTotalBytes, undefined)
    assert.equal(p!.fileCount, undefined)
  }
})
