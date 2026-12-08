// „Neuer Link“ behält die Laufzeit des Briefkastens (src/renderer/src/lib/inbox-ttl.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renewTtl } from '../src/renderer/src/lib/inbox-ttl'
import { INBOX_TTL_CHOICES_MS } from '../src/main/inbox-policy'

const DAY = 24 * 3_600_000
const t = 1_800_000_000_000

test('jede Wahl des Main-Prozesses bleibt beim neuen Link erhalten', () => {
  for (const ttl of INBOX_TTL_CHOICES_MS) {
    const b = { createdAt: t, expiresAt: ttl === null ? null : t + ttl }
    assert.equal(renewTtl(b), ttl)
  }
})

test('unbekannter Abstand: Standard des Main-Prozesses', () => {
  assert.equal(renewTtl({ createdAt: t, expiresAt: t + 3 * DAY }), undefined)
})
