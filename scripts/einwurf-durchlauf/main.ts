// Durchlauf des Einwurfs in Electron, ohne Tunnel: echter Server, echter InboxStore im
// Temp-Ordner, Seite `/b/<B>` (Direkt-Familie) mit dem Sandbox-iframe, eine Datei wird per
// DevTools-Protokoll in die Dateiwahl des iframes gelegt. Gestartet von
// scripts/einwurf-durchlauf.mjs (bündelt diese Datei und ruft Electron auf).
//
// Eigener Datenordner (Temp), Port 0: berührt weder %APPDATA%\foldwing noch Port 8787.
import { app, BrowserWindow, nativeTheme } from 'electron'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ShareStore } from '../../src/main/store'
import { startServer, type ServerHandle } from '../../src/main/server'
import { InboxStore } from '../../src/main/inbox-store'
import { InboxHttp } from '../../src/main/inbox-http'

const OUT = process.env.EINWURF_OUT as string
// Darstellung für Bilder: Thema (hell/dunkel), Fensterbreite, Szenario (leer = nur die Seite,
// dateien = eine fertige und eine laufende Datei, sonst der volle Durchlauf mit Prüfungen).
const THEME = process.env.EINWURF_THEME === 'light' || process.env.EINWURF_THEME === 'dark' ? process.env.EINWURF_THEME : null
const WIDTH = Number(process.env.EINWURF_WIDTH) || 860
const SZENARIO = process.env.EINWURF_SZENARIO ?? 'durchlauf'
const NAME = process.env.EINWURF_NAME ?? 'einwurf'
const ROOT = process.env.EINWURF_ROOT as string
const MiB = 1024 * 1024
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const tmp = process.env.EINWURF_TMP ?? mkdtempSync(join(tmpdir(), 'foldwing-einwurf-run-'))
app.setPath('userData', join(tmp, 'electron-userdata'))
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache')
if (THEME) nativeTheme.themeSource = THEME

const log: string[] = []
const say = (s: string): void => {
  log.push(s)
  console.log(s)
}

interface Node {
  nodeId: number
  attributes?: string[]
  children?: Node[]
  contentDocument?: Node
}

function findById(n: Node, id: string): Node | null {
  const a = n.attributes ?? []
  for (let i = 0; i + 1 < a.length; i += 2) if (a[i] === 'id' && a[i + 1] === id) return n
  for (const c of [...(n.children ?? []), ...(n.contentDocument ? [n.contentDocument] : [])]) {
    const f = findById(c, id)
    if (f) return f
  }
  return null
}

async function run(): Promise<number> {
  const result: Record<string, unknown> = { fehler: [] as string[] }
  const errors = result.fehler as string[]
  let server: ServerHandle | null = null
  let store: InboxStore | null = null
  let win: BrowserWindow | null = null
  try {
    const inDir = join(tmp, 'in')
    mkdirSync(inDir)
    const big = randomBytes(12 * MiB + 7)
    const small = randomBytes(300_001)
    const bigPath = join(inDir, 'gross-12MiB.bin')
    const smallPath = join(inDir, 'klein.dat')
    writeFileSync(bigPath, big)
    writeFileSync(smallPath, small)

    const shares = new ShareStore(join(tmp, 'shares'))
    await shares.init()
    store = new InboxStore({
      dataDir: join(tmp, 'userData'),
      targetDir: join(tmp, 'Ziel'),
      freeSpace: async () => 10 ** 15
    })
    await store.init()
    const box = await store.createInbox({ title: 'Durchlauf <b>fett</b>', note: 'Nur ein Test.' })
    server = await startServer(shares, 0, {
      deviceId: () => 'TestDev1',
      inbox: new InboxHttp({ store }),
      einwurfDir: join(ROOT, 'resources', 'einwurf')
    })
    const base = `http://127.0.0.1:${server.port}`
    say(`Server auf ${base}, Briefkasten ${box.id}`)

    win = new BrowserWindow({ width: WIDTH, height: 880, useContentSize: true, show: true, webPreferences: { sandbox: true, contextIsolation: true } })
    const consoleLines: string[] = []
    win.webContents.on('console-message', (...args: unknown[]) => {
      const e = args[0] as { level?: unknown; message?: string }
      const msg = typeof e?.message === 'string' ? e.message : String(args[2] ?? '')
      const level = e?.level ?? args[1]
      consoleLines.push(`[${String(level)}] ${msg}`)
    })
    win.webContents.on('did-fail-load', (_e, code, desc, url) => errors.push(`Laden fehlgeschlagen: ${code} ${desc} ${url}`))

    await win.loadURL(`${base}/b/${box.id}`)
    say('Seite geladen')

    const frameOf = (): Electron.WebFrameMain | null =>
      win!.webContents.mainFrame.frames.find((f) => f.url.includes('/_/einwurf/einwurf.html')) ?? null
    const until = async (what: string, fn: () => Promise<boolean> | boolean, ms = 30_000): Promise<void> => {
      const t0 = Date.now()
      while (Date.now() - t0 < ms) {
        try {
          if (await fn()) return
        } catch {
          // Frame noch nicht da
        }
        await sleep(100)
      }
      throw new Error(`Zeitüberschreitung: ${what}`)
    }
    await until('iframe', () => frameOf() !== null)
    const frame = (): Electron.WebFrameMain => frameOf() as Electron.WebFrameMain
    result.iframeUrl = frame().url.replace(/t=[A-Za-z0-9]+/, 't=<B>')
    await until('Einwurf bereit', async () => (await frame().executeJavaScript(`!document.getElementById('box').hidden`)) === true)
    result.imFrame = await frame().executeJavaScript(
      `JSON.stringify({ origin: location.origin, secure: isSecureContext, subtle: typeof (crypto && crypto.subtle), fuell: document.getElementById('filltext').textContent, ohneTitel: !document.getElementById('title'), ohnePerDatei: !/Pro Datei/.test(document.body.textContent), hoehe: innerHeight })`
    )
    say(`Im iframe: ${String(result.imFrame)}`)
    result.sandboxProbe = await frame().executeJavaScript(
      `(() => { const r = {}; r.windowOrigin = window.origin; r.locOrigin = location.origin; try { document.cookie; r.cookie = 'lesbar' } catch (e) { r.cookie = e.name } try { localStorage.length; r.storage = 'lesbar' } catch (e) { r.storage = e.name } r.frameElement = (() => { try { return String(window.frameElement) } catch (e) { return e.name } })(); return JSON.stringify(r) })()`
    )
    say(`Sandbox-Probe: ${String(result.sandboxProbe)}`)

    // `/e` erreichbar (von der Seite des Hosts aus, gleiche Herkunft)
    const info = await fetch(`${base}/b/${box.id}/e`)
    result.eStatus = info.status

    // Dateien in die Dateiwahl des iframes legen (DevTools-Protokoll)
    const dbg = win.webContents.debugger
    dbg.attach('1.3')
    // Das Sandbox-iframe (leere Herkunft) läuft in einem eigenen Prozess; sein DOM hängt
    // deshalb an einer eigenen Sitzung des DevTools-Protokolls.
    const sessions: { sessionId: string; url: string }[] = []
    dbg.on('message', (_e, method, params: { sessionId?: string; targetInfo?: { url?: string } }) => {
      if (method === 'Target.attachedToTarget' && params.sessionId) {
        sessions.push({ sessionId: params.sessionId, url: params.targetInfo?.url ?? '' })
      }
    })
    await dbg.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
    await until('Sitzung für das iframe', () => sessions.some((x) => x.url.includes('/_/einwurf/einwurf.html')))
    const sid = sessions.find((x) => x.url.includes('/_/einwurf/einwurf.html'))!.sessionId
    result.iframeInEigenemProzess = true
    await dbg.sendCommand('DOM.enable', {}, sid)
    const doc = (await dbg.sendCommand('DOM.getDocument', { depth: -1 }, sid)) as { root: Node }
    const input = findById(doc.root, 'file')
    if (!input) throw new Error('Dateiwahl im iframe nicht im DOM-Baum gefunden')
    if (SZENARIO === 'leer') {
      await sleep(300)
      writeFileSync(join(OUT, `${NAME}.png`), (await win.webContents.capturePage()).toPNG())
      dbg.detach()
      return 0
    }
    if (SZENARIO === 'dateien') {
      await dbg.sendCommand('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [smallPath] }, sid)
      await until('erste Datei angekommen', async () => (await frame().executeJavaScript(`document.getElementById('sum').textContent`)) === 'Angekommen. Danke dir!', 60_000)
      // Zweite Datei gedrosselt, damit der Zwischenstand sichtbar bleibt.
      await dbg.sendCommand('Network.enable', {}, sid)
      await dbg.sendCommand('Network.emulateNetworkConditions', { offline: false, latency: 80, downloadThroughput: 400_000, uploadThroughput: 400_000 }, sid)
      await dbg.sendCommand('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [bigPath] }, sid)
      await until('zweite Datei läuft', async () => /^[1-9]\d* %$/.test((await frame().executeJavaScript(`[...document.querySelectorAll('.item__text')].map(e => e.textContent)[1] || ''`)) as string), 60_000)
      await sleep(200)
      writeFileSync(join(OUT, `${NAME}.png`), (await win.webContents.capturePage()).toPNG())
      dbg.detach()
      return 0
    }
    await dbg.sendCommand('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [bigPath, smallPath] }, sid)
    say('Dateien in die Dateiwahl gelegt')

    let midShot = false
    await until(
      'alle angekommen',
      async () => {
        const sum = (await frame().executeJavaScript(`document.getElementById('sum').textContent`)) as string
        if (!midShot) {
          const texts = (await frame().executeJavaScript(
            `JSON.stringify([...document.querySelectorAll('.item__text')].map(e => e.textContent))`
          )) as string
          if (/\d+ %/.test(texts)) {
            midShot = true
            const img = await win!.webContents.capturePage()
            writeFileSync(join(OUT, 'einwurf-unterwegs.png'), img.toPNG())
            say(`Zwischenstand: ${texts}`)
          }
        }
        return /Alles angekommen/.test(sum)
      },
      120_000
    )
    result.listeEnde = await frame().executeJavaScript(
      `JSON.stringify({ sum: document.getElementById('sum').textContent, items: [...document.querySelectorAll('.item')].map(e => e.querySelector('.item__name').firstChild.textContent + ' | ' + e.querySelector('.item__text').textContent) })`
    )
    await sleep(300)
    const img = await win.webContents.capturePage()
    writeFileSync(join(OUT, 'einwurf-durchlauf.png'), img.toPNG())

    // Bit-Identität im Zielordner
    await store.idle()
    const entries = store.listEntries(box.id)
    const byName = new Map(entries.map((e) => [e.name, e]))
    const check = (name: string, orig: Buffer): boolean => {
      const e = byName.get(name)
      if (!e) {
        errors.push(`Eintrag fehlt: ${name}`)
        return false
      }
      const p = store!.entryPath(box.id, e.id)
      if (!p) {
        errors.push(`Pfad fehlt: ${name}`)
        return false
      }
      const same = sha(readFileSync(p)) === sha(orig) && e.state === 'ready'
      if (!same) errors.push(`Nicht bit-identisch oder nicht „ready“: ${name} (${e.state})`)
      return same
    }
    result.einträge = entries.length
    result.bitIdentisch = { gross: check('gross-12MiB.bin', big), klein: check('klein.dat', small) }
    if (entries.length !== 2) errors.push(`Erwartet 2 Einträge, gefunden ${entries.length}`)

    result.konsole = consoleLines
    const bad = consoleLines.filter((l) => /Refused|Content Security Policy|CSP|ERR_|blocked|\[(2|error)\]/i.test(l))
    result.konsoleProbleme = bad
    if (bad.length) errors.push(`Konsole meldet Probleme: ${bad.join(' || ')}`)
    dbg.detach()
  } catch (e) {
    errors.push(String((e as Error)?.stack ?? e))
  } finally {
    try {
      await server?.close()
      await store?.idle()
      win?.destroy()
    } catch {
      // aufräumen soll nie die Meldung überdecken
    }
    result.ok = (result.fehler as string[]).length === 0
    mkdirSync(OUT, { recursive: true })
    writeFileSync(join(OUT, SZENARIO === 'durchlauf' ? 'ergebnis.json' : `${NAME}-ergebnis.json`), JSON.stringify(result, null, 2))
    // Der Ordner gehört dem Starter (Electron hält Dateien im Datenordner noch offen).
    for (const d of ['in', 'shares', 'userData', 'Ziel']) rmSync(join(tmp, d), { recursive: true, force: true, maxRetries: 3 })
  }
  say(result.ok ? 'DURCHLAUF OK' : `DURCHLAUF FEHLGESCHLAGEN: ${(result.fehler as string[]).join(' | ')}`)
  return result.ok ? 0 : 1
}

app.whenReady().then(
  async () => app.exit(await run()),
  () => app.exit(2)
)
