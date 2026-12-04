/**
 * 3D-Formate und Parameter des Betrachters – rein, ohne DOM und ohne Node
 * (getestet in tests/viewer-formats.test.ts).
 *
 * Wird von zwei Seiten benutzt:
 *   - vom Main-Prozess (preview.ts), der die Freigabe-Seite mit dem iframe baut,
 *   - vom Betrachter im Browser (src/viewer/main.ts), der den Hash wieder liest.
 * Beide müssen sich auf dieselbe Form einigen; deshalb steht sie nur hier.
 *
 * Der Betrachter liegt in beiden Pfadfamilien unter `/_/3d/` (im Relay-Betrieb
 * liefert ihn der Worker als feste Datei aus, nie der Tunnel). Was er laden soll,
 * steht im Hash: `#v=1&u=<Rohdaten-Pfad>&x=<Format>&c=<Pfad> <Name>…`. Der Hash
 * geht nie an einen Server.
 */

/** Ort des Betrachters, in beiden Pfadfamilien gleich. */
export const VIEWER_BASE = '/_/3d'
export const VIEWER_PAGE = `${VIEWER_BASE}/view.html`

/** Version der Hash-Form. Neue Felder nur so, dass alte Betrachter sie überlesen. */
export const VIEWER_PARAMS_VERSION = '1'

/** Formate, die three.js selbst lesen kann (Endung -> Format-Kennung). */
const MESH_FORMATS: Record<string, string> = {
  glb: 'gltf',
  gltf: 'gltf',
  obj: 'obj',
  stl: 'stl',
  ply: 'ply',
  fbx: 'fbx',
  '3mf': '3mf',
  dae: 'dae',
  kmz: 'kmz',
  '3ds': '3ds',
  amf: 'amf',
  wrl: 'vrml',
  vrml: 'vrml',
  usd: 'usd',
  usda: 'usd',
  usdc: 'usd',
  usdz: 'usd',
  vtk: 'vtk',
  vtp: 'vtk',
  pcd: 'pcd',
  gcode: 'gcode',
  gco: 'gcode',
  lwo: 'lwo',
  vox: 'vox'
}

/** CAD-Formate über OpenCascade (WebAssembly, eigener Worker). */
const CAD_FORMATS: Record<string, string> = {
  step: 'step',
  stp: 'step',
  iges: 'iges',
  igs: 'iges',
  brep: 'brep',
  brp: 'brep'
}

export type ModelFormat = string

/** Format-Kennung zu einem Dateinamen, oder null, wenn es kein 3D-Modell ist. */
export function modelFormat(name: string): ModelFormat | null {
  const ext = extOf(name)
  return MESH_FORMATS[ext] ?? CAD_FORMATS[ext] ?? null
}

export function isCadFormat(format: string): boolean {
  return format === 'step' || format === 'iges' || format === 'brep'
}

/** Alle Format-Kennungen, die der Betrachter kennt. */
export const KNOWN_FORMATS = new Set([...Object.values(MESH_FORMATS), ...Object.values(CAD_FORMATS)])

/**
 * Bis zu welcher Größe der Betrachter ein Modell lädt. Das Modell liegt im
 * Browser einmal ganz im Speicher, dazu die Geometrie auf der Grafikkarte;
 * CAD-Dateien werden außerdem erst trianguliert und brauchen ein Vielfaches.
 */
export const MODEL_LIMIT = 256 * 1024 * 1024
export const CAD_LIMIT = 64 * 1024 * 1024

export function modelLimit(format: string): number {
  return isCadFormat(format) ? CAD_LIMIT : MODEL_LIMIT
}

/**
 * Begleitdateien, die ein Modell aus derselben Sammlung nachladen darf:
 * Materialien (.mtl), Puffer (.bin) und Texturen.
 */
const COMPANION_EXTS = new Set([
  'mtl', 'bin', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tga', 'tif', 'tiff', 'ktx2', 'dds'
])

/** Formate, die überhaupt Begleitdateien nachladen. */
const USES_COMPANIONS = new Set(['gltf', 'obj', 'fbx', 'dae', '3ds', 'lwo', 'usd'])

export function isCompanionName(name: string): boolean {
  return COMPANION_EXTS.has(extOf(name))
}

export function usesCompanions(format: string): boolean {
  return USES_COMPANIONS.has(format)
}

/** Höchstens so viele Begleitdateien kommen in den Hash (eine Sammlung hat bis 100 Dateien). */
export const MAX_COMPANIONS = 99

function extOf(name: string): string {
  const n = String(name ?? '')
  const dot = n.lastIndexOf('.')
  return dot < 0 ? '' : n.slice(dot + 1).toLowerCase()
}

// ---- Rohdaten-Pfade ---------------------------------------------------------
// Nur genau die Formen aus links.ts: `/f/<S>`, `/f/<S>/<F>` (eigenes Netz, eigene
// Domain) und `/<T>/d`, `/<T>/<F>/d` (Relay). Alles andere lädt der Betrachter nie.

const LAN_RAW = /^\/f\/([A-Za-z0-9]{1,64})(?:\/([A-Za-z0-9]{1,64}))?$/
const RELAY_RAW = /^\/([A-Za-z0-9]{18})(?:\/([A-Za-z0-9]{6}))?\/d$/

/** Die Freigabe, zu der ein Rohdaten-Pfad gehört (`lan:<S>` bzw. `relay:<T>`), oder null. */
export function rawShareKey(path: string): string | null {
  if (typeof path !== 'string' || path.length > 200) return null
  const lan = LAN_RAW.exec(path)
  if (lan) return `lan:${lan[1]}`
  const relay = RELAY_RAW.exec(path)
  if (relay) return `relay:${relay[1]}`
  return null
}

/** true, wenn der Pfad eine Datei IN einer Sammlung ist (nicht die Freigabe selbst). */
function isBundlePart(path: string): boolean {
  const lan = LAN_RAW.exec(path)
  if (lan) return lan[2] !== undefined
  const relay = RELAY_RAW.exec(path)
  return !!relay && relay[2] !== undefined
}

// ---- Hash bauen und lesen -------------------------------------------------

export interface Companion {
  name: string
  url: string
}

export interface ViewerParams {
  /** Rohdaten-Pfad des Modells */
  url: string
  format: ModelFormat
  companions: Companion[]
}

/** Adresse des Betrachters für ein Modell (von der Freigabe-Seite benutzt). */
export function viewerSrc(params: ViewerParams): string {
  const q = new URLSearchParams()
  q.set('v', VIEWER_PARAMS_VERSION)
  q.set('u', params.url)
  q.set('x', params.format)
  for (const c of params.companions.slice(0, MAX_COMPANIONS)) q.append('c', `${c.url} ${c.name}`)
  return `${VIEWER_PAGE}#${q.toString()}`
}

/**
 * Hash des Betrachters lesen und prüfen. Die Freigabe-Seite kommt im Relay-Betrieb
 * vom Tunnel und ist damit nicht vertrauenswürdig: Es zählt nur, was in die festen
 * Muster passt. Begleitdateien müssen zur selben Freigabe gehören wie das Modell.
 */
export function parseViewerHash(hash: string): ViewerParams | null {
  const raw = String(hash ?? '').replace(/^#/, '')
  if (raw.length > 64 * 1024) return null
  const q = new URLSearchParams(raw)
  if (q.get('v') !== VIEWER_PARAMS_VERSION) return null
  const url = q.get('u') ?? ''
  const format = q.get('x') ?? ''
  const share = rawShareKey(url)
  if (!share || !KNOWN_FORMATS.has(format)) return null

  const companions: Companion[] = []
  for (const entry of q.getAll('c').slice(0, MAX_COMPANIONS)) {
    const space = entry.indexOf(' ')
    if (space < 0) continue
    const cUrl = entry.slice(0, space)
    const name = entry.slice(space + 1)
    if (!name || name.length > 255 || /[\\/\u0000-\u001f]/.test(name)) continue
    if (rawShareKey(cUrl) !== share || !isBundlePart(cUrl) || cUrl === url) continue
    companions.push({ name, url: cUrl })
  }
  return { url, format, companions }
}

/**
 * Wohin eine Adresse, die ein Lader anfragt, wirklich gehen darf.
 *
 * Modelle verweisen auf Texturen und Puffer mit beliebigen Pfaden
 * (`textures/holz.png`, `C:\Users\…\holz.png`, `https://…/holz.png`). Der
 * Betrachter lädt davon nur, was als Begleitdatei in derselben Sammlung liegt –
 * gefunden über den Dateinamen ohne Pfad, Groß-/Kleinschreibung egal. `data:` und
 * `blob:` bleiben (eingebettete Texturen), alles andere wird null: nicht laden.
 */
export function resolveModelUrl(requested: string, params: ViewerParams): string | null {
  const s = String(requested ?? '')
  if (s.startsWith('data:') || s.startsWith('blob:')) return s
  const pathOnly = stripOrigin(s).split(/[?#]/)[0]
  if (pathOnly === params.url) return params.url
  const base = baseName(pathOnly)
  if (!base) return null
  const want = base.toLowerCase()
  const hit = params.companions.find((c) => c.name.toLowerCase() === want)
  return hit ? hit.url : null
}

function stripOrigin(s: string): string {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/]*(\/.*)?$/i.exec(s)
  return m ? (m[1] ?? '/') : s
}

function baseName(path: string): string {
  const last = path.split(/[\\/]/).pop() ?? ''
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}

// ---- Content-Security-Policy des Betrachters ---------------------------------

/** Ziel der Rohdaten-Weiterleitungen im Relay-Betrieb. */
export const TUNNEL_SOURCE = 'https://*.trycloudflare.com'

/**
 * CSP der Betrachter-Seite. Gleich in der App (server.ts) und im Relay
 * (worker/relay/public/_headers, ein Test vergleicht beide).
 *
 * - `sandbox allow-scripts` ohne `allow-same-origin`: Das Skript läuft in einer
 *   leeren, eigenen Herkunft und kommt an nichts von foldwing.online heran.
 * - Skripte nur vom eigenen Server; `'wasm-unsafe-eval'` für die Decoder
 *   (Draco, KTX2, Meshopt) und OpenCascade, die als WebAssembly laufen.
 * - Daten nur vom eigenen Server und vom Tunnel (Weiterleitung der Rohdaten).
 * - Als Unter-Frame nur das eigene occt.html (CAD-Umrechnung, siehe unten).
 */
export function viewerCsp(origins: readonly string[] = []): string {
  const own = ["'self'", ...origins].join(' ')
  return (
    "sandbox allow-scripts; default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; " +
    "worker-src blob:; style-src 'self'; frame-src 'self'; " +
    `connect-src ${own} blob: data: ${TUNNEL_SOURCE}; img-src ${own} blob: data: ${TUNNEL_SOURCE}; ` +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
  )
}

export const VIEWER_CSP = viewerCsp()

/**
 * Adressen, unter denen der öffentliche Relay seine Seiten ausliefert. Sie stehen in
 * worker/relay/public/_headers zusätzlich zu `'self'` in `connect-src`/`img-src`:
 * WebKit (Safari, jeder Browser auf dem iPhone) lässt `'self'` in einem Dokument mit
 * leerer Herkunft (Sandbox ohne allow-same-origin) auf nichts passen – Anfragen an
 * foldwing.online selbst scheiterten dort mit „not in connect-src“. Chromium nimmt die
 * Adresse des Dokuments. Ein Fork mit eigenem Relay trägt hier und in _headers seine
 * Adressen ein.
 */
export const RELAY_PAGE_ORIGINS: readonly string[] = ['https://foldwing.online', 'https://share.fynn.land']

/**
 * CSP von occt.html, dem versteckten Unter-Frame für STEP/IGES/BREP. OpenCascade
 * (Emscripten/embind) erzeugt beim Start Funktionen per `new Function` und braucht
 * deshalb `'unsafe-eval'` – nur hier, wo außer OpenCascade nichts läuft und nichts
 * angezeigt wird. Laden darf es nur die eigenen Dateien, keine Modelldaten von außen.
 *
 * Ohne `frame-ancestors`: Der einbettende Betrachter hat eine leere Herkunft, und die
 * passt auf kein `'self'`. Einbetten ist hier auch kein Risiko – das Dokument zeigt
 * nichts an, worauf man klicken könnte, und rechnet nur, was man ihm selbst schickt.
 */
export function occtFrameCsp(origins: readonly string[] = []): string {
  return (
    "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; " +
    `worker-src blob:; connect-src ${["'self'", ...origins].join(' ')}; base-uri 'none'; form-action 'none'`
  )
}

export const OCCT_FRAME_CSP = occtFrameCsp()
