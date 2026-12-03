// Benachrichtigung über Eingänge: neue Eingänge erkennen und über ein paar Sekunden
// bündeln, damit zehn Dateien nicht zehn Meldungen machen. Rein und elektronfrei, Zeitgeber
// einsteckbar (tests/inbox-notify.test.ts).
import { cleanText } from './inbox-names'

export const NOTIFY_BATCH_MS = 5_000

export interface ArrivalEntry {
  id: string
  inboxId: string
  name: string
  state: string
  receivedAt?: number
}

/**
 * Eingänge, die fertig abgelegt (`ready`) oder als Fund (`infected`) abgeschlossen und
 * noch nicht gemeldet sind. Trägt sie in `seen` ein.
 */
export function collectArrivals<T extends ArrivalEntry>(entries: readonly T[], seen: Set<string>): T[] {
  const out: T[] = []
  for (const e of entries) {
    if ((e.state !== 'ready' && e.state !== 'infected') || seen.has(e.id)) continue
    seen.add(e.id)
    out.push(e)
  }
  return out
}

export interface Arrival {
  inboxId: string
  title: string
  name: string
  infected: boolean
}

export interface BatchItem {
  inboxId: string
  title: string
  received: number
  infected: number
  /** Name der ersten Datei, für die Meldung bei genau einer. */
  firstName: string
}

export class ArrivalBatcher {
  private items = new Map<string, BatchItem>()
  private timer: unknown = null

  constructor(
    private readonly flush: (items: BatchItem[]) => void,
    private readonly timers: {
      set: (fn: () => void, ms: number) => unknown
      clear: (t: unknown) => void
    } = {
      set: (fn, ms) => setTimeout(fn, ms),
      clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>)
    },
    private readonly windowMs: number = NOTIFY_BATCH_MS
  ) {}

  add(a: Arrival): void {
    const cur = this.items.get(a.inboxId) ?? {
      inboxId: a.inboxId,
      title: a.title,
      received: 0,
      infected: 0,
      firstName: a.name
    }
    if (a.infected) cur.infected++
    else cur.received++
    this.items.set(a.inboxId, cur)
    // Fenster beginnt mit dem ersten Eingang und wird nicht verlängert.
    if (this.timer === null) {
      this.timer = this.timers.set(() => {
        this.timer = null
        this.fire()
      }, this.windowMs)
    }
  }

  private fire(): void {
    const list = [...this.items.values()]
    this.items.clear()
    if (list.length > 0) this.flush(list)
  }

  /** Beenden: offenes Fenster verwerfen. */
  dispose(): void {
    if (this.timer !== null) this.timers.clear(this.timer)
    this.timer = null
    this.items.clear()
  }
}

/** Titel und Text der Meldung für einen Bündel-Eintrag (Namen kommen von Fremden: bereinigt und gekürzt). */
export function describeBatch(b: BatchItem): { title: string; body: string } {
  const where = cleanText(b.title, 60) || 'Briefkasten'
  const total = b.received + b.infected
  let body: string
  if (total === 1 && b.received === 1) body = `„${cleanText(b.firstName, 60)}“ ist angekommen.`
  else if (b.infected === 0) body = `${b.received} Dateien sind angekommen.`
  else if (b.received === 0) {
    body = b.infected === 1 ? 'Der Virenscan hat eine Datei gelöscht.' : `Der Virenscan hat ${b.infected} Dateien gelöscht.`
  } else {
    body = `${b.received} Dateien sind angekommen, ${b.infected} hat der Virenscan gelöscht.`
  }
  return { title: `Post im Briefkasten „${where}“`, body }
}

/**
 * Hinterher-Zeitgeber: führt `fn` höchstens einmal je `ms` aus, mit nachlaufendem Aufruf,
 * damit der letzte Stand nie verloren geht. Für `inbox:changed` (feuert je Teil).
 */
export class TrailingThrottle {
  private timer: unknown = null
  private last = -Infinity

  constructor(
    private readonly fn: () => void,
    private readonly ms: number,
    private readonly now: () => number = Date.now,
    private readonly timers: {
      set: (fn: () => void, ms: number) => unknown
      clear: (t: unknown) => void
    } = {
      set: (f, d) => setTimeout(f, d),
      clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>)
    }
  ) {}

  trigger(): void {
    if (this.timer !== null) return
    const wait = this.last + this.ms - this.now()
    if (wait <= 0) {
      this.last = this.now()
      this.fn()
      return
    }
    this.timer = this.timers.set(() => {
      this.timer = null
      this.last = this.now()
      this.fn()
    }, wait)
  }

  dispose(): void {
    if (this.timer !== null) this.timers.clear(this.timer)
    this.timer = null
  }
}
