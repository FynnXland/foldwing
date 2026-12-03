import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  inboxEnabled,
  inboxNoticeAccepted,
  shouldCreateInboxStore,
  INBOX_NOTICE_VERSION
} from '../src/main/inbox-gate'

test('inboxEnabled: nur der Notschalter der Config zählt', () => {
  assert.equal(inboxEnabled({ configEnabled: true }), true)
  assert.equal(inboxEnabled({ configEnabled: false }), false)
  // Auch Umgebungsvariablen oder gepackte Läufe ändern daran nichts.
  assert.equal(inboxEnabled({ configEnabled: false, packaged: true, env: { FOLDWING_INBOX: '1' } } as never), false)
})

test('inboxNoticeAccepted: erst ab der aktuellen Version', () => {
  assert.equal(INBOX_NOTICE_VERSION, 1)
  assert.equal(inboxNoticeAccepted(0), false)
  assert.equal(inboxNoticeAccepted(INBOX_NOTICE_VERSION), true)
  assert.equal(inboxNoticeAccepted(INBOX_NOTICE_VERSION + 1), true)
  assert.equal(inboxNoticeAccepted(NaN), false)
})

test('shouldCreateInboxStore: Ablage nur bei Bedarf und nur wenn an', () => {
  assert.equal(shouldCreateInboxStore({ enabled: true, hasStoredInboxes: false, requested: false }), false)
  assert.equal(shouldCreateInboxStore({ enabled: true, hasStoredInboxes: true, requested: false }), true)
  assert.equal(shouldCreateInboxStore({ enabled: true, hasStoredInboxes: false, requested: true }), true)
  assert.equal(shouldCreateInboxStore({ enabled: false, hasStoredInboxes: true, requested: true }), false)
})
