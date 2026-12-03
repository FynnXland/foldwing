import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  statSync,
  appendFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { InboxStore, InboxLimitError, type InboxStoreOptions, type ScanOutcome } from '../src/main/inbox-store'

// Erwartungen aus Bauplan P2, 2.5, 2.6, 3 und 4. Alles in Temp-Ordnern, die danach weg sind.

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const T0 = 1_800_000_000_000
const ch = (...codes: number[]): string => String.fromCharCode(...codes)

const b64 = (b: Uint8Array): string => createHash('sha256').update(b).digest('base64url')
const hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')

async function* bodyOf(buf: Uint8Array, piece = 7000): AsyncIterable<Uint8Array> {
  for (let i = 0; i < buf.length; i += piece) yield buf.subarray(i, i + piece)
}

/** Alle Dateien unter `dir` (relativ, mit `/`). */
function listFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string): void => {
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) walk(p)
      else out.push(relative(dir, p).split(sep).join('/'))
    }
  }
  if (existsSync(dir)) walk(dir)
  return out.sort()
}

interface Env {
  root: string
  data: string
  target: string
  clock: { t: number }
  disk: { free: number | null }
  make(extra?: Partial<InboxStoreOptions>): Promise<InboxStore>
  stores: InboxStore[]
}

async function withEnv(fn: (env: Env) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'foldwing-inbox-test-'))
  const env: Env = {
    root,
    data: join(root, 'userData'),
    target: join(root, 'Downloads', 'Foldwing'),
    clock: { t: T0 },
    disk: { free: 10 ** 15 },
    stores: [],
    async make(extra = {}) {
      const s = new InboxStore({
        dataDir: env.data,
        targetDir: env.target,
        now: () => env.clock.t,
        freeSpace: async () => env.disk.free,
        // Kein win32 außerhalb von Windows: dort würde „datei:Zone.Identifier“ eine echte Datei.
        platform: 'linux',
        ...extra
      })
      await s.init()
      env.stores.push(s)
      return s
    }
  }
  try {
    await fn(env)
  } finally {
    for (const s of env.stores) await s.idle()
    rmSync(root, { recursive: true, force: true })
  }
}

/** Upload eröffnen und in Teilen senden; gibt Schlüssel und Eintrags-ID zurück. */
async function upload(
  store: InboxStore,
  inboxId: string,
  name: string,
  data: Uint8Array,
  parts = 3
): Promise<{ u: string; entryId: string }> {
  const r = await store.openUpload(inboxId, { name, size: data.length })
  assert.ok(r.ok, `openUpload: ${JSON.stringify(r)}`)
  const step = Math.max(1, Math.ceil(data.length / parts))
  for (let off = 0; off < data.length; off += step) {
    const part = data.subarray(off, off + step)
    const c = await store.acceptChunk(inboxId, r.u, off, b64(part), part.length, bodyOf(part))
    assert.deepEqual(c, { ok: true, offset: off + part.length })
  }
  return { u: r.u, entryId: r.entryId }
}

async function finish(store: InboxStore, inboxId: string, u: string, data: Uint8Array) {
  const f = await store.finishUpload(inboxId, u, { size: data.length, sha256: hex(data) })
  if (f.ok) await f.settled
  return f
}

function partFile(env: Env, entryId: string): string {
  return join(env.target, '.unfertig', `${entryId}.part`)
}

// --- Grundablauf --------------------------------------------------------------------------------

test('Upload in drei Teilen: bit-identisch im Briefkasten-Ordner, .part weg, Stand „done“', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'Fotos' })
    assert.equal(box.expiresAt, T0 + 7 * DAY, 'Standard-Ablauf 7 Tage')
    const data = randomBytes(300_001)
    const { u, entryId } = await upload(store, box.id, 'urlaub.jpg', data)

    const st = await store.getUpload(box.id, u)
    assert.deepEqual(st, { ok: true, offset: data.length, state: 'receiving', size: data.length })

    const f = await finish(store, box.id, u, data)
    assert.equal(f.ok, true)
    if (f.ok) assert.equal(f.state, 'done')

    const file = join(env.target, box.dirName, 'urlaub.jpg')
    assert.deepEqual(readFileSync(file), data)
    assert.equal(store.entryPath(box.id, entryId), file)
    assert.equal(existsSync(partFile(env, entryId)), false)

    const e = store.getEntry(box.id, entryId)!
    assert.equal(e.state, 'ready')
    assert.equal(e.sha256, hex(data))
    assert.equal(e.size, data.length)
    assert.equal(e.upload, undefined, 'Upload-Daten nur während des Empfangs')
    assert.equal(e.receivedAt, T0)

    // Das Skript fragt nach „done“ weiter ab (Bauplan 2.5, Punkt 7): kein 404.
    const after = await store.getUpload(box.id, u)
    assert.equal(after.ok, true)
    if (after.ok) assert.equal(after.state, 'done')
    // Ein wiederholtes „done“ mit denselben Werten ist harmlos.
    const again = await store.finishUpload(box.id, u, { size: data.length, sha256: hex(data) })
    assert.equal(again.ok && again.state, 'done')
    // Weitere Teile auf einen fertigen Upload werden nicht angenommen.
    const late = await store.acceptChunk(box.id, u, data.length, b64(data.subarray(0, 1)), 1, bodyOf(data.subarray(0, 1)))
    assert.equal(late.ok, false)
  })
})

test('Der Upload-Schlüssel U steht nirgends auf der Platte, nur sein Hash', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const data = randomBytes(5000)
    const r = await store.openUpload(box.id, { name: 'a.bin', size: data.length })
    assert.ok(r.ok)
    await store.acceptChunk(box.id, r.u, 0, b64(data.subarray(0, 100)), 100, bodyOf(data.subarray(0, 100)))
    const all = [...listFiles(env.data).map((f) => join(env.data, f)), ...listFiles(env.target).map((f) => join(env.target, f))]
    assert.ok(all.length > 0)
    for (const f of all) {
      assert.ok(!f.includes(r.u), `Schlüssel im Pfad: ${f}`)
      assert.ok(!readFileSync(f).toString('latin1').includes(r.u), `Schlüssel in ${f}`)
    }
  })
})

test('Leere Datei: eröffnen und gleich abschließen', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'leer' })
    const r = await store.openUpload(box.id, { name: 'leer.txt', size: 0 })
    assert.ok(r.ok)
    const f = await finish(store, box.id, r.u, new Uint8Array(0))
    assert.equal(f.ok && f.state, 'done')
    assert.equal(readFileSync(join(env.target, box.dirName, 'leer.txt')).length, 0)
  })
})

// --- Teile: falscher Offset, falscher Hash, kaputte Körper ---------------------------------------------

test('Falscher Offset -> 409 mit dem Stand des Servers', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const data = randomBytes(30_000)
    const r = await store.openUpload(box.id, { name: 'a.bin', size: data.length })
    assert.ok(r.ok)
    const p1 = data.subarray(0, 10_000)
    assert.deepEqual(await store.acceptChunk(box.id, r.u, 0, b64(p1), p1.length, bodyOf(p1)), { ok: true, offset: 10_000 })
    // Noch einmal derselbe Teil (Antwort ging verloren): Server steht schon weiter.
    assert.deepEqual(await store.acceptChunk(box.id, r.u, 0, b64(p1), p1.length, bodyOf(p1)), {
      ok: false,
      code: 'offset',
      status: 409,
      offset: 10_000
    })
    // Ein Teil zu weit vorn.
    const p3 = data.subarray(20_000)
    const ahead = await store.acceptChunk(box.id, r.u, 20_000, b64(p3), p3.length, bodyOf(p3))
    assert.equal(ahead.ok, false)
    if (!ahead.ok) assert.deepEqual([ahead.status, ahead.offset], [409, 10_000])
    assert.equal(statSync(partFile(env, r.entryId)).size, 10_000)
  })
})

test('Falscher Hash -> 422, Datei auf den alten Stand zurückgeschnitten, erneutes Senden klappt, Gesamt-Hash stimmt', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const data = randomBytes(40_000)
    const r = await store.openUpload(box.id, { name: 'a.bin', size: data.length })
    assert.ok(r.ok)
    const p1 = data.subarray(0, 15_000)
    const p2 = data.subarray(15_000)
    await store.acceptChunk(box.id, r.u, 0, b64(p1), p1.length, bodyOf(p1))

    // Unterwegs verfälscht: gleiche Länge, ein Bit anders.
    const bad = Buffer.from(p2)
    bad[123] ^= 1
    const res = await store.acceptChunk(box.id, r.u, 15_000, b64(p2), bad.length, bodyOf(bad))
    assert.deepEqual(res, { ok: false, code: 'hash', status: 422, offset: 15_000 })
    assert.equal(statSync(partFile(env, r.entryId)).size, 15_000, 'nichts Ungeprüftes bleibt in der Datei')
    const st = await store.getUpload(box.id, r.u)
    assert.equal(st.ok && st.offset, 15_000)

    assert.deepEqual(await store.acceptChunk(box.id, r.u, 15_000, b64(p2), p2.length, bodyOf(p2)), { ok: true, offset: 40_000 })
    const f = await finish(store, box.id, r.u, data)
    assert.equal(f.ok && f.state, 'done', 'laufender Gesamt-Hash wurde vom verworfenen Teil nicht verfälscht')
    assert.deepEqual(readFileSync(join(env.target, box.dirName, 'a.bin')), data)
  })
})

test('Körper länger oder kürzer als angekündigt, abgebrochener Körper: abgelehnt und zurückgeschnitten', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const data = randomBytes(20_000)
    const r = await store.openUpload(box.id, { name: 'a.bin', size: data.length })
    assert.ok(r.ok)
    const p = data.subarray(0, 5000)
    const longer = await store.acceptChunk(box.id, r.u, 0, b64(p), 4000, bodyOf(p))
    assert.equal(longer.ok, false)
    const shorter = await store.acceptChunk(box.id, r.u, 0, b64(p), 6000, bodyOf(p))
    assert.equal(shorter.ok, false)
    async function* broken(): AsyncIterable<Uint8Array> {
      yield p.subarray(0, 1000)
      throw new Error('Verbindung weg')
    }
    const stalled = await store.acceptChunk(box.id, r.u, 0, b64(p), p.length, broken())
    assert.deepEqual(stalled, { ok: false, code: 'stalled', status: 408 })
    assert.equal(statSync(partFile(env, r.entryId)).size, 0)
    // Ungültige Angaben.
    assert.equal((await store.acceptChunk(box.id, r.u, 0, 'kein-hash', p.length, bodyOf(p))).ok, false)
    assert.equal((await store.acceptChunk(box.id, r.u, -1, b64(p), p.length, bodyOf(p))).ok, false)
    assert.equal((await store.acceptChunk(box.id, r.u, 0, b64(p), 0, bodyOf(p))).ok, false)
    const huge = await store.acceptChunk(box.id, r.u, 0, b64(p), 64 * 1024 * 1024 + 1, bodyOf(p))
    assert.equal(!huge.ok && huge.status, 413)
    // Über die angekündigte Dateigröße hinaus.
    const all = Buffer.concat([data, Buffer.from([1])])
    const over = await store.acceptChunk(box.id, r.u, 0, b64(all), all.length, bodyOf(all))
    assert.equal(!over.ok && over.code, 'too_large')
    // Danach geht es normal weiter.
    assert.deepEqual(await store.acceptChunk(box.id, r.u, 0, b64(p), p.length, bodyOf(p)), { ok: true, offset: 5000 })
  })
})

test('Je Upload nur ein Teil gleichzeitig -> 429 busy', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const data = randomBytes(10_000)
    const r = await store.openUpload(box.id, { name: 'a.bin', size: data.length })
    assert.ok(r.ok)
    let release!: () => void
    const gate = new Promise<void>((res) => (release = res))
    async function* slow(): AsyncIterable<Uint8Array> {
      yield data.subarray(0, 100)
      await gate
      yield data.subarray(100)
    }
    const first = store.acceptChunk(box.id, r.u, 0, b64(data), data.length, slow())
    const second = await store.acceptChunk(box.id, r.u, 0, b64(data), data.length, bodyOf(data))
    assert.deepEqual(second, { ok: false, code: 'busy', status: 429 })
    release()
    assert.deepEqual(await first, { ok: true, offset: data.length })
  })
})

test('Abschluss: unvollständig -> 409 mit Stand, falscher Gesamt-Hash -> 422, Datei verworfen, Stand „failed“', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const data = randomBytes(9000)
    const r = await store.openUpload(box.id, { name: 'a.bin', size: data.length })
    assert.ok(r.ok)
    const p = data.subarray(0, 4000)
    await store.acceptChunk(box.id, r.u, 0, b64(p), p.length, bodyOf(p))
    const early = await store.finishUpload(box.id, r.u, { size: data.length, sha256: hex(data) })
    assert.deepEqual(early, { ok: false, code: 'incomplete', status: 409, offset: 4000 })
    const rest = data.subarray(4000)
    await store.acceptChunk(box.id, r.u, 4000, b64(rest), rest.length, bodyOf(rest))
    assert.equal((await store.finishUpload(box.id, r.u, { size: data.length, sha256: 'quatsch' })).ok, false)
    const wrong = await store.finishUpload(box.id, r.u, { size: data.length, sha256: hex(randomBytes(9000)) })
    assert.deepEqual(wrong, { ok: false, code: 'final', status: 422 })
    assert.equal(existsSync(partFile(env, r.entryId)), false)
    assert.deepEqual(listFiles(join(env.target, box.dirName)), [])
    const e = store.getEntry(box.id, r.entryId)!
    assert.equal(e.state, 'failed')
    const st = await store.getUpload(box.id, r.u)
    assert.equal(st.ok && st.state, 'failed')
  })
})

// --- Neustart -------------------------------------------------------------------------------------------

test('Neustart mit neuer Instanz: Upload geht beim Stand weiter, Abschluss prüft die Datei neu („checking“)', async () => {
  await withEnv(async (env) => {
    const s1 = await env.make()
    const box = await s1.createInbox({ title: 'Neustart' })
    const data = randomBytes(60_000)
    const r = await s1.openUpload(box.id, { name: 'gross.bin', size: data.length })
    assert.ok(r.ok)
    const p1 = data.subarray(0, 25_000)
    await s1.acceptChunk(box.id, r.u, 0, b64(p1), p1.length, bodyOf(p1))
    await s1.idle()

    // Absturz mitten im nächsten Teil: Bytes hinter dem bestätigten Stand.
    appendFileSync(partFile(env, r.entryId), randomBytes(777))

    env.clock.t += 5 * MIN
    const s2 = await env.make()
    assert.equal(s2.getInbox(box.id)?.title, 'Neustart')
    const st = await s2.getUpload(box.id, r.u)
    assert.deepEqual(st, { ok: true, offset: 25_000, state: 'receiving', size: data.length })
    assert.equal(statSync(partFile(env, r.entryId)).size, 25_000, 'Überhang abgeschnitten')

    const p2 = data.subarray(25_000)
    assert.deepEqual(await s2.acceptChunk(box.id, r.u, 25_000, b64(p2), p2.length, bodyOf(p2)), { ok: true, offset: 60_000 })
    const f = await s2.finishUpload(box.id, r.u, { size: data.length, sha256: hex(data) })
    assert.equal(f.ok && f.state, 'checking')
    if (f.ok) await f.settled
    assert.equal(s2.getEntry(box.id, r.entryId)!.state, 'ready')
    assert.deepEqual(readFileSync(join(env.target, box.dirName, 'gross.bin')), data)
    const done = await s2.getUpload(box.id, r.u)
    assert.equal(done.ok && done.state, 'done')
  })
})

test('Neustart während der Prüfung: Datei wird neu gelesen; stimmt der Hash nicht, wird sie verworfen', async () => {
  for (const good of [true, false]) {
    await withEnv(async (env) => {
      const s1 = await env.make()
      const box = await s1.createInbox({ title: 'x' })
      const data = randomBytes(12_345)
      const { entryId } = await upload(s1, box.id, 'c.bin', data)
      await s1.idle()
      // Zustand wie nach einem Absturz während „checking“ herstellen.
      const file = join(env.data, 'inbox', box.id, `${entryId}.json`)
      const meta = JSON.parse(readFileSync(file, 'utf8'))
      meta.state = 'checking'
      meta.sha256 = good ? hex(data) : hex(randomBytes(10))
      writeFileSync(file, JSON.stringify(meta))

      const s2 = await env.make()
      await s2.idle()
      const e = s2.getEntry(box.id, entryId)!
      if (good) {
        assert.equal(e.state, 'ready')
        assert.deepEqual(readFileSync(join(env.target, box.dirName, 'c.bin')), data)
      } else {
        assert.equal(e.state, 'failed')
        assert.equal(existsSync(partFile(env, entryId)), false)
        assert.deepEqual(listFiles(join(env.target, box.dirName)), [])
      }
    })
  }
})

test('Kaputte Briefkasten-Metadaten ohne Ablauf werden nicht als „läuft nie ab“ geladen', async () => {
  await withEnv(async (env) => {
    const s1 = await env.make()
    const box = await s1.createInbox({ title: 'x' })
    const file = join(env.data, 'inbox', `${box.id}.json`)
    const meta = JSON.parse(readFileSync(file, 'utf8'))
    delete meta.expiresAt
    writeFileSync(file, JSON.stringify(meta))
    const s2 = await env.make()
    assert.equal(s2.getInbox(box.id), null)
    // Bewusst „ohne Ablauf“ gewählt bleibt gültig.
    const open = await s2.createInbox({ title: 'y', ttlMs: null })
    const s3 = await env.make()
    assert.equal(s3.getInbox(open.id)?.expiresAt, null)
  })
})

// --- Kontingent ---------------------------------------------------------------------------------------------

test('Kontingent: angekündigte Größen laufender Uploads zählen mit -> 507; Abbrechen gibt Platz frei', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'klein', limits: { maxTotalBytes: 1000, maxFileBytes: 1000 } })
    const a = await store.openUpload(box.id, { name: 'a', size: 600 })
    assert.ok(a.ok)
    assert.deepEqual(await store.openUpload(box.id, { name: 'b', size: 500 }), { ok: false, code: 'no_space', status: 507 })
    const info = await store.getInfo(box.id)
    assert.equal(info!.freeBytes, 400)
    assert.ok(await store.cancelUpload(box.id, a.u).then((r) => r.ok))
    assert.equal((await store.openUpload(box.id, { name: 'b', size: 500 })).ok, true)
    assert.deepEqual(await store.openUpload(box.id, { name: 'c', size: 1001 }), { ok: false, code: 'too_large', status: 413 })
  })
})

test('Kontingent: fertige Dateien zählen, Dateizahl -> 409, drei laufende Uploads -> 429', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x', limits: { maxFiles: 4 } })
    const data = randomBytes(100)
    const { u } = await upload(store, box.id, 'fertig.bin', data, 1)
    await finish(store, box.id, u, data)
    const open = []
    for (let i = 0; i < 3; i++) {
      const r = await store.openUpload(box.id, { name: `l${i}`, size: 10 })
      assert.ok(r.ok, `#${i}`)
      open.push(r)
    }
    assert.deepEqual(await store.openUpload(box.id, { name: 'zu viel', size: 1 }), { ok: false, code: 'too_many_files', status: 409 })
    assert.equal((await store.getInfo(box.id))!.filesLeft, 0)

    const box2 = await store.createInbox({ title: 'y' })
    for (let i = 0; i < 3; i++) assert.ok((await store.openUpload(box2.id, { name: `l${i}`, size: 10 })).ok)
    const busy = await store.openUpload(box2.id, { name: 'vier', size: 10 })
    assert.equal(!busy.ok && busy.status, 429)
  })
})

test('Platzreserve: weniger als 2 GiB frei -> 507, bei up und je Teil', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const GiB = 1024 ** 3
    env.disk.free = 2 * GiB + 100
    assert.deepEqual(await store.openUpload(box.id, { name: 'a', size: 101 }), { ok: false, code: 'no_space', status: 507 })
    const r = await store.openUpload(box.id, { name: 'a', size: 100 })
    assert.ok(r.ok)
    env.disk.free = 2 * GiB + 10
    const p = randomBytes(100)
    const c = await store.acceptChunk(box.id, r.u, 0, b64(p), p.length, bodyOf(p))
    assert.equal(!c.ok && c.code, 'no_space')
    // Unbekannter Platz (z. B. Netzlaufwerk) gilt als bestanden.
    env.disk.free = null
    assert.equal((await store.acceptChunk(box.id, r.u, 0, b64(p), p.length, bodyOf(p))).ok, true)
  })
})

// --- Verwerfen ------------------------------------------------------------------------------------------------

test('Verwerfen per cancel: Eintrag und .part weg, Schlüssel danach unbekannt', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const r = await store.openUpload(box.id, { name: 'a', size: 100 })
    assert.ok(r.ok)
    assert.equal(existsSync(partFile(env, r.entryId)), true)
    assert.deepEqual(await store.cancelUpload(box.id, r.u), { ok: true })
    assert.equal(existsSync(partFile(env, r.entryId)), false)
    assert.equal(store.getEntry(box.id, r.entryId), null)
    assert.equal((await store.getUpload(box.id, r.u)).ok, false)
    const p = randomBytes(100)
    const c = await store.acceptChunk(box.id, r.u, 0, b64(p), p.length, bodyOf(p))
    assert.equal(!c.ok && c.status, 404)
  })
})

test('Verwerfen per sweep: ohne Byte nach 10 Minuten, stehend nach 24 h, verwaiste .part sofort', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x', ttlMs: 30 * DAY })
    const idle = await store.openUpload(box.id, { name: 'nie', size: 100 })
    const slow = await store.openUpload(box.id, { name: 'halb', size: 100 })
    assert.ok(idle.ok && slow.ok)
    const p = randomBytes(10)
    await store.acceptChunk(box.id, slow.u, 0, b64(p), p.length, bodyOf(p))
    // Verwaiste .part ohne Eintrag (z. B. nach Absturz beim Anlegen).
    writeFileSync(join(env.target, '.unfertig', 'Orphan1234.part'), 'x')

    env.clock.t += 9 * MIN
    let res = await store.sweep()
    assert.deepEqual(res, { discarded: 0, failedDropped: 0, orphans: 1 })
    assert.equal(existsSync(join(env.target, '.unfertig', 'Orphan1234.part')), false)

    env.clock.t += 1 * MIN
    res = await store.sweep()
    assert.equal(res.discarded, 1)
    assert.equal(store.getEntry(box.id, idle.entryId), null)
    assert.equal(existsSync(partFile(env, idle.entryId)), false)
    assert.ok(store.getEntry(box.id, slow.entryId), 'hat Bytes, bleibt')

    env.clock.t = T0 + DAY
    res = await store.sweep()
    assert.equal(res.discarded, 1)
    assert.equal(store.getEntry(box.id, slow.entryId), null)
    assert.equal(existsSync(partFile(env, slow.entryId)), false)
  })
})

test('Schließen: kein neues up (403), laufender Upload darf zu Ende laufen, stockender fliegt nach kurzer Zeit', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const data = randomBytes(2000)
    const running = await store.openUpload(box.id, { name: 'laeuft', size: data.length })
    const stuck = await store.openUpload(box.id, { name: 'steht', size: 100 })
    assert.ok(running.ok && stuck.ok)
    const s = randomBytes(10)
    await store.acceptChunk(box.id, stuck.u, 0, b64(s), s.length, bodyOf(s))

    await store.closeInbox(box.id)
    assert.equal(store.status(box.id), 'closed')
    assert.deepEqual(await store.openUpload(box.id, { name: 'neu', size: 1 }), { ok: false, code: 'closed', status: 403 })
    const info = await store.getInfo(box.id)
    assert.equal(info!.open, false)
    assert.equal(info!.reason, 'closed')

    env.clock.t += 1 * MIN
    const a = data.subarray(0, 1000)
    assert.equal((await store.acceptChunk(box.id, running.u, 0, b64(a), a.length, bodyOf(a))).ok, true)
    env.clock.t += 4 * MIN
    const b = data.subarray(1000)
    assert.equal((await store.acceptChunk(box.id, running.u, 1000, b64(b), b.length, bodyOf(b))).ok, true)
    const res = await store.sweep()
    assert.equal(res.discarded, 1, 'nur der stockende')
    assert.equal(store.getEntry(box.id, stuck.entryId), null)
    const f = await finish(store, box.id, running.u, data)
    assert.equal(f.ok && f.state, 'done')
  })
})

test('Ablauf: nach Ablauf kein neues up (403 expired)', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x', ttlMs: DAY })
    env.clock.t += DAY
    assert.deepEqual(await store.openUpload(box.id, { name: 'a', size: 1 }), { ok: false, code: 'expired', status: 403 })
    assert.deepEqual(await store.openUpload(box.id, { name: 'a', size: 1 }, { blocked: true }), { ok: false, code: 'blocked', status: 403 })
  })
})

test('Fehlgeschlagene Einträge verschwinden nach einem Tag', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x', ttlMs: 30 * DAY })
    const data = randomBytes(100)
    const { u, entryId } = await upload(store, box.id, 'a', data, 1)
    await store.finishUpload(box.id, u, { size: 100, sha256: hex(randomBytes(1)) })
    assert.equal(store.getEntry(box.id, entryId)!.state, 'failed')
    env.clock.t += DAY
    const res = await store.sweep()
    assert.equal(res.failedDropped, 1)
    assert.equal(store.getEntry(box.id, entryId), null)
    assert.equal((await store.getUpload(box.id, u)).ok, false)
  })
})

// --- Nie überschreiben --------------------------------------------------------------------------------------------

test('Nie überschreiben: vorhandene Dateien bleiben, neue bekommen „(2)“, „(3)“ (Groß/klein egal)', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const dir = join(env.target, box.dirName)
    writeFileSync(join(dir, 'Bericht.PDF'), 'ALT')
    const d1 = randomBytes(1000)
    const d2 = randomBytes(1000)
    const u1 = await upload(store, box.id, 'bericht.pdf', d1)
    await finish(store, box.id, u1.u, d1)
    const u2 = await upload(store, box.id, 'bericht.pdf', d2)
    await finish(store, box.id, u2.u, d2)
    assert.equal(readFileSync(join(dir, 'Bericht.PDF'), 'utf8'), 'ALT')
    assert.deepEqual(readFileSync(join(dir, 'bericht (2).pdf')), d1)
    assert.deepEqual(readFileSync(join(dir, 'bericht (3).pdf')), d2)
    assert.equal(store.getEntry(box.id, u1.entryId)!.diskName, 'bericht (2).pdf')
    assert.equal(store.getEntry(box.id, u2.entryId)!.diskName, 'bericht (3).pdf')
    assert.deepEqual(listFiles(dir), ['Bericht.PDF', 'bericht (2).pdf', 'bericht (3).pdf'])
  })
})

// --- Pfad-Ausbruch -----------------------------------------------------------------------------------------------------

test('Feindliche Dateinamen landen sicher im Briefkasten-Ordner, nichts außerhalb', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: '../../' + ch(0) + 'Titel' + ch(0x202e) })
    assert.ok(!box.dirName.includes('/') && !box.dirName.includes('\\') && !box.dirName.startsWith('.'))
    const names = [
      '../../evil.txt',
      '..\\..\\..\\evil2.txt',
      'C:\\Windows\\System32\\evil3.dll',
      '/etc/passwd',
      '..',
      '.',
      '',
      'CON',
      'nul.txt',
      'COM1.log',
      'a' + ch(0) + 'b' + ch(10) + 'c' + ch(0x202e) + 'gpj.exe',
      'x'.repeat(400) + '.txt',
      'link.lnk',
      'desktop.ini',
      'stream.txt:Zone.Identifier'
    ]
    const disk: string[] = []
    for (const n of names) {
      const data = randomBytes(64)
      const { u, entryId } = await upload(store, box.id, n, data, 1)
      const f = await finish(store, box.id, u, data)
      assert.equal(f.ok && f.state, 'done', JSON.stringify(n))
      const e = store.getEntry(box.id, entryId)!
      disk.push(e.diskName)
      const p = store.entryPath(box.id, entryId)!
      assert.ok(p.startsWith(join(env.target, box.dirName) + sep), `${JSON.stringify(n)} -> ${p}`)
      assert.deepEqual(readFileSync(p), data)
      // Der Anzeigename ist nur bereinigter Text.
      assert.doesNotMatch(e.name, /[\u0000-\u001f]/)
    }
    // Alles im Zielordner liegt genau eine Ebene tief im Briefkasten-Ordner; .unfertig ist leer.
    for (const f of listFiles(env.target)) {
      assert.ok(f.startsWith(box.dirName + '/'), f)
      assert.equal(f.split('/').length, 2, f)
    }
    // Neben dem Arbeitsordner ist nichts entstanden.
    assert.deepEqual(readdirSync(env.root).sort(), ['Downloads', 'userData'])
    assert.deepEqual(readdirSync(join(env.root, 'Downloads')), ['Foldwing'])
    for (const d of disk) {
      assert.doesNotMatch(d, /^(con|nul|com1)(\.|$)/i, d)
      assert.ok(d.length <= 200, d)
    }
    assert.ok(disk.includes('link.lnk.eingang'))
    assert.ok(disk.includes('desktop.ini.eingang'))
    const risky = store.listEntries(box.id).filter((e) => e.risky).map((e) => e.diskName)
    assert.ok(risky.some((d) => d.endsWith('.exe')))
    assert.ok(risky.some((d) => d.endsWith('.dll')))
  })
})

test('Ungültige IDs und Schlüssel: einheitlich „nicht gefunden“, keine Dateien oder Ordner', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const r = await store.openUpload(box.id, { name: 'a', size: 10 })
    assert.ok(r.ok)
    const before = [...listFiles(env.data), '|', ...listFiles(env.target)]
    const p = randomBytes(10)
    for (const bad of ['..', '../../x', '..\\..\\x', 'C:\\Windows', '/etc/passw', 'Ab3dE6gH9k/..', 'Ab3dE6gH9', '', box.id + 'x']) {
      assert.deepEqual(await store.openUpload(bad, { name: 'a', size: 1 }), { ok: false, code: 'not_found', status: 404 }, bad)
      assert.equal((await store.acceptChunk(bad, r.u, 0, b64(p), p.length, bodyOf(p))).ok, false, bad)
      assert.equal((await store.acceptChunk(box.id, bad, 0, b64(p), p.length, bodyOf(p))).ok, false, bad)
      assert.equal((await store.getUpload(box.id, bad)).ok, false, bad)
      assert.equal((await store.finishUpload(box.id, bad, { size: 1, sha256: hex(p) })).ok, false, bad)
      assert.equal((await store.cancelUpload(box.id, bad)).ok, false, bad)
      assert.equal(await store.getInfo(bad), null, bad)
      assert.equal(store.getEntry(box.id, bad), null, bad)
      assert.equal(await store.deleteEntry(bad, bad), false, bad)
      assert.equal(await store.updateInbox(bad, { title: 'y' }), null, bad)
      assert.equal(await store.closeInbox(bad), null, bad)
      assert.equal(await store.deleteInbox(bad), false, bad)
    }
    // Der Schlüssel eines Briefkastens öffnet keinen anderen.
    const other = await store.createInbox({ title: 'y' })
    assert.equal((await store.getUpload(other.id, r.u)).ok, false)
    assert.deepEqual([...listFiles(env.data).filter((f) => !f.startsWith(`inbox/${other.id}`)), '|', ...listFiles(env.target)], before)
  })
})

// --- Scan, Internet-Markierung --------------------------------------------------------------------------------------------

test('Virenscan: sauber, nicht prüfbar, Fund; der Absender sieht in allen Fällen nur „done“', async () => {
  for (const outcome of ['clean', 'unavailable', 'timeout', 'infected'] as ScanOutcome[]) {
    await withEnv(async (env) => {
      const scanned: string[] = []
      const store = await env.make({
        scan: async (path) => {
          scanned.push(path)
          assert.ok(path.endsWith('.part'), 'gescannt wird die .part-Datei vor dem Verschieben')
          return outcome
        }
      })
      const box = await store.createInbox({ title: 'x' })
      const data = randomBytes(500)
      const { u, entryId } = await upload(store, box.id, 'tool.exe', data)
      const f = await store.finishUpload(box.id, u, { size: data.length, sha256: hex(data) })
      assert.equal(f.ok && f.state, 'checking')
      if (f.ok) await f.settled
      assert.equal(scanned.length, 1)
      const st = await store.getUpload(box.id, u)
      assert.equal(st.ok && st.state, 'done', outcome)
      const e = store.getEntry(box.id, entryId)!
      assert.equal(e.risky, true)
      const file = join(env.target, box.dirName, 'tool.exe')
      if (outcome === 'infected') {
        assert.equal(e.state, 'infected')
        assert.equal(e.scan, 'infected')
        assert.equal(existsSync(file), false, 'Fund wird gelöscht')
        assert.equal(existsSync(partFile(env, entryId)), false)
        assert.equal(store.entryPath(box.id, entryId), null)
      } else {
        assert.equal(e.state, 'ready')
        assert.equal(e.scan, outcome === 'clean' ? 'clean' : 'unscanned')
        assert.deepEqual(readFileSync(file), data)
      }
    })
  }
})

test('Internet-Markierung (Zone.Identifier, ZoneId=3) unter Windows', { skip: process.platform !== 'win32' }, async () => {
  await withEnv(async (env) => {
    const store = await env.make({ platform: 'win32' })
    const box = await store.createInbox({ title: 'x' })
    const data = randomBytes(50)
    const { u, entryId } = await upload(store, box.id, 'setup.exe', data, 1)
    await finish(store, box.id, u, data)
    const p = store.entryPath(box.id, entryId)!
    assert.match(readFileSync(`${p}:Zone.Identifier`, 'utf8'), /ZoneId=3/)
    assert.deepEqual(readFileSync(p), data)
  })
})

// --- Briefkästen ------------------------------------------------------------------------------------------------------

test('Höchstens 20 offene Briefkästen', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const boxes = []
    for (let i = 0; i < 20; i++) boxes.push(await store.createInbox({ title: `B${i}` }))
    await assert.rejects(store.createInbox({ title: 'zu viel' }), InboxLimitError)
    await store.closeInbox(boxes[0].id)
    assert.ok(await store.createInbox({ title: 'wieder Platz' }))
  })
})

test('Neuer Link: alte ID tot, laufende Uploads verworfen, angenommene Dateien bleiben', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const data = randomBytes(300)
    const done = await upload(store, box.id, 'behalten.bin', data)
    await finish(store, box.id, done.u, data)
    const running = await store.openUpload(box.id, { name: 'laeuft', size: 100 })
    assert.ok(running.ok)
    await store.closeInbox(box.id)

    const next = (await store.renewInbox(box.id))!
    assert.notEqual(next.id, box.id)
    assert.equal(next.dirName, box.dirName)
    assert.equal(store.status(next.id), 'open')
    assert.equal(store.getInbox(box.id), null)
    assert.equal((await store.openUpload(box.id, { name: 'a', size: 1 })).ok, false)
    assert.equal((await store.getUpload(box.id, running.u)).ok, false)
    assert.equal(existsSync(partFile(env, running.entryId)), false)
    const kept = store.listEntries(next.id)
    assert.deepEqual(kept.map((e) => e.diskName), ['behalten.bin'])
    assert.deepEqual(readFileSync(store.entryPath(next.id, kept[0].id)!), data)

    // Nach einem Neustart ist der Eingang beim neuen Briefkasten.
    const s2 = await env.make()
    assert.deepEqual(s2.listEntries(next.id).map((e) => e.diskName), ['behalten.bin'])
    assert.equal(s2.getInbox(box.id), null)
  })
})

test('Briefkasten löschen: Metadaten weg, Dateien bleiben (außer ausdrücklich gewünscht)', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const keep = await store.createInbox({ title: 'behalten' })
    const drop = await store.createInbox({ title: 'weg' })
    const data = randomBytes(100)
    const a = await upload(store, keep.id, 'a.bin', data, 1)
    await finish(store, keep.id, a.u, data)
    const b = await upload(store, drop.id, 'b.bin', data, 1)
    await finish(store, drop.id, b.u, data)

    assert.equal(await store.deleteInbox(keep.id), true)
    assert.equal(existsSync(join(env.target, keep.dirName, 'a.bin')), true)
    assert.equal(await store.deleteInbox(drop.id, { deleteFiles: true }), true)
    assert.equal(existsSync(join(env.target, drop.dirName)), false)
    assert.deepEqual(store.listInboxes(), [])
    assert.deepEqual(listFiles(join(env.data, 'inbox')), [])
  })
})

test('Eintrag löschen: Liste und auf Wunsch die Datei', async () => {
  await withEnv(async (env) => {
    const store = await env.make()
    const box = await store.createInbox({ title: 'x' })
    const data = randomBytes(100)
    const a = await upload(store, box.id, 'a.bin', data, 1)
    await finish(store, box.id, a.u, data)
    const b = await upload(store, box.id, 'b.bin', data, 1)
    await finish(store, box.id, b.u, data)
    assert.equal(await store.deleteEntry(box.id, a.entryId), true)
    assert.equal(existsSync(join(env.target, box.dirName, 'a.bin')), true)
    assert.equal(await store.deleteEntry(box.id, b.entryId, { removeFile: true }), true)
    assert.equal(existsSync(join(env.target, box.dirName, 'b.bin')), false)
    assert.deepEqual(store.listEntries(box.id), [])
    // Ein fremder Briefkasten kann den Eintrag nicht löschen.
    const c = await upload(store, box.id, 'c.bin', data, 1)
    const other = await store.createInbox({ title: 'y' })
    assert.equal(await store.deleteEntry(other.id, c.entryId), false)
  })
})

/** Körper, der alle Bytes liefert und dann am Ende wartet, bis `gate` aufgeht (Teil ist „fast fertig“). */
async function* slowEnd(buf: Uint8Array, gate: Promise<void>): AsyncIterable<Uint8Array> {
  yield buf
  await gate
}

for (const how of ['renew', 'delete'] as const) {
  test(`Ein Teil, der gerade ankommt, legt bei „${how}“ keinen verwaisten Metadatenordner an`, async () => {
    await withEnv(async (env) => {
      const store = await env.make()
      const box = await store.createInbox({ title: 'x' })
      const data = randomBytes(500)
      const r = await store.openUpload(box.id, { name: 'unterwegs.bin', size: data.length })
      assert.ok(r.ok)
      let open!: () => void
      const gate = new Promise<void>((res) => (open = res))
      const chunk = store.acceptChunk(box.id, r.u, 0, b64(data), data.length, slowEnd(data, gate))
      await new Promise((res) => setTimeout(res, 20))

      let finished = false
      const op = (how === 'renew' ? store.renewInbox(box.id) : store.deleteInbox(box.id)).then((x) => {
        finished = true
        return x
      })
      await new Promise((res) => setTimeout(res, 50))
      assert.equal(finished, false, 'wartet auf den laufenden Teil')
      open()
      await chunk
      const result = await op
      assert.ok(result)
      const meta = join(env.data, 'inbox')
      const leftovers = listFiles(meta)
      if (how === 'renew') {
        const next = (result as { id: string }).id
        assert.deepEqual(leftovers, [`${next}.json`])
      } else {
        assert.deepEqual(leftovers, [])
      }
      assert.equal(existsSync(join(meta, box.id)), false)
      assert.equal(existsSync(partFile(env, r.entryId)), false)
    })
  })
}
