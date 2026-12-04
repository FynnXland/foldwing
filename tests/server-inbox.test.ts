// Briefkasten über echtes HTTP: echter Server auf 127.0.0.1, echter InboxStore im Temp-Ordner.
// Beide Pfadfamilien (Relay /<T>… und direkt /b/<B>…), Methoden-Schranke, CORS, Grenzen.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { ShareStore } from '../src/main/store'
import { startServer, type ServerHandle, type ServerHooks } from '../src/main/server'
import { InboxStore, type ScanOutcome } from '../src/main/inbox-store'
import { InboxHttp } from '../src/main/inbox-http'
import { RateLimiter } from '../src/main/inbox-policy'
import { CHUNK_SERVER_MAX, EINWURF_CSP, INBOX_ERROR_STATUS } from '../src/einwurf/protocol'

const DEVICE = 'TestDev1'
const MiB = 1024 * 1024

const b64 = (b: Uint8Array): string => createHash('sha256').update(b).digest('base64url')
const hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')

interface Reply {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
  text: string
  json: () => Record<string, unknown>
}

interface ReqOpts {
  method?: string
  headers?: Record<string, string>
  body?: Buffer | string
  /** Körper ohne Content-Length (chunked senden). */
  chunked?: boolean
  /** Nur diese Anzahl Bytes senden, dann stehen bleiben (Content-Length sagt mehr). */
  stopAfter?: number
  /** Nach dem Senden die Verbindung ohne Antwort abbrechen. */
  abort?: boolean
}

function request(port: number, path: string, o: ReqOpts = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const method = o.method ?? 'GET'
    const headers: Record<string, string> = { ...(o.headers ?? {}) }
    const body = o.body === undefined ? undefined : Buffer.from(o.body)
    if (body && !o.chunked && headers['Content-Length'] === undefined) headers['Content-Length'] = String(body.length)
    const req = http.request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: buf,
          text: buf.toString('utf8'),
          json: () => JSON.parse(buf.toString('utf8')) as Record<string, unknown>
        })
        req.destroy()
      })
    })
    req.on('error', (e) => {
      if (o.abort) resolve({ status: 0, headers: {}, body: Buffer.alloc(0), text: '', json: () => ({}) })
      else reject(e)
    })
    if (body) req.write(o.stopAfter !== undefined ? body.subarray(0, o.stopAfter) : body)
    if (o.abort) setTimeout(() => req.destroy(), 30)
    else if (o.stopAfter === undefined) req.end()
  })
}

interface Env {
  port: number
  store: InboxStore
  http: InboxHttp
  inboxId: string
  T: string
  B: string
  dataDir: string
  target: string
  hooks: Partial<ServerHooks>
  blocked: { value: boolean }
}

interface EnvOpts {
  /** Ohne Hook starten (Briefkasten abgeschaltet). */
  noHook?: boolean
  scan?: (path: string, size: number) => Promise<ScanOutcome>
  bodyStallMs?: number
  limiter?: RateLimiter
  einwurfDir?: string
  freeSpace?: number
}

async function withEnv(fn: (e: Env) => Promise<void>, o: EnvOpts = {}): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'foldwing-server-inbox-'))
  const dataDir = join(root, 'userData')
  const target = join(root, 'Downloads', 'Foldwing')
  const shares = new ShareStore(join(root, 'shares'))
  await shares.init()
  const store = new InboxStore({
    dataDir,
    targetDir: target,
    freeSpace: async () => o.freeSpace ?? 10 ** 15,
    scan: o.scan,
    platform: 'linux'
  })
  await store.init()
  const box = await store.createInbox({ title: 'Urlaubsfotos', note: 'Bitte nur JPG.' })
  const blocked = { value: false }
  const inboxHttp = new InboxHttp({
    store,
    isBlocked: () => blocked.value,
    bodyStallMs: o.bodyStallMs,
    limiter: o.limiter
  })
  const hooks: Partial<ServerHooks> = { deviceId: () => DEVICE, einwurfDir: o.einwurfDir }
  if (!o.noHook) hooks.inbox = inboxHttp
  const handle: ServerHandle = await startServer(shares, 0, { ...hooks } as ServerHooks)
  try {
    await fn({
      port: handle.port,
      store,
      http: inboxHttp,
      inboxId: box.id,
      B: box.id,
      T: DEVICE + box.id,
      dataDir,
      target,
      hooks,
      blocked
    })
  } finally {
    await handle.close()
    await store.idle()
    rmSync(root, { recursive: true, force: true })
  }
}

type Family = { name: string; base: (e: Env) => string }
const FAMILIES: Family[] = [
  { name: 'Relay /<T>', base: (e) => `/${e.T}` },
  { name: 'direkt /b/<B>', base: (e) => `/b/${e.B}` }
]

/** Schlüssel eröffnen. */
async function open(e: Env, base: string, name: string, size: number, extra: Record<string, unknown> = {}): Promise<Reply> {
  return request(e.port, `${base}/up`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ v: 1, name, size, ...extra })
  })
}

function sendChunk(e: Env, base: string, u: string, offset: number, part: Uint8Array, hash = b64(part)): Promise<Reply> {
  return request(e.port, `${base}/up/${u}/${offset}/${hash}`, { method: 'POST', body: Buffer.from(part) })
}

function done(e: Env, base: string, u: string, data: Uint8Array): Promise<Reply> {
  return request(e.port, `${base}/up/${u}/done`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ size: data.length, sha256: hex(data) })
  })
}

function listFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string): void => {
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) walk(p)
      else out.push(p)
    }
  }
  if (existsSync(dir)) walk(dir)
  return out
}

// --- Upload ------------------------------------------------------------------------------------

for (const fam of FAMILIES) {
  test(`${fam.name}: Upload in drei Teilen ist bit-identisch, Stand und Auskunft stimmen`, async () => {
    await withEnv(async (e) => {
      const base = fam.base(e)
      const data = randomBytes(300_000)
      const o = await open(e, base, 'urlaub.jpg', data.length, { note: 'Hallo' })
      assert.equal(o.status, 201)
      const { u, offset } = o.json() as { u: string; offset: number }
      assert.equal(offset, 0)
      assert.match(u, /^[A-Za-z0-9]{22}$/)

      const step = 100_000
      for (let off = 0; off < data.length; off += step) {
        const r = await sendChunk(e, base, u, off, data.subarray(off, off + step))
        assert.equal(r.status, 200, r.text)
        assert.deepEqual(r.json(), { offset: off + step })
      }
      const st = await request(e.port, `${base}/up/${u}`)
      assert.equal(st.status, 200)
      assert.deepEqual(st.json(), { offset: data.length, state: 'receiving' })

      const d = await done(e, base, u, data)
      assert.equal(d.status, 200, d.text)
      assert.deepEqual(d.json(), { state: 'done' })
      const st2 = await request(e.port, `${base}/up/${u}`)
      assert.deepEqual(st2.json(), { offset: data.length, state: 'done' })

      const entries = e.store.listEntries(e.inboxId)
      assert.equal(entries.length, 1)
      assert.equal(entries[0].state, 'ready')
      assert.equal(entries[0].note, 'Hallo')
      assert.deepEqual(readFileSync(e.store.entryPath(e.inboxId, entries[0].id)!), data)

      const info = await request(e.port, `${base}/e`)
      assert.equal(info.status, 200)
      const j = info.json()
      assert.equal(j.kind, 'inbox')
      assert.equal(j.open, true)
      assert.equal(j.title, 'Urlaubsfotos')
      assert.equal(j.filesLeft, 99)
      // Füllstand für den Balken des Absenders: dieselben Zahlen wie die App-Karte (usage()).
      assert.equal(j.usedBytes, data.length)
      assert.equal(j.fileCount, 1)
      assert.equal(j.maxTotalBytes, e.store.getInbox(e.inboxId)!.limits.maxTotalBytes)
    })
  })

  test(`${fam.name}: Auskunft nennt Summen, aber keine Dateinamen, Einzelgrößen oder Zeitpunkte`, async () => {
    await withEnv(async (e) => {
      const base = fam.base(e)
      const data = randomBytes(1234)
      const name = 'Geheimer-Vertrag-Mueller-2026.pdf'
      const o = await open(e, base, name, data.length, { note: 'Notiz-Zebra' })
      const { u } = o.json() as { u: string }
      assert.equal((await sendChunk(e, base, u, 0, data)).status, 200)
      assert.equal((await done(e, base, u, data)).status, 200)
      const raw = (await request(e.port, `${base}/e`)).text
      assert.doesNotMatch(raw, /Geheimer|Vertrag|Mueller|Zebra|\.pdf/)
      assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), [
        'app', 'chunkMax', 'fileCount', 'filesLeft', 'freeBytes', 'kind', 'maxFileBytes', 'maxTotalBytes', 'open', 'title', 'usedBytes', 'v'
      ])
    })
  })
}

test('409: falscher Offset nennt den Stand des Servers; danach geht es dort weiter', async () => {
  await withEnv(async (e) => {
    const base = `/${e.T}`
    const data = randomBytes(2000)
    const { u } = (await open(e, base, 'a.bin', data.length)).json() as { u: string }
    const bad = await sendChunk(e, base, u, 500, data.subarray(500, 1000))
    assert.equal(bad.status, 409)
    assert.deepEqual(bad.json(), { error: 'offset', offset: 0 })
    assert.equal((await sendChunk(e, base, u, 0, data.subarray(0, 1000))).status, 200)
    assert.equal((await sendChunk(e, base, u, 1000, data.subarray(1000))).status, 200)
    assert.equal((await done(e, base, u, data)).status, 200)
  })
})

test('422: falscher Hash eines Teils wird verworfen, erneutes Senden klappt', async () => {
  await withEnv(async (e) => {
    const base = `/${e.T}`
    const data = randomBytes(2000)
    const { u } = (await open(e, base, 'a.bin', data.length)).json() as { u: string }
    const wrong = b64(Buffer.from('anderes'))
    const bad = await sendChunk(e, base, u, 0, data.subarray(0, 1000), wrong)
    assert.equal(bad.status, 422)
    assert.deepEqual(bad.json(), { error: 'hash', offset: 0 })
    assert.equal((await request(e.port, `${base}/up/${u}`)).json().offset, 0)
    assert.equal((await sendChunk(e, base, u, 0, data.subarray(0, 1000))).status, 200)
    assert.equal((await sendChunk(e, base, u, 1000, data.subarray(1000))).status, 200)
    assert.equal((await done(e, base, u, data)).status, 200)
  })
})

test('422: falscher Hash der ganzen Datei -> final, Datei verworfen, nichts im Ordner', async () => {
  await withEnv(async (e) => {
    const base = `/${e.T}`
    const data = randomBytes(500)
    const { u } = (await open(e, base, 'a.bin', data.length)).json() as { u: string }
    assert.equal((await sendChunk(e, base, u, 0, data)).status, 200)
    const r = await request(e.port, `${base}/up/${u}/done`, {
      method: 'POST',
      body: JSON.stringify({ size: data.length, sha256: hex(Buffer.from('falsch')) })
    })
    assert.equal(r.status, 422)
    assert.equal(r.json().error, 'final')
    assert.deepEqual(listFiles(join(e.target, '.unfertig')), [])
  })
})

test('413: Teil über 64 MiB, JSON über 4 KiB und Datei über der Grenze werden abgelehnt', async () => {
  await withEnv(async (e) => {
    const base = `/${e.T}`
    const { u } = (await open(e, base, 'a.bin', 1000)).json() as { u: string }
    // Content-Length über der Grenze: sofort 413, ohne dass der Körper kommt.
    const big = await request(e.port, `${base}/up/${u}/0/${b64(Buffer.from('x'))}`, {
      method: 'POST',
      headers: { 'Content-Length': String(CHUNK_SERVER_MAX + 1) },
      body: Buffer.alloc(0),
      stopAfter: 0
    })
    assert.equal(big.status, 413)
    assert.equal(big.json().error, 'chunk_too_large')
    assert.equal(big.headers['access-control-allow-origin'], '*')

    const json = await request(e.port, `${base}/up`, { method: 'POST', body: JSON.stringify({ v: 1, name: 'x'.repeat(5000), size: 1 }) })
    assert.equal(json.status, 413)
    assert.equal(json.json().error, 'too_large')

    // Angekündigte Größe über der Dateigrenze des Briefkastens.
    const box = await e.store.createInbox({ title: 'klein', limits: { maxTotalBytes: 2 * 1024 ** 3, maxFileBytes: 1024 ** 3 } })
    const tooLarge = await open(e, `/b/${box.id}`, 'a.bin', 1024 ** 3 + 1)
    assert.equal(tooLarge.status, 413)
    assert.equal(tooLarge.json().error, 'too_large')
    // Ein Teil über die angekündigte Größe der Datei hinaus.
    const over = await sendChunk(e, base, u, 0, Buffer.alloc(2000, 1))
    assert.equal(over.status, 413)
  })
})

test('Content-Length ist Pflicht: Körper ohne (chunked) -> 411', async () => {
  await withEnv(async (e) => {
    const base = `/${e.T}`
    const o = await request(e.port, `${base}/up`, { method: 'POST', body: JSON.stringify({ v: 1, name: 'a', size: 1 }), chunked: true })
    assert.equal(o.status, 411)
    assert.equal(o.json().error, 'length_required')
    const { u } = (await open(e, base, 'a.bin', 100)).json() as { u: string }
    const data = Buffer.alloc(100, 7)
    const c = await request(e.port, `${base}/up/${u}/0/${b64(data)}`, { method: 'POST', body: data, chunked: true })
    assert.equal(c.status, 411)
    assert.equal((await request(e.port, `${base}/up/${u}`)).json().offset, 0)
    const d = await request(e.port, `${base}/up/${u}/done`, { method: 'POST', body: '{}', chunked: true })
    assert.equal(d.status, 411)
  })
})

test('Stillstand im Körper: nach der Frist 408, nichts Ungeprüftes bleibt', async () => {
  await withEnv(
    async (e) => {
      const base = `/${e.T}`
      const data = Buffer.alloc(1000, 3)
      const { u } = (await open(e, base, 'a.bin', data.length)).json() as { u: string }
      const r = await new Promise<Reply>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: e.port,
            path: `${base}/up/${u}/0/${b64(data)}`,
            method: 'POST',
            headers: { 'Content-Length': String(data.length) },
            agent: false
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () => {
              const buf = Buffer.concat(chunks)
              resolve({ status: res.statusCode ?? 0, headers: res.headers, body: buf, text: buf.toString(), json: () => JSON.parse(buf.toString()) })
            })
          }
        )
        req.on('error', reject)
        req.write(data.subarray(0, 100)) // der Rest kommt nie
      })
      assert.equal(r.status, 408)
      assert.equal(r.json().error, 'stalled')
      assert.equal(r.headers['access-control-allow-origin'], '*')
      assert.equal((await request(e.port, `${base}/up/${u}`)).json().offset, 0)
      // Danach lässt sich sauber weitermachen.
      assert.equal((await sendChunk(e, base, u, 0, data)).status, 200)
    },
    { bodyStallMs: 150 }
  )
})

test('Abgebrochener Körper: Teil gilt als nicht angekommen', async () => {
  await withEnv(async (e) => {
    const base = `/${e.T}`
    const data = Buffer.alloc(5000, 9)
    const { u } = (await open(e, base, 'a.bin', data.length)).json() as { u: string }
    await request(e.port, `${base}/up/${u}/0/${b64(data)}`, {
      method: 'POST',
      headers: { 'Content-Length': String(data.length) },
      body: data,
      stopAfter: 1000,
      abort: true
    })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal((await request(e.port, `${base}/up/${u}`)).json().offset, 0)
  })
})

test('Verwerfen per cancel; danach ist der Schlüssel unbekannt', async () => {
  await withEnv(async (e) => {
    const base = `/b/${e.B}`
    const { u } = (await open(e, base, 'a.bin', 100)).json() as { u: string }
    const c = await request(e.port, `${base}/up/${u}/cancel`, { method: 'POST' })
    assert.equal(c.status, 200)
    assert.equal((await request(e.port, `${base}/up/${u}`)).status, 404)
    assert.equal(e.store.listEntries(e.inboxId).length, 0)
  })
})

test('Kaputte Eröffnung: kein JSON, falsche Version, falsche Typen -> 400', async () => {
  await withEnv(async (e) => {
    const base = `/${e.T}`
    for (const body of ['{kaputt', '[]', '"x"', JSON.stringify({ v: 2, name: 'a', size: 1 }), JSON.stringify({ v: 1, name: 5, size: 1 }), JSON.stringify({ v: 1, name: 'a', size: '1' }), JSON.stringify({ v: 1, name: 'a', size: -1 })]) {
      const r = await request(e.port, `${base}/up`, { method: 'POST', body })
      assert.equal(r.status, 400, body)
      assert.equal(r.json().error, 'bad_request')
    }
  })
})

test('Viren: der Absender sieht bei Fund und bei sauber dasselbe („done“)', async () => {
  const outcomes: ScanOutcome[] = ['clean', 'infected']
  for (const outcome of outcomes) {
    await withEnv(
      async (e) => {
        const base = `/${e.T}`
        const data = randomBytes(400)
        const { u } = (await open(e, base, 'a.bin', data.length)).json() as { u: string }
        assert.equal((await sendChunk(e, base, u, 0, data)).status, 200)
        const d = await done(e, base, u, data)
        // „checking“ oder „done“ je nach Takt; nach der Prüfung immer „done“, nie „infected“.
        assert.ok(d.status === 200 || d.status === 202)
        assert.ok(!/infect|virus|scan/i.test(d.text), d.text)
        await e.store.idle()
        const st = await request(e.port, `${base}/up/${u}`)
        assert.deepEqual(st.json(), { offset: data.length, state: 'done' })
        assert.ok(!/infect|virus|scan|clean/i.test(st.text))
      },
      { scan: async () => outcome }
    )
  }
})

// --- Zustände -----------------------------------------------------------------------------------

test('Geschlossener Briefkasten: kein neues up (403 closed), Auskunft sagt es, Seite ist ruhig', async () => {
  await withEnv(async (e) => {
    await e.store.closeInbox(e.inboxId)
    const o = await open(e, `/${e.T}`, 'a.bin', 1)
    assert.equal(o.status, 403)
    assert.equal(o.json().error, 'closed')
    const info = (await request(e.port, `/${e.T}/e`)).json()
    assert.equal(info.open, false)
    assert.equal(info.reason, 'closed')
    const page = await request(e.port, `/${e.T}`)
    assert.equal(page.status, 404)
    assert.doesNotMatch(page.text, /<iframe/)
    assert.doesNotMatch(page.text, /Urlaubsfotos/)
  })
})

test('Gesperrtes Gerät (Relay-Zustand blocked): up und Teile -> 403, Auskunft zeigt „blocked“', async () => {
  await withEnv(async (e) => {
    const base = `/${e.T}`
    const data = randomBytes(100)
    const { u } = (await open(e, base, 'a.bin', data.length)).json() as { u: string }
    e.blocked.value = true
    const o = await open(e, base, 'b.bin', 1)
    assert.equal(o.status, 403)
    assert.equal(o.json().error, 'blocked')
    const c = await sendChunk(e, base, u, 0, data)
    assert.equal(c.status, 403)
    assert.equal(c.json().error, 'blocked')
    assert.equal((await done(e, base, u, data)).status, 403)
    const info = (await request(e.port, `${base}/e`)).json()
    assert.equal(info.open, false)
    assert.equal(info.reason, 'blocked')
    assert.equal((await request(e.port, base)).status, 404)
    e.blocked.value = false
    assert.equal((await sendChunk(e, base, u, 0, data)).status, 200)
  })
})

test('Ratenbegrenzung: mehr als 30 up je Minute und Briefkasten -> 429 mit Retry-After', async () => {
  let t = 1_800_000_000_000
  const limiter = new RateLimiter(() => t)
  await withEnv(
    async (e) => {
      const base = `/${e.T}`
      let last: Reply | null = null
      for (let i = 0; i < 31; i++) {
        last = await open(e, base, `f${i}.bin`, 1)
        if (last.status === 429) break
        // Gleichzeitig laufende Uploads sind begrenzt; fertig machen, damit nur die Rate zählt.
        const { u } = last.json() as { u: string }
        await request(e.port, `${base}/up/${u}/cancel`, { method: 'POST' })
      }
      assert.ok(last)
      assert.equal(last.status, 429)
      assert.equal(last.json().error, 'rate_limited')
      assert.ok(Number(last.headers['retry-after']) >= 1)
      t += 61_000
      assert.equal((await open(e, base, 'neu.bin', 1)).status, 201)
    },
    { limiter }
  )
})

test('Bremse: über 120 ungültige Anfragen in der Minute -> 60 s lang 429, auch für gültige', async () => {
  let t = 1_800_000_000_000
  const limiter = new RateLimiter(() => t)
  await withEnv(
    async (e) => {
      const bad = `/${e.T}/up/${'x'.repeat(22)}`
      for (let i = 0; i < 121; i++) assert.equal((await request(e.port, bad)).status, 404)
      const locked = await open(e, `/${e.T}`, 'a.bin', 1)
      assert.equal(locked.status, 429)
      assert.equal(locked.json().error, 'rate_limited')
      t += 61_000
      assert.equal((await open(e, `/${e.T}`, 'a.bin', 1)).status, 201)
    },
    { limiter }
  )
})

// --- Methoden, CORS, 404 ---------------------------------------------------------------------------

test('Methoden-Schranke: bestehende Routen nehmen nur GET und HEAD an (405)', async () => {
  await withEnv(async (e) => {
    const paths = ['/', '/api/health', `/s/${e.B}`, `/f/${e.B}`, `/${e.T}`, `/${e.T}/d`, `/${e.T}/abc123`, `/${e.T}/abc123/d`, `/${e.T}/_font/Geist-Variable.woff2`, '/_font/Geist-Variable.woff2', '/_/3d/view.html', '/_/einwurf/einwurf.html', '/nirgends', `/b/${e.B}`]
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      for (const p of paths) {
        const r = await request(e.port, p, { method, body: method === 'POST' || method === 'PUT' ? 'x' : undefined })
        assert.equal(r.status, 405, `${method} ${p}`)
        assert.equal(r.headers.allow, 'GET, HEAD')
      }
    }
    // GET und HEAD gehen weiter.
    assert.equal((await request(e.port, '/')).status, 200)
    assert.equal((await request(e.port, '/', { method: 'HEAD' })).status, 200)
    assert.equal((await request(e.port, '/api/health')).status, 200)
  })
})

test('Auskunft /e nimmt nur GET und HEAD; OPTIONS ist nur auf /up… erlaubt', async () => {
  await withEnv(async (e) => {
    for (const base of [`/${e.T}`, `/b/${e.B}`]) {
      for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
        const r = await request(e.port, `${base}/e`, { method, body: method === 'POST' ? '{}' : undefined })
        assert.equal(r.status, 405, `${method} ${base}/e`)
        assert.equal(r.headers['access-control-allow-origin'], '*')
      }
      const head = await request(e.port, `${base}/e`, { method: 'HEAD' })
      assert.equal(head.status, 200)
      assert.equal(head.body.length, 0)
    }
  })
})

test('OPTIONS auf /up…: 204 mit CORS, für alle Formen, auch unbekannte IDs', async () => {
  await withEnv(async (e) => {
    const u = 'a'.repeat(22)
    const h = 'A'.repeat(43)
    for (const base of [`/${e.T}`, `/b/${e.B}`, `/${DEVICE}Qqqqqqqqqq`]) {
      for (const sub of ['/up', `/up/${u}`, `/up/${u}/0/${h}`, `/up/${u}/done`, `/up/${u}/cancel`]) {
        const r = await request(e.port, base + sub, {
          method: 'OPTIONS',
          headers: { Origin: 'null', 'Access-Control-Request-Method': 'POST' }
        })
        assert.equal(r.status, 204, base + sub)
        assert.equal(r.headers['access-control-allow-origin'], '*')
        assert.match(String(r.headers['access-control-allow-methods']), /POST/)
        assert.equal(r.body.length, 0)
      }
    }
  })
})

test('Alle Briefkasten-Antworten tragen CORS, no-store und nosniff – Erfolg wie Fehler', async () => {
  await withEnv(async (e) => {
    const base = `/${e.T}`
    const data = randomBytes(300)
    const replies: Reply[] = []
    const o = await open(e, base, 'a.bin', data.length)
    replies.push(o)
    const { u } = o.json() as { u: string }
    replies.push(await request(e.port, `${base}/e`))
    replies.push(await request(e.port, `${base}/up/${u}`))
    replies.push(await sendChunk(e, base, u, 0, data))
    replies.push(await sendChunk(e, base, u, 5, data))
    replies.push(await sendChunk(e, base, u, 0, data, b64(Buffer.from('x'))))
    replies.push(await done(e, base, u, data))
    replies.push(await request(e.port, `${base}/up/${'z'.repeat(22)}`))
    replies.push(await request(e.port, `${base}/up/kaputt`))
    replies.push(await request(e.port, `${base}/up`, { method: 'PUT' }))
    replies.push(await request(e.port, `${base}/up`, { method: 'POST', body: '{' }))
    replies.push(await request(e.port, `/b/${e.B}/up/${u}`))
    for (const r of replies) {
      assert.equal(r.headers['access-control-allow-origin'], '*', r.text)
      assert.equal(r.headers['cache-control'], 'no-store')
      assert.equal(r.headers['x-content-type-options'], 'nosniff')
      assert.match(String(r.headers['content-type']), /^application\/json/)
    }
    // Fehlercodes passen zu ihrem Status.
    for (const r of replies) {
      const j = r.json()
      if (typeof j.error === 'string') assert.equal(r.status, (INBOX_ERROR_STATUS as Record<string, number>)[j.error], r.text)
    }
  })
})

test('Ohne Hook: alle Briefkasten-Pfade sind 404 (Briefkasten abgeschaltet), bestehende Routen unverändert', async () => {
  await withEnv(
    async (e) => {
      const u = 'a'.repeat(22)
      const h = 'A'.repeat(43)
      for (const base of [`/${e.T}`, `/b/${e.B}`]) {
        for (const sub of ['/e', '/up', `/up/${u}`, `/up/${u}/done`, `/up/${u}/cancel`, `/up/${u}/0/${h}`]) {
          for (const method of ['GET', 'POST', 'OPTIONS']) {
            const r = await request(e.port, base + sub, { method, body: method === 'POST' ? '{}' : undefined })
            assert.equal(r.status, 404, `${method} ${base}${sub}`)
          }
        }
      }
      for (const f of ['einwurf.html', 'einwurf.js', 'einwurf.css']) {
        assert.equal((await request(e.port, `/_/einwurf/${f}`)).status, 404, f)
      }
      // Die Seite unter der Briefkasten-ID ist ohne Hook nur eine unbekannte Freigabe.
      const page = await request(e.port, `/${e.T}`)
      assert.equal(page.status, 404)
      assert.doesNotMatch(page.text, /Urlaubsfotos|<iframe/)
      assert.equal((await request(e.port, `/b/${e.B}`)).status, 404)
      assert.equal((await request(e.port, '/')).status, 200)
      assert.equal((await request(e.port, '/api/health')).status, 200)
    },
    { noHook: true }
  )
})

test('Fremde Geräte-ID: 404 für Seite, Auskunft und alle up-Pfade, in jeder Methode', async () => {
  await withEnv(async (e) => {
    const fremd = `Fremd123${e.B}`
    const u = 'a'.repeat(22)
    const h = 'A'.repeat(43)
    for (const sub of ['', '/e', '/up', `/up/${u}`, `/up/${u}/done`, `/up/${u}/0/${h}`]) {
      for (const method of ['GET', 'POST', 'OPTIONS']) {
        const r = await request(e.port, `/${fremd}${sub}`, { method, body: method === 'POST' ? '{}' : undefined })
        assert.equal(r.status, 404, `${method} ${sub}`)
        assert.doesNotMatch(r.text, /Urlaubsfotos|offset|"open"/)
      }
    }
    assert.equal((await request(e.port, `/${fremd}/e`)).status, 404)
    assert.equal((await request(e.port, `/${fremd}/up/${u}`)).status, 404)
    assert.equal((await request(e.port, `/${fremd}`)).status, 404)
  })
})

test('Kaputte JSON-Körper zählen je Anfrage einmal für die Bremse (Sperre erst nach über 120)', async () => {
  const limiter = new RateLimiter(() => 1_800_000_000_000)
  await withEnv(
    async (e) => {
      const base = `/${e.T}`
      const { u } = (await open(e, base, 'a.bin', 10)).json() as { u: string }
      // 70 kaputte Körper: doppelt gezählt wären es 140 und die Sperre griffe schon.
      for (let i = 0; i < 70; i++) {
        const r = await request(e.port, `${base}/up/${u}/done`, { method: 'POST', body: '{' })
        assert.equal(r.status, 400, `Anfrage ${i}`)
      }
      assert.equal(limiter.lockedFor(), 0)
      assert.equal((await request(e.port, `${base}/up/${u}`)).status, 200)
    },
    { limiter }
  )
})

test('Unbekannter Briefkasten: einheitliches 404 als JSON mit CORS', async () => {
  await withEnv(async (e) => {
    const r = await request(e.port, `/${DEVICE}Qqqqqqqqqq/e`)
    assert.equal(r.status, 404)
    assert.equal(r.json().error, 'not_found')
    assert.equal(r.headers['access-control-allow-origin'], '*')
    const r2 = await open(e, `/b/Qqqqqqqqqq`, 'a', 1)
    assert.equal(r2.status, 404)
    const page = await request(e.port, `/b/Qqqqqqqqqq`)
    assert.equal(page.status, 404)
  })
})

// --- Seiten und feste Dateien ---------------------------------------------------------------------------

for (const fam of FAMILIES) {
  test(`${fam.name}: Seite ohne Skript, escaped, mit Sandbox-iframe in derselben Familie`, async () => {
    await withEnv(async (e) => {
      const box = await e.store.createInbox({ title: '<img src=x onerror=1> & "Titel"', note: 'Zeile 1\n<a href="https://böse.example">Link</a>' })
      const base = fam.name.startsWith('Relay') ? `/${DEVICE}${box.id}` : `/b/${box.id}`
      const page = await request(e.port, base)
      assert.equal(page.status, 200)
      assert.match(String(page.headers['content-security-policy']), /script-src 'none'/)
      assert.doesNotMatch(page.text.toLowerCase(), /<script/)
      assert.doesNotMatch(page.text, /<img src=x/)
      assert.doesNotMatch(page.text, /<a href="https:\/\/böse/)
      assert.match(page.text, /&lt;img src=x onerror=1&gt;/)
      const t = fam.name.startsWith('Relay') ? `${DEVICE}${box.id}` : `${box.id}&amp;f=b`
      assert.match(page.text, new RegExp(`<iframe class="einwurf__frame" src="/_/einwurf/einwurf\\.html#v=1&amp;t=${t}" sandbox="allow-scripts"`))
      if (fam.name.startsWith('Relay')) {
        assert.match(page.text, /href="\/_\/melden\?l=/)
        assert.match(page.text, /foldwing\.online bekommt und speichert sie nicht/)
      } else {
        assert.doesNotMatch(page.text, /href="\/_\/melden/)
        assert.doesNotMatch(page.text, /foldwing\.online/)
      }
    })
  })
}

test('Feste Einwurf-Dateien: HTML mit EINWURF_CSP, Skript und Stil mit CORS, Fehlendes 404', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'foldwing-einwurf-files-'))
  writeFileSync(join(dir, 'einwurf.html'), '<!doctype html><title>Einwurf</title>')
  writeFileSync(join(dir, 'einwurf.js'), 'export {}')
  writeFileSync(join(dir, 'geheim.html'), 'nein')
  try {
    await withEnv(
      async (e) => {
        const page = await request(e.port, '/_/einwurf/einwurf.html')
        assert.equal(page.status, 200)
        assert.equal(page.headers['content-security-policy'], EINWURF_CSP)
        assert.equal(page.headers['access-control-allow-origin'], '*')
        assert.equal(page.headers['x-content-type-options'], 'nosniff')
        assert.match(String(page.headers['content-type']), /^text\/html/)
        const js = await request(e.port, '/_/einwurf/einwurf.js')
        assert.equal(js.status, 200)
        assert.match(String(js.headers['content-type']), /^text\/javascript/)
        assert.equal(js.headers['content-security-policy'], undefined)
        assert.equal(js.headers['access-control-allow-origin'], '*')
        assert.equal((await request(e.port, '/_/einwurf/einwurf.css')).status, 404, 'Datei fehlt')
        assert.equal((await request(e.port, '/_/einwurf/geheim.html')).status, 404)
        assert.equal((await request(e.port, '/_/einwurf/..%2Feinwurf.html')).status, 404)
        const head = await request(e.port, '/_/einwurf/einwurf.js', { method: 'HEAD' })
        assert.equal(head.status, 200)
        assert.equal(head.body.length, 0)
      },
      { einwurfDir: dir }
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- Kein GET liefert je Datei-Inhalt eines Eingangs -----------------------------------------------------

test('Kein GET liefert je den Inhalt eines Eingangs – alle Routen mit echten IDs, beide Familien', async () => {
  await withEnv(async (e) => {
    const marker = `GEHEIM-${randomBytes(24).toString('hex')}`
    const data = Buffer.from(`${marker}\n${marker}`)
    const nameMarker = `name-${randomBytes(6).toString('hex')}.txt`
    const fixedDone = await (async () => {
      const base = `/${e.T}`
      const { u } = (await open(e, base, nameMarker, data.length)).json() as { u: string }
      assert.equal((await sendChunk(e, base, u, 0, data)).status, 200)
      assert.equal((await done(e, base, u, data)).status, 200)
      return u
    })()
    // Ein zweiter, noch laufender Upload (Bytes liegen als .part vor).
    const half = Buffer.from(`${marker}-halb`)
    const run = (await open(e, `/b/${e.B}`, 'laeuft.txt', half.length + 10)).json() as { u: string }
    assert.equal((await sendChunk(e, `/b/${e.B}`, run.u, 0, half)).status, 200)

    const entries = e.store.listEntries(e.inboxId)
    assert.equal(entries.length, 2)
    const ids = [e.B, ...entries.map((x) => x.id)]
    const U = [fixedDone, run.u]
    const h = b64(data)
    const paths: string[] = []
    for (const id of ids) {
      paths.push(`/s/${id}`, `/s/${id}/${ids[1]}`, `/f/${id}`, `/f/${id}/${ids[1]}`, `/b/${id}`, `/b/${id}/e`, `/b/${id}/up`)
      paths.push(`/${DEVICE}${id}`, `/${DEVICE}${id}/e`, `/${DEVICE}${id}/up`, `/${DEVICE}${id}/d`, `/${DEVICE}${id}/_font/Geist-Variable.woff2`)
      for (const eid of ids.slice(1)) paths.push(`/${DEVICE}${id}/${eid.slice(0, 6)}`, `/${DEVICE}${id}/${eid.slice(0, 6)}/d`)
      for (const u of U) {
        for (const base of [`/${DEVICE}${id}`, `/b/${id}`]) {
          paths.push(`${base}/up/${u}`, `${base}/up/${u}/done`, `${base}/up/${u}/cancel`, `${base}/up/${u}/0/${h}`, `${base}/up/${u}/1/${h}`)
        }
      }
    }
    let ok = 0
    for (const p of paths) {
      for (const method of ['GET', 'HEAD']) {
        const r = await request(e.port, p, { method })
        assert.ok(!r.text.includes(marker), `${method} ${p} lieferte Inhalt`)
        assert.ok(!r.text.includes(nameMarker), p)
        assert.doesNotMatch(String(r.headers['content-disposition'] ?? ''), /attachment/, p)
        ok++
      }
    }
    assert.ok(ok > 100, `nur ${ok} Anfragen`)
    // Und die Dateien selbst liegen wirklich nur im Zielordner, nicht unter einem ausgelieferten Pfad.
    assert.ok(listFiles(e.target).some((f) => readFileSync(f).includes(marker)))
  })
})

test('Eingänge tauchen nie in den Antworten an Absender auf: Auskunft und Stand ohne Dateinamen', async () => {
  await withEnv(async (e) => {
    const base = `/${e.T}`
    const data = randomBytes(100)
    const name = `privat-${randomBytes(5).toString('hex')}.pdf`
    const { u } = (await open(e, base, name, data.length)).json() as { u: string }
    await sendChunk(e, base, u, 0, data)
    await done(e, base, u, data)
    for (const p of [base, `${base}/e`, `${base}/up/${u}`, `/b/${e.B}`, `/b/${e.B}/e`]) {
      const r = await request(e.port, p)
      assert.ok(!r.text.includes(name), p)
    }
  })
})
