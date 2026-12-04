// Ablage des Briefkastens: Metadaten, unfertige Uploads, fertige Dateien. Elektronfrei
// (nur Node-`fs`), im Stil von store.ts. Uhr, Plattenplatz, Virenscan und Plattform sind
// einsteckbar, damit die Tests ohne echte Platte und ohne Defender auskommen.
//
// Aufbau auf der Platte:
//   <data>/inbox/<B>.json            Briefkasten (Metadaten)
//   <data>/inbox/<B>/<E>.json        Eingang (Metadaten, ein Eintrag je Datei)
//   <ziel>/.unfertig/<E>.part        unfertige Bytes (gleiches Laufwerk -> Verschieben = Umbenennen)
//   <ziel>/<Ordner>/<sicherer Name>  fertig und geprüft
//
// Sicherheit: Jeder Name, jede Größe, jeder Teil kommt von Fremden. IDs sind vor jedem
// `join` auf base62 geprüft, Zielpfade zusätzlich per `resolve` gegen ihren Ordner. Der
// Upload-Schlüssel `U` wird nie gespeichert, nur sein SHA-256 (und nie Teil eines Pfads).
import { createHash, randomBytes, timingSafeEqual } from 'crypto'
import type { Hash } from 'crypto'
import { createReadStream, promises as fsp } from 'fs'
import { join, resolve, sep } from 'path'
import {
  CHUNK_MAX,
  CHUNK_SERVER_MAX,
  INBOX_ERROR_STATUS,
  isChunkHash,
  isEntryId,
  isInboxId,
  isUploadKey,
  normalizeSha256,
  ENTRY_ID_LENGTH,
  INBOX_ID_LENGTH,
  UPLOAD_KEY_LENGTH,
  PROTOCOL_VERSION,
  type InboxErrorCode,
  type InboxInfo
} from '../einwurf/protocol'
import { cleanText, FALLBACK_NAME, inboxDirName, isRiskyName, safeDiskName, uniqueName } from './inbox-names'
import {
  INBOX_DEFAULTS,
  INBOX_LIMITS,
  canStartUpload,
  discardReason,
  inboxAvailability,
  shouldDropFailed,
  type InboxAvailability
} from './inbox-policy'
import { randomBase62 } from './relay'

// --- Datenmodell ------------------------------------------------------------------------------

export interface InboxLimitsMeta {
  maxTotalBytes: number
  maxFileBytes: number
  maxFiles: number
}

export interface InboxMeta {
  v: 1
  id: string
  title: string
  note: string
  createdAt: number
  /** `null` = läuft nicht ab („bis ich schließe“). */
  expiresAt: number | null
  closedAt?: number
  limits: InboxLimitsMeta
  /** Ordnername im Zielordner; bleibt ein Leben lang gleich, auch nach „erneuern“. */
  dirName: string
}

export type EntryState = 'receiving' | 'checking' | 'ready' | 'infected' | 'failed'
export type ScanState = 'pending' | 'clean' | 'unscanned' | 'infected'

export interface EntryMeta {
  v: 1
  id: string
  inboxId: string
  /** Name, wie ihn der Absender angab (nur bereinigter Text, für die Anzeige). */
  name: string
  /** Name auf der Platte; nach der Ablage der endgültige (mit „(2)“, falls nötig). */
  diskName: string
  /** Angekündigte Größe; nach der Ablage die geprüfte. */
  size: number
  /** SHA-256 (hex): leer, solange die Datei unterwegs ist; während der Prüfung der behauptete Wert. */
  sha256: string
  startedAt: number
  receivedAt?: number
  note?: string
  state: EntryState
  scan: ScanState
  risky: boolean
  /** Zielordner zur Zeit des Beginns; die Datei bleibt unter dieser Wurzel. */
  root: string
  /** Warum der Eintrag scheiterte (nur bei `failed`). */
  failReason?: string
  /** Nur während des Empfangs. Von `U` steht nur der Hash hier. */
  upload?: { keyHash: string; declaredSize: number; committed: number; lastActivity: number }
}

export type ScanOutcome = 'clean' | 'infected' | 'unavailable' | 'timeout'

export interface InboxStoreOptions {
  /** Datenordner der App (`userData`); Metadaten liegen darunter in `inbox/`. */
  dataDir: string
  /** Zielordner für die Dateien (Einstellung `inbox.dir`); als Funktion, damit eine Änderung sofort gilt. */
  targetDir: string | (() => string)
  now?: () => number
  /** Freier Platz in Bytes auf dem Laufwerk von `dir`; wirft oder liefert `null` = unbekannt. */
  freeSpace?: (dir: string) => Promise<number | null>
  /** Virenscan der `.part`-Datei vor dem Verschieben. */
  scan?: (path: string, size: number) => Promise<ScanOutcome>
  platform?: NodeJS.Platform
}

export interface Fail {
  ok: false
  code: InboxErrorCode
  status: number
  /** Bei `offset`/`incomplete`: wo der Server steht. */
  offset?: number
}
export type Ok<T> = { ok: true } & T
export type Result<T> = Ok<T> | Fail

/** Was der Absender vom Zustand erfahren darf: Fund und Scan-Ergebnis nie. */
export type PublicState = 'receiving' | 'checking' | 'done' | 'failed'

export function publicState(state: EntryState): PublicState {
  if (state === 'ready' || state === 'infected') return 'done'
  return state
}

export class InboxLimitError extends Error {
  constructor(public readonly code: 'too_many_inboxes') {
    super(code)
  }
}

function fail(code: InboxErrorCode, offset?: number): Fail {
  const f: Fail = { ok: false, code, status: INBOX_ERROR_STATUS[code] }
  if (offset !== undefined) f.offset = offset
  return f
}

// --- kleine Helfer ---------------------------------------------------------------------------

/** Pfad unterhalb von `base`, sonst Ausnahme: zweite Sicherung nach der ID-Prüfung. */
function inside(base: string, ...parts: string[]): string {
  const b = resolve(base)
  const p = resolve(b, ...parts)
  if (p !== b && !p.startsWith(b + sep)) throw new Error('Pfad außerhalb des Ordners')
  return p
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function clone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T
}

function isErr(e: unknown, ...codes: string[]): boolean {
  return typeof e === 'object' && e !== null && codes.includes((e as { code?: string }).code ?? '')
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Umbenennen mit kurzen Wiederholungen: Windows verweigert es, solange ein Virenscanner die Datei hält. */
async function renameRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(from, to)
      return
    } catch (e) {
      if (i >= 4 || !isErr(e, 'EPERM', 'EBUSY', 'EACCES')) throw e
      await sleep(60 * (i + 1))
    }
  }
}

/** Metadaten atomar schreiben (temp + rename): nach einem Absturz gibt es die alte oder die neue Datei, nie eine halbe. */
async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
    await renameRetry(tmp, file)
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined)
    throw e
  }
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/** Standard für den freien Platz; Fehler (z. B. Netzlaufwerk) heißen „unbekannt“. */
async function defaultFreeSpace(dir: string): Promise<number | null> {
  try {
    await fsp.mkdir(dir, { recursive: true })
    const s = await fsp.statfs(dir)
    return Number(s.bavail) * Number(s.bsize)
  } catch {
    return null
  }
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function num(x: unknown): number | null {
  return typeof x === 'number' && Number.isFinite(x) ? x : null
}

function parseInbox(raw: unknown): InboxMeta | null {
  if (!isRecord(raw) || raw.v !== 1 || !isInboxId(raw.id)) return null
  const l = raw.limits
  if (!isRecord(l)) return null
  const createdAt = num(raw.createdAt)
  const total = num(l.maxTotalBytes)
  const file = num(l.maxFileBytes)
  const files = num(l.maxFiles)
  if (createdAt === null || total === null || file === null || files === null) return null
  if (typeof raw.title !== 'string' || typeof raw.dirName !== 'string' || raw.dirName === '') return null
  // Fehlt der Ablauf oder ist er kaputt, gilt der Briefkasten als ungültig, nie als „läuft nicht ab“.
  const expiresAt = raw.expiresAt === null ? null : num(raw.expiresAt)
  if (raw.expiresAt !== null && expiresAt === null) return null
  const meta: InboxMeta = {
    v: 1,
    id: raw.id,
    title: raw.title,
    note: typeof raw.note === 'string' ? raw.note : '',
    createdAt,
    expiresAt,
    limits: { maxTotalBytes: total, maxFileBytes: file, maxFiles: files },
    dirName: raw.dirName
  }
  const closedAt = num(raw.closedAt)
  if (closedAt !== null) meta.closedAt = closedAt
  return meta
}

const ENTRY_STATES: readonly string[] = ['receiving', 'checking', 'ready', 'infected', 'failed']
const SCAN_STATES: readonly string[] = ['pending', 'clean', 'unscanned', 'infected']

function parseEntry(raw: unknown, inboxId: string): EntryMeta | null {
  if (!isRecord(raw) || raw.v !== 1 || !isEntryId(raw.id)) return null
  if (typeof raw.name !== 'string' || typeof raw.diskName !== 'string' || typeof raw.root !== 'string') return null
  if (typeof raw.state !== 'string' || !ENTRY_STATES.includes(raw.state)) return null
  if (typeof raw.scan !== 'string' || !SCAN_STATES.includes(raw.scan)) return null
  const size = num(raw.size)
  const startedAt = num(raw.startedAt)
  if (size === null || startedAt === null || typeof raw.sha256 !== 'string') return null
  const e: EntryMeta = {
    v: 1,
    id: raw.id,
    // Das Verzeichnis ist maßgeblich, nicht der Inhalt (nach „erneuern“ stimmt er sonst nicht mehr).
    inboxId,
    name: raw.name,
    diskName: raw.diskName,
    size,
    sha256: raw.sha256,
    startedAt,
    state: raw.state as EntryState,
    scan: raw.scan as ScanState,
    risky: raw.risky === true,
    root: raw.root
  }
  const receivedAt = num(raw.receivedAt)
  if (receivedAt !== null) e.receivedAt = receivedAt
  if (typeof raw.note === 'string') e.note = raw.note
  if (typeof raw.failReason === 'string') e.failReason = raw.failReason
  if (raw.upload !== undefined) {
    const u = raw.upload
    if (!isRecord(u) || typeof u.keyHash !== 'string') return null
    const declared = num(u.declaredSize)
    const committed = num(u.committed)
    const last = num(u.lastActivity)
    if (declared === null || committed === null || last === null) return null
    e.upload = { keyHash: u.keyHash, declaredSize: declared, committed, lastActivity: last }
  }
  return e
}

// --- Laufzeitzustand eines Uploads ----------------------------------------------------------------

interface Runtime {
  /** Fortlaufender Hash der ganzen Datei; `null` nach einem Neustart (dann hasht der Abschluss die Datei neu). */
  hash: Hash | null
}

// --- Store ----------------------------------------------------------------------------------------

export class InboxStore {
  private readonly dataDir: string
  private readonly targetDirOpt: string | (() => string)
  private readonly now: () => number
  private readonly freeSpace: (dir: string) => Promise<number | null>
  private readonly scanHook?: (path: string, size: number) => Promise<ScanOutcome>
  private readonly platform: NodeJS.Platform

  private readonly inboxes = new Map<string, InboxMeta>()
  private readonly entries = new Map<string, EntryMeta>()
  /**
   * Hash von `U` -> Eintrag. Bleibt nach dem Abschluss im Speicher stehen, damit das
   * Skript den Stand (`checking` -> `done`/`failed`) weiter abfragen kann; erst
   * `dropEntry` nimmt ihn heraus. Auf der Platte steht der Hash nur während des Empfangs.
   */
  private readonly byKeyHash = new Map<string, string>()
  private readonly runtime = new Map<string, Runtime>()
  private readonly locks = new Map<string, Promise<unknown>>()
  private readonly activeChunks = new Set<string>()
  private readonly aborted = new Set<string>()
  private readonly background = new Set<Promise<unknown>>()
  private ready = false

  constructor(opts: InboxStoreOptions) {
    this.dataDir = opts.dataDir
    this.targetDirOpt = opts.targetDir
    this.now = opts.now ?? Date.now
    this.freeSpace = opts.freeSpace ?? defaultFreeSpace
    this.scanHook = opts.scan
    this.platform = opts.platform ?? process.platform
  }

  // --- Pfade ----------------------------------------------------------------------------------

  private get metaRoot(): string {
    return join(this.dataDir, 'inbox')
  }

  private get target(): string {
    return typeof this.targetDirOpt === 'function' ? this.targetDirOpt() : this.targetDirOpt
  }

  private inboxFile(id: string): string {
    if (!isInboxId(id)) throw new Error('ungültige Briefkasten-ID')
    return inside(this.metaRoot, `${id}.json`)
  }

  private entryDir(inboxId: string): string {
    if (!isInboxId(inboxId)) throw new Error('ungültige Briefkasten-ID')
    return inside(this.metaRoot, inboxId)
  }

  private entryFile(inboxId: string, entryId: string): string {
    if (!isEntryId(entryId)) throw new Error('ungültige Eintrags-ID')
    return inside(this.entryDir(inboxId), `${entryId}.json`)
  }

  private partPath(e: EntryMeta): string {
    if (!isEntryId(e.id)) throw new Error('ungültige Eintrags-ID')
    return inside(e.root, '.unfertig', `${e.id}.part`)
  }

  /** Pfad der fertigen Datei (nur für angenommene Einträge), sonst `null`. */
  entryPath(inboxId: string, entryId: string): string | null {
    const e = this.entries.get(entryId)
    const b = this.inboxes.get(inboxId)
    if (!e || !b || e.inboxId !== inboxId || (e.state !== 'ready' && e.state !== 'checking')) return null
    if (e.state === 'checking') return null
    return inside(e.root, b.dirName, e.diskName)
  }

  // --- Sperren (Zugriffe auf denselben Upload / Briefkasten nacheinander) -------------------------------

  private lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve()
    const run = prev.then(fn)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    this.locks.set(key, tail)
    void tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key)
    })
    return run
  }

  private track<T>(p: Promise<T>): void {
    const q = p.then(
      () => undefined,
      () => undefined
    )
    this.background.add(q)
    void q.then(() => this.background.delete(q))
  }

  /** Wartet, bis alle Hintergrundarbeiten (Prüfung, Scan, Ablage nach einem `done`) fertig sind. */
  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.all([...this.background])
  }

  // --- Start ----------------------------------------------------------------------------------------

  /** Metadaten laden, Reste von Abstürzen räumen, unterbrochene Prüfungen wieder aufnehmen. */
  async init(): Promise<void> {
    await fsp.mkdir(this.metaRoot, { recursive: true })
    this.inboxes.clear()
    this.entries.clear()
    this.byKeyHash.clear()
    this.runtime.clear()
    const names = await fsp.readdir(this.metaRoot).catch(() => [] as string[])
    for (const n of names) {
      if (n.endsWith('.tmp')) {
        await fsp.rm(join(this.metaRoot, n), { force: true }).catch(() => undefined)
        continue
      }
      if (!n.endsWith('.json')) continue
      const id = n.slice(0, -5)
      if (!isInboxId(id)) continue
      const meta = parseInbox(await readJson(this.inboxFile(id)))
      if (!meta || meta.id !== id) continue
      this.inboxes.set(id, meta)
      const dir = this.entryDir(id)
      const files = await fsp.readdir(dir).catch(() => [] as string[])
      for (const f of files) {
        if (f.endsWith('.tmp')) {
          await fsp.rm(join(dir, f), { force: true }).catch(() => undefined)
          continue
        }
        if (!f.endsWith('.json') || !isEntryId(f.slice(0, -5))) continue
        const entry = parseEntry(await readJson(this.entryFile(id, f.slice(0, -5))), id)
        if (!entry || entry.id !== f.slice(0, -5) || this.entries.has(entry.id)) continue
        this.entries.set(entry.id, entry)
        if (entry.upload) this.byKeyHash.set(entry.upload.keyHash, entry.id)
      }
    }
    this.ready = true
    // Prüfungen, die beim Beenden liefen, noch einmal von vorn (der Hash im Speicher ist weg).
    for (const e of this.entries.values()) {
      if (e.state === 'checking') this.track(this.lock(`u:${e.id}`, () => this.processEntry(e.id, false)))
    }
    await this.sweep()
  }

  // --- Briefkästen ---------------------------------------------------------------------------------------

  private static clampLimits(base: InboxLimitsMeta, patch?: Partial<InboxLimitsMeta>): InboxLimitsMeta {
    const total = Math.min(
      INBOX_LIMITS.maxTotalBytes,
      Math.max(1, Math.floor(patch?.maxTotalBytes ?? base.maxTotalBytes))
    )
    const file = Math.min(total, Math.max(1, Math.floor(patch?.maxFileBytes ?? base.maxFileBytes)))
    const files = Math.min(INBOX_LIMITS.maxFilesCap, Math.max(1, Math.floor(patch?.maxFiles ?? base.maxFiles)))
    return { maxTotalBytes: total, maxFileBytes: file, maxFiles: files }
  }

  private async persistInbox(meta: InboxMeta): Promise<void> {
    await fsp.mkdir(this.metaRoot, { recursive: true })
    await writeJsonAtomic(this.inboxFile(meta.id), meta)
  }

  private async persistEntry(e: EntryMeta): Promise<void> {
    await fsp.mkdir(this.entryDir(e.inboxId), { recursive: true })
    await writeJsonAtomic(this.entryFile(e.inboxId, e.id), e)
  }

  /** Neuen Briefkasten anlegen. `ttlMs: null` = ohne Ablauf (muss ausdrücklich gewählt werden). */
  createInbox(opts: {
    title: string
    note?: string
    ttlMs?: number | null
    limits?: Partial<InboxLimitsMeta>
  }): Promise<InboxMeta> {
    return this.lock('global', async () => {
      const t = this.now()
      let open = 0
      for (const b of this.inboxes.values()) if (inboxAvailability(b, t) === 'open') open++
      if (open >= INBOX_LIMITS.maxOpenInboxes) throw new InboxLimitError('too_many_inboxes')
      let id = randomBase62(INBOX_ID_LENGTH)
      while (this.inboxes.has(id)) id = randomBase62(INBOX_ID_LENGTH)
      const title = cleanText(opts.title, INBOX_LIMITS.titleChars) || 'Briefkasten'
      const ttl = opts.ttlMs === undefined ? INBOX_DEFAULTS.ttlMs : opts.ttlMs
      const meta: InboxMeta = {
        v: 1,
        id,
        title,
        note: cleanText(opts.note ?? '', INBOX_LIMITS.noteChars),
        createdAt: t,
        expiresAt: ttl === null ? null : t + ttl,
        limits: InboxStore.clampLimits(
          {
            maxTotalBytes: INBOX_DEFAULTS.maxTotalBytes,
            maxFileBytes: INBOX_DEFAULTS.maxFileBytes,
            maxFiles: INBOX_DEFAULTS.maxFiles
          },
          opts.limits
        ),
        dirName: inboxDirName(title, id)
      }
      await fsp.mkdir(inside(this.target, meta.dirName), { recursive: true })
      await this.persistInbox(meta)
      this.inboxes.set(id, meta)
      return clone(meta)
    })
  }

  getInbox(id: string): InboxMeta | null {
    const b = isInboxId(id) ? this.inboxes.get(id) : undefined
    return b ? clone(b) : null
  }

  listInboxes(): InboxMeta[] {
    return [...this.inboxes.values()].sort((a, b) => b.createdAt - a.createdAt).map(clone)
  }

  status(id: string, blocked = false): InboxAvailability | null {
    const b = isInboxId(id) ? this.inboxes.get(id) : undefined
    return b ? inboxAvailability(b, this.now(), blocked) : null
  }

  /** Belegung eines Briefkastens (für die Anzeige und die Entscheidung über neue Uploads). */
  usage(id: string): { usedBytes: number; pendingDeclaredBytes: number; pendingRemainingBytes: number; fileCount: number; running: number } {
    let usedBytes = 0
    let pendingDeclaredBytes = 0
    let pendingRemainingBytes = 0
    let fileCount = 0
    let running = 0
    for (const e of this.entries.values()) {
      if (e.inboxId !== id) continue
      if (e.state === 'ready' || e.state === 'checking') usedBytes += e.size
      if (e.state === 'receiving' && e.upload) {
        running++
        pendingDeclaredBytes += e.upload.declaredSize
        pendingRemainingBytes += Math.max(0, e.upload.declaredSize - e.upload.committed)
      }
      if (e.state === 'receiving' || e.state === 'checking' || e.state === 'ready') fileCount++
    }
    return { usedBytes, pendingDeclaredBytes, pendingRemainingBytes, fileCount, running }
  }

  updateInbox(
    id: string,
    patch: { title?: string; note?: string; expiresAt?: number | null; limits?: Partial<InboxLimitsMeta> }
  ): Promise<InboxMeta | null> {
    if (!isInboxId(id)) return Promise.resolve(null)
    return this.lock(`i:${id}`, async () => {
      const b = this.inboxes.get(id)
      if (!b) return null
      const next: InboxMeta = clone(b)
      if (patch.title !== undefined) next.title = cleanText(patch.title, INBOX_LIMITS.titleChars) || b.title
      if (patch.note !== undefined) next.note = cleanText(patch.note, INBOX_LIMITS.noteChars)
      if (patch.expiresAt !== undefined) next.expiresAt = patch.expiresAt
      if (patch.limits) next.limits = InboxStore.clampLimits(b.limits, patch.limits)
      await this.persistInbox(next)
      this.inboxes.set(id, next)
      return clone(next)
    })
  }

  /** Briefkasten schließen: kein neues `up` mehr; stockende Uploads fliegen nach kurzer Zeit. */
  closeInbox(id: string): Promise<InboxMeta | null> {
    if (!isInboxId(id)) return Promise.resolve(null)
    return this.lock(`i:${id}`, async () => {
      const b = this.inboxes.get(id)
      if (!b) return null
      if (b.closedAt === undefined) {
        const next: InboxMeta = { ...clone(b), closedAt: this.now() }
        await this.persistInbox(next)
        this.inboxes.set(id, next)
      }
      return clone(this.inboxes.get(id)!)
    })
  }

  /**
   * Hält die Upload-Sperren aller laufenden Eingänge (`receiving`, `checking`) dieses
   * Briefkastens, solange `fn` läuft. Ohne sie könnte ein Teil, der gerade ankommt, nach dem
   * Umbenennen oder Löschen seine Metadaten noch einmal unter der alten ID anlegen
   * (verwaister Ordner). Empfangende Uploads werden vorher zum Abbruch markiert; das wirkt
   * erst, wenn das nächste Stück des Körpers ankommt – ein stehender Teil hält die Sperre
   * also bis zur Stillstandsgrenze des Servers (30 s), und so lange wartet auch `fn`. Der Aufrufer hält schon die Sperre des
   * Briefkastens; neue Uploads kann es solange nicht geben. Reihenfolge der Sperren immer
   * `global`, `i:`, dann `u:` nach ID sortiert, nie umgekehrt.
   */
  private async withUploadLocks<T>(inboxId: string, fn: () => Promise<T>): Promise<T> {
    const live = [...this.entries.values()].filter(
      (e) => e.inboxId === inboxId && (e.state === 'receiving' || e.state === 'checking')
    )
    const ids = live.map((e) => e.id).sort()
    const aborting = live.filter((e) => e.state === 'receiving').map((e) => e.id)
    for (const id of aborting) this.aborted.add(id)
    const nest = (i: number): Promise<T> => (i >= ids.length ? fn() : this.lock(`u:${ids[i]}`, () => nest(i + 1)))
    try {
      return await nest(0)
    } finally {
      for (const id of aborting) this.aborted.delete(id)
    }
  }

  /**
   * Neuer Link: der Briefkasten bekommt eine neue ID und ist wieder offen, der alte Link
   * ist tot. Laufende Uploads werden verworfen (sie hingen am alten Link), angenommene
   * Dateien und der Ordner bleiben.
   */
  renewInbox(id: string, ttlMs?: number | null): Promise<InboxMeta | null> {
    if (!isInboxId(id)) return Promise.resolve(null)
    return this.lock('global', () =>
      this.lock(`i:${id}`, () => this.withUploadLocks(id, async () => {
        const old = this.inboxes.get(id)
        if (!old) return null
        for (const e of [...this.entries.values()]) {
          if (e.inboxId === id && (e.state === 'receiving' || e.state === 'checking')) {
            if (e.state === 'receiving') await this.dropEntry(e.id, true)
          }
        }
        let nid = randomBase62(INBOX_ID_LENGTH)
        while (this.inboxes.has(nid)) nid = randomBase62(INBOX_ID_LENGTH)
        const t = this.now()
        const ttl = ttlMs === undefined ? INBOX_DEFAULTS.ttlMs : ttlMs
        const next: InboxMeta = { ...clone(old), id: nid, createdAt: t, expiresAt: ttl === null ? null : t + ttl }
        delete next.closedAt
        // Reihenfolge: neue Metadaten, Ordner umbenennen, alte Metadaten weg. Bricht es ab,
        // bleibt höchstens ein doppelter Briefkasten stehen, aber nie ein Eingang verloren.
        await this.persistInbox(next)
        await fsp.rename(this.entryDir(id), this.entryDir(nid)).catch((e) => {
          if (!isErr(e, 'ENOENT')) throw e
        })
        await fsp.rm(this.inboxFile(id), { force: true })
        this.inboxes.delete(id)
        this.inboxes.set(nid, next)
        for (const e of this.entries.values()) if (e.inboxId === id) e.inboxId = nid
        return clone(next)
      }))
    )
  }

  /** Briefkasten samt Eingangsliste entfernen. Dateien im Zielordner bleiben, außer `deleteFiles`. */
  deleteInbox(id: string, opts: { deleteFiles?: boolean } = {}): Promise<boolean> {
    if (!isInboxId(id)) return Promise.resolve(false)
    return this.lock('global', () =>
      this.lock(`i:${id}`, () => this.withUploadLocks(id, async () => {
        const b = this.inboxes.get(id)
        if (!b) return false
        let root = this.target
        for (const e of [...this.entries.values()]) {
          if (e.inboxId !== id) continue
          root = e.root
          if (opts.deleteFiles && e.state === 'ready') {
            const p = this.entryPath(id, e.id)
            if (p) await fsp.rm(p, { force: true }).catch(() => undefined)
          }
          // Unfertige Bytes gehören nur zu Eingängen, die noch nicht abgelegt sind.
          await this.dropEntry(e.id, e.state === 'receiving' || e.state === 'checking')
        }
        await fsp.rm(this.entryDir(id), { recursive: true, force: true })
        await fsp.rm(this.inboxFile(id), { force: true })
        this.inboxes.delete(id)
        // Leeren Ordner aufräumen; ist etwas drin, bleibt er (rmdir löscht nichts).
        await fsp.rmdir(inside(root, b.dirName)).catch(() => undefined)
        return true
      }))
    )
  }

  /** Auskunft für `GET /<T>/e`: `null` = unbekannter Briefkasten (einheitliches 404). */
  async getInfo(inboxId: string, opts: { blocked?: boolean } = {}): Promise<InboxInfo | null> {
    const b = isInboxId(inboxId) ? this.inboxes.get(inboxId) : undefined
    if (!b) return null
    const avail = inboxAvailability(b, this.now(), opts.blocked)
    const u = this.usage(inboxId)
    const quota = Math.max(0, b.limits.maxTotalBytes - u.usedBytes - u.pendingDeclaredBytes)
    const disk = await this.freeSpace(this.target).catch(() => null)
    const diskLeft = disk == null ? Infinity : Math.max(0, disk - u.pendingRemainingBytes - INBOX_LIMITS.freeReserveBytes)
    const info: InboxInfo = {
      v: PROTOCOL_VERSION,
      app: 'Foldwing',
      kind: 'inbox',
      open: avail === 'open',
      title: b.title,
      maxFileBytes: b.limits.maxFileBytes,
      freeBytes: Math.floor(Math.min(quota, diskLeft)),
      filesLeft: Math.max(0, b.limits.maxFiles - u.fileCount),
      chunkMax: CHUNK_MAX,
      // Dieselben Zahlen wie der Balken der App-Karte (usage()); nur Summen.
      usedBytes: u.usedBytes,
      maxTotalBytes: b.limits.maxTotalBytes,
      fileCount: u.fileCount
    }
    if (avail !== 'open') info.reason = avail
    return info
  }

  // --- Einträge ----------------------------------------------------------------------------------------------

  listEntries(inboxId: string): EntryMeta[] {
    const out: EntryMeta[] = []
    for (const e of this.entries.values()) if (e.inboxId === inboxId) out.push(clone(e))
    return out.sort((a, b) => a.startedAt - b.startedAt)
  }

  getEntry(inboxId: string, entryId: string): EntryMeta | null {
    const e = isEntryId(entryId) ? this.entries.get(entryId) : undefined
    return e && e.inboxId === inboxId ? clone(e) : null
  }

  /** Entfernt einen Eintrag aus Speicher und Platte samt `.part`. Aufrufer hält die Upload-Sperre oder die Briefkasten-Sperre. */
  private async dropEntry(entryId: string, removePart: boolean): Promise<void> {
    const e = this.entries.get(entryId)
    if (!e) return
    this.entries.delete(entryId)
    for (const [k, id] of this.byKeyHash) if (id === entryId) this.byKeyHash.delete(k)
    this.runtime.delete(entryId)
    if (removePart) await fsp.rm(this.partPath(e), { force: true }).catch(() => undefined)
    await fsp.rm(this.entryFile(e.inboxId, e.id), { force: true }).catch(() => undefined)
  }

  private findUpload(inboxId: unknown, key: unknown): EntryMeta | null {
    if (!isInboxId(inboxId) || !isUploadKey(key)) return null
    const id = this.byKeyHash.get(sha256Hex(key))
    const e = id ? this.entries.get(id) : undefined
    return e && e.inboxId === inboxId ? e : null
  }

  /** Neuen Upload eröffnen. `u` ist der Schlüssel für alle weiteren Aufrufe; er wird nie gespeichert. */
  openUpload(
    inboxId: string,
    req: { name: unknown; size: unknown; note?: unknown },
    opts: { blocked?: boolean } = {}
  ): Promise<Result<{ u: string; entryId: string; offset: 0 }>> {
    if (!isInboxId(inboxId)) return Promise.resolve(fail('not_found'))
    return this.lock(`i:${inboxId}`, async () => {
      const b = this.inboxes.get(inboxId)
      if (!b) return fail('not_found')
      if (typeof req.name !== 'string' || typeof req.size !== 'number') return fail('bad_request')
      if (req.note !== undefined && typeof req.note !== 'string') return fail('bad_request')
      const now = this.now()
      const u = this.usage(inboxId)
      const root = this.target
      const free = await this.freeSpace(root).catch(() => null)
      const decision = canStartUpload({
        inbox: b,
        now,
        blocked: opts.blocked,
        size: req.size,
        usedBytes: u.usedBytes,
        pendingDeclaredBytes: u.pendingDeclaredBytes,
        pendingRemainingBytes: u.pendingRemainingBytes,
        fileCount: u.fileCount,
        runningUploads: u.running,
        freeDiskBytes: free
      })
      if (!decision.ok) return fail(decision.code)

      let entryId = randomBase62(ENTRY_ID_LENGTH)
      while (this.entries.has(entryId)) entryId = randomBase62(ENTRY_ID_LENGTH)
      const key = randomBase62(UPLOAD_KEY_LENGTH)
      const name = cleanText(req.name, INBOX_LIMITS.fileNameChars) || FALLBACK_NAME
      const note = req.note ? cleanText(req.note, INBOX_LIMITS.uploadNoteChars) : ''
      const entry: EntryMeta = {
        v: 1,
        id: entryId,
        inboxId,
        name,
        diskName: safeDiskName(req.name),
        size: req.size,
        sha256: '',
        startedAt: now,
        state: 'receiving',
        scan: 'pending',
        risky: isRiskyName(req.name),
        root,
        upload: { keyHash: sha256Hex(key), declaredSize: req.size, committed: 0, lastActivity: now }
      }
      if (note) entry.note = note
      // Erst in den Speicher (damit sweep() die neue .part nicht für verwaist hält), dann auf die Platte.
      this.entries.set(entryId, entry)
      this.byKeyHash.set(entry.upload!.keyHash, entryId)
      this.runtime.set(entryId, { hash: createHash('sha256') })
      try {
        await fsp.mkdir(inside(root, '.unfertig'), { recursive: true })
        await fsp.writeFile(this.partPath(entry), '')
        await this.persistEntry(entry)
      } catch (e) {
        await this.dropEntry(entryId, true)
        throw e
      }
      return { ok: true, u: key, entryId, offset: 0 as const }
    })
  }

  /** Beim ersten Zugriff nach einem Neustart: Datei und Metadaten abgleichen. */
  private async ensureRuntime(e: EntryMeta): Promise<Runtime | null> {
    const have = this.runtime.get(e.id)
    if (have) return have
    const up = e.upload!
    let size = -1
    try {
      size = (await fsp.stat(this.partPath(e))).size
    } catch (err) {
      if (!isErr(err, 'ENOENT')) throw err
    }
    if (size < 0) {
      // Die Datei ist weg. Ohne Bytes lässt sich neu beginnen, sonst ist der Upload verloren.
      if (up.committed > 0) return null
      await fsp.mkdir(inside(e.root, '.unfertig'), { recursive: true })
      await fsp.writeFile(this.partPath(e), '')
      size = 0
    }
    let hash: Hash | null = null
    if (size > up.committed) {
      // Absturz mitten im Schreiben: alles hinter dem letzten bestätigten Stand ist ungültig.
      await fsp.truncate(this.partPath(e), up.committed)
    } else if (size < up.committed) {
      up.committed = size
      await this.persistEntry(e)
    }
    if (up.committed === 0) hash = createHash('sha256')
    const rt: Runtime = { hash }
    this.runtime.set(e.id, rt)
    return rt
  }

  /**
   * Ein Teil. `body` ist der Anfragekörper als Stream; `length` seine angekündigte Länge
   * (Content-Length, Pflicht), `hash` der erwartete SHA-256 des Teils (base64url).
   * Schreibt hinter den bestätigten Stand und bestätigt erst nach bestandener Prüfung.
   */
  async acceptChunk(
    inboxId: string,
    key: string,
    offset: number,
    hash: string,
    length: number,
    body: AsyncIterable<Uint8Array>
  ): Promise<Result<{ offset: number }>> {
    const found = this.findUpload(inboxId, key)
    if (!found) return fail('not_found')
    if (!isChunkHash(hash) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1) {
      return fail('bad_request')
    }
    if (length > CHUNK_SERVER_MAX) return fail('chunk_too_large')
    // Je Upload ein Teil gleichzeitig, gesamt höchstens sechs: sofort ablehnen statt warten.
    // (Synchron, vor dem ersten await, damit sich zwei Anfragen nicht beide durchmogeln.)
    if (this.activeChunks.has(found.id) || this.activeChunks.size >= INBOX_LIMITS.maxChunkRequests) return fail('busy')
    this.activeChunks.add(found.id)
    try {
      return await this.lock(`u:${found.id}`, () => this.chunkLocked(found.id, offset, hash, length, body))
    } finally {
      this.activeChunks.delete(found.id)
    }
  }

  private async chunkLocked(
    entryId: string,
    offset: number,
    expectedHash: string,
    length: number,
    body: AsyncIterable<Uint8Array>
  ): Promise<Result<{ offset: number }>> {
    const e = this.entries.get(entryId)
    if (!e) return fail('not_found')
    if (e.state !== 'receiving' || !e.upload) return fail('state')
    const up = e.upload
    const rt = await this.ensureRuntime(e)
    if (!rt) {
      await this.dropEntry(e.id, true)
      return fail('not_found')
    }
    if (offset !== up.committed) return fail('offset', up.committed)
    if (offset + length > up.declaredSize) return fail('too_large')
    const free = await this.freeSpace(e.root).catch(() => null)
    if (free != null && free - length < INBOX_LIMITS.freeReserveBytes) return fail('no_space')

    const path = this.partPath(e)
    const chunkHash = createHash('sha256')
    const total = rt.hash ? rt.hash.copy() : null
    let count = 0
    let pos = offset
    let problem: Fail | null = null
    const fh = await fsp.open(path, 'r+')
    try {
      for await (const piece of body) {
        if (this.aborted.has(e.id)) {
          problem = fail('state')
          break
        }
        count += piece.length
        if (count > length) {
          problem = fail('bad_request')
          break
        }
        chunkHash.update(piece)
        total?.update(piece)
        let done = 0
        while (done < piece.length) {
          const { bytesWritten } = await fh.write(piece, done, piece.length - done, pos)
          done += bytesWritten
          pos += bytesWritten
        }
      }
    } catch {
      // Körper abgebrochen oder Stillstand: der Teil gilt als nicht angekommen.
      problem = fail('stalled')
    } finally {
      await fh.close().catch(() => undefined)
    }
    if (!problem && count !== length) problem = fail('bad_request')
    if (!problem) {
      // Konstante Zeit ist hier unnötig (der Hash ist kein Geheimnis), aber auch nicht schädlich.
      const got = chunkHash.digest()
      const want = Buffer.from(expectedHash, 'base64url')
      if (want.length !== got.length || !timingSafeEqual(got, want)) problem = fail('hash')
    }
    if (problem) {
      // Auf den bestätigten Stand zurückschneiden: nichts Ungeprüftes bleibt in der Datei.
      await fsp.truncate(path, up.committed).catch(() => undefined)
      return problem.code === 'hash' ? fail('hash', up.committed) : problem
    }
    const prevCommitted = up.committed
    const prevActivity = up.lastActivity
    up.committed = offset + length
    up.lastActivity = this.now()
    try {
      await this.persistEntry(e)
    } catch (err) {
      up.committed = prevCommitted
      up.lastActivity = prevActivity
      await fsp.truncate(path, prevCommitted).catch(() => undefined)
      throw err
    }
    // Der laufende Gesamt-Hash gilt erst jetzt, nach bestandener Prüfung.
    rt.hash = total
    return { ok: true, offset: up.committed }
  }

  /** Stand eines Uploads für `GET /<T>/up/<U>`. */
  async getUpload(
    inboxId: string,
    key: string
  ): Promise<Result<{ offset: number; state: PublicState; size: number }>> {
    const found = this.findUpload(inboxId, key)
    if (!found) return fail('not_found')
    return this.lock(`u:${found.id}`, async () => {
      const e = this.entries.get(found.id)
      if (!e) return fail('not_found')
      if (e.state === 'receiving' && e.upload) {
        const rt = await this.ensureRuntime(e)
        if (!rt) {
          await this.dropEntry(e.id, true)
          return fail('not_found')
        }
        return { ok: true as const, offset: e.upload.committed, state: 'receiving' as const, size: e.upload.declaredSize }
      }
      return { ok: true as const, offset: e.size, state: publicState(e.state), size: e.size }
    })
  }

  /**
   * Abschluss mit Größe und SHA-256 der ganzen Datei. Mit laufendem Hash im Speicher
   * ist die Prüfung sofort fertig; nach einem Neustart wird die Datei einmal neu
   * gehasht (Zustand `checking`). Gibt es einen Scan-Hook, läuft er ebenfalls im
   * Hintergrund. `settled` wird fertig, wenn alles durch ist.
   */
  async finishUpload(
    inboxId: string,
    key: string,
    fin: { size: unknown; sha256: unknown }
  ): Promise<Result<{ state: 'done' | 'checking'; settled: Promise<void> }>> {
    const found = this.findUpload(inboxId, key)
    if (!found) return fail('not_found')
    const want = normalizeSha256(fin.sha256)
    if (want === null || typeof fin.size !== 'number' || !Number.isSafeInteger(fin.size)) return fail('bad_request')
    return this.lock(`u:${found.id}`, async () => {
      const e = this.entries.get(found.id)
      if (!e) return fail('not_found')
      if (e.state === 'checking') return { ok: true as const, state: 'checking' as const, settled: this.settledOf() }
      if (e.state === 'ready' || e.state === 'infected') {
        return e.sha256 === want && e.size === fin.size ? { ok: true as const, state: 'done' as const, settled: Promise.resolve() } : fail('state')
      }
      if (e.state !== 'receiving' || !e.upload) return fail('state')
      if (fin.size !== e.upload.declaredSize) return fail('bad_request')
      const rt = await this.ensureRuntime(e)
      if (!rt) {
        await this.dropEntry(e.id, true)
        return fail('not_found')
      }
      if (e.upload.committed !== e.upload.declaredSize) return fail('incomplete', e.upload.committed)
      if (rt.hash) {
        const have = rt.hash.copy().digest('hex')
        if (have !== want) {
          await this.failEntry(e, 'final')
          return fail('final')
        }
        e.sha256 = want
        if (!this.scanHook) {
          await this.deliver(e)
          return { ok: true as const, state: 'done' as const, settled: Promise.resolve() }
        }
        e.state = 'checking'
        await this.persistEntry(e)
        return { ok: true as const, state: 'checking' as const, settled: this.startProcessing(e.id, true) }
      }
      // Nach einem Neustart: behaupteten Hash merken und die Datei neu lesen.
      e.sha256 = want
      e.state = 'checking'
      await this.persistEntry(e)
      return { ok: true as const, state: 'checking' as const, settled: this.startProcessing(e.id, false) }
    })
  }

  private settledOf(): Promise<void> {
    return this.idle()
  }

  private startProcessing(entryId: string, verified: boolean): Promise<void> {
    // Läuft nach dem Freigeben der aktuellen Sperre (die Kette setzt dahinter fort).
    const p = this.lock(`u:${entryId}`, () => this.processEntry(entryId, verified))
    this.track(p)
    return p.then(
      () => undefined,
      () => undefined
    )
  }

  private async hashFile(path: string): Promise<{ hex: string; bytes: number }> {
    const h = createHash('sha256')
    let bytes = 0
    for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
      h.update(chunk as Buffer)
      bytes += (chunk as Buffer).length
    }
    return { hex: h.digest('hex'), bytes }
  }

  /** Prüfung (falls nötig), Virenscan, Ablage. Hält die Upload-Sperre. */
  private async processEntry(entryId: string, verified: boolean): Promise<void> {
    const e = this.entries.get(entryId)
    if (!e || e.state !== 'checking') return
    try {
      const path = this.partPath(e)
      if (!verified) {
        let res: { hex: string; bytes: number }
        try {
          res = await this.hashFile(path)
        } catch (err) {
          if (isErr(err, 'ENOENT')) {
            await this.failEntry(e, 'missing')
            return
          }
          throw err
        }
        if (res.hex !== e.sha256 || res.bytes !== e.size) {
          await this.failEntry(e, 'final')
          return
        }
      }
      if (this.scanHook) {
        let outcome: ScanOutcome
        try {
          outcome = await this.scanHook(path, e.size)
        } catch {
          outcome = 'unavailable'
        }
        if (outcome === 'infected') {
          // Fund: Datei löschen, den Eintrag als Spur für den Besitzer behalten.
          await fsp.rm(path, { force: true }).catch(() => undefined)
          this.clearUpload(e)
          e.scan = 'infected'
          e.state = 'infected'
          e.receivedAt = this.now()
          await this.persistEntry(e)
          return
        }
        e.scan = outcome === 'clean' ? 'clean' : 'unscanned'
      } else {
        e.scan = 'unscanned'
      }
      await this.deliver(e)
    } catch {
      await this.failEntry(e, 'store').catch(() => undefined)
    }
  }

  /** Empfang ist vorbei: Upload-Daten aus den Metadaten. Der Schlüssel bleibt im Speicher (siehe byKeyHash). */
  private clearUpload(e: EntryMeta): void {
    delete e.upload
    this.runtime.delete(e.id)
  }

  /** Eintrag als gescheitert festhalten und die unfertigen Bytes löschen. */
  private async failEntry(e: EntryMeta, reason: string): Promise<void> {
    await fsp.rm(this.partPath(e), { force: true }).catch(() => undefined)
    this.clearUpload(e)
    e.state = 'failed'
    e.failReason = reason
    await this.persistEntry(e)
  }

  /** `.part` unter einem freien Namen in den Briefkasten-Ordner verschieben; überschreibt nie. */
  private async deliver(e: EntryMeta): Promise<void> {
    await this.lock(`d:${e.inboxId}`, async () => {
      const b = this.inboxes.get(e.inboxId)
      if (!b) throw new Error('Briefkasten nicht mehr da')
      const dir = inside(e.root, b.dirName)
      await fsp.mkdir(dir, { recursive: true })
      const existing = await fsp.readdir(dir).catch(() => [] as string[])
      const part = this.partPath(e)
      let name = ''
      let target = ''
      for (;;) {
        name = uniqueName(existing, e.diskName)
        target = inside(dir, name)
        try {
          // Den Namen mit einer leeren Datei belegen (exklusiv); das Umbenennen ersetzt sie dann.
          const fh = await fsp.open(target, 'wx')
          await fh.close()
          break
        } catch (err) {
          if (!isErr(err, 'EEXIST')) throw err
          existing.push(name)
        }
      }
      // Markierung schon an die .part-Datei: NTFS nimmt den Datenstrom beim Umbenennen
      // mit, die Datei liegt also keinen Moment ohne Markierung im Zielordner.
      await this.markInternet(part)
      try {
        await renameRetry(part, target)
      } catch (err) {
        await fsp.rm(target, { force: true }).catch(() => undefined)
        throw err
      }
      this.clearUpload(e)
      e.diskName = name
      e.state = 'ready'
      e.receivedAt = this.now()
      await this.persistEntry(e)
    })
  }

  /** Internet-Markierung (Zone 3) als alternativer Datenstrom; nur Windows, Fehler sind egal. */
  private async markInternet(file: string): Promise<void> {
    if (this.platform !== 'win32') return
    try {
      await fsp.writeFile(`${file}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3')
    } catch {
      // z. B. FAT/exFAT oder Netzlaufwerk ohne Datenströme
    }
  }

  /** Upload verwerfen (`POST …/cancel`). Nur solange er noch empfängt. */
  async cancelUpload(inboxId: string, key: string): Promise<Result<object>> {
    const found = this.findUpload(inboxId, key)
    if (!found) return fail('not_found')
    this.aborted.add(found.id)
    try {
      return await this.lock(`u:${found.id}`, async () => {
        const e = this.entries.get(found.id)
        if (!e) return fail('not_found')
        if (e.state !== 'receiving') return fail('state')
        await this.dropEntry(e.id, true)
        return { ok: true as const }
      })
    } finally {
      this.aborted.delete(found.id)
    }
  }

  /** Eintrag löschen (Besitzer). Die Datei auf der Platte bleibt, außer `removeFile`. */
  async deleteEntry(inboxId: string, entryId: string, opts: { removeFile?: boolean } = {}): Promise<boolean> {
    const e = isInboxId(inboxId) && isEntryId(entryId) ? this.entries.get(entryId) : undefined
    if (!e || e.inboxId !== inboxId) return false
    this.aborted.add(entryId)
    try {
      return await this.lock(`u:${entryId}`, async () => {
        const cur = this.entries.get(entryId)
        if (!cur) return false
        if (opts.removeFile && cur.state === 'ready') {
          const p = this.entryPath(inboxId, entryId)
          if (p) await fsp.rm(p, { force: true }).catch(() => undefined)
        }
        await this.dropEntry(entryId, true)
        return true
      })
    } finally {
      this.aborted.delete(entryId)
    }
  }

  // --- Aufräumen ------------------------------------------------------------------------------------------

  /**
   * Verwirft hängende Uploads nach den Regeln aus inbox-policy, entfernt alte
   * fehlgeschlagene Einträge und löscht `.part`-Dateien, zu denen kein laufender Upload
   * gehört. Beim Start und im Minutentakt aufrufen.
   */
  async sweep(opts: { underPressure?: boolean } = {}): Promise<{ discarded: number; failedDropped: number; orphans: number }> {
    if (!this.ready) return { discarded: 0, failedDropped: 0, orphans: 0 }
    const now = this.now()
    let discarded = 0
    let failedDropped = 0
    for (const e of [...this.entries.values()]) {
      if (e.state === 'receiving' && e.upload) {
        const reason = discardReason({
          upload: { startedAt: e.startedAt, lastActivity: e.upload.lastActivity, committed: e.upload.committed },
          inbox: this.inboxes.get(e.inboxId) ?? null,
          now,
          underPressure: opts.underPressure
        })
        if (reason && !this.activeChunks.has(e.id)) {
          const ok = await this.lock(`u:${e.id}`, async () => {
            const cur = this.entries.get(e.id)
            if (!cur || cur.state !== 'receiving' || this.activeChunks.has(e.id)) return false
            await this.dropEntry(e.id, true)
            return true
          })
          if (ok) discarded++
        }
      } else if (e.state === 'failed' && shouldDropFailed(e.startedAt, now)) {
        await this.lock(`u:${e.id}`, () => this.dropEntry(e.id, false))
        failedDropped++
      }
    }
    // Verwaiste .part-Dateien in allen bekannten Wurzeln.
    const roots = new Set<string>([resolve(this.target)])
    for (const e of this.entries.values()) roots.add(resolve(e.root))
    let orphans = 0
    for (const root of roots) {
      const dir = inside(root, '.unfertig')
      const names = await fsp.readdir(dir).catch(() => [] as string[])
      for (const n of names) {
        if (!n.endsWith('.part')) continue
        const id = n.slice(0, -5)
        if (!isEntryId(id)) continue
        const owner = this.entries.get(id)
        if (owner && (owner.state === 'receiving' || owner.state === 'checking')) continue
        await fsp.rm(inside(dir, n), { force: true }).catch(() => undefined)
        orphans++
      }
    }
    return { discarded, failedDropped, orphans }
  }
}
