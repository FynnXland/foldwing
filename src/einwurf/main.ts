// Einwurf im Sandbox-iframe (leere Herkunft, CSP `EINWURF_CSP`): Dateien wählen oder
// hineinziehen und nacheinander in Teilen an den Briefkasten schicken. Der Ablauf selbst
// steht in upload.ts, Pfade und Texte in logic.ts. Hier ist nur das DOM, und zwar nur über
// `textContent` und Attribute: nie `innerHTML`, kein Skript, kein `blob:`, kein Worker.
import { closedText, einwurfPaths, formatBytes, itemView, parseEinwurfHash, summaryText, type ItemState } from './logic'
import { retryStep } from './protocol'
import { FileJob, Session, type Outcome } from './upload'

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

const statusEl = $('status')
const boxEl = $('box')
const titleEl = $('title')
const limitsEl = $('limits')
const dropEl = $('drop')
const pickEl = $('pick')
const fileEl = $<HTMLInputElement>('file')
const sumEl = $('sum')
const listEl = $('list')
const keepEl = $('keep')
const againEl = $('again')

function say(text: string): void {
  statusEl.textContent = text
  statusEl.hidden = text === ''
}

interface Item {
  file: File
  state: ItemState
  job: FileJob | null
  el: HTMLLIElement
  text: HTMLElement
  bar: HTMLProgressElement
  act: HTMLButtonElement
}

const target = parseEinwurfHash(location.hash)
if (!target) {
  say('Dieser Link ist nicht vollständig. Frag noch einmal nach dem Link.')
} else {
  start(target)
}

function start(t: NonNullable<typeof target>): void {
  const session = new Session({
    fetch: (url, init) => fetch(url, init),
    // In der Sandbox ist `location.origin` "null"; die Adresse des Dokuments stimmt trotzdem.
    documentUrl: location.href,
    paths: einwurfPaths(t),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    subtle: typeof crypto !== 'undefined' ? crypto.subtle : undefined
  })

  const items: Item[] = []
  let running = false
  let paused = false

  const sync = (): void => {
    for (const it of items) paint(it)
    sumEl.textContent = summaryText(items.map((i) => i.state))
  }

  function paint(it: Item): void {
    const v = itemView(it.state, { maxFileBytes: session.info?.maxFileBytes })
    it.text.textContent = v.text
    it.el.className = `item item--${it.state.kind}`
    it.bar.hidden = v.percent === null
    if (v.percent !== null) it.bar.value = v.percent
    it.act.hidden = v.action === null
    it.act.textContent = v.action === 'cancel' ? 'Abbrechen' : v.action === 'resume' ? 'Weiter' : 'Noch mal'
    it.act.dataset.action = v.action ?? ''
  }

  function add(file: File): void {
    const el = document.createElement('li')
    const head = document.createElement('div')
    head.className = 'item__name'
    head.textContent = file.name
    const size = document.createElement('span')
    size.className = 'item__size'
    size.textContent = formatBytes(file.size)
    head.appendChild(size)
    const text = document.createElement('div')
    text.className = 'item__text'
    const act = document.createElement('button')
    act.type = 'button'
    act.className = 'btn btn--small item__act'
    const bar = document.createElement('progress')
    bar.className = 'item__bar'
    bar.max = 100
    bar.value = 0
    el.append(head, act, text, bar)
    const it: Item = { file, state: { kind: 'waiting' }, job: null, el, text, bar, act }
    act.addEventListener('click', () => onAction(it))
    items.push(it)
    listEl.appendChild(el)
    paint(it)
  }

  function onAction(it: Item): void {
    const a = it.act.dataset.action
    if (a === 'cancel') {
      if (it.job) it.job.cancel()
      else {
        it.state = { kind: 'cancelled' }
        sync()
      }
    } else if (a === 'resume' || a === 'retry') {
      // Fortsetzen nimmt den alten Job (Server-Stand), „Noch mal“ beginnt neu.
      if (a === 'retry') it.job = null
      it.state = { kind: 'waiting' }
      paused = false
      sync()
      void pump()
    }
  }

  function precheck(it: Item): Outcome | null {
    const info = session.info
    if (it.file.size < 1) return { status: 'rejected', code: 'empty' }
    if (info && it.file.size > info.maxFileBytes) return { status: 'rejected', code: 'too_large' }
    return null
  }

  async function pump(): Promise<void> {
    if (running) return
    running = true
    try {
      for (;;) {
        const it = items.find((i) => i.state.kind === 'waiting')
        if (!it || paused) break
        const size = it.file.size
        const early = precheck(it)
        if (early) {
          it.state = early.status === 'rejected' ? { kind: 'rejected', code: early.code } : { kind: 'cancelled' }
          sync()
          continue
        }
        if (!it.job) {
          it.job = new FileJob(session, it.file, it.file.name, undefined, {
            progress: (sent, total) => {
              it.state = { kind: 'sending', sent, size: total }
              sync()
            },
            wait: (delayMs) => {
              it.state = { kind: 'lost', delayMs }
              sync()
            },
            checking: () => {
              it.state = { kind: 'checking' }
              sync()
            }
          })
        }
        it.state = { kind: 'sending', sent: it.job.sent, size }
        sync()
        let out: Outcome
        try {
          out = await it.job.run()
        } catch {
          out = { status: 'rejected', code: 'internal' }
        }
        if (out.status === 'done') it.state = { kind: 'done' }
        else if (out.status === 'rejected') it.state = { kind: 'rejected', code: out.code }
        else if (out.status === 'cancelled') it.state = { kind: 'cancelled' }
        else {
          it.state = { kind: 'stopped' }
          paused = true
        }
        sync()
      }
    } finally {
      running = false
    }
  }

  function take(files: FileList | File[] | null | undefined): void {
    if (!files) return
    for (const f of Array.from(files)) add(f)
    sync()
    void pump()
  }

  pickEl.addEventListener('click', () => fileEl.click())
  fileEl.addEventListener('change', () => {
    take(fileEl.files)
    fileEl.value = ''
  })

  let depth = 0
  const over = (on: boolean): void => {
    dropEl.classList.toggle('drop--over', on)
  }
  // Ein Fehlwurf neben die Fläche soll nicht die ganze Seite durch die Datei ersetzen.
  window.addEventListener('dragover', (e) => e.preventDefault())
  window.addEventListener('drop', (e) => e.preventDefault())
  dropEl.addEventListener('dragenter', (e) => {
    e.preventDefault()
    depth++
    over(true)
  })
  dropEl.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1)
    if (depth === 0) over(false)
  })
  dropEl.addEventListener('drop', (e) => {
    e.preventDefault()
    depth = 0
    over(false)
    take(e.dataTransfer?.files)
  })

  // --- Start: Auskunft holen, bei Netzfehlern wiederholen --------------------------------

  let attempt = 0
  let since: number | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  async function connect(): Promise<void> {
    if (timer) clearTimeout(timer)
    timer = null
    againEl.hidden = true
    say('Einen Moment …')
    const r = await session.refresh()
    if (r.kind === 'ok') {
      say('')
      titleEl.textContent = r.info.title
      limitsEl.textContent = `Pro Datei bis ${formatBytes(r.info.maxFileBytes)}.`
      boxEl.hidden = false
      keepEl.hidden = false
      return
    }
    if (r.kind === 'closed') return say(closedText(r.info.reason))
    if (r.kind === 'gone') return say(r.code === 'blocked' ? 'Dieser Link ist gesperrt.' : 'Diesen Briefkasten gibt es nicht (mehr).')
    // Nicht erreichbar: langsam öfter nachfragen, nach langer Zeit nur noch per Knopf.
    const now = Date.now()
    since ??= now
    const step = retryStep(attempt++, now - since)
    if (step.action === 'stop') {
      say('Der Briefkasten ist nicht erreichbar.')
      againEl.hidden = false
      return
    }
    say('Der Briefkasten ist gerade nicht erreichbar. Ich versuche es gleich noch mal.')
    againEl.hidden = false
    timer = setTimeout(() => void connect(), step.delayMs)
  }

  againEl.addEventListener('click', () => {
    attempt = 0
    since = null
    void connect()
  })

  void connect()
}
