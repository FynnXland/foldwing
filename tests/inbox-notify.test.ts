import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ArrivalBatcher,
  TrailingThrottle,
  collectArrivals,
  describeBatch,
  type BatchItem
} from '../src/main/inbox-notify'

/** Handgemachte Uhr: Zeitgeber laufen erst, wenn `advance` sie fällig macht. */
function fakeClock() {
  let now = 0
  let nextId = 1
  const pending = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => now,
    timers: {
      set: (fn: () => void, ms: number): unknown => {
        const id = nextId++
        pending.set(id, { at: now + ms, fn })
        return id
      },
      clear: (t: unknown): void => void pending.delete(t as number)
    },
    advance(ms: number): void {
      now += ms
      for (const [id, t] of [...pending]) {
        if (t.at <= now) {
          pending.delete(id)
          t.fn()
        }
      }
    },
    get open(): number {
      return pending.size
    }
  }
}

test('collectArrivals: nur fertige und Funde, jeder Eintrag nur einmal', () => {
  const seen = new Set<string>(['alt'])
  const e = (id: string, state: string) => ({ id, inboxId: 'B', name: id, state })
  const first = collectArrivals([e('alt', 'ready'), e('a', 'ready'), e('b', 'checking'), e('c', 'infected'), e('d', 'failed')], seen)
  assert.deepEqual(first.map((x) => x.id), ['a', 'c'])
  assert.deepEqual(collectArrivals([e('a', 'ready'), e('b', 'ready')], seen).map((x) => x.id), ['b'])
})

test('ArrivalBatcher: bündelt über 5 s je Briefkasten, ein Aufruf', () => {
  const c = fakeClock()
  const out: BatchItem[][] = []
  const b = new ArrivalBatcher((items) => out.push(items), c.timers)
  b.add({ inboxId: 'A', title: 'Fotos', name: 'x.jpg', infected: false })
  c.advance(3000)
  b.add({ inboxId: 'A', title: 'Fotos', name: 'y.jpg', infected: false })
  b.add({ inboxId: 'A', title: 'Fotos', name: 'z.exe', infected: true })
  b.add({ inboxId: 'B', title: 'Rest', name: 'q', infected: false })
  assert.equal(out.length, 0)
  c.advance(2000) // 5 s nach dem ersten
  assert.equal(out.length, 1)
  const a = out[0].find((i) => i.inboxId === 'A')!
  assert.deepEqual([a.received, a.infected, a.firstName], [2, 1, 'x.jpg'])
  assert.equal(out[0].length, 2)
  // Danach beginnt ein neues Fenster.
  b.add({ inboxId: 'A', title: 'Fotos', name: 'n', infected: false })
  c.advance(5000)
  assert.equal(out.length, 2)
})

test('ArrivalBatcher.dispose: verwirft das offene Fenster', () => {
  const c = fakeClock()
  let n = 0
  const b = new ArrivalBatcher(() => n++, c.timers)
  b.add({ inboxId: 'A', title: 't', name: 'n', infected: false })
  b.dispose()
  c.advance(10_000)
  assert.equal(n, 0)
  assert.equal(c.open, 0)
})

test('describeBatch: Texte je Fall, Namen bereinigt', () => {
  const base = { inboxId: 'A', title: 'Fotos', firstName: 'a\u202Eb.jpg' }
  assert.equal(describeBatch({ ...base, received: 1, infected: 0 }).body, '„a b.jpg“ ist angekommen.')
  assert.equal(describeBatch({ ...base, received: 3, infected: 0 }).body, '3 Dateien sind angekommen.')
  assert.equal(describeBatch({ ...base, received: 0, infected: 1 }).body, 'Der Virenscan hat eine Datei gelöscht.')
  assert.equal(describeBatch({ ...base, received: 2, infected: 1 }).body, '2 Dateien sind angekommen, 1 hat der Virenscan gelöscht.')
  assert.equal(describeBatch({ ...base, received: 1, infected: 0 }).title, 'Post im Briefkasten „Fotos“')
})

test('TrailingThrottle: sofort, dann höchstens einmal je Fenster, letzter Stand läuft nach', () => {
  const c = fakeClock()
  let n = 0
  const t = new TrailingThrottle(() => n++, 1000, c.now, c.timers)
  t.trigger()
  assert.equal(n, 1)
  t.trigger()
  t.trigger()
  assert.equal(n, 1)
  c.advance(999)
  assert.equal(n, 1)
  c.advance(1)
  assert.equal(n, 2)
  c.advance(5000)
  t.trigger()
  assert.equal(n, 3)
  t.trigger()
  t.dispose()
  c.advance(5000)
  assert.equal(n, 3)
})
