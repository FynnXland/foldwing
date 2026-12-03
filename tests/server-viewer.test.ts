// Server und 3D-Betrachter: feste Dateien unter /_/3d/, CORS auf Rohdaten und
// das iframe auf den Freigabe-Seiten (beide Pfadfamilien).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { ShareStore } from '../src/main/store'
import { startServer, type ServerHandle, type ServerHooks } from '../src/main/server'
import { OCCT_FRAME_CSP, VIEWER_CSP, parseViewerHash } from '../src/viewer/formats'

const DEVICE = 'TestDev1'

async function withServer(
  fn: (handle: ServerHandle, store: ShareStore) => Promise<void>,
  hooks: Partial<ServerHooks> = {}
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'foldwing-viewer-test-'))
  const store = new ShareStore(dir)
  await store.init()
  const handle = await startServer(store, 0, { deviceId: () => DEVICE, ...hooks })
  try {
    await fn(handle, store)
  } finally {
    await handle.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

function request(port: number, path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf-8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

async function single(store: ShareStore, name: string, mime: string, data: string): Promise<string> {
  const id = store.begin(name, mime)
  await store.write(id, Buffer.from(data))
  await store.finalize(id)
  return id
}

function viewerParams(html: string) {
  const m = /<iframe class="model__frame" src="([^"]+)" sandbox="allow-scripts"/.exec(html)
  assert.ok(m, 'kein Betrachter-iframe')
  const src = m[1].replace(/&amp;/g, '&')
  assert.ok(src.startsWith('/_/3d/view.html#'), src)
  return parseViewerHash(src.slice(src.indexOf('#')))
}

test('GET /_/3d/…: feste Betrachter-Dateien mit CSP und CORS, sonst 404', async () => {
  const viewerDir = mkdtempSync(join(tmpdir(), 'foldwing-viewer-files-'))
  mkdirSync(join(viewerDir, 'draco'))
  writeFileSync(join(viewerDir, 'view.html'), '<!doctype html><title>3D</title>')
  writeFileSync(join(viewerDir, 'viewer.js'), 'export {}')
  writeFileSync(join(viewerDir, 'draco', 'draco_decoder.wasm'), Buffer.from([0, 97, 115, 109]))
  writeFileSync(join(viewerDir, 'geheim.exe'), 'nein')
  writeFileSync(join(viewerDir, 'occt.html'), '<!doctype html><title>CAD</title>')
  writeFileSync(join(viewerDir, 'andere.html'), '<!doctype html><title>nein</title>')
  try {
    await withServer(
      async (handle) => {
        const page = await request(handle.port, '/_/3d/view.html')
        assert.equal(page.status, 200)
        assert.equal(page.headers['content-security-policy'], VIEWER_CSP)
        assert.equal(page.headers['access-control-allow-origin'], '*')
        assert.match(String(page.headers['content-type']), /^text\/html/)

        const occt = await request(handle.port, '/_/3d/occt.html')
        assert.equal(occt.status, 200)
        assert.equal(occt.headers['content-security-policy'], OCCT_FRAME_CSP)

        const js = await request(handle.port, '/_/3d/viewer.js')
        assert.equal(js.status, 200)
        assert.match(String(js.headers['content-type']), /^text\/javascript/)
        assert.equal(js.headers['content-security-policy'], undefined)
        assert.equal(js.headers['access-control-allow-origin'], '*')

        const wasm = await request(handle.port, '/_/3d/draco/draco_decoder.wasm')
        assert.equal(wasm.status, 200)
        assert.equal(wasm.headers['content-type'], 'application/wasm')

        for (const p of [
          '/_/3d/geheim.exe',
          '/_/3d/andere.html',
          '/_/3d/fehlt.js',
          '/_/3d/..%2F..%2Fetc%2Fpasswd.txt',
          '/_/3d/%2e%2e/view.html',
          '/_/3d/.versteckt.js',
          '/_/3d/a/b/c.js',
          '/_/3d/',
          '/_/3d'
        ]) {
          const res = await request(handle.port, p)
          assert.equal(res.status, 404, p)
        }
      },
      { viewerDir }
    )
  } finally {
    rmSync(viewerDir, { recursive: true, force: true })
  }
})

test('Rohdaten tragen CORS (*), damit der Betrachter sie lesen darf', async () => {
  await withServer(async (handle, store) => {
    const id = await single(store, 'teil.stl', 'model/stl', 'solid x\nendsolid x\n')
    const raw = await request(handle.port, `/f/${id}`)
    assert.equal(raw.status, 200)
    assert.equal(raw.headers['access-control-allow-origin'], '*')
  })
})

test('GET /s/<id> für ein 3D-Modell: Betrachter im Sandkasten, kein Skript auf der Seite', async () => {
  await withServer(async (handle, store) => {
    // Windows meldet für .stl gern einen Zertifikats-Typ – die Endung entscheidet.
    const id = await single(store, 'Halter v2.stl', 'application/vnd.ms-pki.stl', 'solid x\nendsolid x\n')
    const res = await request(handle.port, `/s/${id}`)
    assert.equal(res.status, 200)
    assert.doesNotMatch(res.body, /<script/i)
    assert.match(String(res.headers['content-security-policy']), /script-src 'none'/)
    assert.match(String(res.headers['content-security-policy']), /frame-src 'self'/)
    assert.deepEqual(viewerParams(res.body), { url: `/f/${id}`, format: 'stl', companions: [] })
    assert.match(res.body, /3D-Modell/)

    const T = `${DEVICE}${id}`
    const relay = await request(handle.port, `/${T}`)
    assert.equal(relay.status, 200)
    assert.equal(viewerParams(relay.body)?.url, `/${T}/d`)
  })
})

test('Sammlung mit OBJ, MTL und Textur: Begleitdateien im Hash, je Pfadfamilie', async () => {
  await withServer(async (handle, store) => {
    const files = [
      { name: 'stuhl.obj', mime: 'text/plain', data: 'mtllib stuhl.mtl\nv 0 0 0\n' },
      { name: 'stuhl.mtl', mime: 'text/plain', data: 'newmtl holz\n' },
      { name: 'Holz.png', mime: 'image/png', data: 'png' },
      { name: 'tisch.obj', mime: 'text/plain', data: 'v 0 0 0\n' }
    ]
    const { id, uploads } = store.beginBundle(files.map((f) => ({ name: f.name, mime: f.mime })))
    for (let i = 0; i < files.length; i++) assert.equal(await store.write(uploads[i].uploadId, Buffer.from(files[i].data)), true)
    assert.ok(await store.finalizeBundle(id))
    const fids = uploads.map((u) => u.fid)

    const lan = await request(handle.port, `/s/${id}/${fids[0]}`)
    assert.equal(lan.status, 200)
    assert.deepEqual(viewerParams(lan.body), {
      url: `/f/${id}/${fids[0]}`,
      format: 'obj',
      companions: [
        { name: 'stuhl.mtl', url: `/f/${id}/${fids[1]}` },
        { name: 'Holz.png', url: `/f/${id}/${fids[2]}` }
      ]
    })

    const T = `${DEVICE}${id}`
    const relay = await request(handle.port, `/${T}/${fids[0]}`)
    assert.equal(relay.status, 200)
    const p = viewerParams(relay.body)
    assert.equal(p?.url, `/${T}/${fids[0]}/d`)
    assert.deepEqual(
      p?.companions.map((c) => c.url),
      [`/${T}/${fids[1]}/d`, `/${T}/${fids[2]}/d`]
    )

    // Übersicht: Kachel „3D-Modell“, nichts eingebettet.
    const overview = await request(handle.port, `/s/${id}`)
    assert.match(overview.body, /frow--model/)
    assert.doesNotMatch(overview.body, /<iframe/)
  })
})
