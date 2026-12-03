import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  INBOX_DEFAULTS,
  INBOX_LIMITS,
  INBOX_TTL_CHOICES_MS,
  RATE_LIMITS,
  inboxAvailability,
  canStartUpload,
  discardReason,
  shouldDropFailed,
  RateLimiter,
  type StartInput
} from '../src/main/inbox-policy'

// Erwartungen aus Bauplan Abschnitt 3 (Grenzen) und 2.5 (Fehlercodes).

const NOW = 1_800_000_000_000
const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const GiB = 1024 ** 3

test('Standardwerte: 7 Tage, 10 GB gesamt und je Datei, 100 Dateien; „ohne Ablauf“ wählbar, nie voreingestellt', () => {
  assert.equal(INBOX_DEFAULTS.ttlMs, 7 * DAY)
  // „10 GB“: als 10^10 oder 10 GiB gelesen, beides erlaubt.
  assert.ok(INBOX_DEFAULTS.maxTotalBytes >= 10 * 1000 ** 3 && INBOX_DEFAULTS.maxTotalBytes <= 10 * GiB)
  assert.equal(INBOX_DEFAULTS.maxFileBytes, INBOX_DEFAULTS.maxTotalBytes)
  assert.equal(INBOX_DEFAULTS.maxFiles, 100)
  assert.notEqual(INBOX_DEFAULTS.ttlMs, null)
  assert.deepEqual(INBOX_TTL_CHOICES_MS, [DAY, 7 * DAY, 30 * DAY, null])
})

test('Grenzen aus Abschnitt 3', () => {
  assert.equal(INBOX_LIMITS.freeReserveBytes, 2 * GiB)
  assert.equal(INBOX_LIMITS.maxOpenInboxes, 20)
  assert.equal(INBOX_LIMITS.maxUploadsPerInbox, 3)
  assert.equal(INBOX_LIMITS.maxChunkRequests, 6)
  assert.equal(INBOX_LIMITS.bodyStallMs, 30 * SEC)
  assert.equal(INBOX_LIMITS.noByteMs, 10 * MIN)
  assert.equal(INBOX_LIMITS.staleMs, DAY)
  assert.equal(INBOX_LIMITS.titleChars, 80)
  assert.equal(INBOX_LIMITS.noteChars, 500)
  assert.equal(INBOX_LIMITS.fileNameChars, 200)
  assert.equal(INBOX_LIMITS.uploadNoteChars, 300)
  assert.ok(INBOX_LIMITS.maxTotalBytes >= 100 * 1000 ** 3)
  assert.equal(RATE_LIMITS.perInboxPerMin, 30)
  assert.equal(RATE_LIMITS.totalPerMin, 60)
  assert.equal(RATE_LIMITS.invalidPerMin, 120)
  assert.equal(RATE_LIMITS.lockMs, 60 * SEC)
})

test('inboxAvailability: offen, zu, abgelaufen, gesperrt (gesperrt geht vor)', () => {
  assert.equal(inboxAvailability({ expiresAt: NOW + 1 }, NOW), 'open')
  assert.equal(inboxAvailability({ expiresAt: null }, NOW + 1000 * DAY), 'open', 'ohne Ablauf bleibt offen')
  assert.equal(inboxAvailability({ expiresAt: NOW }, NOW), 'expired')
  assert.equal(inboxAvailability({ expiresAt: NOW - 1 }, NOW), 'expired')
  assert.equal(inboxAvailability({ expiresAt: NOW + DAY, closedAt: NOW - 5 }, NOW), 'closed')
  assert.equal(inboxAvailability({ expiresAt: NOW - 1, closedAt: NOW - 5 }, NOW, true), 'blocked')
  assert.equal(inboxAvailability({ expiresAt: NOW + DAY }, NOW, true), 'blocked')
})

function start(over: Partial<StartInput> = {}): StartInput {
  return {
    inbox: { expiresAt: NOW + DAY, limits: { maxTotalBytes: 10 * GiB, maxFileBytes: 10 * GiB, maxFiles: 100 } },
    now: NOW,
    size: 1000,
    usedBytes: 0,
    pendingDeclaredBytes: 0,
    pendingRemainingBytes: 0,
    fileCount: 0,
    runningUploads: 0,
    freeDiskBytes: 500 * GiB,
    ...over
  }
}

test('canStartUpload: normaler Fall ist erlaubt, auch eine leere Datei', () => {
  assert.deepEqual(canStartUpload(start()), { ok: true })
  assert.deepEqual(canStartUpload(start({ size: 0 })), { ok: true })
  assert.deepEqual(canStartUpload(start({ freeDiskBytes: null })), { ok: true }, 'unbekannter Platz gilt als bestanden')
})

test('canStartUpload: zu/abgelaufen/gesperrt -> 403', () => {
  assert.deepEqual(canStartUpload(start({ inbox: { ...start().inbox, closedAt: NOW - 1 } })), { ok: false, code: 'closed', status: 403 })
  assert.deepEqual(canStartUpload(start({ inbox: { ...start().inbox, expiresAt: NOW } })), { ok: false, code: 'expired', status: 403 })
  assert.deepEqual(canStartUpload(start({ blocked: true })), { ok: false, code: 'blocked', status: 403 })
})

test('canStartUpload: ungültige Größe -> 400', () => {
  for (const size of [-1, 1.5, NaN, Infinity, 2 ** 60]) {
    const d = canStartUpload(start({ size }))
    assert.equal(d.ok, false, String(size))
    if (!d.ok) assert.equal(d.status, 400, String(size))
  }
})

test('canStartUpload: Datei über der Grenze -> 413 too_large', () => {
  const inbox = { expiresAt: NOW + DAY, limits: { maxTotalBytes: 10 * GiB, maxFileBytes: 1 * GiB, maxFiles: 100 } }
  assert.deepEqual(canStartUpload(start({ inbox, size: GiB })), { ok: true })
  assert.deepEqual(canStartUpload(start({ inbox, size: GiB + 1 })), { ok: false, code: 'too_large', status: 413 })
})

test('canStartUpload: Dateizahl erreicht (laufende eingerechnet) -> 409 too_many_files', () => {
  assert.deepEqual(canStartUpload(start({ fileCount: 99 })), { ok: true })
  assert.deepEqual(canStartUpload(start({ fileCount: 100 })), { ok: false, code: 'too_many_files', status: 409 })
})

test('canStartUpload: Kontingent zählt angekündigte Größen laufender Uploads mit -> 507 no_space', () => {
  const total = 10 * GiB
  assert.deepEqual(canStartUpload(start({ usedBytes: total - 1000, size: 1000 })), { ok: true })
  assert.deepEqual(canStartUpload(start({ usedBytes: total - 1000, size: 1001 })), { ok: false, code: 'no_space', status: 507 })
  // Laufende Uploads haben schon 9 GiB angekündigt, aber erst wenig geschrieben: trotzdem zu.
  assert.deepEqual(
    canStartUpload(start({ pendingDeclaredBytes: 9 * GiB, pendingRemainingBytes: 9 * GiB - 10, size: 2 * GiB })),
    { ok: false, code: 'no_space', status: 507 }
  )
})

test('canStartUpload: Platzreserve von 2 GiB auf der Platte bleibt, Rest laufender Uploads eingerechnet', () => {
  assert.deepEqual(canStartUpload(start({ freeDiskBytes: 2 * GiB + 1000, size: 1000 })), { ok: true })
  assert.deepEqual(canStartUpload(start({ freeDiskBytes: 2 * GiB + 1000, size: 1001 })), { ok: false, code: 'no_space', status: 507 })
  assert.deepEqual(
    canStartUpload(start({ freeDiskBytes: 3 * GiB, pendingRemainingBytes: GiB, size: 1 })),
    { ok: false, code: 'no_space', status: 507 }
  )
})

test('canStartUpload: höchstens 3 laufende Uploads je Briefkasten -> 429', () => {
  assert.deepEqual(canStartUpload(start({ runningUploads: 2 })), { ok: true })
  const d = canStartUpload(start({ runningUploads: 3 }))
  assert.equal(d.ok, false)
  if (!d.ok) assert.equal(d.status, 429)
})

function discard(over: { startedAt?: number; lastActivity?: number; committed?: number; inbox?: { closedAt?: number | null; expiresAt: number | null } | null; now?: number; underPressure?: boolean } = {}) {
  return discardReason({
    upload: { startedAt: over.startedAt ?? NOW, lastActivity: over.lastActivity ?? NOW, committed: over.committed ?? 0 },
    inbox: over.inbox === undefined ? { expiresAt: NOW + 7 * DAY } : over.inbox,
    now: over.now ?? NOW,
    underPressure: over.underPressure
  })
}

test('discardReason: Upload ohne jedes Byte fliegt nach 10 Minuten', () => {
  assert.equal(discard({ now: NOW + 10 * MIN - 1 }), null)
  assert.equal(discard({ now: NOW + 10 * MIN }), 'no_bytes')
  // Mit Bytes gilt die 10-Minuten-Regel nicht.
  assert.equal(discard({ committed: 1, lastActivity: NOW + 9 * MIN, now: NOW + 11 * MIN }), null)
})

test('discardReason: stehender Upload nach 24 h, bei Platzbedarf früher', () => {
  const base = { committed: 5000, lastActivity: NOW }
  assert.equal(discard({ ...base, now: NOW + DAY - 1 }), null)
  assert.equal(discard({ ...base, now: NOW + DAY }), 'stale')
  assert.equal(discard({ ...base, now: NOW + 2 * HOUR, underPressure: true }), 'stale')
  assert.equal(discard({ ...base, now: NOW + 2 * HOUR }), null)
})

test('discardReason: nach Schließen oder Ablauf darf ein laufender Upload zu Ende laufen, ein stockender fliegt früher', () => {
  const closed = { expiresAt: NOW + DAY, closedAt: NOW }
  const expired = { expiresAt: NOW }
  // Läuft (gerade Bytes bekommen): bleibt.
  assert.equal(discard({ committed: 10, lastActivity: NOW + 10 * SEC, inbox: closed, now: NOW + 20 * SEC }), null)
  assert.equal(discard({ committed: 10, lastActivity: NOW + 10 * SEC, inbox: expired, now: NOW + 20 * SEC }), null)
  // Stockt: weit vor den 24 Stunden weg.
  assert.equal(discard({ committed: 10, lastActivity: NOW, inbox: closed, now: NOW + HOUR }), 'closed_stalled')
  assert.equal(discard({ committed: 10, lastActivity: NOW, inbox: expired, now: NOW + HOUR }), 'closed_stalled')
})

test('discardReason: Briefkasten weg -> Upload weg', () => {
  assert.equal(discard({ inbox: null }), 'no_inbox')
})

test('shouldDropFailed: fehlgeschlagene Einträge bleiben einen Tag sichtbar', () => {
  assert.equal(shouldDropFailed(NOW, NOW + DAY - 1), false)
  assert.equal(shouldDropFailed(NOW, NOW + DAY), true)
})

test('RateLimiter: 30 je Briefkasten und Minute, ohne IP-Adressen', () => {
  let t = NOW
  const rl = new RateLimiter(() => t)
  for (let i = 0; i < 30; i++) assert.deepEqual(rl.allowUp('Ab3dE6gH9k'), { ok: true }, `#${i}`)
  const no = rl.allowUp('Ab3dE6gH9k')
  assert.equal(no.ok, false)
  if (!no.ok) assert.ok(no.retryAfterMs > 0 && no.retryAfterMs <= MIN)
  // Ein anderer Briefkasten ist davon nicht betroffen.
  assert.deepEqual(rl.allowUp('Zz3dE6gH9k'), { ok: true })
  // Nach einer Minute wieder frei.
  t += MIN
  assert.deepEqual(rl.allowUp('Ab3dE6gH9k'), { ok: true })
})

test('RateLimiter: 60 gesamt je Minute', () => {
  let t = NOW
  const rl = new RateLimiter(() => t)
  for (let i = 0; i < 60; i++) {
    assert.deepEqual(rl.allowUp(`Box${String(i).padStart(7, '0')}`), { ok: true }, `#${i}`)
    t += 100
  }
  assert.equal(rl.allowUp('NeuerKast1').ok, false)
  t = NOW + MIN
  assert.equal(rl.allowUp('NeuerKast1').ok, true, 'älteste Anfrage aus dem Fenster gefallen')
})

test('RateLimiter: über 120 ungültige Anfragen je Minute -> 60 s Sperre für alle', () => {
  let t = NOW
  const rl = new RateLimiter(() => t)
  for (let i = 0; i < 120; i++) rl.noteInvalid()
  assert.equal(rl.lockedFor(), 0, 'genau 120 sind noch erlaubt')
  assert.equal(rl.allowUp('Ab3dE6gH9k').ok, true)
  rl.noteInvalid()
  assert.equal(rl.lockedFor(), MIN)
  const d = rl.allowUp('Ab3dE6gH9k')
  assert.equal(d.ok, false)
  if (!d.ok) assert.equal(d.retryAfterMs, MIN)
  t += MIN - 1
  assert.equal(rl.allowUp('Ab3dE6gH9k').ok, false)
  t += 1
  assert.equal(rl.lockedFor(), 0)
  assert.equal(rl.allowUp('Ab3dE6gH9k').ok, true)
})

test('RateLimiter: ungültige Anfragen verteilt über mehr als eine Minute sperren nicht', () => {
  let t = NOW
  const rl = new RateLimiter(() => t)
  for (let i = 0; i < 300; i++) {
    rl.noteInvalid()
    t += 600 // 100 je Minute
  }
  assert.equal(rl.lockedFor(), 0)
})

test('RateLimiter: sweep räumt leere Einträge weg', () => {
  let t = NOW
  const rl = new RateLimiter(() => t)
  rl.allowUp('Ab3dE6gH9k')
  rl.allowUp('Zz3dE6gH9k')
  assert.equal(rl.trackedInboxes, 2)
  t += MIN
  rl.sweep()
  assert.equal(rl.trackedInboxes, 0)
})
