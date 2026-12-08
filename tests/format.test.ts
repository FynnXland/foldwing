// Zeitangaben der Oberfläche (src/renderer/src/lib/format.ts): Grammatik der Restlaufzeit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatRemaining } from '../src/renderer/src/lib/format'

const MIN = 60_000
const H = 60 * MIN
const D = 24 * H

test('Restlaufzeit im Nominativ: „noch 6 Tage“', () => {
  assert.equal(formatRemaining(6 * D), '6 Tage')
  assert.equal(formatRemaining(D * 2.1), '2 Tage')
  assert.equal(formatRemaining(19 * H), '19 Std.')
  assert.equal(formatRemaining(30 * MIN), '30 Min.')
  assert.equal(formatRemaining(0), 'abgelaufen')
})

test('Restlaufzeit im Dativ: „Läuft in 6 Tagen ab“', () => {
  assert.equal(formatRemaining(6 * D, true), '6 Tagen')
  assert.equal(formatRemaining(30 * D, true), '30 Tagen')
  assert.equal(formatRemaining(19 * H, true), '19 Std.')
  assert.equal(formatRemaining(20_000, true), 'weniger als 1 Min.')
})
