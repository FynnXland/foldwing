// Prüfung aller Eingaben des Renderers für `inbox:*` und die Gestalt der Antworten.
// Der Renderer gilt als feindlich: nur IDs, Zahlen aus festen Mengen und bereinigter Text
// kommen durch, nie Pfade. Rein und elektronfrei (tests/inbox-ipc.test.ts).
import { isAbsolute, join, resolve, sep } from 'path'
import { isEntryId, isInboxId, MAX_NOTE_CHARS, MAX_TITLE_CHARS } from '../einwurf/protocol'
import { cleanText } from './inbox-names'
import { INBOX_LIMITS, INBOX_TTL_CHOICES_MS, type InboxAvailability } from './inbox-policy'

const GiB = 1024 ** 3

export type Parsed<T> = { ok: true; value: T } | { ok: false }

const bad = { ok: false } as const
const good = <T>(value: T): Parsed<T> => ({ ok: true, value })

function isRec(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

/** Eingabelänge, ab der Text gar nicht erst bereinigt wird (Schutz vor Riesenstrings). */
const RAW_TEXT_MAX = 4096

function text(x: unknown, max: number): Parsed<string> {
  if (typeof x !== 'string' || x.length > RAW_TEXT_MAX) return bad
  return good(cleanText(x, max))
}

/** Ablauf nur aus den festen Wahlmöglichkeiten: 24 h, 7 Tage, 30 Tage oder `null` („bis ich schließe“). */
export function parseTtl(x: unknown): Parsed<number | null> {
  if (x === null) return good(null)
  if (typeof x === 'number' && INBOX_TTL_CHOICES_MS.includes(x)) return good(x)
  return bad
}

/** Gesamtgröße: ganze GiB von 1 bis 100, in Bytes. (Die Oberfläche sagt „GB“, gerechnet wird 1024³.) */
export function parseGib(x: unknown): Parsed<number> {
  if (typeof x !== 'number' || !Number.isInteger(x)) return bad
  const bytes = x * GiB
  if (bytes < INBOX_LIMITS.minTotalBytes || bytes > INBOX_LIMITS.maxTotalBytes) return bad
  return good(bytes)
}

export function parseInboxIdArg(x: unknown): Parsed<string> {
  return isInboxId(x) ? good(x) : bad
}

/** `{ id }` -> Briefkasten-ID. */
export function parseIdArg(raw: unknown): Parsed<string> {
  return isRec(raw) ? parseInboxIdArg(raw.id) : bad
}

export interface CreateArgs {
  title: string
  note: string
  /** `null` = ohne Ablauf (nur auf ausdrücklichen Wunsch). */
  ttlMs: number | null
  /** Gesamtgröße in Bytes; die Größe je Datei ist gleich groß. */
  maxBytes: number
}

/** `{ title?, note?, ttlMs?, maxGiB? }`; was fehlt, kommt aus den Standardwerten der Einstellungen. */
export function parseCreate(raw: unknown, defaults: { ttlMs: number; maxBytes: number }): Parsed<CreateArgs> {
  if (!isRec(raw)) return bad
  const title = raw.title === undefined ? good('') : text(raw.title, MAX_TITLE_CHARS)
  const note = raw.note === undefined ? good('') : text(raw.note, MAX_NOTE_CHARS)
  if (!title.ok || !note.ok) return bad
  let ttlMs: number | null = defaults.ttlMs
  if ('ttlMs' in raw && raw.ttlMs !== undefined) {
    const t = parseTtl(raw.ttlMs)
    if (!t.ok) return bad
    ttlMs = t.value
  }
  let maxBytes = defaults.maxBytes
  if (raw.maxGiB !== undefined) {
    const g = parseGib(raw.maxGiB)
    if (!g.ok) return bad
    maxBytes = g.value
  }
  return good({ title: title.value, note: note.value, ttlMs, maxBytes })
}

export interface UpdateArgs {
  id: string
  title?: string
  note?: string
  /** Neuer Ablauf ab jetzt; `null` = ohne Ablauf. Fehlt das Feld, bleibt er. */
  ttlMs?: number | null
  maxBytes?: number
}

export function parseUpdate(raw: unknown): Parsed<UpdateArgs> {
  if (!isRec(raw)) return bad
  const id = parseInboxIdArg(raw.id)
  if (!id.ok) return bad
  const out: UpdateArgs = { id: id.value }
  if (raw.title !== undefined) {
    const t = text(raw.title, MAX_TITLE_CHARS)
    if (!t.ok) return bad
    out.title = t.value
  }
  if (raw.note !== undefined) {
    const n = text(raw.note, MAX_NOTE_CHARS)
    if (!n.ok) return bad
    out.note = n.value
  }
  if (raw.ttlMs !== undefined) {
    const t = parseTtl(raw.ttlMs)
    if (!t.ok) return bad
    out.ttlMs = t.value
  }
  if (raw.maxGiB !== undefined) {
    const g = parseGib(raw.maxGiB)
    if (!g.ok) return bad
    out.maxBytes = g.value
  }
  return good(out)
}

export interface RenewArgs {
  id: string
  /** `undefined` = Standard des Speichers (7 Tage). */
  ttlMs?: number | null
}

export function parseRenew(raw: unknown): Parsed<RenewArgs> {
  if (!isRec(raw)) return bad
  const id = parseInboxIdArg(raw.id)
  if (!id.ok) return bad
  if (raw.ttlMs === undefined) return good({ id: id.value })
  const t = parseTtl(raw.ttlMs)
  return t.ok ? good({ id: id.value, ttlMs: t.value }) : bad
}

export interface EntryRef {
  inboxId: string
  entryId: string
}

/** `{ inboxId, entryId }`. */
export function parseEntryRef(raw: unknown): Parsed<EntryRef> {
  if (!isRec(raw) || !isInboxId(raw.inboxId) || !isEntryId(raw.entryId)) return bad
  return good({ inboxId: raw.inboxId, entryId: raw.entryId })
}

/** `{ inboxId, entryId, removeFile? }`; die Datei bleibt, wenn `removeFile` nicht ausdrücklich `true` ist. */
export function parseEntryDelete(raw: unknown): Parsed<EntryRef & { removeFile: boolean }> {
  const ref = parseEntryRef(raw)
  if (!ref.ok) return bad
  const rm = (raw as Record<string, unknown>).removeFile
  if (rm !== undefined && typeof rm !== 'boolean') return bad
  return good({ ...ref.value, removeFile: rm === true })
}

/** Liegt `file` echt unterhalb von `base` (nicht gleich, kein `..`-Trick)? */
export function isInsideDir(base: string, file: string): boolean {
  const b = resolve(base)
  const f = resolve(file)
  return f !== b && f.startsWith(b + sep)
}

/** Zielordner: die Einstellung, wenn absolut, sonst `<Downloads>/Foldwing`. */
export function resolveInboxDir(configured: string, downloadsDir: string): string {
  const c = typeof configured === 'string' ? configured.trim() : ''
  return c !== '' && isAbsolute(c) ? resolve(c) : join(downloadsDir, 'Foldwing')
}

// --- Antworten -------------------------------------------------------------------------------

export interface EntryView {
  id: string
  name: string
  /** Name auf der Platte (kann „.eingang“ tragen). */
  diskName: string
  size: number
  sha256: string
  startedAt: number
  receivedAt?: number
  note?: string
  state: 'receiving' | 'checking' | 'ready' | 'infected' | 'failed'
  scan: 'pending' | 'clean' | 'unscanned' | 'infected'
  /** Programm: ausführbar, hat keinen „Öffnen“-Knopf. */
  risky: boolean
  /** Bytes angekommen (nur beim Empfang). */
  received?: number
  failReason?: string
}

export interface InboxView {
  id: string
  title: string
  note: string
  url: string
  createdAt: number
  expiresAt: number | null
  closedAt?: number
  availability: InboxAvailability
  limits: { maxTotalBytes: number; maxFileBytes: number; maxFiles: number }
  usage: { usedBytes: number; fileCount: number; running: number }
  entries: EntryView[]
}

interface EntryLike {
  id: string
  name: string
  diskName: string
  size: number
  sha256: string
  startedAt: number
  receivedAt?: number
  note?: string
  state: EntryView['state']
  scan: EntryView['scan']
  risky: boolean
  failReason?: string
  upload?: { committed: number }
}

/** Nur die Felder, die die Oberfläche braucht: nie `root`, nie `upload.keyHash`. */
export function toEntryView(e: EntryLike): EntryView {
  const v: EntryView = {
    id: e.id,
    name: e.name,
    diskName: e.diskName,
    size: e.size,
    sha256: e.sha256,
    startedAt: e.startedAt,
    state: e.state,
    scan: e.scan,
    risky: e.risky
  }
  if (e.receivedAt !== undefined) v.receivedAt = e.receivedAt
  if (e.note !== undefined) v.note = e.note
  if (e.failReason !== undefined) v.failReason = e.failReason
  if (e.upload) v.received = e.upload.committed
  return v
}

export function toInboxView(
  b: {
    id: string
    title: string
    note: string
    createdAt: number
    expiresAt: number | null
    closedAt?: number
    limits: { maxTotalBytes: number; maxFileBytes: number; maxFiles: number }
  },
  entries: readonly EntryLike[],
  usage: { usedBytes: number; fileCount: number; running: number },
  availability: InboxAvailability,
  url: string
): InboxView {
  const v: InboxView = {
    id: b.id,
    title: b.title,
    note: b.note,
    url,
    createdAt: b.createdAt,
    expiresAt: b.expiresAt,
    availability,
    limits: { ...b.limits },
    usage: { usedBytes: usage.usedBytes, fileCount: usage.fileCount, running: usage.running },
    entries: entries.map(toEntryView)
  }
  if (b.closedAt !== undefined) v.closedAt = b.closedAt
  return v
}
