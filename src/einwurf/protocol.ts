// Protokoll des Einwurfs (Briefkasten): alles, was Skript im Browser UND App-Server
// gleich verstehen müssen und nicht von URL-Pfaden abhängt. Rein: kein DOM, kein Node.
// Die Pfadmuster kommen später in links.ts, damit es dort nur EINE Stelle für Pfade gibt.

export const PROTOCOL_VERSION = 1

const KiB = 1024
const MiB = 1024 * KiB

// --- Teilgrößen ---------------------------------------------------------------------

/** Kleinster Teil: darunter frisst der Aufwand je Anfrage den Nutzen. */
export const CHUNK_MIN = 256 * KiB
/** Startgröße: klein genug, um auf einer schwachen Leitung schnell das erste Ergebnis zu sehen. */
export const CHUNK_START = 1 * MiB
/**
 * Größter Teil, den das Skript sendet. Ein Teil muss in einer Anfrage durch den
 * Tunnel; Cloudflare nennt allgemein 100 MB als Körpergrenze, und je kleiner ein
 * Teil, desto weniger geht bei einem Abbruch verloren.
 */
export const CHUNK_MAX = 32 * MiB
/** Was der Server höchstens annimmt (Spielraum für andere Clients); darüber 413. */
export const CHUNK_SERVER_MAX = 64 * MiB
/** Ein Teil soll rund so lange dauern. */
export const CHUNK_TARGET_MS = 4000

/**
 * Nächste Teilgröße. Nach einem Fehler wird halbiert. Nach Erfolg richtet sich die Größe
 * nach der Dauer: war der Teil in weniger als der halben Zielzeit durch, würde das
 * doppelte noch ins Ziel passen, also verdoppeln; dauerte er mehr als das Doppelte, ist
 * die Leitung langsamer als gedacht, dann halbieren (sonst hängt ein Abbruch zu teuer).
 * `serverMax` ist die Obergrenze aus der Auskunft des Servers.
 */
export function nextChunkSize(
  current: number,
  result: { ok: boolean; ms: number },
  serverMax: number = CHUNK_MAX
): number {
  const cap = Math.max(CHUNK_MIN, Math.min(CHUNK_MAX, CHUNK_SERVER_MAX, Math.floor(serverMax) || CHUNK_MAX))
  let next = current
  if (!result.ok) next = Math.floor(current / 2)
  else if (result.ms < CHUNK_TARGET_MS / 2) next = current * 2
  else if (result.ms > CHUNK_TARGET_MS * 2) next = Math.floor(current / 2)
  return Math.max(CHUNK_MIN, Math.min(cap, next))
}

// --- Wiederholplan ---------------------------------------------------------------------

export const RETRY_FIRST_MS = 2000
export const RETRY_CAP_MS = 60_000
/** Nach so langer Dauerstörung nur noch seltene Versuche. */
export const RETRY_SLOW_AFTER_MS = 10 * 60_000
export const RETRY_SLOW_EVERY_MS = 5 * 60_000
/** Danach gibt das Skript auf; weiter geht es nur per Knopf. */
export const RETRY_STOP_AFTER_MS = 2 * 60 * 60_000

export type RetryStep = { action: 'wait'; delayMs: number } | { action: 'stop' }

/**
 * Wie lange das Skript nach einem Netzfehler wartet. `attempt` zählt die
 * Fehlversuche seit dem letzten Erfolg (0 = erster), `elapsedMs` die Zeit seit dem
 * ersten Fehler dieser Störung. Der gedeckelte Rhythmus schont auch den Relay, der
 * bei jedem Neuversuch die Tunnel-Adresse neu auskunftet.
 */
export function retryStep(attempt: number, elapsedMs: number): RetryStep {
  if (elapsedMs >= RETRY_STOP_AFTER_MS) return { action: 'stop' }
  if (elapsedMs >= RETRY_SLOW_AFTER_MS) return { action: 'wait', delayMs: RETRY_SLOW_EVERY_MS }
  const a = Math.max(0, Math.min(20, Math.floor(attempt) || 0))
  return { action: 'wait', delayMs: Math.min(RETRY_CAP_MS, RETRY_FIRST_MS * 2 ** a) }
}

// --- Formate ---------------------------------------------------------------------------

const BASE62_RE = /^[A-Za-z0-9]+$/

/** Nur base62, genau `length` Zeichen. Jede ID wird hiermit geprüft, bevor sie in einen Pfad kommt. */
export function isBase62(s: unknown, length: number): s is string {
  return typeof s === 'string' && s.length === length && BASE62_RE.test(s)
}

export const INBOX_ID_LENGTH = 10
export const ENTRY_ID_LENGTH = 10
export const UPLOAD_KEY_LENGTH = 22

export function isInboxId(s: unknown): s is string {
  return isBase62(s, INBOX_ID_LENGTH)
}

export function isEntryId(s: unknown): s is string {
  return isBase62(s, ENTRY_ID_LENGTH)
}

/** Zufallsschlüssel `U` eines Uploads: 22 Zeichen base62 (rund 131 Bit). */
export function isUploadKey(s: unknown): s is string {
  return isBase62(s, UPLOAD_KEY_LENGTH)
}

/** Hash eines Teils im Pfad: SHA-256, base64url ohne Füllzeichen, 43 Zeichen (das letzte Zeichen trägt nur 4 Bit). */
export function isChunkHash(s: unknown): s is string {
  return typeof s === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(s)
}

const HEX64_RE = /^[0-9a-f]{64}$/

/**
 * Hash der ganzen Datei aus der Abschluss-Anfrage. Erlaubt sind Hex (64 Zeichen) und
 * base64url (43 Zeichen); die Antwort ist immer klein geschriebenes Hex oder null.
 */
export function normalizeSha256(s: unknown): string | null {
  if (typeof s !== 'string') return null
  if (HEX64_RE.test(s.toLowerCase()) && s.length === 64) return s.toLowerCase()
  if (isChunkHash(s)) return base64urlToHex(s)
  return null
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

function base64urlToHex(s: string): string {
  const bytes: number[] = []
  let acc = 0
  let bits = 0
  for (const ch of s) {
    acc = (acc << 6) | B64URL.indexOf(ch)
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes.push((acc >> bits) & 255)
      acc &= (1 << bits) - 1
    }
  }
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join('')
}

// --- Auskunft ---------------------------------------------------------------------------

export interface InboxInfo {
  v: number
  app: 'Foldwing'
  kind: 'inbox'
  open: boolean
  reason?: string
  title: string
  maxFileBytes: number
  freeBytes: number
  filesLeft: number
  chunkMax: number
  /**
   * Füllstand für den Balken im Einwurf. Optional und ohne neue Protokollversion: eine
   * ältere App kennt die Felder nicht, ein älteres Skript ignoriert sie. Nur Summen,
   * keine Dateinamen, keine Größen einzelner Dateien, keine Zeitpunkte.
   */
  usedBytes?: number
  maxTotalBytes?: number
  fileCount?: number
}

/** Längen aus dem Plan; die Auskunft darf großzügig mehr UTF-16-Einheiten haben (Emojis zählen doppelt). */
export const MAX_TITLE_CHARS = 80
export const MAX_NOTE_CHARS = 500
export const MAX_FILENAME_CHARS = 200
export const MAX_UPLOAD_NOTE_CHARS = 300

function isCount(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
}

/**
 * Strenge Prüfung der Auskunft von `/<T>/e`. Das Skript glaubt dem Server nichts,
 * was nicht ins Muster passt: falsche Typen, fehlende Felder, fremde Version oder
 * Kennung -> `null`. Unbekannte Zusatzfelder werden ignoriert (spätere Versionen
 * dürfen Felder ergänzen), nicht durchgereicht.
 */
export function parseInboxInfo(raw: unknown): InboxInfo | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (o.v !== PROTOCOL_VERSION) return null
  if (o.app !== 'Foldwing' || o.kind !== 'inbox') return null
  if (typeof o.open !== 'boolean') return null
  if (typeof o.title !== 'string' || o.title.length > MAX_TITLE_CHARS * 2) return null
  if (!isCount(o.maxFileBytes) || !isCount(o.freeBytes) || !isCount(o.filesLeft)) return null
  if (!isCount(o.chunkMax) || o.chunkMax < 1) return null
  let reason: string | undefined
  if (o.reason !== undefined) {
    if (typeof o.reason !== 'string' || o.reason.length > 64) return null
    reason = o.reason
  }
  const info: InboxInfo = {
    v: PROTOCOL_VERSION,
    app: 'Foldwing',
    kind: 'inbox',
    open: o.open,
    title: o.title,
    maxFileBytes: o.maxFileBytes,
    freeBytes: o.freeBytes,
    filesLeft: o.filesLeft,
    // Nie mehr, als das Skript selbst je sendet.
    chunkMax: Math.min(o.chunkMax, CHUNK_MAX)
  }
  if (reason !== undefined) info.reason = reason
  // Alles oder nichts: ein halber Füllstand ergäbe einen falschen Balken.
  if (isCount(o.usedBytes) && isCount(o.maxTotalBytes) && isCount(o.fileCount) && o.maxTotalBytes > 0) {
    info.usedBytes = o.usedBytes
    info.maxTotalBytes = o.maxTotalBytes
    info.fileCount = o.fileCount
  }
  return info
}

// --- Herkunft ----------------------------------------------------------------------------

const TUNNEL_ORIGIN_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/

/**
 * Darf das Skript Teile an diese Herkunft schicken? Nur an einen Quick Tunnel oder
 * an die eigene Herkunft des Dokuments (Direktbetrieb, Tests). Alles andere, auch
 * `api.trycloudflare.com`-artige Mehrfach-Label und fremde Ports, ist abgelehnt.
 * `origin` ist das Ergebnis von `tunnelOrigin()` bzw. `new URL(...).origin`.
 */
export function isAllowedUploadOrigin(origin: string, documentOrigin: string): boolean {
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return false
  if (TUNNEL_ORIGIN_RE.test(origin)) return true
  return typeof documentOrigin === 'string' && documentOrigin !== 'null' && origin === documentOrigin
}

/**
 * Herkunft aus der Adresse nach der Weiterleitung (`response.url`), nur wenn sie
 * erlaubt ist. Zugangsdaten, Pfade und Ports werden nicht erwartet, aber hier auch
 * nicht gebraucht: zurück kommt nur die Herkunft.
 */
export function tunnelOrigin(responseUrl: string, documentOrigin: string): string | null {
  let u: URL
  try {
    u = new URL(responseUrl)
  } catch {
    return null
  }
  if (u.username !== '' || u.password !== '') return null
  return isAllowedUploadOrigin(u.origin, documentOrigin) ? u.origin : null
}

// --- Fehlercodes ----------------------------------------------------------------------------

/** HTTP-Status je Fehlercode. Die Codes sind Protokoll: das Skript verzweigt darauf. */
export const INBOX_ERROR_STATUS = {
  bad_request: 400,
  auth_required: 401, // für ein späteres Kennwort freigehalten, v1 sendet es nie
  closed: 403,
  expired: 403,
  blocked: 403,
  not_found: 404,
  method: 405,
  stalled: 408,
  offset: 409,
  too_many_files: 409,
  state: 409,
  incomplete: 409,
  length_required: 411,
  too_large: 413,
  chunk_too_large: 413,
  hash: 422,
  final: 422,
  rate_limited: 429,
  busy: 429,
  no_space: 507
} as const

export type InboxErrorCode = keyof typeof INBOX_ERROR_STATUS

export function isInboxErrorCode(x: unknown): x is InboxErrorCode {
  return typeof x === 'string' && Object.prototype.hasOwnProperty.call(INBOX_ERROR_STATUS, x)
}

// --- CSP ---------------------------------------------------------------------------------------

/**
 * Header der Einwurf-Seite im Sandbox-iframe. EINE Konstante: App und `_headers` des
 * Relays müssen sie wortgleich tragen, ein Test vergleicht beides. Kein WebAssembly,
 * kein Worker, kein `blob:`, kein `unsafe-*`.
 */
export function einwurfCsp(origins: readonly string[] = []): string {
  return `sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'self'; connect-src ${["'self'", ...origins].join(' ')} https://*.trycloudflare.com; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`
}

/**
 * Ohne zusätzliche Adressen (App). Der Relay trägt in `_headers` dazu seine eigenen
 * Adressen ein (`RELAY_PAGE_ORIGINS` in src/viewer/formats.ts): WebKit lässt `'self'` in
 * der Sandbox auf nichts passen, die Auskunft `/<T>/e` an foldwing.online wäre dort gesperrt.
 */
export const EINWURF_CSP = einwurfCsp()
