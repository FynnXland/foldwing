// Reine Logik des Einwurf-Skripts: Hash lesen, Pfade bauen, Texte, Größenformat.
// Kein DOM, kein Node; main.ts und upload.ts bauen darauf auf, die Tests laufen in Node.
import { formatBytesDe } from './bytes'
import { isBase62, isInboxId, INBOX_ID_LENGTH, PROTOCOL_VERSION } from './protocol'

/** Geräte-ID (8) + Briefkasten-ID (10): das Token `T` der Relay-Familie. */
const RELAY_TOKEN_LENGTH = 8 + INBOX_ID_LENGTH

export interface EinwurfTarget {
  family: 'relay' | 'direct'
  /** Relay: T; direkt: nur die Briefkasten-ID. */
  token: string
}

/**
 * `#v=1&t=<T>` (Relay) oder `#v=1&t=<B>&f=b` (direkt). Alles andere -> null. Das Token
 * kommt aus der Adresse und wird deshalb streng auf base62 und feste Länge geprüft,
 * bevor es in einen Pfad gelangt.
 */
export function parseEinwurfHash(hash: string): EinwurfTarget | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  if (raw.length > 200) return null
  const params = new URLSearchParams(raw)
  if (params.get('v') !== String(PROTOCOL_VERSION)) return null
  const t = params.get('t')
  const f = params.get('f')
  if (f === 'b') return isInboxId(t) ? { family: 'direct', token: t } : null
  if (f !== null) return null
  return isBase62(t, RELAY_TOKEN_LENGTH) ? { family: 'relay', token: t } : null
}

export interface EinwurfPaths {
  info: string
  up: string
  state(u: string): string
  chunk(u: string, offset: number, hash: string): string
  done(u: string): string
  cancel(u: string): string
}

/** Pfade beider Familien (Bauplan 2.2); passen zu `directInboxLinks` und `relayInboxLinks`. */
export function einwurfPaths(target: EinwurfTarget): EinwurfPaths {
  const base = target.family === 'direct' ? `/b/${target.token}` : `/${target.token}`
  return {
    info: `${base}/e`,
    up: `${base}/up`,
    state: (u) => `${base}/up/${u}`,
    chunk: (u, offset, hash) => `${base}/up/${u}/${offset}/${hash}`,
    done: (u) => `${base}/up/${u}/done`,
    cancel: (u) => `${base}/up/${u}/cancel`
  }
}

// --- Texte ----------------------------------------------------------------------------

/** Größe für Menschen: „12,4 MB“ (gerechnet in 1024er-Schritten). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '–'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  const digits = i === 0 || v >= 100 ? 0 : v >= 10 ? 1 : 2
  return `${v.toFixed(digits).replace('.', ',')} ${units[i]}`
}

/** Füllstandszeile: „4,5 MB von 100,0 GB belegt · 3 Dateien“ (Format wie der Balken der App-Karte). */
export function usageText(usedBytes: number, maxTotalBytes: number, fileCount: number): string {
  const files = fileCount === 1 ? '1 Datei' : `${fileCount} Dateien`
  return `${formatBytesDe(usedBytes)} von ${formatBytesDe(maxTotalBytes)} belegt · ${files}`
}

/** Anteil für den Balken, 0 bis 100. */
export function usagePercent(usedBytes: number, maxTotalBytes: number): number {
  if (maxTotalBytes <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((usedBytes / maxTotalBytes) * 100)))
}

/** Kleine Zeile unter dem Knopf. */
export function leftText(freeBytes: number, filesLeft: number): string {
  if (freeBytes <= 0 || filesLeft <= 0) return 'Der Briefkasten ist voll.'
  return `Du kannst mehrere auf einmal schicken. Noch ${formatBytesDe(freeBytes)} frei.`
}

export interface Room {
  maxFileBytes: number
  freeBytes: number
  filesLeft: number
}

/**
 * Passt die Datei noch hinein? Die Grenze gilt für alle Dateien zusammen (`freeBytes`),
 * nicht je Datei; `maxFileBytes` greift nur, wenn der Besitzer ein engeres Limit je Datei
 * gesetzt hat. Das Skript prüft vorab, damit der Absender nicht erst hochlädt und dann
 * abgewiesen wird; der Server entscheidet trotzdem noch einmal.
 */
export function precheckCode(size: number, room: Room | null): 'empty' | 'too_large' | 'no_space' | 'too_many_files' | null {
  if (size < 1) return 'empty'
  if (!room) return null
  if (room.filesLeft <= 0) return 'too_many_files'
  if (room.freeBytes <= 0) return 'no_space'
  if (size > room.maxFileBytes && room.maxFileBytes < room.freeBytes) return 'too_large'
  if (size > room.freeBytes) return 'no_space'
  return null
}

/** Warum der Briefkasten gerade nichts annimmt (Feld `reason` der Auskunft). */
export function closedText(reason: string | undefined): string {
  if (reason === 'expired') return 'Dieser Briefkasten ist abgelaufen.'
  if (reason === 'blocked') return 'Dieser Link ist gesperrt.'
  return 'Dieser Briefkasten nimmt gerade nichts an.'
}

/** Was der Absender liest, wenn eine Datei abgelehnt wird. Nie ein Scan-Ergebnis. */
export function rejectText(code: string, ctx: { maxFileBytes?: number; freeBytes?: number } = {}): string {
  switch (code) {
    case 'too_large':
      return ctx.maxFileBytes ? `Die Datei ist zu groß. Höchstens ${formatBytes(ctx.maxFileBytes)} pro Datei.` : 'Die Datei ist zu groß.'
    case 'no_space':
      return ctx.freeBytes && ctx.freeBytes > 0
        ? `Passt nicht mehr rein. Im Briefkasten ist noch ${formatBytesDe(ctx.freeBytes)} frei.`
        : 'Der Briefkasten ist voll.'
    case 'too_many_files':
      return 'Der Briefkasten ist voll.'
    case 'closed':
      return 'Dieser Briefkasten nimmt gerade nichts mehr an.'
    case 'expired':
      return 'Dieser Briefkasten ist abgelaufen.'
    case 'blocked':
      return 'Dieser Link ist gesperrt.'
    case 'empty':
      return 'Die Datei ist leer.'
    case 'unreadable':
      return 'Die Datei lässt sich nicht lesen. Ordner gehen nicht, pack sie vorher in eine ZIP-Datei.'
    case 'final':
      return 'Kam nicht heil an, bitte noch mal.'
    case 'hash':
      return 'Kam nicht heil an, bitte noch mal.'
    default:
      return 'Das hat nicht geklappt. Versuch es bitte noch mal.'
  }
}

export function progressPercent(sent: number, size: number): number {
  if (size <= 0) return 100
  return Math.max(0, Math.min(100, Math.floor((sent / size) * 100)))
}

/** „in 12 Sekunden“, „in 3 Minuten“ für die Wartezeit nach einem Netzfehler. */
export function waitText(delayMs: number): string {
  const s = Math.max(1, Math.round(delayMs / 1000))
  if (s < 90) return `${s} ${s === 1 ? 'Sekunde' : 'Sekunden'}`
  const m = Math.round(s / 60)
  return `${m} ${m === 1 ? 'Minute' : 'Minuten'}`
}

// --- Zustand einer Datei in der Liste ------------------------------------------------------------

export type ItemState =
  | { kind: 'waiting' }
  | { kind: 'sending'; sent: number; size: number }
  | { kind: 'lost'; delayMs: number }
  | { kind: 'checking' }
  | { kind: 'done' }
  | { kind: 'rejected'; code: string; ctx?: { maxFileBytes?: number; freeBytes?: number } }
  | { kind: 'stopped' }
  | { kind: 'cancelled' }

export interface ItemView {
  text: string
  /** 0 bis 100 für den Balken, `null` = kein Balken. */
  percent: number | null
  /** Welche Knöpfe dazu gehören. */
  action: 'cancel' | 'resume' | 'retry' | null
}

/** Texte und Knöpfe je Zustand. Der Absender liest nie ein Scan-Ergebnis, nur „Angekommen“. */
export function itemView(s: ItemState): ItemView {
  switch (s.kind) {
    case 'waiting':
      return { text: 'Wartet', percent: null, action: 'cancel' }
    case 'sending':
      return { text: `${progressPercent(s.sent, s.size)} %`, percent: progressPercent(s.sent, s.size), action: 'cancel' }
    case 'lost':
      return {
        text: `Die Verbindung ist weg. Neuer Versuch in ${waitText(s.delayMs)}.`,
        percent: null,
        action: 'cancel'
      }
    case 'checking':
      return { text: 'Gleich angekommen …', percent: 100, action: null }
    case 'done':
      return { text: 'Angekommen', percent: null, action: null }
    case 'rejected':
      return { text: rejectText(s.code, s.ctx), percent: null, action: RETRYABLE.has(s.code) ? 'retry' : null }
    case 'stopped':
      return { text: 'Die Verbindung blieb zu lange weg. Das Senden ist angehalten.', percent: null, action: 'resume' }
    case 'cancelled':
      return { text: 'Abgebrochen', percent: null, action: null }
  }
}

/** Bei diesen Ablehnungen kann ein zweiter Versuch gleich sinnvoll sein. */
const RETRYABLE: ReadonlySet<string> = new Set(['final', 'hash', 'bad_request', 'not_found', 'unreadable', 'internal'])

/** Was nach Abschluss der Warteschlange oben steht. */
export function summaryText(items: readonly ItemState[]): string {
  if (items.length === 0) return ''
  const done = items.filter((i) => i.kind === 'done').length
  const open = items.filter((i) => i.kind === 'waiting' || i.kind === 'sending' || i.kind === 'lost' || i.kind === 'checking').length
  const stopped = items.some((i) => i.kind === 'stopped')
  if (open > 0) return `${done} von ${items.length} angekommen. Lass die Seite offen, bis alles angekommen ist.`
  if (stopped) return 'Das Senden ist angehalten. Drück „Weiter“, wenn die Verbindung wieder da ist.'
  if (done === items.length) return items.length === 1 ? 'Angekommen. Danke dir!' : 'Alles angekommen. Danke dir!'
  return `${done} von ${items.length} angekommen.`
}
