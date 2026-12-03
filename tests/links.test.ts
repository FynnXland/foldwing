import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  directLinks,
  relayLinks,
  directInboxLinks,
  relayInboxLinks,
  inboxLinksForShare,
  routeSharePath,
  normalizeBaseUrl
} from '../src/main/links'

const D = 'Ab3dEf7h'
const S = 'Q1w2E3r4T5'
const T = D + S

test('directLinks: die /s/- und /f/-Pfade (eigene Domain)', () => {
  const l = directLinks(S)
  assert.equal(l.family, 'direct')
  assert.equal(l.page(), `/s/${S}`)
  assert.equal(l.page('abc123'), `/s/${S}/abc123`)
  assert.equal(l.raw(), `/f/${S}`)
  assert.equal(l.raw('abc123'), `/f/${S}/abc123`)
  assert.equal(l.fontBase, '/_font')
  assert.equal(l.token, undefined)
})

test('relayLinks: /<T>, /<T>/<F>, /<T>/d, /<T>/<F>/d, /<T>/_font', () => {
  const l = relayLinks(D, S)
  assert.equal(l.family, 'relay')
  assert.equal(l.page(), `/${T}`)
  assert.equal(l.page('abc123'), `/${T}/abc123`)
  assert.equal(l.raw(), `/${T}/d`)
  assert.equal(l.raw('abc123'), `/${T}/abc123/d`)
  assert.equal(l.fontBase, `/${T}/_font`)
  assert.equal(l.token, T)
  assert.notEqual(l.cacheKey, directLinks(S).cacheKey, 'Cache-Schlüssel trennt die Familien')
})

test('Link-Builder lassen nur base62 durch (manipulierte Metadaten)', () => {
  assert.equal(directLinks('ab"><x').page(), '/s/abx')
  assert.equal(relayLinks(D, S).page('"/../'), `/${T}/`)
})

test('routeSharePath: direkte Familie', () => {
  assert.deepEqual(
    (({ kind, shareId, fid }) => ({ kind, shareId, fid }))(routeSharePath(`/s/${S}`, D) as never),
    { kind: 'page', shareId: S, fid: undefined }
  )
  const r = routeSharePath(`/f/${S}/abc123`, null)
  assert.ok(r && r.kind === 'raw')
  assert.equal(r.fid, 'abc123')
  assert.equal(r.links.family, 'direct')
  assert.deepEqual(routeSharePath('/_font/Geist-Variable.woff2', null), { kind: 'font', font: 'Geist-Variable' })
  assert.equal(routeSharePath('/_font/evil.woff2', null), null)
  assert.equal(routeSharePath('/s/a-b', D), null)
  assert.equal(routeSharePath(`/s/${S}/x/y`, D), null)
})

test('routeSharePath: Relay-Familie fürs eigene Gerät', () => {
  const page = routeSharePath(`/${T}`, D)
  assert.ok(page && page.kind === 'page')
  assert.equal(page.shareId, S)
  assert.equal(page.links.family, 'relay')
  assert.equal(page.fid, undefined)

  const part = routeSharePath(`/${T}/abc123`, D)
  assert.ok(part && part.kind === 'page' && part.fid === 'abc123')

  const raw = routeSharePath(`/${T}/d`, D)
  assert.ok(raw && raw.kind === 'raw' && raw.fid === undefined)

  const partRaw = routeSharePath(`/${T}/abc123/d`, D)
  assert.ok(partRaw && partRaw.kind === 'raw' && partRaw.fid === 'abc123')

  assert.deepEqual(routeSharePath(`/${T}/_font/GeistMono-Variable.woff2`, D), {
    kind: 'font',
    font: 'GeistMono-Variable'
  })
})

test('routeSharePath: fremdes Gerät und ohne eigene ID -> foreign; Unsinn -> null', () => {
  assert.deepEqual(routeSharePath(`/Fremd123${S}`, D), { kind: 'foreign' })
  assert.deepEqual(routeSharePath(`/Fremd123${S}/d`, D), { kind: 'foreign' })
  assert.deepEqual(routeSharePath(`/${T}`, null), { kind: 'foreign' })
  assert.deepEqual(routeSharePath(`/${T}`, 'kaputt'), { kind: 'foreign' })
  for (const p of [
    `/${T}/x`,
    `/${T}/abcdefg`,
    `/${T}/abc12`,
    `/${T}/abc123/e`,
    `/${T}/abc123/d/x`,
    `/${T}/_font/x.woff2`,
    `/${T}x`,
    `/${T.slice(1)}`,
    '/api',
    '/',
    'kein-pfad'
  ]) {
    assert.equal(routeSharePath(p, D), null, p)
  }
})

test('normalizeBaseUrl: ergänzt https, kürzt Schrägstriche, lehnt Unbrauchbares ab', () => {
  assert.equal(normalizeBaseUrl(''), '')
  assert.equal(normalizeBaseUrl('  '), '')
  assert.equal(normalizeBaseUrl('share.example.com'), 'https://share.example.com')
  assert.equal(normalizeBaseUrl('https://share.example.com///'), 'https://share.example.com')
  assert.equal(normalizeBaseUrl('http://share.example.com/pfad/'), 'http://share.example.com/pfad')
  for (const bad of ['javascript:alert(1)', 'ftp://example.com', 'https://u:p@example.com', 'https://example.com/?x=1', 'localhost', 'https://exa mple.com']) {
    assert.equal(normalizeBaseUrl(bad), null, bad)
  }
})

// ---- Briefkasten (Einwurf) ----------------------------------------------------------

const B = 'Zy9xW8vU7t'
const TB = D + B
const U = 'a'.repeat(22)
const H = 'A'.repeat(43)

test('Briefkasten-Link-Builder: Relay /<T>…, direkt /b/<B>…, Hash für das Skript', () => {
  const r = relayInboxLinks(D, B)
  assert.equal(r.family, 'relay')
  assert.equal(r.token, TB)
  assert.equal(r.page(), `/${TB}`)
  assert.equal(r.info(), `/${TB}/e`)
  assert.equal(r.up(), `/${TB}/up`)
  assert.equal(r.fontBase, `/${TB}/_font`)
  assert.equal(r.frameSrc(), `/_/einwurf/einwurf.html#v=1&t=${TB}`)

  const d = directInboxLinks(B)
  assert.equal(d.family, 'direct')
  assert.equal(d.page(), `/b/${B}`)
  assert.equal(d.info(), `/b/${B}/e`)
  assert.equal(d.up(), `/b/${B}/up`)
  assert.equal(d.fontBase, '/_font')
  assert.equal(d.frameSrc(), `/_/einwurf/einwurf.html#v=1&t=${B}&f=b`)

  assert.equal(directInboxLinks('ab"><x').page(), '/b/abx')
  assert.equal(relayInboxLinks(D, '"/../').page(), `/${D}`)
})

test('inboxLinksForShare: nur Relay, mit der Geräte-ID aus dem Token', () => {
  const via = inboxLinksForShare(relayLinks(D, S), B)
  assert.equal(via?.page(), `/${TB}`)
  assert.equal(inboxLinksForShare(directLinks(S), B), null)
})

test('routeSharePath: Briefkasten, Relay-Familie', () => {
  const page = routeSharePath(`/${TB}`, D)
  assert.ok(page && page.kind === 'page', '/<T> bleibt „page“, der Server entscheidet Freigabe oder Briefkasten')
  assert.equal(page.shareId, B)

  const info = routeSharePath(`/${TB}/e`, D)
  assert.ok(info && info.kind === 'inbox-info')
  assert.equal(info.inboxId, B)
  assert.equal(info.links.family, 'relay')

  const ops: [string, unknown][] = [
    [`/${TB}/up`, { action: 'open' }],
    [`/${TB}/up/${U}`, { action: 'state', key: U }],
    [`/${TB}/up/${U}/done`, { action: 'done', key: U }],
    [`/${TB}/up/${U}/cancel`, { action: 'cancel', key: U }],
    [`/${TB}/up/${U}/0/${H}`, { action: 'chunk', key: U, offset: 0, hash: H }],
    [`/${TB}/up/${U}/1073741824/${H}`, { action: 'chunk', key: U, offset: 1073741824, hash: H }]
  ]
  for (const [path, op] of ops) {
    const r = routeSharePath(path, D)
    assert.ok(r && r.kind === 'inbox-upload', path)
    assert.deepEqual(r.op, op, path)
    assert.equal(r.inboxId, B)
  }
})

test('routeSharePath: Briefkasten, direkte Familie /b/<B>…', () => {
  const page = routeSharePath(`/b/${B}`, null)
  assert.ok(page && page.kind === 'inbox-page')
  assert.equal(page.inboxId, B)
  assert.equal(page.links.family, 'direct')
  const info = routeSharePath(`/b/${B}/e`, null)
  assert.ok(info && info.kind === 'inbox-info' && info.links.family === 'direct')
  const up = routeSharePath(`/b/${B}/up/${U}/7/${H}`, null)
  assert.ok(up && up.kind === 'inbox-upload')
  assert.deepEqual(up.op, { action: 'chunk', key: U, offset: 7, hash: H })
  assert.deepEqual((routeSharePath(`/b/${B}/up`, null) as { op: unknown }).op, { action: 'open' })
})

test('routeSharePath: Briefkasten – Formfehler unter /up sind „invalid“, sonst null', () => {
  const bad = [
    `/${TB}/up/kurz`,
    `/${TB}/up/${U}x`,
    `/${TB}/up/${U}/done/x`,
    `/${TB}/up/${U}/abc`,
    `/${TB}/up/${U}/-1/${H}`,
    `/${TB}/up/${U}/1.5/${H}`,
    `/${TB}/up/${U}/1234567890123456/${H}`,
    `/${TB}/up/${U}/0/${H.slice(1)}`,
    `/${TB}/up/${U}/0/${H}/x`,
    `/${TB}/up/${U.slice(1)}!/done`
  ]
  for (const p of bad) {
    const r = routeSharePath(p, D)
    assert.ok(r && r.kind === 'inbox-upload', p)
    assert.deepEqual(r.op, { action: 'invalid' }, p)
  }
  for (const p of [
    `/${TB}/e/x`,
    `/${TB}/upx`,
    `/${TB}/up2`,
    `/b/${B}/x`,
    '/b',
    `/b/kurz`,
    `/b/${B}x`,
    `/b/${B.slice(1)}`,
    `/b/${B}/abc123`
  ]) {
    const r = routeSharePath(p, D)
    assert.ok(r === null || (r.kind === 'inbox-upload' && r.op.action === 'invalid'), p)
  }
  assert.equal(routeSharePath(`/${TB}/e/x`, D), null)
  assert.equal(routeSharePath(`/b/${B}/x`, D), null)
  assert.equal(routeSharePath('/b', D), null)
  assert.equal(routeSharePath(`/b/${B}x`, D), null)
})

test('routeSharePath: Briefkasten, fremdes Gerät -> foreign (auch für /e und /up)', () => {
  for (const sub of ['', '/e', '/up', `/up/${U}`, `/up/${U}/done`, `/up/${U}/0/${H}`]) {
    assert.deepEqual(routeSharePath(`/Fremd123${B}${sub}`, D), { kind: 'foreign' }, sub)
    assert.deepEqual(routeSharePath(`/${TB}${sub}`, null), { kind: 'foreign' }, sub)
  }
})

test('routeSharePath: feste Einwurf-Dateien in beiden Familien, sonst null', () => {
  for (const f of ['einwurf.html', 'einwurf.js', 'einwurf.css']) {
    assert.deepEqual(routeSharePath(`/_/einwurf/${f}`, D), { kind: 'einwurf', file: f })
    assert.deepEqual(routeSharePath(`/_/einwurf/${f}`, null), { kind: 'einwurf', file: f })
  }
  for (const p of ['/_/einwurf/', '/_/einwurf', '/_/einwurf/x.js', '/_/einwurf/../einwurf.html', '/_/einwurf/einwurf.html/x', '/_/einwurf/EINWURF.HTML']) {
    assert.equal(routeSharePath(p, D), null, p)
  }
})
