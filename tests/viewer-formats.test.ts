import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  KNOWN_FORMATS,
  OCCT_FRAME_CSP,
  RELAY_PAGE_ORIGINS,
  VIEWER_CSP,
  occtFrameCsp,
  viewerCsp,
  VIEWER_PAGE,
  isCompanionName,
  modelFormat,
  modelLimit,
  parseViewerHash,
  rawShareKey,
  resolveModelUrl,
  viewerSrc,
  type ViewerParams
} from '../src/viewer/formats'

const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()

const T = 'TestDev1AbCdEfGhIj' // 18 Zeichen: Geräte-ID + Freigabe-ID

function hashOf(src: string): string {
  assert.ok(src.startsWith(`${VIEWER_PAGE}#`), src)
  return src.slice(VIEWER_PAGE.length)
}

test('modelFormat: Endungen, Groß-/Kleinschreibung, keine Fehltreffer', () => {
  assert.equal(modelFormat('Teil.STL'), 'stl')
  assert.equal(modelFormat('szene.glb'), 'gltf')
  assert.equal(modelFormat('szene.gltf'), 'gltf')
  assert.equal(modelFormat('gehaeuse.step'), 'step')
  assert.equal(modelFormat('gehaeuse.stp'), 'step')
  assert.equal(modelFormat('blech.igs'), 'iges')
  assert.equal(modelFormat('druck.3mf'), '3mf')
  assert.equal(modelFormat('figur.usdz'), 'usd')
  assert.equal(modelFormat('weg.gcode'), 'gcode')
  for (const n of ['bild.png', 'text.txt', 'archiv.zip', 'ohne-endung', '', '.stl.txt', 'x.blend']) {
    assert.equal(modelFormat(n), null, n)
  }
  for (const f of ['gltf', 'obj', 'stl', 'step', 'iges', 'brep']) assert.ok(KNOWN_FORMATS.has(f))
  assert.ok(modelLimit('step') < modelLimit('stl'))
})

test('isCompanionName: Materialien, Puffer, Texturen – keine Modelle', () => {
  for (const n of ['holz.PNG', 'a.jpg', 'm.mtl', 'scene.bin', 'n.ktx2']) assert.ok(isCompanionName(n), n)
  for (const n of ['teil.obj', 'seite.html', 'bild.svg']) assert.ok(!isCompanionName(n), n)
})

test('rawShareKey: nur die Rohdaten-Pfade beider Familien', () => {
  assert.equal(rawShareKey('/f/abc123'), 'lan:abc123')
  assert.equal(rawShareKey('/f/abc123/fid001'), 'lan:abc123')
  assert.equal(rawShareKey(`/${T}/d`), `relay:${T}`)
  assert.equal(rawShareKey(`/${T}/Fid001/d`), `relay:${T}`)
  for (const p of [
    '/s/abc123',
    `/${T}`,
    '/f/../x',
    '/f/a/b/c',
    '//evil.example.com/f/a',
    'https://evil.example.com/f/abc',
    `/${T}/Fid0012/d`,
    '/f/abc%2F..'
  ]) {
    assert.equal(rawShareKey(p), null, p)
  }
})

test('viewerSrc -> parseViewerHash: hin und zurück, beide Familien', () => {
  const lan: ViewerParams = {
    url: '/f/abc123/fid001',
    format: 'obj',
    companions: [
      { name: 'Material Nr. 1.mtl', url: '/f/abc123/fid002' },
      { name: 'Holz & Lack.png', url: '/f/abc123/fid003' }
    ]
  }
  assert.deepEqual(parseViewerHash(hashOf(viewerSrc(lan))), lan)

  const relay: ViewerParams = { url: `/${T}/d`, format: 'stl', companions: [] }
  assert.deepEqual(parseViewerHash(hashOf(viewerSrc(relay))), relay)
})

test('parseViewerHash: lehnt Fremdes ab, filtert Begleitdateien', () => {
  const ok = hashOf(viewerSrc({ url: '/f/abc/x1', format: 'stl', companions: [] }))
  assert.ok(parseViewerHash(ok))
  assert.equal(parseViewerHash(ok.replace('v=1', 'v=2')), null)
  assert.equal(parseViewerHash(ok.replace('x=stl', 'x=exe')), null)
  assert.equal(parseViewerHash('#v=1&x=stl&u=https%3A%2F%2Fevil.example.com%2Fa.stl'), null)
  assert.equal(parseViewerHash('#v=1&x=stl&u=%2F%2Fevil.example.com%2Ff%2Fa'), null)
  assert.equal(parseViewerHash(''), null)
  assert.equal(parseViewerHash('#' + 'a'.repeat(70 * 1024)), null)

  const q = new URLSearchParams({ v: '1', u: '/f/abc/x1', x: 'obj' })
  q.append('c', '/f/abc/x2 gut.mtl')
  q.append('c', '/f/andere/x3 fremd.png') // andere Freigabe
  q.append('c', '/f/abc ganze-freigabe.png') // keine Datei einer Sammlung
  q.append('c', '/f/abc/x4 ordner/pfad.png') // Schrägstrich im Namen
  q.append('c', 'https://evil.example.com/x weg.png')
  q.append('c', '/f/abc/x1 selbst.obj') // das Modell selbst
  q.append('c', 'kaputt')
  const p = parseViewerHash('#' + q.toString())
  assert.ok(p)
  assert.deepEqual(p.companions, [{ name: 'gut.mtl', url: '/f/abc/x2' }])
})

test('resolveModelUrl: nur Modell, Begleitdateien, data: und blob:', () => {
  const params: ViewerParams = {
    url: `/${T}/Fid001/d`,
    format: 'obj',
    companions: [
      { name: 'Holz.PNG', url: `/${T}/Fid002/d` },
      { name: 'Teil Nr 1.mtl', url: `/${T}/Fid003/d` }
    ]
  }
  assert.equal(resolveModelUrl(params.url, params), params.url)
  assert.equal(resolveModelUrl(`https://foldwing.online${params.url}`, params), params.url)
  assert.equal(resolveModelUrl(`/${T}/Fid001/holz.png`, params), `/${T}/Fid002/d`)
  assert.equal(resolveModelUrl(`/${T}/Fid001/textures/holz.png?x=1`, params), `/${T}/Fid002/d`)
  assert.equal(resolveModelUrl('D:\\Modelle\\Texturen\\HOLZ.png', params), `/${T}/Fid002/d`)
  assert.equal(resolveModelUrl(`/${T}/Fid001/Teil%20Nr%201.mtl`, params), `/${T}/Fid003/d`)
  // Fremde Ziele: nur über den Dateinamen auf eine Begleitdatei, nie selbst laden.
  assert.equal(resolveModelUrl('https://evil.example.com/holz.png', params), `/${T}/Fid002/d`)
  assert.equal(resolveModelUrl('https://evil.example.com/track.gif', params), null)
  assert.equal(resolveModelUrl(`/${T}/Fid001/unbekannt.jpg`, params), null)
  assert.equal(resolveModelUrl(`/${T}/Fid001/`, params), null)
  assert.equal(resolveModelUrl('data:image/png;base64,AAAA', params), 'data:image/png;base64,AAAA')
  assert.equal(resolveModelUrl('blob:null/1234', params), 'blob:null/1234')
})

test('VIEWER_CSP: Sandbox mit Skript, sonst eng, und gleich im Relay (_headers)', () => {
  assert.match(VIEWER_CSP, /^sandbox allow-scripts;/)
  assert.doesNotMatch(VIEWER_CSP, /allow-same-origin|allow-top-navigation|allow-popups|allow-forms/)
  assert.doesNotMatch(VIEWER_CSP, /'unsafe-inline'|'unsafe-eval'/)
  assert.match(VIEWER_CSP, /default-src 'none'/)
  assert.match(VIEWER_CSP, /frame-ancestors 'self'/)

  const headers = readFileSync(join(ROOT, 'worker', 'relay', 'public', '_headers'), 'utf8').replace(/\r\n/g, '\n')
  const block = /^\/_\/3d\/view\.html\n((?: {2}.+\n)+)/m.exec(headers)
  assert.ok(block, '_headers: Block für /_/3d/view.html fehlt')
  const csp = /^ {2}Content-Security-Policy: (.+)$/m.exec(block[1])
  // Der Relay nennt seine Adressen zusätzlich zu 'self' (WebKit, siehe RELAY_PAGE_ORIGINS).
  assert.equal(csp?.[1], viewerCsp(RELAY_PAGE_ORIGINS))
  assert.match(csp?.[1] ?? '', /connect-src 'self' https:\/\/foldwing\.online https:\/\/share\.fynn\.land /)
  assert.match(headers, /^\/_\/3d\/\*\n(?: {2}.+\n)*? {2}Access-Control-Allow-Origin: \*$/m)

  // Unter-Frame für CAD: nur dort 'unsafe-eval', und es lädt nur eigene Dateien.
  const occt = /^\/_\/3d\/occt\.html\n {2}Content-Security-Policy: (.+)$/m.exec(headers)
  assert.equal(occt?.[1], occtFrameCsp(RELAY_PAGE_ORIGINS))
  assert.match(OCCT_FRAME_CSP, /^sandbox allow-scripts;/)
  assert.match(OCCT_FRAME_CSP, /connect-src 'self';/)
  assert.doesNotMatch(OCCT_FRAME_CSP, /trycloudflare|allow-same-origin|img-src|frame-src/)
})

test('wrangler.example.toml: Assets aus public/, ohne HTML-Umleitung', () => {
  const toml = readFileSync(join(ROOT, 'worker', 'relay', 'wrangler.example.toml'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(toml, /^\[assets\]\ndirectory = "\.\/public"\nhtml_handling = "none"$/m)
})
