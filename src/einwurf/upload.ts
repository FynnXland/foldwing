// Upload-Ablauf des Einwurfs (Bauplan 2.5), unabhängig vom DOM: `fetch`, Uhr, Schlafen und
// der Teil-Hash kommen von außen (UploadEnv). Dadurch läuft derselbe Code im Browser (main.ts)
// und in Node gegen den echten Server (tests/einwurf-upload.test.ts).
import {
  CHUNK_MIN,
  CHUNK_START,
  PROTOCOL_VERSION,
  nextChunkSize,
  parseInboxInfo,
  retryStep,
  tunnelOrigin,
  type InboxInfo
} from './protocol'
import { Sha256, sha256, toBase64Url, toHex } from './sha256'
import type { EinwurfPaths } from './logic'

/** Was vom Dateiobjekt gebraucht wird (File und Blob passen). */
export interface BlobLike {
  readonly size: number
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> }
}

export interface UploadEnv {
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  /** `location.href` des Einwurfs; daraus kommt die Dokument-Herkunft (in der Sandbox ist `location.origin` "null"). */
  documentUrl: string
  paths: EinwurfPaths
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** `crypto.subtle`, falls vorhanden; sonst rechnet sha256.ts. */
  subtle?: Pick<SubtleCrypto, 'digest'>
}

export type Reject = string

export type Outcome =
  | { status: 'done' }
  /** Der Server nimmt die Datei nicht an (Code aus dem Protokoll oder `empty`, `unreadable`). */
  | { status: 'rejected'; code: Reject }
  /** Das Skript hat nach langer Störung aufgegeben; `run()` noch einmal setzt am Server-Stand fort. */
  | { status: 'stopped' }
  | { status: 'cancelled' }

export interface JobHooks {
  /** Bytes, die der Server hat. */
  progress?: (sent: number, size: number) => void
  /** Netzfehler: das Skript wartet `delayMs`, dann kommt der nächste Versuch. */
  wait?: (delayMs: number, attempt: number) => void
  /** Alle Teile sind oben, der Server prüft noch. */
  checking?: () => void
}

type RefreshResult =
  | { kind: 'ok'; info: InboxInfo }
  | { kind: 'closed'; info: InboxInfo }
  /** Es gibt den Briefkasten nicht (mehr) oder er ist gesperrt. */
  | { kind: 'gone'; code: 'not_found' | 'blocked' }
  | { kind: 'net' }

type CallResult = { kind: 'net' } | { kind: 'http'; status: number; json: Record<string, unknown> }

const CHUNK_TIMEOUT_MS = 180_000
const JSON_TIMEOUT_MS = 30_000
const HASH_READ = 4 * 1024 * 1024
const POLL_MS = 1500
const MAX_RESTARTS = 3
const MAX_HASH_FAILS = 4
const MAX_JUMPS = 20

/** SHA-256 eines Teils als base64url. `crypto.subtle` wenn vorhanden und funktionsfähig, sonst eigenes JS. */
export async function digestBase64Url(bytes: Uint8Array, subtle?: Pick<SubtleCrypto, 'digest'>): Promise<string> {
  if (subtle) {
    try {
      const d = await subtle.digest('SHA-256', bytes as unknown as BufferSource)
      return toBase64Url(new Uint8Array(d))
    } catch {
      // unsicherer Kontext o. Ä.: eigenes SHA-256
    }
  }
  return toBase64Url(sha256(bytes))
}

/**
 * Die Verbindung zum Briefkasten: holt die Auskunft über `/<T>/e`, folgt der Weiterleitung
 * und merkt sich die erlaubte Herkunft (Tunnel oder eigene), an die alle Teile gehen.
 */
export class Session {
  info: InboxInfo | null = null
  origin: string | null = null

  constructor(readonly env: UploadEnv) {}

  private get documentOrigin(): string {
    try {
      return new URL(this.env.documentUrl).origin
    } catch {
      return 'null'
    }
  }

  async refresh(): Promise<RefreshResult> {
    let res: Response
    try {
      const url = new URL(this.env.paths.info, this.env.documentUrl).href
      res = await this.env.fetch(url, { redirect: 'follow', credentials: 'omit', cache: 'no-store' })
    } catch {
      return { kind: 'net' }
    }
    if (res.status === 451) return { kind: 'gone', code: 'blocked' }
    if (res.status === 404) return { kind: 'gone', code: 'not_found' }
    if (res.status !== 200) return { kind: 'net' }
    // Nur an einen Quick Tunnel oder die eigene Herkunft; alles andere wird nicht beliefert.
    const origin = tunnelOrigin(res.url, this.documentOrigin)
    if (!origin) return { kind: 'net' }
    let info: InboxInfo | null
    try {
      info = parseInboxInfo(await res.json())
    } catch {
      return { kind: 'net' }
    }
    if (!info) return { kind: 'net' }
    this.info = info
    this.origin = origin
    return info.open ? { kind: 'ok', info } : { kind: 'closed', info }
  }

  async call(
    method: 'GET' | 'POST',
    path: string,
    opts: { body?: ArrayBuffer | string; text?: boolean; signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<CallResult> {
    if (!this.origin) {
      const r = await this.refresh()
      if (r.kind !== 'ok' && r.kind !== 'closed') return { kind: 'net' }
    }
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? JSON_TIMEOUT_MS)
    const onAbort = (): void => ctl.abort()
    opts.signal?.addEventListener('abort', onAbort)
    try {
      const init: RequestInit = {
        method,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        signal: ctl.signal
      }
      if (opts.body !== undefined) init.body = opts.body
      // Einfache CORS-Anfrage ohne Preflight: nur text/plain, bei Teilen gar kein Typ.
      if (opts.text) init.headers = { 'Content-Type': 'text/plain' }
      const res = await this.env.fetch(this.origin + path, init)
      let json: Record<string, unknown> = {}
      try {
        const v: unknown = await res.json()
        if (typeof v === 'object' && v !== null && !Array.isArray(v)) json = v as Record<string, unknown>
      } catch {
        // kein JSON (z. B. Fehlerseite des Tunnels): bleibt leer
      }
      return { kind: 'http', status: res.status, json }
    } catch {
      return { kind: 'net' }
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
    }
  }
}

/** Intern: beendet `run()` mit einem Ergebnis. */
class Finish extends Error {
  constructor(readonly outcome: Outcome) {
    super('finish')
  }
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null)
const codeOf = (j: Record<string, unknown>): string => (typeof j.error === 'string' ? j.error : '')

/** Eine Datei, von der Eröffnung bis zum Abschluss. `run()` ist wiederholbar (setzt dort fort, wo der Server steht). */
export class FileJob {
  private u: string | null = null
  private offset = 0
  private chunk = CHUNK_START
  private fileHash = new Sha256()
  private hashed = 0
  private needSync = false
  private netAttempt = 0
  private netSince: number | null = null
  private restarts = 0
  private hashFails = 0
  private jumps = 0
  private cancelled = false
  private abort = new AbortController()
  private wake: (() => void) | null = null
  /** Letzter Stand, den der Server bestätigt hat. */
  get sent(): number {
    return this.offset
  }

  constructor(
    private readonly session: Session,
    private readonly file: BlobLike,
    private readonly name: string,
    private readonly note: string | undefined,
    private readonly hooks: JobHooks = {}
  ) {}

  cancel(): void {
    this.cancelled = true
    this.abort.abort()
    this.wake?.()
  }

  async run(): Promise<Outcome> {
    this.netAttempt = 0
    this.netSince = null
    try {
      if (this.file.size < 1) throw new Finish({ status: 'rejected', code: 'empty' })
      while (true) {
        this.checkCancel()
        if (this.u === null) await this.open()
        else if (this.needSync) await this.sync()
        else if (this.offset < this.file.size) await this.sendChunk()
        else if ((await this.finish()) === 'done') return { status: 'done' }
      }
    } catch (e) {
      if (e instanceof Finish) {
        if (e.outcome.status === 'cancelled') await this.sendCancel()
        return e.outcome
      }
      throw e
    }
  }

  private checkCancel(): void {
    if (this.cancelled) throw new Finish({ status: 'cancelled' })
  }

  private async sendCancel(): Promise<void> {
    if (!this.u) return
    // Beste Mühe: scheitert das, räumt der Server den halben Upload nach einer Weile selbst.
    await this.session.call('POST', this.session.env.paths.cancel(this.u), { body: '{}', text: true, timeoutMs: 5000 })
  }

  private reject(code: Reject): never {
    throw new Finish({ status: 'rejected', code })
  }

  private async nap(ms: number): Promise<void> {
    await Promise.race([this.session.env.sleep(ms), new Promise<void>((r) => (this.wake = r))])
    this.wake = null
    this.checkCancel()
  }

  private ok(): void {
    this.netAttempt = 0
    this.netSince = null
  }

  /** Netzfehler oder ein „später noch mal“ des Servers: warten, Auskunft neu holen, danach beim Server-Stand weitermachen. */
  private async lost(): Promise<void> {
    const now = this.session.env.now()
    if (this.netSince === null) this.netSince = now
    const step = retryStep(this.netAttempt, now - this.netSince)
    if (step.action === 'stop') throw new Finish({ status: 'stopped' })
    this.hooks.wait?.(step.delayMs, this.netAttempt)
    this.netAttempt++
    await this.nap(step.delayMs)
    this.needSync = this.u !== null
    const r = await this.session.refresh()
    if (r.kind === 'gone') this.reject(r.code)
    if (r.kind === 'closed') this.reject(r.info.reason === 'expired' || r.info.reason === 'blocked' ? r.info.reason : 'closed')
  }

  /** Eine Antwort, die Warten statt Aufgeben verlangt. */
  private static retryable(status: number, code: string): boolean {
    return status >= 500 || status === 408 || status === 429 || code === 'busy' || code === 'rate_limited' || code === 'stalled'
  }

  private async open(): Promise<void> {
    const body: Record<string, unknown> = { v: PROTOCOL_VERSION, name: this.name, size: this.file.size }
    if (this.note) body.note = this.note
    const r = await this.session.call('POST', this.session.env.paths.up, {
      body: JSON.stringify(body),
      text: true,
      signal: this.abort.signal
    })
    this.checkCancel()
    if (r.kind === 'net') return this.lost()
    const code = codeOf(r.json)
    if (r.status === 201 && typeof r.json.u === 'string') {
      this.u = r.json.u
      this.offset = 0
      this.needSync = false
      this.fileHash = new Sha256()
      this.hashed = 0
      this.ok()
      return
    }
    if (FileJob.retryable(r.status, code)) return this.lost()
    return this.reject(code || 'bad_request')
  }

  /** Stand beim Server holen (nach Netzfehler oder 409). */
  private async sync(): Promise<void> {
    const u = this.u as string
    const r = await this.session.call('GET', this.session.env.paths.state(u), { signal: this.abort.signal })
    this.checkCancel()
    if (r.kind === 'net') return this.lost()
    const code = codeOf(r.json)
    if (r.status === 404) return this.restart()
    if (r.status === 200) {
      const off = num(r.json.offset)
      const st = r.json.state
      if (off === null || typeof st !== 'string') return this.reject('bad_request')
      this.ok()
      if (st === 'receiving') {
        this.needSync = false
        this.offset = Math.min(off, this.file.size)
        this.hooks.progress?.(this.offset, this.file.size)
        return
      }
      if (st === 'failed') return this.reject('final')
      // 'checking' oder 'done': alle Teile sind oben, nur noch der Abschluss fehlt.
      this.needSync = false
      this.offset = this.file.size
      return
    }
    if (FileJob.retryable(r.status, code)) return this.lost()
    return this.reject(code || 'bad_request')
  }

  /** Der Server kennt den Upload nicht mehr: Datei von vorn eröffnen. */
  private restart(): void {
    if (++this.restarts > MAX_RESTARTS) this.reject('not_found')
    this.u = null
    this.needSync = false
    this.offset = 0
    this.chunk = CHUNK_START
  }

  /** `fileHash` so weit bringen, dass er genau `target` Bytes gelesen hat. Rückwärts heißt: von vorn. */
  private async alignHash(target: number): Promise<void> {
    if (this.hashed > target) {
      this.fileHash = new Sha256()
      this.hashed = 0
    }
    while (this.hashed < target) {
      this.checkCancel()
      const end = Math.min(target, this.hashed + HASH_READ)
      const bytes = await this.read(this.hashed, end)
      this.fileHash.update(bytes)
      this.hashed = end
    }
  }

  private async read(start: number, end: number): Promise<Uint8Array> {
    let buf: ArrayBuffer
    try {
      buf = await this.file.slice(start, end).arrayBuffer()
    } catch {
      return this.reject('unreadable')
    }
    if (buf.byteLength !== end - start) return this.reject('unreadable')
    return new Uint8Array(buf)
  }

  private async sendChunk(): Promise<void> {
    const size = this.file.size
    const start = this.offset
    const end = Math.min(size, start + this.chunk)
    const cap = this.session.info?.chunkMax
    await this.alignHash(start)
    const bytes = await this.read(start, end)
    const hash = await digestBase64Url(bytes, this.session.env.subtle)
    this.checkCancel()
    const t0 = this.session.env.now()
    const u = this.u as string
    const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    const r = await this.session.call('POST', this.session.env.paths.chunk(u, start, hash), {
      body,
      timeoutMs: CHUNK_TIMEOUT_MS,
      signal: this.abort.signal
    })
    this.checkCancel()
    const ms = this.session.env.now() - t0
    if (r.kind === 'net') {
      this.chunk = nextChunkSize(this.chunk, { ok: false, ms }, cap)
      return this.lost()
    }
    const code = codeOf(r.json)
    if (r.status === 200) {
      const off = num(r.json.offset)
      this.fileHash.update(bytes)
      this.hashed = end
      this.offset = off !== null && off <= size ? off : end
      this.chunk = nextChunkSize(this.chunk, { ok: true, ms }, cap)
      this.hashFails = 0
      this.jumps = 0
      this.ok()
      this.hooks.progress?.(this.offset, size)
      return
    }
    if (r.status === 409 && code === 'offset') {
      const off = num(r.json.offset)
      if (off === null || off > size || ++this.jumps > MAX_JUMPS) this.reject('bad_request')
      this.offset = off
      this.ok()
      return
    }
    if (r.status === 409) {
      // `state`, `incomplete`: Stand neu holen
      this.needSync = true
      this.ok()
      return
    }
    if (r.status === 422 && code === 'hash') {
      // Teil kam beschädigt an, der Server hat ihn verworfen: noch einmal, kleiner.
      if (++this.hashFails > MAX_HASH_FAILS) this.reject('hash')
      this.chunk = nextChunkSize(this.chunk, { ok: false, ms }, cap)
      this.ok()
      return
    }
    if (r.status === 404) return this.restart()
    if (r.status === 413 && code === 'chunk_too_large') {
      if (this.chunk <= CHUNK_MIN) this.reject('bad_request')
      this.chunk = nextChunkSize(this.chunk, { ok: false, ms }, cap)
      return
    }
    if (FileJob.retryable(r.status, code)) {
      this.chunk = nextChunkSize(this.chunk, { ok: false, ms }, cap)
      return this.lost()
    }
    return this.reject(code || 'bad_request')
  }

  /** Abschluss. `done` = fertig; `again` = beim Server fehlt noch etwas, Schleife läuft weiter. */
  private async finish(): Promise<'done' | 'again'> {
    const size = this.file.size
    await this.alignHash(size)
    const sha = toHex(this.fileHash.digest())
    const u = this.u as string
    const r = await this.session.call('POST', this.session.env.paths.done(u), {
      body: JSON.stringify({ size, sha256: sha }),
      text: true,
      signal: this.abort.signal
    })
    this.checkCancel()
    if (r.kind === 'net') {
      await this.lost()
      return 'again'
    }
    const code = codeOf(r.json)
    if (r.status === 200) {
      this.ok()
      return 'done'
    }
    if (r.status === 202) {
      this.ok()
      return this.poll()
    }
    if (r.status === 409 && code === 'incomplete') {
      const off = num(r.json.offset)
      if (off === null || off >= size || ++this.jumps > MAX_JUMPS) this.reject('bad_request')
      this.offset = off
      this.ok()
      return 'again'
    }
    if (r.status === 409) {
      this.needSync = true
      this.ok()
      return 'again'
    }
    if (r.status === 404) {
      this.restart()
      return 'again'
    }
    if (r.status === 422) return this.reject('final')
    if (FileJob.retryable(r.status, code)) {
      await this.lost()
      return 'again'
    }
    return this.reject(code || 'bad_request')
  }

  /** Server prüft noch (nach App-Neustart liest er die Datei neu): Stand abfragen, bis er fertig ist. */
  private async poll(): Promise<'done' | 'again'> {
    this.hooks.checking?.()
    const u = this.u as string
    while (true) {
      await this.nap(POLL_MS)
      const r = await this.session.call('GET', this.session.env.paths.state(u), { signal: this.abort.signal })
      this.checkCancel()
      if (r.kind === 'net') {
        await this.lost()
        continue
      }
      const code = codeOf(r.json)
      if (r.status === 200) {
        this.ok()
        if (r.json.state === 'done') return 'done'
        if (r.json.state === 'failed') return this.reject('final')
        continue
      }
      if (FileJob.retryable(r.status, code)) {
        await this.lost()
        continue
      }
      return this.reject(code || 'bad_request')
    }
  }
}
