// Rückfrage, wenn im Domain-Betrieb die Adresse geändert wird (src/renderer/src/lib/domain-change.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { movesDomainLinks, normalizeBaseUrl } from '../src/renderer/src/lib/domain-change'
import { normalizeBaseUrl as mainNormalize } from '../src/main/links'

test('Renderer normalisiert Adressen genau wie der Main-Prozess', () => {
  const inputs = [
    '',
    '  ',
    'example.com',
    'https://example.com/',
    'HTTPS://Example.com//',
    'http://share.example.com/pfad/',
    'ftp://example.com',
    'https://user:pw@example.com',
    'https://example.com/?a=1',
    'https://example.com/#x',
    'localhost',
    'nicht eine adresse'
  ]
  for (const i of inputs) assert.equal(normalizeBaseUrl(i), mainNormalize(i), JSON.stringify(i))
})

const cur = { mode: 'domain', publicBaseUrl: 'https://share.example.com' }

test('andere Adresse mit verschickten Links: Rückfrage', () => {
  assert.equal(movesDomainLinks(cur, 'files.example.com', 3), true)
})

test('keine Rückfrage, wenn sich nichts verschiebt', () => {
  assert.equal(movesDomainLinks(cur, 'https://share.example.com/', 3), false, 'gleiche Adresse')
  assert.equal(movesDomainLinks(cur, 'share.example.com', 3), false, 'gleiche Adresse ohne Schema')
  assert.equal(movesDomainLinks(cur, 'files.example.com', 0), false, 'nichts geteilt')
  assert.equal(movesDomainLinks({ ...cur, mode: 'relay' }, 'files.example.com', 3), false, 'Wechsel fragt anders')
  assert.equal(movesDomainLinks({ ...cur, publicBaseUrl: '' }, 'files.example.com', 3), false, 'erste Adresse')
  assert.equal(movesDomainLinks(cur, 'kein punkt', 3), false, 'ungültig, Main lehnt ab')
})
