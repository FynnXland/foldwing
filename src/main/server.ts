import { createServer, Server, IncomingMessage, ServerResponse } from 'http'
import { createReadStream, promises as fsp } from 'fs'
import { join } from 'path'
import type { ShareStore, ShareMeta, ShareFile } from './store'
import { isExpired, isBundle, bundleFile } from './store'
import {
  sharePage,
  bundlePage,
  landingPage,
  inboxPage,
  inboxClosedPage,
  GONE_TEXT,
  EXPIRED_TEXT
} from './pages'
import { buildPreview } from './preview'
import { createZipStream, zipSize, type ZipEntry } from './zip-write'
import { routeSharePath, inboxLinksForShare, type InboxLinks, type ShareLinks } from './links'
import type { InboxHttp } from './inbox-http'
import { EINWURF_CSP } from '../einwurf/protocol'
import { VIEWER_CSP, OCCT_FRAME_CSP, MAX_COMPANIONS, isCompanionName, modelFormat, type Companion } from '../viewer/formats'

export interface ServerHandle {
  server: Server
  port: number
  close: () => Promise<void>
}

export interface ServerHooks {
  /**
   * Eigene Geräte-ID für die Relay-Pfade (`/<T>…`) und /api/health – oder null,
   * solange es keine gibt. Als Funktion, weil sie sich ändern kann (409 beim Relay).
   */
  deviceId?: () => string | null
  /** Ordner des gebauten 3D-Betrachters; Standard: `<resources>/viewer` (Tests setzen ihn). */
  viewerDir?: string
  /**
   * Briefkasten (Empfangen): HTTP-Seite des Einwurfs. Ohne diesen Hook gibt es keinen
   * Briefkasten-Pfad (`/<T>/e`, `/<T>/up…`, `/b/<B>…`, `/_/einwurf/…` sind dann 404).
   */
  inbox?: InboxHttp
  /** Ordner des gebauten Einwurf-Skripts; Standard: `<resources>/einwurf` (Tests setzen ihn). */
  einwurfDir?: string
}

// ---- Vorschau-Zwischenspeicher ---------------------------------------------
// buildPreview ist teuer und teils SYNCHRON (xlsx liest die Datei blockierend).
// Ohne Zwischenspeicher konnte jeder, der einen Link kennt, den Main-Prozess mit
// wiederholten /s/-Aufrufen einfrieren. Deshalb: Ergebnis je Freigabe merken
// (LRU, gedeckelt) und immer nur EINE Berechnung gleichzeitig laufen lassen.
const PREVIEW_CACHE_MAX = 50
// Zusätzlich eine Speicher-Obergrenze: eine Text-Vorschau darf ein paar Megabyte
// groß werden, 50 davon wären sonst hunderte Megabyte im Arbeitsspeicher.
const PREVIEW_CACHE_MAX_BYTES = 32 * 1024 * 1024
const previewCache = new Map<string, string>()
const previewInFlight = new Map<string, Promise<string>>()
let previewBytes = 0
// Serialisiert die Berechnungen: die nächste startet erst, wenn die vorige durch ist.
let previewQueue: Promise<void> = Promise.resolve()

/** Ältesten Eintrag verwerfen, bis Anzahl und Größe wieder im Rahmen sind. */
function trimPreviewCache(keep: string): void {
  while (previewCache.size > PREVIEW_CACHE_MAX || previewBytes > PREVIEW_CACHE_MAX_BYTES) {
    const oldest = previewCache.keys().next().value
    // Den gerade erzeugten Eintrag nie wegwerfen (er ist für die laufende Antwort).
    if (oldest === undefined || oldest === keep) break
    previewBytes -= previewCache.get(oldest)?.length ?? 0
    previewCache.delete(oldest)
  }
}

/**
 * Vorschau aus dem Zwischenspeicher – oder genau einmal berechnen.
 *
 * `key` ist `"<familie>|<id>"` bzw. `"<familie>|<id>/<fid>"`. Die Teildatei-Trennung
 * verhindert, dass die zweite Datei einer Sammlung die Vorschau der ersten bekommt;
 * die Pfadfamilie (direct bzw. relay:<T>), dass eine über den Relay abgerufene Seite
 * Datei-URLs der direkten Familie enthält (und umgekehrt).
 */
async function cachedPreview(
  key: string,
  meta: ShareMeta,
  binPath: string,
  fileUrl: string,
  companions?: Companion[]
): Promise<string> {
  const hit = previewCache.get(key)
  if (hit !== undefined) {
    previewCache.delete(key) // zuletzt benutzt -> ans Ende (LRU)
    previewCache.set(key, hit)
    return hit
  }
  const running = previewInFlight.get(key)
  if (running) return running // parallele Anfragen warten auf dieselbe Promise

  const work = previewQueue.then(() => buildPreview(meta, binPath, fileUrl, { companions }))
  // Die Warteschlange darf an einem Fehler nicht hängen bleiben.
  previewQueue = work.then(
    () => undefined,
    () => undefined
  )
  previewInFlight.set(key, work)
  try {
    const html = await work
    previewCache.set(key, html)
    previewBytes += html.length
    trimPreviewCache(key)
    return html
  } finally {
    previewInFlight.delete(key)
  }
}

/** Schlüssel im Vorschau-Cache. */
function previewKey(links: ShareLinks, id: string, fid?: string): string {
  return `${links.cacheKey}|${fid ? `${id}/${fid}` : id}`
}

/**
 * Einträge einer Freigabe vergessen (gelöscht oder abgelaufen) – in allen
 * Pfadfamilien und inklusive aller Teildateien `"<id>/<fid>"` einer Sammlung.
 */
function forgetPreview(id: string): void {
  const prefix = `${id}/`
  for (const key of [...previewCache.keys()]) {
    const rest = key.slice(key.indexOf('|') + 1)
    if (rest !== id && !rest.startsWith(prefix)) continue
    previewBytes -= previewCache.get(key)?.length ?? 0
    previewCache.delete(key)
  }
}

/**
 * Den ganzen Vorschau-Zwischenspeicher verwerfen – z. B. wenn der Server ruht, weil
 * nichts mehr geteilt ist. Sonst blieben bis zu PREVIEW_CACHE_MAX_BYTES im Speicher.
 */
export function clearPreviewCache(): void {
  previewCache.clear()
  previewBytes = 0
}

/**
 * Eingebetteter HTTP-Server. Liefert die Freigabe-Seiten und die Dateien selbst
 * aus – inklusive HTTP-Range-Unterstützung, damit Videos im Browser direkt und
 * verlustfrei abgespielt und durchgespult werden können.
 *
 * Alle Ressourcen der Freigabe-Seite werden als absolute Pfade der anfragenden
 * Pfadfamilie referenziert (links.ts): `/f/<id>` auf der eigenen Domain (und
 * lokal), `/<T>/d` über den Relay.
 *
 * `host` begrenzt, wo der Server lauscht; ohne Angabe nur 127.0.0.1. Die App
 * lässt in beiden Betriebsarten nur cloudflared auf diesem Rechner abholen.
 */
export function startServer(
  store: ShareStore,
  desiredPort: number,
  hooks: ServerHooks,
  host = '127.0.0.1'
): Promise<ServerHandle> {
  const server = createServer((req, res) => handle(req, res, store, hooks))

  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(desiredPort, host, () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : desiredPort
      resolve({
        server,
        port,
        close: () => new Promise((r) => server.close(() => r()))
      })
    })
  })
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  store: ShareStore,
  hooks: ServerHooks
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = decodeURIComponent(url.pathname)
    const ownDevice = hooks.deviceId?.() ?? null

    // Freigabe-, Schriften- und Briefkasten-Pfade beider Familien; Relay-Pfade nur fürs eigene Gerät.
    const route = path === '/' || path === '' || path === '/api/health' ? null : routeSharePath(path, ownDevice)

    // Relay-Pfad eines fremden Geräts (oder ohne eigene ID): immer 404, in jeder Methode.
    if (route?.kind === 'foreign') return sendPlain(res, 404, 'Nicht gefunden')

    // Briefkasten-Pfade: nur mit Hook. Sonst verhalten sie sich wie jeder unbekannte Pfad (404).
    const inbox = hooks.inbox
    if (
      route &&
      !inbox &&
      (route.kind === 'inbox-info' ||
        route.kind === 'inbox-upload' ||
        route.kind === 'inbox-page' ||
        route.kind === 'einwurf')
    ) {
      return sendPlain(res, 404, 'Nicht gefunden')
    }
    if (inbox && route && (route.kind === 'inbox-info' || route.kind === 'inbox-upload')) {
      // Auskunft und Upload prüfen ihre Methoden selbst (Upload erlaubt als einziges auch OPTIONS und POST).
      if (route.kind === 'inbox-info') return await inbox.handleInfo(req, res, route.inboxId)
      return await inbox.handleUpload(req, res, route.inboxId, route.op)
    }

    // Methoden-Schranke: Überall sonst nur Lesen. Nichts außerhalb von `/up…` nimmt einen Körper an.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {
        Allow: 'GET, HEAD',
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        Connection: 'close'
      })
      res.end('Methode nicht erlaubt')
      return
    }

    if (path === '/' || path === '') return sendHtml(res, 200, landingPage())
    if (path === '/api/health') {
      return sendJson(res, 200, { ok: true, app: 'Foldwing', device: ownDevice })
    }

    if (!route) return sendPlain(res, 404, 'Nicht gefunden')

    // Selbst gehostete Geist-Schriften (kein CDN – Datenhoheit).
    if (route.kind === 'font') {
      const base =
        (process as { resourcesPath?: string }).resourcesPath ?? join(process.cwd(), 'resources')
      const fp = join(base, 'fonts', `${route.font}.woff2`)
      try {
        const buf = await fsp.readFile(fp)
        res.writeHead(200, {
          'Content-Type': 'font/woff2',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff'
        })
        res.end(buf)
        return
      } catch {
        return sendPlain(res, 404, 'Nicht gefunden')
      }
    }

    if (route.kind === 'viewer') return serveViewerFile(res, req, route.file, hooks)
    if (route.kind === 'einwurf') {
      return serveEinwurfFile(res, req, route.file, hooks)
    }

    // Briefkasten-Seite: direkt `/b/<B>`, über den Relay `/<T>` (siehe unten, vor den Freigaben).
    if (route.kind === 'inbox-page') {
      const data = inbox?.pageData(route.inboxId)
      if (!data) return sendHtml(res, 404, landingPage(GONE_TEXT, route.links), route.links.family)
      return sendInboxPage(res, route.links, data)
    }
    // (Auskunft und Upload sind oben schon erledigt; das hier engt nur den Typ ein.)
    if (route.kind === 'inbox-info' || route.kind === 'inbox-upload') return sendPlain(res, 404, 'Nicht gefunden')

    const { links, shareId, fid: wantedFid } = route

    // Über den Relay teilen sich Freigaben und Briefkästen den Namensraum: gibt es unter der
    // ID einen Briefkasten, ist es seine Seite, sonst eine Freigabe.
    if (route.kind === 'page' && !wantedFid && inbox) {
      const il = inboxLinksForShare(links, shareId)
      const data = il ? inbox.pageData(shareId) : null
      if (il && data) return sendInboxPage(res, il, data)
    }

    // Freigabe-Seite: Sammlung oder Einzeldatei, bzw. eine Datei aus einer Sammlung.
    if (route.kind === 'page') {
      const meta = await store.get(shareId)
      if (!meta) {
        forgetPreview(shareId)
        return sendHtml(res, 404, landingPage(GONE_TEXT, links), links.family)
      }
      if (isExpired(meta)) {
        forgetPreview(meta.id)
        return sendHtml(res, 404, landingPage(EXPIRED_TEXT, links), links.family)
      }

      if (wantedFid) {
        // Nur Sammlungen haben Teildateien; die fid muss in den Metadaten stehen.
        const file = bundleFile(meta, wantedFid)
        if (!file) {
          return sendHtml(res, 404, landingPage(GONE_TEXT, links), links.family)
        }
        const preview = await cachedPreview(
          previewKey(links, meta.id, file.fid),
          partMeta(meta, file),
          store.binPath(meta.id, file.fid),
          links.raw(file.fid),
          modelCompanions(meta, file, links)
        )
        return sendHtml(res, 200, sharePage(meta, preview, links, { file }), links.family)
      }

      if (isBundle(meta)) return sendHtml(res, 200, bundlePage(meta, links), links.family)
      const preview = await cachedPreview(
        previewKey(links, meta.id),
        meta,
        store.binPath(meta.id),
        links.raw()
      )
      return sendHtml(res, 200, sharePage(meta, preview, links), links.family)
    }

    // Rohdaten: Einzeldatei bzw. ZIP der ganzen Sammlung, oder eine Datei daraus.
    const meta = await store.get(shareId)
    if (!meta || isExpired(meta)) {
      forgetPreview(shareId)
      return sendPlain(res, 404, 'Nicht gefunden')
    }
    const download = url.searchParams.get('dl') === '1'
    if (wantedFid) {
      const file = bundleFile(meta, wantedFid)
      if (!file) return sendPlain(res, 404, 'Nicht gefunden')
      return serveFile(req, res, store.binPath(meta.id, file.fid), file, download)
    }
    if (isBundle(meta)) return serveBundleZip(req, res, store, meta)
    return serveFile(req, res, store.binPath(meta.id), meta, download)
  } catch {
    if (!res.headersSent) sendPlain(res, 500, 'Serverfehler')
    else res.end()
  }
}

/**
 * Für ein 3D-Modell in einer Sammlung: die anderen Dateien, die es nachladen darf
 * (Materialien, Puffer, Texturen), mit Rohdaten-Pfad der anfragenden Familie.
 */
function modelCompanions(meta: ShareMeta, file: ShareFile, links: ShareLinks): Companion[] | undefined {
  if (!modelFormat(file.name)) return undefined
  return (meta.files ?? [])
    .filter((f) => f.fid !== file.fid && isCompanionName(f.name))
    .slice(0, MAX_COMPANIONS)
    .map((f) => ({ name: f.name, url: links.raw(f.fid) }))
}

/**
 * Vorschau-Metadaten einer Teildatei: Name/MIME/Größe kommen aus der Datei,
 * alles andere (id, createdAt, Ablauf) aus der Freigabe. `files` fällt weg,
 * damit niemand das Ding versehentlich für eine Sammlung hält.
 */
function partMeta(meta: ShareMeta, file: ShareFile): ShareMeta {
  const { files: _bundle, ...rest } = meta
  return { ...rest, name: file.name, mime: file.mime, size: file.size }
}

/**
 * Datei mit Range-Unterstützung ausliefern (Streaming, konstanter Speicher).
 * Bekommt bewusst nur Pfad + Name/MIME – damit gilt exakt dasselbe Verhalten
 * für eine Einzeldatei wie für eine Teildatei einer Sammlung.
 */
async function serveFile(
  req: IncomingMessage,
  res: ServerResponse,
  binPath: string,
  meta: { name: string; mime: string },
  download: boolean
): Promise<void> {
  let size: number
  try {
    size = (await fsp.stat(binPath)).size
  } catch {
    return sendPlain(res, 404, 'Datei fehlt')
  }

  // HTML/SVG/XML dürfen NIE inline laufen: Sie würden im Browser als Seite auf
  // unserer Domain ausgeführt (gespeichertes XSS). Erzwungener Download statt
  // Anzeige; <img>-Vorschauen funktionieren trotzdem (Disposition wirkt nur bei
  // direkter Navigation).
  const dangerousInline = /^(text\/html|image\/svg|application\/xhtml|text\/xml|application\/xml)/i.test(
    meta.mime
  )
  const attach = download || dangerousInline
  const disposition = attach
    ? `attachment; filename*=UTF-8''${encodeURIComponent(meta.name)}`
    : `inline; filename*=UTF-8''${encodeURIComponent(meta.name)}`

  const baseHeaders: Record<string, string> = {
    'Content-Type': meta.mime,
    'Content-Disposition': disposition,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=3600',
    // Browser darf den Typ nicht "erraten" (verhindert HTML-Sniffing in z. B. .txt).
    'X-Content-Type-Options': 'nosniff',
    // Der 3D-Betrachter läuft in einer leeren, eigenen Herkunft (Sandbox) und darf die
    // Datei nur mit CORS lesen. Wer den Link kennt, kommt ohnehin an die Datei; das
    // öffnet nichts, was nicht schon offen ist.
    'Access-Control-Allow-Origin': '*'
  }

  // Zweite Verteidigungslinie hinter der Attachment-Regel oben: Sollte je ein Typ
  // durchrutschen, den der Browser doch als Dokument darstellt, läuft er in einem
  // Sandkasten – keine Skripte, keine Formulare, keine Plugins, eigene Herkunft.
  // `allow-downloads` bleibt drin, damit „Speichern unter" aus der Direktansicht
  // weiter funktioniert (Verlustfreiheit geht vor Härte, die Skriptsperre bleibt).
  // AUSNAHME PDF: der PDF-Betrachter von Chrome ist ein Plugin und wird von der
  // Sandbox erschlagen – die Vorschau (<iframe src="/f/..">) bliebe leer. PDFs sind
  // ohnehin kein Weg zu XSS auf unserer Herkunft, sie laufen im eigenen Betrachter.
  if (!/^application\/pdf\b/i.test(meta.mime)) {
    baseHeaders['Content-Security-Policy'] = 'sandbox allow-downloads'
  }

  const range = req.headers.range
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (m) {
      let start = m[1] ? parseInt(m[1], 10) : 0
      let end = m[2] ? parseInt(m[2], 10) : size - 1
      if (isNaN(start)) start = 0
      if (isNaN(end) || end >= size) end = size - 1
      if (start > end || start >= size) {
        res.writeHead(416, {
          'Content-Range': `bytes */${size}`,
          'X-Content-Type-Options': 'nosniff'
        })
        res.end()
        return
      }
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': String(end - start + 1)
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      createReadStream(binPath, { start, end }).pipe(res)
      return
    }
  }

  res.writeHead(200, { ...baseHeaders, 'Content-Length': String(size) })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  createReadStream(binPath).pipe(res)
}

/**
 * Ganze Sammlung als ZIP ausliefern (stored, also verlustfrei und ohne
 * Kompression). Weil die Archivgröße vorab exakt bekannt ist, geht das mit
 * echtem `Content-Length` – der Browser zeigt einen Fortschritt.
 *
 * Range wird bewusst NICHT bedient: Der Inhalt entsteht erst beim Streamen,
 * ein Teilbereich ließe sich nicht ohne Neuberechnung liefern. Ein
 * `Range`-Header wird daher ignoriert (`Accept-Ranges: none`) statt in einer
 * falschen 206 zu enden.
 */
async function serveBundleZip(
  req: IncomingMessage,
  res: ServerResponse,
  store: ShareStore,
  meta: ShareMeta
): Promise<void> {
  const entries: ZipEntry[] = []
  for (const f of meta.files ?? []) {
    const path = store.binPath(meta.id, f.fid)
    try {
      // ECHTE Größe von der Platte: Die Metadaten könnten veraltet sein, und
      // eine falsche Größe würde die vorberechnete Content-Length zerlegen.
      const st = await fsp.stat(path)
      if (!st.isFile()) return sendPlain(res, 404, 'Datei fehlt')
      entries.push({ name: f.name, path, size: st.size, mtime: st.mtime })
    } catch {
      return sendPlain(res, 404, 'Datei fehlt')
    }
  }

  let total: number
  try {
    total = zipSize(entries)
  } catch {
    return sendPlain(res, 500, 'Archiv konnte nicht erzeugt werden')
  }

  const zipName = `foldwing-${meta.id.replace(/[^A-Za-z0-9]/g, '')}.zip`
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Length': String(total),
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`,
    // Wir können hier keinen Teilbereich bedienen – ehrlich so ansagen.
    'Accept-Ranges': 'none',
    'Cache-Control': 'public, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': 'sandbox allow-downloads'
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }

  const stream = createZipStream(entries)
  // Verschwindet eine Datei mitten im Stream, ist die angekündigte Länge nicht
  // mehr einzuhalten: Verbindung hart abbrechen statt ein abgeschnittenes,
  // scheinbar vollständiges Archiv auszuliefern.
  stream.on('error', () => {
    stream.destroy()
    res.destroy()
  })
  res.on('close', () => stream.destroy())
  stream.pipe(res)
}

const VIEWER_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  wasm: 'application/wasm',
  txt: 'text/plain; charset=utf-8'
}

/**
 * Feste Dateien des 3D-Betrachters (gebaut von scripts/build-viewer.mjs). Der Name
 * ist in links.ts schon auf `[A-Za-z0-9][A-Za-z0-9._-]*` (höchstens ein Unterordner)
 * geprüft; ohne bekannte Endung gibt es nichts.
 *
 * Gleiche Header wie im Relay (worker/relay/public/_headers): CORS, weil der
 * Betrachter in seiner Sandbox eine leere Herkunft hat und Module, WebAssembly und
 * Decoder nur so laden darf; view.html mit der Betrachter-CSP, occt.html (CAD) mit
 * seiner eigenen.
 */
async function serveViewerFile(
  res: ServerResponse,
  req: IncomingMessage,
  file: string,
  hooks: ServerHooks
): Promise<void> {
  const ext = file.slice(file.lastIndexOf('.') + 1)
  const type = VIEWER_TYPES[ext]
  if (!type || !file.includes('.')) return sendPlain(res, 404, 'Nicht gefunden')
  const base =
    hooks.viewerDir ??
    join((process as { resourcesPath?: string }).resourcesPath ?? join(process.cwd(), 'resources'), 'viewer')
  let buf: Buffer
  try {
    buf = await fsp.readFile(join(base, ...file.split('/')))
  } catch {
    return sendPlain(res, 404, 'Nicht gefunden')
  }
  const headers: Record<string, string> = {
    'Content-Type': type,
    'Content-Length': String(buf.length),
    'Cache-Control': ext === 'html' || file === 'viewer.js' ? 'no-cache' : 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Referrer-Policy': 'no-referrer'
  }
  if (ext === 'html') {
    // Nur die zwei Seiten des Betrachters, jede mit ihrer eigenen CSP.
    const csp = file === 'view.html' ? VIEWER_CSP : file === 'occt.html' ? OCCT_FRAME_CSP : null
    if (!csp) return sendPlain(res, 404, 'Nicht gefunden')
    headers['Content-Security-Policy'] = csp
  }
  res.writeHead(200, headers)
  res.end(req.method === 'HEAD' ? undefined : buf)
}

const EINWURF_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8'
}

/**
 * Feste Dateien des Einwurfs (gebaut von scripts/build-einwurf.mjs): `einwurf.html` mit
 * `EINWURF_CSP`, dazu Skript und Stil. Der Name ist in links.ts schon auf die drei Dateien
 * beschränkt. Das Skript läuft in einer Sandbox mit leerer Herkunft und braucht deshalb
 * CORS; dieselben Header wie beim 3D-Betrachter (und im Relay, `public/_headers`).
 */
async function serveEinwurfFile(
  res: ServerResponse,
  req: IncomingMessage,
  file: string,
  hooks: ServerHooks
): Promise<void> {
  const type = EINWURF_TYPES[file.slice(file.lastIndexOf('.') + 1)]
  if (!type) return sendPlain(res, 404, 'Nicht gefunden')
  const base =
    hooks.einwurfDir ??
    join((process as { resourcesPath?: string }).resourcesPath ?? join(process.cwd(), 'resources'), 'einwurf')
  let buf: Buffer
  try {
    buf = await fsp.readFile(join(base, file))
  } catch {
    return sendPlain(res, 404, 'Nicht gefunden')
  }
  const headers: Record<string, string> = {
    'Content-Type': type,
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Referrer-Policy': 'no-referrer'
  }
  if (file === 'einwurf.html') headers['Content-Security-Policy'] = EINWURF_CSP
  res.writeHead(200, headers)
  res.end(req.method === 'HEAD' ? undefined : buf)
}

/** Seite eines Briefkastens: offen mit Einwurf, sonst eine ruhige Hinweisseite. */
function sendInboxPage(
  res: ServerResponse,
  links: InboxLinks,
  data: { title: string; note: string; availability: 'open' | 'closed' | 'expired' | 'blocked' }
): void {
  if (data.availability === 'open') return sendHtml(res, 200, inboxPage(data, links), links.family)
  return sendHtml(res, 404, inboxClosedPage(data.availability, links), links.family)
}

function sendJson(res: ServerResponse, code: number, body: unknown): void {
  const s = JSON.stringify(body)
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(s)
}

/**
 * Über den Relay abgerufene Seiten betten Rohdaten ein, die der Relay per 302 an
 * den Quick Tunnel weiterleitet – CSP prüft auch das Ziel einer Weiterleitung.
 * (Der Relay setzt für seine Seiten eine eigene CSP; diese hier gilt beim direkten
 * Abruf über den Tunnel und hält beides deckungsgleich.)
 */
const TUNNEL_SRC = 'https://*.trycloudflare.com'

function sendHtml(res: ServerResponse, code: number, html: string, family: 'direct' | 'relay' = 'direct'): void {
  const extra = family === 'relay' ? ` ${TUNNEL_SRC}` : ''
  res.writeHead(code, {
    'Content-Type': 'text/html; charset=utf-8',
    // Kein aktiver Code auf der Seite; erlaubt nur eigene Ressourcen, Inline-Styles
    // und Daten-Bilder (aus der Word-Konvertierung). Schützt den Betrachter.
    'Content-Security-Policy':
      `default-src 'self'; img-src 'self' data: blob:${extra}; media-src 'self' blob:${extra}; ` +
      `style-src 'self' 'unsafe-inline'; frame-src 'self'${extra}; object-src 'self'${extra}; ` +
      "script-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin'
  })
  res.end(html)
}

function sendPlain(res: ServerResponse, code: number, text: string): void {
  res.writeHead(code, {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(text)
}
