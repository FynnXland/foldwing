import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigStore, migrateConfig, DEFAULTS, RETIRED_KEYS, CONFIG_VERSION } from '../src/main/config'
import { RELAY_NOTICE_VERSION, relayNoticeAccepted } from '../src/main/sharing-policy'

test('migrateConfig: leere/ungültige Eingabe -> Standard (Relay, Updates an)', () => {
  for (const input of [undefined, null, 42, 'x', []]) {
    const { config } = migrateConfig(input)
    assert.equal(config.linkMode, 'relay')
    assert.deepEqual(config.updates, { auto: true })
    assert.deepEqual(config.relay, { deviceId: '', secretEnc: '', noticeVersion: 0 })
    assert.equal(config.configVersion, CONFIG_VERSION)
  }
  assert.deepEqual(migrateConfig({ configVersion: CONFIG_VERSION }).config, DEFAULTS)
})

test('Migration: Team-Mitglied -> relay, Team-Token und Team-Adresse verworfen', () => {
  const { config, changed } = migrateConfig({
    configVersion: 2,
    teamName: 'alex',
    publicBaseUrl: 'https://share-alex.example.com',
    tunnel: { enabled: true, mode: 'token', name: 'foldwing', token: 'eyJ-team-token', cloudflaredPath: '' }
  })
  assert.equal(changed, true)
  assert.equal(config.linkMode, 'relay')
  assert.equal(config.publicBaseUrl, '')
  assert.equal(config.tunnel.token, '')
  assert.ok(!('teamName' in config))
})

test('Migration: eigener Token + Adresse -> domain, beides bleibt', () => {
  const { config } = migrateConfig({
    configVersion: 2,
    publicBaseUrl: 'https://share.example.com',
    tunnel: { enabled: true, mode: 'token', name: '', token: 'eyJ-eigener-token', cloudflaredPath: 'C:\\cf.exe' }
  })
  assert.equal(config.linkMode, 'domain')
  assert.equal(config.publicBaseUrl, 'https://share.example.com')
  assert.deepEqual(config.tunnel, { token: 'eyJ-eigener-token', cloudflaredPath: 'C:\\cf.exe' })
})

test('Migration: benannter Tunnel, nur Adresse oder nur Token -> relay', () => {
  for (const old of [
    { publicBaseUrl: 'https://share.example.com', tunnel: { enabled: true, mode: 'name', name: 'foldwing', token: '' } },
    { publicBaseUrl: 'https://share.example.com' },
    { tunnel: { token: 'eyJ-nur-token' } },
    {}
  ]) {
    assert.equal(migrateConfig({ configVersion: 2, ...old }).config.linkMode, 'relay', JSON.stringify(old))
  }
})

test('Migration: abgeschaffte Schlüssel fallen weg, auch tunnel.mode/name/enabled', () => {
  const { config, changed } = migrateConfig({
    configVersion: 2,
    provisioning: { apiTokenEnc: 'x' },
    license: 'x',
    deviceId: 'alt',
    serverInBackground: true,
    contextMenuPath: 'x',
    teamName: '',
    tunnel: { enabled: false, mode: 'name', name: 'foldwing', token: '', cloudflaredPath: '' }
  })
  assert.equal(changed, true)
  const flat = JSON.stringify(config)
  for (const key of RETIRED_KEYS) {
    const [top, sub] = key.split('.')
    if (sub) assert.ok(!(sub in (config as unknown as Record<string, Record<string, unknown>>)[top]), key)
    else assert.ok(!(top in config), key)
  }
  assert.ok(!flat.includes('apiTokenEnc'))
  for (const k of ['teamName', 'tunnel.mode', 'tunnel.name', 'tunnel.enabled']) {
    assert.ok((RETIRED_KEYS as readonly string[]).includes(k), `${k} steht in der Liste`)
  }
})

test('Migration: übrige Einstellungen bleiben, Config v1 hebt closeToTray an', () => {
  const { config } = migrateConfig({
    port: 8018,
    defaultTtlHours: 24,
    closeToTray: false,
    autostart: false,
    scanUploads: false,
    capture: { hotkey: 'Control+Shift+S', magnifier: false },
    ui: { theme: 'dark', previews: false, bannerDismissed: true }
  })
  assert.equal(config.port, 8018)
  assert.equal(config.defaultTtlHours, 24)
  assert.equal(config.closeToTray, true, 'v1 -> v2: im Hintergrund weiterlaufen')
  assert.equal(config.autostart, false)
  assert.equal(config.scanUploads, false)
  assert.equal(config.capture.hotkey, 'Control+Shift+S')
  assert.equal(config.capture.magnifier, false)
  assert.equal(config.capture.enabled, true)
  assert.deepEqual(config.ui, { theme: 'dark', previews: false, bannerDismissed: true })
})

test('Config v3: Betriebsart, Relay-Identität und Updates werden übernommen; Unsinn fällt zurück', () => {
  const ok = migrateConfig({
    configVersion: 3,
    linkMode: 'domain',
    relay: { deviceId: 'Ab3dEf7h', secretEnc: 'safe:xyz', noticeVersion: 2 },
    updates: { auto: false }
  })
  assert.equal(ok.config.linkMode, 'domain')
  assert.deepEqual(ok.config.relay, { deviceId: 'Ab3dEf7h', secretEnc: 'safe:xyz', noticeVersion: 2 })
  assert.equal(ok.config.updates.auto, false)

  const bad = migrateConfig({
    configVersion: 3,
    linkMode: 'team',
    relay: { deviceId: 'zu-kurz', secretEnc: 'safe:xyz' },
    updates: { auto: 'ja' }
  })
  assert.equal(bad.config.linkMode, 'relay')
  assert.deepEqual(bad.config.relay, { deviceId: '', secretEnc: '', noticeVersion: 0 })
  assert.equal(bad.config.updates.auto, true)
})

test('migrateConfig: eine aktuelle Config gilt als unverändert (kein unnötiges Schreiben)', () => {
  const { config } = migrateConfig({ configVersion: 2, port: 8018 })
  const again = migrateConfig(JSON.parse(JSON.stringify(config)))
  assert.equal(again.changed, false)
  assert.deepEqual(again.config, config)
})

test('ConfigStore: migriert die Datei beim Laden und schreibt sie bereinigt zurück', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'foldwing-config-test-'))
  try {
    const file = join(dir, 'foldwing-config.json')
    writeFileSync(
      file,
      JSON.stringify({
        configVersion: 2,
        teamName: 'alex',
        publicBaseUrl: 'https://share-alex.example.com',
        tunnel: { enabled: true, mode: 'token', name: 'x', token: 'eyJ-team', cloudflaredPath: '' },
        port: 8018
      })
    )
    const store = new ConfigStore(dir)
    const cfg = await store.load()
    assert.equal(cfg.linkMode, 'relay')
    assert.equal(cfg.port, 8018)
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.configVersion, CONFIG_VERSION)
    assert.ok(!('teamName' in onDisk))
    assert.ok(!('mode' in onDisk.tunnel) && !('enabled' in onDisk.tunnel) && !('name' in onDisk.tunnel))
    assert.equal(onDisk.tunnel.token, '')

    // Kaputte Datei -> Standard, keine Ausnahme.
    writeFileSync(file, '{ kaputt')
    assert.equal((await new ConfigStore(dir).load()).linkMode, 'relay')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const RELAY_ID = { deviceId: 'Ab3dEf7h', secretEnc: 'safe:xyz' }

test('Hinweis-Version: altes noticeAccepted wird zu Version 1 und bleibt bestätigt', () => {
  const accepted = migrateConfig({ configVersion: 3, linkMode: 'relay', relay: { ...RELAY_ID, noticeAccepted: true } })
  assert.equal(accepted.changed, true)
  assert.equal(accepted.config.relay.noticeVersion, 1)
  assert.ok(!('noticeAccepted' in accepted.config.relay))
  assert.equal(relayNoticeAccepted(accepted.config.relay.noticeVersion), true, 'gleicher Hinweis, keine neue Frage')

  const open = migrateConfig({ configVersion: 3, relay: { ...RELAY_ID, noticeAccepted: false } })
  assert.equal(open.config.relay.noticeVersion, 0)
  assert.equal(migrateConfig({ configVersion: 3, relay: { ...RELAY_ID, noticeAccepted: 'ja' } }).config.relay.noticeVersion, 0)
  // Schon vor Version 3 der Config (v2) gespeichertes Häkchen zählt genauso.
  assert.equal(migrateConfig({ configVersion: 2, relay: { ...RELAY_ID, noticeAccepted: true } }).config.relay.noticeVersion, 1)
})

test('Hinweis-Version: gespeicherte Zahl bleibt, Unsinn wird 0, die Zahl schlägt das alte Häkchen', () => {
  const v = (relay: Record<string, unknown>) => migrateConfig({ configVersion: 3, relay: { ...RELAY_ID, ...relay } }).config.relay.noticeVersion
  assert.equal(v({ noticeVersion: RELAY_NOTICE_VERSION }), RELAY_NOTICE_VERSION)
  assert.equal(v({ noticeVersion: 5 }), 5)
  assert.equal(v({ noticeVersion: 0, noticeAccepted: true }), 0)
  for (const bad of [-1, 1.5, NaN, '2', null, true, {}]) assert.equal(v({ noticeVersion: bad }), 0, String(bad))
})

test('Migration: linkMode lan -> relay und Hinweis ausdrücklich nicht bestätigt', () => {
  for (const relay of [
    { ...RELAY_ID, noticeAccepted: true },
    { ...RELAY_ID, noticeAccepted: true, noticeVersion: RELAY_NOTICE_VERSION },
    { ...RELAY_ID, noticeVersion: 99 },
    { ...RELAY_ID },
    undefined
  ]) {
    const { config, changed } = migrateConfig({ configVersion: 3, linkMode: 'lan', relay })
    assert.equal(changed, true)
    assert.equal(config.linkMode, 'relay')
    assert.equal(config.relay.noticeVersion, 0, JSON.stringify(relay))
    assert.equal(relayNoticeAccepted(config.relay.noticeVersion), false)
    // Idempotent: ein zweiter Durchlauf ändert nichts mehr und bestätigt nichts.
    const again = migrateConfig(JSON.parse(JSON.stringify(config)))
    assert.equal(again.changed, false)
    assert.equal(again.config.linkMode, 'relay')
    assert.equal(again.config.relay.noticeVersion, 0)
  }
  // Domain-Einrichtung eines lan-Nutzers (falls vorhanden) bleibt erhalten.
  const keep = migrateConfig({
    configVersion: 3,
    linkMode: 'lan',
    publicBaseUrl: 'https://share.example.com',
    tunnel: { token: 'eyJ-token', cloudflaredPath: '' }
  }).config
  assert.equal(keep.linkMode, 'relay')
  assert.equal(keep.publicBaseUrl, 'https://share.example.com')
  assert.equal(keep.tunnel.token, 'eyJ-token')
})

test('Migration: Domain-Modus behält seinen Hinweis-Stand, lan-Regel greift nur für lan', () => {
  const { config } = migrateConfig({ configVersion: 3, linkMode: 'domain', relay: { ...RELAY_ID, noticeVersion: RELAY_NOTICE_VERSION } })
  assert.equal(config.linkMode, 'domain')
  assert.equal(config.relay.noticeVersion, RELAY_NOTICE_VERSION)
  assert.equal(relayNoticeAccepted(config.relay.noticeVersion), true)
  // Config vor 1.4.0 hatte nie 'lan' als Modus; sie wird wie bisher abgeleitet.
  assert.equal(migrateConfig({ configVersion: 2, linkMode: 'lan' }).config.linkMode, 'relay')
})

test('ConfigStore: lan-Datei wird beim Laden auf relay/unbestätigt gesetzt und so zurückgeschrieben', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'foldwing-config-lan-'))
  try {
    const file = join(dir, 'foldwing-config.json')
    writeFileSync(file, JSON.stringify({ configVersion: 3, linkMode: 'lan', relay: { ...RELAY_ID, noticeAccepted: true } }))
    const cfg = await new ConfigStore(dir).load()
    assert.equal(cfg.linkMode, 'relay')
    assert.equal(cfg.relay.noticeVersion, 0)
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.linkMode, 'relay')
    assert.equal(onDisk.relay.noticeVersion, 0)
    assert.ok(!('noticeAccepted' in onDisk.relay))
    // Neustart: bleibt unbestätigt.
    assert.equal((await new ConfigStore(dir).load()).relay.noticeVersion, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Briefkasten-Config: Standardwerte, Notschalter an, Hinweis offen', () => {
  const { config } = migrateConfig({ configVersion: CONFIG_VERSION })
  assert.deepEqual(config.inbox, {
    enabled: true,
    dir: '',
    defaultTtlHours: 168,
    defaultMaxBytes: 10 * 1024 ** 3,
    notify: true,
    noticeVersion: 0
  })
})

test('Briefkasten-Config: ältere Datei ohne Schlüssel wird ergänzt und zurückgeschrieben', () => {
  const { config, changed } = migrateConfig({ configVersion: CONFIG_VERSION, port: 8787 })
  assert.equal(changed, true)
  assert.equal(config.inbox.enabled, true)
})

test('Briefkasten-Config: gültige Werte bleiben, ungültige fallen auf den Standard', () => {
  const good = migrateConfig({
    configVersion: CONFIG_VERSION,
    inbox: { enabled: false, dir: 'D:\\Post', defaultTtlHours: 720, defaultMaxBytes: 50 * 1024 ** 3, notify: false, noticeVersion: 1 }
  }).config.inbox
  assert.deepEqual(good, { enabled: false, dir: 'D:\\Post', defaultTtlHours: 720, defaultMaxBytes: 50 * 1024 ** 3, notify: false, noticeVersion: 1 })

  const GiB = 1024 ** 3
  for (const bytes of [0, 1.5 * GiB, 101 * GiB, 0.5 * GiB, -GiB, '10', null, NaN]) {
    assert.equal(migrateConfig({ configVersion: CONFIG_VERSION, inbox: { defaultMaxBytes: bytes } }).config.inbox.defaultMaxBytes, 10 * GiB, String(bytes))
  }
  for (const h of [0, 5, 169, -24, '24', null]) {
    assert.equal(migrateConfig({ configVersion: CONFIG_VERSION, inbox: { defaultTtlHours: h } }).config.inbox.defaultTtlHours, 168, String(h))
  }
  const junk = migrateConfig({ configVersion: CONFIG_VERSION, inbox: { enabled: 'ja', dir: 5, notify: 1, noticeVersion: -3 } }).config.inbox
  assert.deepEqual(junk, DEFAULTS.inbox)
  assert.equal(migrateConfig({ configVersion: CONFIG_VERSION, inbox: 'x' }).config.inbox.enabled, true)
  assert.equal(migrateConfig({ configVersion: CONFIG_VERSION, inbox: { noticeVersion: 1.5 } }).config.inbox.noticeVersion, 0)
})
