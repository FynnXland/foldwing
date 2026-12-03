// HTTP-Seite des Briefkastens (Einwurf): nimmt die Anfragen des Einwurf-Skripts an und
// reicht sie an den InboxStore. Elektronfrei, vom Server (server.ts) über den Hook `inbox`
// eingehängt. Ohne diesen Hook gibt es keine Briefkasten-Pfade (alle 404).
//
// Pflichten (Bauplan 2.4, 2.5, 3, 4):
//   - Alle Schreibzugriffe sind „einfache“ CORS-Anfragen (POST, nur Content-Type text/plain
//     oder gar keiner); Antworten immer mit `Access-Control-Allow-Origin: *`, `no-store`,
//     `nosniff` und JSON mit festen Fehlercodes (INBOX_ERROR_STATUS).
//   - `Content-Length` ist Pflicht, der Körper wird mitgezählt, bei Stillstand (30 s) bricht
//     die Anfrage ab. JSON-Körper höchstens 4 KiB, ein Teil höchstens 64 MiB.
//   - Ratenbegrenzung im Arbeitsspeicher, ohne IP-Adressen (RateLimiter).
//   - Das Ergebnis des Virenscans erfährt der Absender nie: der Store liefert für „sauber“
//     und „infiziert“ denselben öffentlichen Zustand.
//   - Keine Antwort enthält je den Inhalt einer eingegangenen Datei.
import type { IncomingMessage, ServerResponse } from 'http'
import {
  CHUNK_SERVER_MAX,
  INBOX_ERROR_STATUS,
  PROTOCOL_VERSION,
  type InboxErrorCode
} from '../einwurf/protocol'
import type { UploadOp } from './links'
import type { InboxStore } from './inbox-store'
import { INBOX_LIMITS, RateLimiter, type InboxAvailability } from './inbox-policy'

/** Größter JSON-Körper (`up`, `done`, `cancel`). */
export const JSON_BODY_MAX = 4096

/** Nach einer Ablehnung mit ungelesenem Körper: so viel und so lange noch verwerfen, bevor die Verbindung fällt. */
const LINGER_BYTES = 1024 * 1024
const LINGER_MS = 2000

export interface InboxHttpOptions {
  store: InboxStore
  /** Relay-Zustand `blocked` (Gerät gesperrt)? Als Funktion, weil er sich ändert. */
  isBlocked?: () => boolean
  /** Uhr; Standard `Date.now`. */
  now?: () => number
  /** Eigener Zähler (Tests); Standard ein neuer mit derselben Uhr. */
  limiter?: RateLimiter
  /** Stillstand im Anfragekörper in ms; Standard 30 s (Tests setzen weniger). */
  bodyStallMs?: number
  /** Nach jeder Änderung durch einen Absender (eröffnet, Teil, fertig, verworfen, Prüfung durch). */
  onChange?: (inboxId: string) => void
}

/** Was die Seite des Briefkastens braucht. */
export interface InboxPageData {
  title: string
  note: string
  availability: InboxAvailability
}

interface Ctx {
  req: IncomingMessage
  res: ServerResponse
  /** Körper der Anfrage ganz gelesen? Wenn nicht, schließt die Antwort die Verbindung (nach kurzem Auslaufen). */
  consumed: boolean
  /** Der Körper stand still: Verbindung nach der Antwort hart schließen. */
  stalled: boolean
}

/** Antwortkopf aller Briefkasten-Antworten. */
function baseHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*'
  }
}

export class InboxHttp {
  readonly limiter: RateLimiter
  private readonly store: InboxStore
  private readonly isBlocked: () => boolean
  private readonly stallMs: number
  private readonly onChange?: (inboxId: string) => void

  constructor(opts: InboxHttpOptions) {
    this.store = opts.store
    this.isBlocked = opts.isBlocked ?? (() => false)
    this.limiter = opts.limiter ?? new RateLimiter(opts.now ?? Date.now)
    this.stallMs = opts.bodyStallMs ?? INBOX_LIMITS.bodyStallMs
    this.onChange = opts.onChange
  }

  /** Daten für die Seite `/<T>` bzw. `/b/<B>`; `null` = es gibt diesen Briefkasten nicht. */
  pageData(inboxId: string): InboxPageData | null {
    const b = this.store.getInbox(inboxId)
    if (!b) return null
    const availability = this.store.status(inboxId, this.isBlocked()) ?? 'closed'
    return { title: b.title, note: b.note, availability }
  }

  /** Im Minutentakt aufrufen (räumt die Zähltabelle). */
  sweep(): void {
    this.limiter.sweep()
  }

  // --- GET …/e ------------------------------------------------------------------------------

  async handleInfo(req: IncomingMessage, res: ServerResponse, inboxId: string): Promise<void> {
    const ctx: Ctx = { req, res, consumed: !hasBody(req), stalled: false }
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return this.error(ctx, 'method', { allow: 'GET, HEAD' })
      const info = await this.store.getInfo(inboxId, { blocked: this.isBlocked() })
      if (!info) return this.error(ctx, 'not_found')
      this.json(ctx, 200, info)
    } catch {
      if (!res.headersSent) this.send(ctx, 500, baseHeaders(), JSON.stringify({ error: 'internal' }))
      else res.end()
    }
  }

  // --- …/up… ----------------------------------------------------------------------------------

  async handleUpload(req: IncomingMessage, res: ServerResponse, inboxId: string, op: UploadOp): Promise<void> {
    const ctx: Ctx = { req, res, consumed: !hasBody(req), stalled: false }
    try {
      await this.upload(ctx, inboxId, op)
    } catch {
      // Plattenfehler o. Ä.: nichts verraten.
      if (!res.headersSent) this.send(ctx, 500, baseHeaders(), JSON.stringify({ error: 'internal' }))
      else res.end()
    }
  }

  private async upload(ctx: Ctx, inboxId: string, op: UploadOp): Promise<void> {
    const { req } = ctx
    if (req.method === 'OPTIONS') return this.preflight(ctx)

    const wanted = op.action === 'state' ? 'GET' : 'POST'
    const methodOk = req.method === wanted || (op.action === 'state' && req.method === 'HEAD')
    if (!methodOk) return this.error(ctx, 'method', { allow: op.action === 'state' ? 'GET, HEAD, OPTIONS' : 'POST, OPTIONS' })

    // Nach zu vielen ungültigen Anfragen ruht alles eine Minute lang.
    const locked = this.limiter.lockedFor()
    if (locked > 0) return this.error(ctx, 'rate_limited', { retryAfterMs: locked })

    if (op.action === 'invalid') {
      this.limiter.noteInvalid()
      return this.error(ctx, 'not_found')
    }
    if (!this.store.getInbox(inboxId)) {
      this.limiter.noteInvalid()
      return this.error(ctx, 'not_found')
    }

    switch (op.action) {
      case 'open':
        return this.open(ctx, inboxId)
      case 'chunk':
        return this.chunk(ctx, inboxId, op)
      case 'state': {
        const r = await this.store.getUpload(inboxId, op.key)
        if (!r.ok) return this.failed(ctx, r)
        return this.json(ctx, 200, { offset: r.offset, state: r.state })
      }
      case 'done':
        return this.done(ctx, inboxId, op.key)
      case 'cancel':
        return this.cancel(ctx, inboxId, op.key)
    }
  }

  private async open(ctx: Ctx, inboxId: string): Promise<void> {
    const rate = this.limiter.allowUp(inboxId)
    if (!rate.ok) return this.error(ctx, 'rate_limited', { retryAfterMs: rate.retryAfterMs })
    const body = await this.readJson(ctx)
    if (!body.ok) return this.failed(ctx, body)
    const j = body.value
    if (j.v !== PROTOCOL_VERSION) {
      this.limiter.noteInvalid()
      return this.error(ctx, 'bad_request')
    }
    const r = await this.store.openUpload(inboxId, { name: j.name, size: j.size, note: j.note }, { blocked: this.isBlocked() })
    if (!r.ok) return this.failed(ctx, r)
    this.onChange?.(inboxId)
    this.json(ctx, 201, { u: r.u, offset: r.offset })
  }

  private async chunk(ctx: Ctx, inboxId: string, op: Extract<UploadOp, { action: 'chunk' }>): Promise<void> {
    if (this.isBlocked()) return this.error(ctx, 'blocked')
    const len = contentLength(ctx.req)
    if (len === null) return this.error(ctx, 'length_required')
    if (len === 'bad') {
      this.limiter.noteInvalid()
      return this.error(ctx, 'bad_request')
    }
    if (len < 1) {
      this.limiter.noteInvalid()
      return this.error(ctx, 'bad_request')
    }
    if (len > CHUNK_SERVER_MAX) return this.error(ctx, 'chunk_too_large')
    const r = await this.store.acceptChunk(inboxId, op.key, op.offset, op.hash, len, this.body(ctx))
    if (!r.ok) return this.failed(ctx, r)
    this.onChange?.(inboxId)
    this.json(ctx, 200, { offset: r.offset })
  }

  private async done(ctx: Ctx, inboxId: string, key: string): Promise<void> {
    if (this.isBlocked()) return this.error(ctx, 'blocked')
    const body = await this.readJson(ctx)
    if (!body.ok) return this.failed(ctx, body)
    const r = await this.store.finishUpload(inboxId, key, { size: body.value.size, sha256: body.value.sha256 })
    if (!r.ok) return this.failed(ctx, r)
    // Der Absender erfährt nur „fertig“ oder „wird geprüft“, nie das Ergebnis des Virenscans.
    this.onChange?.(inboxId)
    void r.settled.then(() => this.onChange?.(inboxId))
    if (r.state === 'done') return this.json(ctx, 200, { state: 'done' })
    this.json(ctx, 202, { state: 'checking' })
  }

  private async cancel(ctx: Ctx, inboxId: string, key: string): Promise<void> {
    const body = await this.readJson(ctx, { optional: true })
    if (!body.ok) return this.failed(ctx, body)
    const r = await this.store.cancelUpload(inboxId, key)
    if (!r.ok) return this.failed(ctx, r)
    this.onChange?.(inboxId)
    this.json(ctx, 200, { state: 'cancelled' })
  }

  // --- Körper lesen ------------------------------------------------------------------------------

  /** Kleiner JSON-Körper (höchstens 4 KiB, Content-Length Pflicht, mit Stillstandsgrenze). */
  private async readJson(
    ctx: Ctx,
    opts: { optional?: boolean } = {}
  ): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; code: InboxErrorCode }> {
    const len = contentLength(ctx.req)
    if (len === null) return { ok: false, code: 'length_required' }
    if (len === 'bad') return this.invalid('bad_request')
    if (len > JSON_BODY_MAX) return { ok: false, code: 'too_large' }
    const parts: Buffer[] = []
    let count = 0
    try {
      for await (const piece of this.body(ctx)) {
        count += piece.length
        if (count > JSON_BODY_MAX) return { ok: false, code: 'too_large' }
        parts.push(Buffer.from(piece))
      }
    } catch {
      return { ok: false, code: ctx.stalled ? 'stalled' : 'bad_request' }
    }
    if (count !== len) return this.invalid('bad_request')
    if (count === 0 && opts.optional) return { ok: true, value: {} }
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))
      const value: unknown = JSON.parse(text)
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return this.invalid('bad_request')
      return { ok: true, value: value as Record<string, unknown> }
    } catch {
      return this.invalid('bad_request')
    }
  }

  /** Gezählt wird beim Antworten (`failed`), nicht hier, sonst zählt eine kaputte Anfrage doppelt. */
  private invalid(code: InboxErrorCode): { ok: false; code: InboxErrorCode } {
    return { ok: false, code }
  }

  /**
   * Körper als Strom. Wartet höchstens `stallMs` auf das nächste Stück; danach endet der
   * Strom mit einem Fehler (der Store wertet das als „stalled“). Die Verbindung bleibt
   * dabei offen, damit die Antwort noch hinausgeht (`destroyOnReturn: false`).
   */
  private body(ctx: Ctx): AsyncIterable<Uint8Array> {
    const it = ctx.req.iterator({ destroyOnReturn: false })
    const stallMs = this.stallMs
    return {
      [Symbol.asyncIterator]: () => ({
        async next(): Promise<IteratorResult<Uint8Array>> {
          let timer: ReturnType<typeof setTimeout> | undefined
          const stall = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('stalled')), stallMs)
          })
          const pending = it.next()
          pending.catch(() => undefined)
          try {
            const r = (await Promise.race([pending, stall])) as IteratorResult<Uint8Array>
            if (r.done) ctx.consumed = true
            return r
          } catch (e) {
            if ((e as Error).message === 'stalled') ctx.stalled = true
            throw e
          } finally {
            clearTimeout(timer)
          }
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          return { done: true, value: undefined }
        }
      })
    }
  }

  // --- Antworten ------------------------------------------------------------------------------

  private preflight(ctx: Ctx): void {
    ctx.res.writeHead(204, {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600'
    })
    this.end(ctx)
  }

  /** Fehler aus dem Store oder dem Körper-Lesen. Zähler für ungültige Anfragen bei „unbekannt“ und „fehlerhaft“. */
  private failed(ctx: Ctx, f: { code: InboxErrorCode; offset?: number }): void {
    if (f.code === 'not_found' || f.code === 'bad_request') this.limiter.noteInvalid()
    this.error(ctx, f.code, { offset: f.offset })
  }

  private error(
    ctx: Ctx,
    code: InboxErrorCode,
    extra: { offset?: number; retryAfterMs?: number; allow?: string } = {}
  ): void {
    const body: Record<string, unknown> = { error: code }
    if (extra.offset !== undefined) body.offset = extra.offset
    const headers = baseHeaders()
    if (extra.retryAfterMs !== undefined) headers['Retry-After'] = String(Math.max(1, Math.ceil(extra.retryAfterMs / 1000)))
    if (extra.allow) headers.Allow = extra.allow
    this.send(ctx, INBOX_ERROR_STATUS[code], headers, JSON.stringify(body))
  }

  private json(ctx: Ctx, status: number, body: unknown): void {
    this.send(ctx, status, baseHeaders(), JSON.stringify(body))
  }

  private send(ctx: Ctx, status: number, headers: Record<string, string>, text: string): void {
    const { req, res } = ctx
    if (!ctx.consumed) headers.Connection = 'close'
    headers['Content-Length'] = String(Buffer.byteLength(text))
    res.writeHead(status, headers)
    if (req.method === 'HEAD') res.end()
    else res.end(text)
    this.afterResponse(ctx)
  }

  private end(ctx: Ctx): void {
    ctx.res.end()
    this.afterResponse(ctx)
  }

  /** Ungelesener Körper: noch kurz auslaufen lassen (sonst kann der Absender die Antwort nicht lesen), dann schließen. */
  private afterResponse(ctx: Ctx): void {
    if (ctx.consumed) return
    const { req, res } = ctx
    if (ctx.stalled) {
      res.once('finish', () => req.socket?.destroy())
      return
    }
    let n = 0
    req.on('data', (c: Buffer) => {
      n += c.length
      if (n > LINGER_BYTES) req.destroy()
    })
    req.on('error', () => undefined)
    req.resume()
    const t = setTimeout(() => req.destroy(), LINGER_MS)
    t.unref?.()
    req.once('close', () => clearTimeout(t))
  }
}

function hasBody(req: IncomingMessage): boolean {
  const cl = req.headers['content-length']
  return req.headers['transfer-encoding'] !== undefined || (cl !== undefined && cl !== '0')
}

/**
 * `Content-Length` als Zahl; `null` = fehlt (oder `Transfer-Encoding`, das wir nicht
 * annehmen), `'bad'` = keine gültige Zahl.
 */
function contentLength(req: IncomingMessage): number | null | 'bad' {
  if (req.headers['transfer-encoding'] !== undefined) return null
  const raw = req.headers['content-length']
  if (raw === undefined) return null
  if (!/^[0-9]{1,16}$/.test(raw)) return 'bad'
  const n = Number(raw)
  return Number.isSafeInteger(n) ? n : 'bad'
}
