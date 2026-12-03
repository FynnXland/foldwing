// Upload-Ablauf des Einwurfs (src/einwurf/upload.ts) gegen den echten Server und einen
// echten InboxStore auf 127.0.0.1, dazu ein Skript-Fetch für Randfälle (Zustand `checking`).
// Dieselbe Logik läuft im Browser; hier fehlt nur das DOM (das prüft der Durchlauf in Electron).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes, webcrypto } from 'node:crypto'
import { ShareStore } from '../src/main/store'
import { startServer, type ServerHandle } from '../src/main/server'
import { InboxStore } from '../src/main/inbox-store'
import { InboxHttp } from '../src/main/inbox-http'
import { einwurfPaths } from '../src/einwurf/logic'
import { FileJob, Session, type JobHooks, type Outcome, type UploadEnv } from '../src/einwurf/upload'

const DEVICE = 'TestDev1'
const MiB = 1024 * 1024
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')

type Fetch = UploadEnv['fetch']

interface Env {
  port: number
  store: InboxStore
  inboxId: string
  blocked: { value: boolean }
  /** `t` des Skripts: Relay-Token oder Briefkasten-ID. */
  session(family: 'relay' | 'direct', over?: Partial<UploadEnv>): Session
}

async function withEnv(fn: (e: Env) => Promise<void>, limits: { maxFileBytes?: number } = {}): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'foldwing-einwurf-upload-'))
  const shares = new ShareStore(join(root, 'shares'))
  await shares.init()
  const store = new InboxStore({
    dataDir: join(root, 'userData'),
    targetDir: join(root, 'Downloads'),
    freeSpace: async () => 10 ** 15,
    platform: 'linux'
  })
  await store.init()
  const box = await store.createInbox({ title: 'Test', limits })
  const blocked = { value: false }
  const handle: ServerHandle = await startServer(shares, 0, {
    deviceId: () => DEVICE,
    inbox: new InboxHttp({ store, isBlocked: () => blocked.value })
  })
  const doc = (family: 'relay' | 'direct'): string =>
    `http://127.0.0.1:${handle.port}/_/einwurf/einwurf.html#v=1&t=${family === 'relay' ? DEVICE + box.id : box.id + '&f=b'}`
  try {
    await fn({
      port: handle.port,
      store,
      inboxId: box.id,
      blocked,
      session: (family, over = {}) =>
        new Session({
          fetch: (url, init) => fetch(url, init),
          documentUrl: doc(family),
          paths: einwurfPaths(family === 'relay' ? { family, token: DEVICE + box.id } : { family, token: box.id }),
          sleep: async () => undefined,
          now: () => Date.now(),
          subtle: webcrypto.subtle,
          ...over
        })
    })
  } finally {
    await handle.close()
    await store.idle()
    rmSync(root, { recursive: true, force: true })
  }
}

function entryBytes(e: Env): Buffer[] {
  return e.store
    .listEntries(e.inboxId)
    .map((en) => readFileSync(e.store.entryPath(e.inboxId, en.id)!))
}

function job(s: Session, data: Uint8Array, name = 'a.bin', hooks: JobHooks = {}): FileJob {
  return new FileJob(s, new Blob([data]), name, undefined, hooks)
}

for (const family of ['direct', 'relay'] as const) {
  test(`Upload in mehreren, wachsenden Teilen ist bit-identisch (${family})`, async () => {
    await withEnv(async (e) => {
      const s = e.session(family)
      assert.equal((await s.refresh()).kind, 'ok')
      const data = randomBytes(7 * MiB + 123)
      const sizes: number[] = []
      const out = await job(s, data, 'urlaub.bin', {
        progress: (sent) => sizes.push(sent)
      }).run()
      assert.deepEqual(out, { status: 'done' })
      assert.ok(sizes.length >= 3, `zu wenige Teile: ${sizes.length}`)
      assert.equal(sizes.at(-1), data.length)
      const files = entryBytes(e)
      assert.equal(files.length, 1)
      assert.equal(sha(files[0]), sha(data))
    })
  })
}

test('ohne crypto.subtle rechnet das eigene SHA-256, Ergebnis gleich', async () => {
  await withEnv(async (e) => {
    const s = e.session('direct', { subtle: undefined })
    const data = randomBytes(2 * MiB + 5)
    assert.deepEqual(await job(s, data).run(), { status: 'done' })
    assert.equal(sha(entryBytes(e)[0]), sha(data))
  })
})

test('Antwort geht verloren: das Skript fragt den Stand ab und macht dort weiter', async () => {
  await withEnv(async (e) => {
    let posts = 0
    let waits = 0
    const flaky: Fetch = async (url, init) => {
      const res = await fetch(url, init)
      if (init?.method === 'POST' && /\/up\/[A-Za-z0-9]{22}\/\d+\//.test(url) && ++posts === 2) {
        await res.arrayBuffer()
        throw new TypeError('Verbindung weg')
      }
      return res
    }
    const s = e.session('direct', { fetch: flaky })
    const data = randomBytes(5 * MiB)
    const out = await job(s, data, 'a.bin', { wait: () => waits++ }).run()
    assert.deepEqual(out, { status: 'done' })
    assert.equal(waits, 1)
    assert.equal(sha(entryBytes(e)[0]), sha(data))
  })
})

test('beschädigter Teil (422): wird noch einmal gesendet', async () => {
  await withEnv(async (e) => {
    let first = true
    const bad: Fetch = async (url, init) => {
      if (first && init?.method === 'POST' && init.body instanceof ArrayBuffer) {
        first = false
        const copy = new Uint8Array(init.body.slice(0))
        copy[0] ^= 0xff
        return fetch(url, { ...init, body: copy.buffer })
      }
      return fetch(url, init)
    }
    const s = e.session('direct', { fetch: bad })
    const data = randomBytes(3 * MiB)
    assert.deepEqual(await job(s, data).run(), { status: 'done' })
    assert.equal(sha(entryBytes(e)[0]), sha(data))
  })
})

test('Server kennt den Upload nicht mehr (404): Datei beginnt von vorn', async () => {
  await withEnv(async (e) => {
    let posts = 0
    const dropper: Fetch = async (url, init) => {
      const m = /\/up\/([A-Za-z0-9]{22})\/\d+\//.exec(url)
      if (m && init?.method === 'POST' && ++posts === 2) {
        const base = url.slice(0, url.indexOf('/up/'))
        await fetch(`${base}/up/${m[1]}/cancel`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'text/plain' } })
      }
      return fetch(url, init)
    }
    const s = e.session('direct', { fetch: dropper })
    const data = randomBytes(4 * MiB)
    assert.deepEqual(await job(s, data).run(), { status: 'done' })
    const files = entryBytes(e)
    assert.equal(files.length, 1)
    assert.equal(sha(files[0]), sha(data))
  })
})

test('zu große Datei: abgelehnt mit too_large, nichts im Ordner', async () => {
  await withEnv(
    async (e) => {
      const s = e.session('direct')
      const out = await job(s, randomBytes(5000)).run()
      assert.deepEqual(out, { status: 'rejected', code: 'too_large' })
      assert.equal(entryBytes(e).length, 0)
    },
    { maxFileBytes: 1000 }
  )
})

test('leere Datei wird nicht gesendet', async () => {
  await withEnv(async (e) => {
    assert.deepEqual(await job(e.session('direct'), new Uint8Array(0)).run(), { status: 'rejected', code: 'empty' })
  })
})

test('abbrechen: Server verwirft den halben Upload', async () => {
  await withEnv(async (e) => {
    const s = e.session('direct')
    const data = randomBytes(6 * MiB)
    let j: FileJob
    // eslint-disable-next-line prefer-const
    j = job(s, data, 'a.bin', { progress: () => j.cancel() })
    assert.deepEqual(await j.run(), { status: 'cancelled' })
    assert.equal(entryBytes(e).length, 0)
    assert.equal(e.store.listEntries(e.inboxId).length, 0)
  })
})

test('gesperrtes Gerät: die Auskunft meldet „zu“ mit Grund', async () => {
  await withEnv(async (e) => {
    e.blocked.value = true
    const r = await e.session('direct').refresh()
    assert.equal(r.kind, 'closed')
    assert.equal(r.kind === 'closed' ? r.info.reason : '', 'blocked')
  })
})

test('unbekannter Briefkasten: gone', async () => {
  await withEnv(async (e) => {
    const s = e.session('direct')
    const other = new Session({ ...s.env, paths: einwurfPaths({ family: 'direct', token: 'AAAAAAAAAA' }) })
    assert.deepEqual(await other.refresh(), { kind: 'gone', code: 'not_found' })
  })
})

test('fremde Herkunft nach der Weiterleitung wird nicht beliefert', async () => {
  await withEnv(async (e) => {
    const evil: Fetch = async (url, init) => {
      const res = await fetch(url, init)
      Object.defineProperty(res, 'url', { value: 'https://evil.example.com/' + DEVICE })
      return res
    }
    const s = e.session('direct', { fetch: evil })
    assert.deepEqual(await s.refresh(), { kind: 'net' })
    assert.equal(s.origin, null)
    // Quick Tunnel dagegen ist erlaubt.
    const tunnel: Fetch = async (url, init) => {
      const res = await fetch(url, init)
      Object.defineProperty(res, 'url', { value: 'https://abc-def.trycloudflare.com/x' })
      return res
    }
    const t = e.session('direct', { fetch: tunnel })
    assert.equal((await t.refresh()).kind, 'ok')
    assert.equal(t.origin, 'https://abc-def.trycloudflare.com')
  })
})

test('Dauerstörung: nach zwei Stunden gibt das Skript auf, mit Wartezeiten nach Plan', async () => {
  await withEnv(async (e) => {
    let clock = 1_000_000
    const delays: number[] = []
    const dead: Fetch = async () => {
      throw new TypeError('offline')
    }
    const s = e.session('direct', {
      fetch: dead,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      }
    })
    const out = await job(s, randomBytes(1000), 'a.bin', { wait: (d) => delays.push(d) }).run()
    assert.deepEqual(out, { status: 'stopped' })
    assert.deepEqual(delays.slice(0, 7), [2000, 4000, 8000, 16000, 32000, 60000, 60000])
    assert.ok(delays.includes(300_000))
    assert.ok(clock - 1_000_000 >= 2 * 60 * 60_000)
  })
})

// --- Skript-Fetch: Zustand `checking` -------------------------------------------------------

function reply(status: number, body: unknown, url?: string): Response {
  const r = new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  if (url) Object.defineProperty(r, 'url', { value: url })
  return r
}

test('202 checking: das Skript fragt den Stand ab, bis „done“; Abschluss trägt Größe und SHA-256', async () => {
  const data = randomBytes(10_000)
  const log: string[] = []
  let doneBody: Record<string, unknown> = {}
  let polls = 0
  const stub: Fetch = async (url, init) => {
    const path = new URL(url).pathname
    log.push(`${init?.method ?? 'GET'} ${path}`)
    if (path === '/b/AAAAAAAAAA/e') {
      return reply(
        200,
        { v: 1, app: 'Foldwing', kind: 'inbox', open: true, title: 'T', maxFileBytes: 10 ** 9, freeBytes: 10 ** 9, filesLeft: 5, chunkMax: 33554432 },
        url
      )
    }
    if (path === '/b/AAAAAAAAAA/up') return reply(201, { u: 'u'.repeat(22), offset: 0 })
    if (/\/up\/u{22}\/0\//.test(path)) return reply(200, { offset: data.length })
    if (path.endsWith('/done')) {
      doneBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return reply(202, { state: 'checking' })
    }
    polls++
    return reply(200, { offset: data.length, state: polls < 3 ? 'checking' : 'done' })
  }
  const s = new Session({
    fetch: stub,
    documentUrl: 'http://127.0.0.1:1/_/einwurf/einwurf.html#v=1&t=AAAAAAAAAA&f=b',
    paths: einwurfPaths({ family: 'direct', token: 'AAAAAAAAAA' }),
    sleep: async () => undefined,
    now: () => Date.now(),
    subtle: webcrypto.subtle
  })
  let checking = 0
  const out: Outcome = await job(s, data, 'a.bin', { checking: () => checking++ }).run()
  assert.deepEqual(out, { status: 'done' })
  assert.equal(checking, 1)
  assert.equal(polls, 3)
  assert.deepEqual(doneBody, { size: data.length, sha256: sha(data) })
})
