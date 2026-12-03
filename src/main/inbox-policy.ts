// Regeln des Briefkastens als reine Entscheidungen: Standardwerte und Grenzen,
// "darf ein Upload beginnen", "was ist zu verwerfen", Ratenzähler. Nichts hier fasst
// Platte, Netz oder Uhr an (die Uhr kommt als Argument), damit jede Regel einzeln
// getestet werden kann. Die Zahlen stammen aus Abschnitt 3 des Bauplans.
import { INBOX_ERROR_STATUS, type InboxErrorCode } from '../einwurf/protocol'

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// --- Standardwerte und Grenzen ----------------------------------------------------------

export const INBOX_DEFAULTS = {
  /** Ablauf des Links: 7 Tage. „Ohne Ablauf“ ist wählbar, aber nie voreingestellt. */
  ttlMs: 7 * DAY,
  maxTotalBytes: 10 * GiB,
  /** Größe je Datei: standardmäßig wie die Gesamtgröße. */
  maxFileBytes: 10 * GiB,
  maxFiles: 100
} as const

/** Wählbarer Ablauf (Bauplan: 24 h, 7 Tage, 30 Tage, „bis ich schließe“ = null). */
export const INBOX_TTL_CHOICES_MS: readonly (number | null)[] = [DAY, 7 * DAY, 30 * DAY, null]

export const INBOX_LIMITS = {
  minTotalBytes: 1 * GiB,
  maxTotalBytes: 100 * GiB,
  maxFilesCap: 1000,
  /** Offene Briefkästen gleichzeitig. */
  maxOpenInboxes: 20,
  /** Laufende Uploads je Briefkasten. */
  maxUploadsPerInbox: 3,
  /** Gleichzeitig laufende Teil-Anfragen gesamt; je Upload höchstens eine. */
  maxChunkRequests: 6,
  /** Freier Platz, der auf der Platte bleiben muss. */
  freeReserveBytes: 2 * GiB,
  /** Stillstand im Anfragekörper, danach bricht der Server ab. */
  bodyStallMs: 30_000,
  /** Upload ohne jedes Byte wird nach dieser Zeit verworfen. */
  noByteMs: 10 * MINUTE,
  /** Angefangener, stehender Upload wird nach dieser Zeit verworfen. */
  staleMs: DAY,
  /** Bei Platzbedarf genügt schon diese Stille. */
  staleUnderPressureMs: HOUR,
  /** Ist der Briefkasten zu, darf ein Upload noch so lange still sein, bevor er als stockend gilt. */
  closedStallMs: 5 * MINUTE,
  /** Fehlgeschlagene Einträge bleiben so lange sichtbar. */
  failedKeepMs: DAY,
  titleChars: 80,
  noteChars: 500,
  fileNameChars: 200,
  uploadNoteChars: 300
} as const

export const RATE_LIMITS = {
  /** `up`-Anfragen je Briefkasten und Minute. */
  perInboxPerMin: 30,
  /** `up`-Anfragen gesamt je Minute. */
  totalPerMin: 60,
  /** Ungültige Upload-Anfragen gesamt je Minute, darüber folgt die Sperre. */
  invalidPerMin: 120,
  /** Dauer der Sperre. */
  lockMs: MINUTE
} as const

// --- Zustand eines Briefkastens ----------------------------------------------------------------

export type InboxAvailability = 'open' | 'closed' | 'expired' | 'blocked'

/** Ist der Briefkasten jetzt offen? Gesperrt (Relay-Zustand) geht vor geschlossen vor abgelaufen. */
export function inboxAvailability(
  inbox: { closedAt?: number | null; expiresAt: number | null },
  now: number,
  blocked = false
): InboxAvailability {
  if (blocked) return 'blocked'
  if (inbox.closedAt != null) return 'closed'
  if (inbox.expiresAt != null && now >= inbox.expiresAt) return 'expired'
  return 'open'
}

// --- Darf ein Upload beginnen? -------------------------------------------------------------------------

export interface StartInput {
  inbox: {
    closedAt?: number | null
    expiresAt: number | null
    limits: { maxTotalBytes: number; maxFileBytes: number; maxFiles: number }
  }
  now: number
  /** Relay-Zustand `blocked`: dann nimmt die App nichts mehr an. */
  blocked?: boolean
  /** Angekündigte Größe der neuen Datei. */
  size: number
  /** Bytes der angenommenen Dateien (fertig und in Prüfung). */
  usedBytes: number
  /** Angekündigte Größen der LAUFENDEN Uploads (ganze Größe, nicht nur das Angekommene). */
  pendingDeclaredBytes: number
  /** Noch nicht geschriebener Rest der laufenden Uploads (angekündigt minus angekommen). */
  pendingRemainingBytes: number
  /** Dateien im Briefkasten, laufende eingerechnet. */
  fileCount: number
  /** Laufende Uploads in diesem Briefkasten. */
  runningUploads: number
  /** Freier Platz auf dem Ziel-Laufwerk jetzt; `null` = unbekannt (dann gilt die Platzprüfung als bestanden). */
  freeDiskBytes: number | null
}

export type Decision = { ok: true } | { ok: false; code: InboxErrorCode; status: number }

function no(code: InboxErrorCode): Decision {
  return { ok: false, code, status: INBOX_ERROR_STATUS[code] }
}

/**
 * Entscheidung über `POST /up`. Reihenfolge: erst Zustand des Briefkastens (gesperrt,
 * zu, abgelaufen), dann die Anfrage selbst, dann Dateizahl und Größe, zuletzt, was sich
 * von allein wieder lösen kann (laufende Uploads). Ein Rückgabecode mit Status
 * wie im Plan 2.5.
 */
export function canStartUpload(i: StartInput): Decision {
  const avail = inboxAvailability(i.inbox, i.now, i.blocked)
  if (avail !== 'open') return no(avail)
  if (!Number.isSafeInteger(i.size) || i.size < 0) return no('bad_request')
  if (i.size > i.inbox.limits.maxFileBytes) return no('too_large')
  if (i.fileCount >= i.inbox.limits.maxFiles) return no('too_many_files')
  // Das Kontingent zählt auch, was laufende Uploads schon angekündigt haben: sonst
  // könnte man mit vielen halben Uploads weit über die Grenze hinaus zusagen lassen.
  if (i.usedBytes + i.pendingDeclaredBytes + i.size > i.inbox.limits.maxTotalBytes) return no('no_space')
  if (i.freeDiskBytes != null && i.freeDiskBytes - i.pendingRemainingBytes - i.size < INBOX_LIMITS.freeReserveBytes) {
    return no('no_space')
  }
  if (i.runningUploads >= INBOX_LIMITS.maxUploadsPerInbox) return no('busy')
  return { ok: true }
}

// --- Was ist zu verwerfen? -------------------------------------------------------------------------------

export interface DiscardInput {
  /** Der Upload im Zustand „empfängt“. */
  upload: { startedAt: number; lastActivity: number; committed: number }
  /** `null` = der Briefkasten existiert nicht mehr. */
  inbox: { closedAt?: number | null; expiresAt: number | null } | null
  now: number
  /** Platz wird knapp: stehende Uploads fliegen früher raus. */
  underPressure?: boolean
}

export type DiscardReason = 'no_inbox' | 'no_bytes' | 'stale' | 'closed_stalled'

/**
 * Soll dieser laufende Upload weg? Gibt den Grund zurück oder null. Ein Upload, der
 * läuft (kürzlich Bytes), bleibt auch nach Schließen oder Ablauf des Briefkastens
 * bestehen und darf zu Ende kommen; stockt er dann, fliegt er schon nach wenigen
 * Minuten statt erst nach 24 Stunden.
 */
export function discardReason(i: DiscardInput): DiscardReason | null {
  if (i.inbox == null) return 'no_inbox'
  const idle = i.now - i.upload.lastActivity
  if (i.upload.committed === 0 && i.now - i.upload.startedAt >= INBOX_LIMITS.noByteMs) return 'no_bytes'
  const stale = i.underPressure ? INBOX_LIMITS.staleUnderPressureMs : INBOX_LIMITS.staleMs
  if (idle >= stale) return 'stale'
  if (inboxAvailability(i.inbox, i.now) !== 'open' && idle >= INBOX_LIMITS.closedStallMs) return 'closed_stalled'
  return null
}

/** Soll ein fehlgeschlagener Eintrag aus der Liste verschwinden? */
export function shouldDropFailed(startedAt: number, now: number): boolean {
  return now - startedAt >= INBOX_LIMITS.failedKeepMs
}

// --- Ratenzähler ---------------------------------------------------------------------------------------------

export type RateDecision = { ok: true } | { ok: false; retryAfterMs: number }

/**
 * Gleitende Minutenfenster im Arbeitsspeicher, ohne IP-Adressen: gezählt wird je
 * Briefkasten und gesamt, nie je Absender. Nur angenommene Anfragen zählen, damit
 * ein abgewiesener Ansturm das Fenster nicht weiter verlängert. Die Uhr kommt von außen.
 */
export class RateLimiter {
  private readonly now: () => number
  private readonly perInbox = new Map<string, number[]>()
  private total: number[] = []
  private invalid: number[] = []
  private lockedUntil = 0

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  private static prune(list: number[], t: number): void {
    // Zeitstempel sind aufsteigend, also genügt ein Schnitt von vorn.
    let n = 0
    while (n < list.length && t - list[n] >= MINUTE) n++
    if (n > 0) list.splice(0, n)
  }

  /** Läuft gerade die 60-Sekunden-Sperre? Wie lange noch (ms), sonst 0. */
  lockedFor(): number {
    return Math.max(0, this.lockedUntil - this.now())
  }

  /**
   * Darf eine `up`-Anfrage für diesen (bekannten!) Briefkasten durch? Unbekannte IDs
   * gehören nicht hierher, sonst legte jeder Fehlgriff einen Eintrag an; sie zählen
   * über noteInvalid().
   */
  allowUp(inboxId: string): RateDecision {
    const t = this.now()
    const lock = this.lockedUntil - t
    if (lock > 0) return { ok: false, retryAfterMs: lock }
    RateLimiter.prune(this.total, t)
    let list = this.perInbox.get(inboxId)
    if (list) RateLimiter.prune(list, t)
    if (this.total.length >= RATE_LIMITS.totalPerMin) {
      return { ok: false, retryAfterMs: Math.max(1, MINUTE - (t - this.total[0])) }
    }
    if (list && list.length >= RATE_LIMITS.perInboxPerMin) {
      return { ok: false, retryAfterMs: Math.max(1, MINUTE - (t - list[0])) }
    }
    if (!list) {
      list = []
      this.perInbox.set(inboxId, list)
    }
    list.push(t)
    this.total.push(t)
    return { ok: true }
  }

  /** Eine ungültige Upload-Anfrage (unbekannte ID, falsches Format, falscher Schlüssel …). */
  noteInvalid(): void {
    const t = this.now()
    RateLimiter.prune(this.invalid, t)
    this.invalid.push(t)
    if (this.invalid.length > RATE_LIMITS.invalidPerMin) {
      this.lockedUntil = t + RATE_LIMITS.lockMs
      this.invalid = []
    }
  }

  /** Räumt leere Einträge weg; im Minutentakt aufrufbar, damit die Tabelle nicht wächst. */
  sweep(): void {
    const t = this.now()
    for (const [id, list] of this.perInbox) {
      RateLimiter.prune(list, t)
      if (list.length === 0) this.perInbox.delete(id)
    }
    RateLimiter.prune(this.total, t)
    RateLimiter.prune(this.invalid, t)
  }

  /** Nur für Tests: wie viele Briefkästen führt die Tabelle? */
  get trackedInboxes(): number {
    return this.perInbox.size
  }
}
