/**
 * Pfadfamilien der Freigabe-Seiten – rein, ohne Electron (getestet in tests/links.test.ts).
 *
 * Dieselbe Freigabe ist unter zwei Pfadfamilien erreichbar:
 *   - Direkt (eigene Domain, localhost):  /s/<S>, /s/<S>/<F>, /f/<S>, /f/<S>/<F>, /_font/…
 *   - Relay:       /<T>, /<T>/<F>, /<T>/d, /<T>/<F>/d, /<T>/_font/…   (T = Geräte-ID + S)
 * Der Briefkasten (Einwurf) hat dieselben zwei Familien: Relay `/<T>`, `/<T>/e`, `/<T>/up…`
 * (T = Geräte-ID + Briefkasten-ID; `/<T>` teilt sich den Namensraum mit den Freigaben,
 * welche Art es ist, entscheidet der Server) und direkt `/b/<B>`, `/b/<B>/e`, `/b/<B>/up…`.
 * Der 3D-Betrachter (`/_/3d/…`) und der Einwurf (`/_/einwurf/…`) liegen in beiden
 * Familien (feste Dateien, keine Freigabe-Daten; im Relay-Betrieb liefert sie der
 * Worker selbst aus).
 * Der Relay reicht seine Pfade unverändert an den Tunnel weiter. Eine Seite, die
 * über einen Relay-Pfad abgerufen wird, darf intern nur Relay-Pfade verlinken –
 * sonst zeigten Bilder, Downloads und Schriften beim Empfänger ins Leere.
 */
import { DEVICE_ID_RE, FILE_ID_RE, TOKEN_RE } from './relay'
import { isChunkHash, isInboxId, isUploadKey } from '../einwurf/protocol'

export interface ShareLinks {
  family: 'direct' | 'relay'
  /** Schlüssel-Präfix für den Vorschau-Cache: gleiche Familie, gleiche URLs. */
  cacheKey: string
  /** Seite der Freigabe bzw. einer Datei der Sammlung. */
  page(fid?: string): string
  /** Rohdaten (Einzeldatei, ZIP der Sammlung bzw. eine Datei daraus). */
  raw(fid?: string): string
  /** Basis der Schriften, ohne Schrägstrich am Ende. */
  fontBase: string
  /** Nur Relay: die lange ID T für den Melden-Link. */
  token?: string
}

/** Nur base62 – auch eine manipulierte Metadatei kann so kein Attribut aufbrechen. */
function safe(code: string): string {
  return String(code ?? '').replace(/[^A-Za-z0-9]/g, '')
}

/** Direkte Pfadfamilie (eigene Domain, Abruf über localhost). */
export function directLinks(shareId: string): ShareLinks {
  const s = safe(shareId)
  return {
    family: 'direct',
    cacheKey: 'direct',
    page: (fid) => (fid ? `/s/${s}/${safe(fid)}` : `/s/${s}`),
    raw: (fid) => (fid ? `/f/${s}/${safe(fid)}` : `/f/${s}`),
    fontBase: '/_font'
  }
}

export function relayLinks(deviceId: string, shareId: string): ShareLinks {
  const t = safe(deviceId) + safe(shareId)
  return {
    family: 'relay',
    cacheKey: `relay:${t}`,
    page: (fid) => (fid ? `/${t}/${safe(fid)}` : `/${t}`),
    raw: (fid) => (fid ? `/${t}/${safe(fid)}/d` : `/${t}/d`),
    fontBase: `/${t}/_font`,
    token: t
  }
}

/** Pfade eines Briefkastens in einer Familie. */
export interface InboxLinks {
  family: 'direct' | 'relay'
  /** Relay: T (Geräte-ID + Briefkasten-ID); direkt: nur die Briefkasten-ID. */
  token: string
  inboxId: string
  /** Seite des Briefkastens. */
  page(): string
  /** Auskunft (`GET …/e`). */
  info(): string
  /** Upload eröffnen (`POST …/up`); alle weiteren Pfade hängen daran. */
  up(): string
  /** Basis der Schriften, ohne Schrägstrich am Ende. */
  fontBase: string
  /** Der Einwurf im Sandbox-iframe: feste Datei samt Hash, den das Skript liest. */
  frameSrc(): string
}

/** Feste Dateien des Einwurfs (`/_/einwurf/…`), in beiden Familien gleich. */
export const EINWURF_FILES = ['einwurf.html', 'einwurf.js', 'einwurf.css'] as const
export type EinwurfFile = (typeof EINWURF_FILES)[number]

export function directInboxLinks(inboxId: string): InboxLinks {
  const b = safe(inboxId)
  return {
    family: 'direct',
    token: b,
    inboxId: b,
    page: () => `/b/${b}`,
    info: () => `/b/${b}/e`,
    up: () => `/b/${b}/up`,
    fontBase: '/_font',
    // `f=b`: Pfade des Skripts sind `/b/<t>/…`; ohne `f` ist `t` ein Relay-Token.
    frameSrc: () => `/_/einwurf/einwurf.html#v=1&t=${b}&f=b`
  }
}

export function relayInboxLinks(deviceId: string, inboxId: string): InboxLinks {
  const b = safe(inboxId)
  const t = safe(deviceId) + b
  return {
    family: 'relay',
    token: t,
    inboxId: b,
    page: () => `/${t}`,
    info: () => `/${t}/e`,
    up: () => `/${t}/up`,
    fontBase: `/${t}/_font`,
    frameSrc: () => `/_/einwurf/einwurf.html#v=1&t=${t}`
  }
}

/** Dieselbe Familie für den Briefkasten, wenn eine Freigabe-Seite unter dieser ID nichts findet (nur Relay: `/<T>`). */
export function inboxLinksForShare(links: ShareLinks, inboxId: string): InboxLinks | null {
  if (links.family !== 'relay' || !links.token) return null
  return relayInboxLinks(links.token.slice(0, 8), inboxId)
}

/**
 * Eingabe für die eigene Domain zu einer sauberen Basis-URL machen: Schema
 * ergänzen (https), Schrägstriche am Ende weg. Nur http/https ohne Zugangsdaten,
 * Query oder Fragment; null, wenn es keine brauchbare Adresse ist. Leer bleibt leer.
 */
export function normalizeBaseUrl(input: string): string | null {
  const v = String(input ?? '').trim()
  if (!v) return ''
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`
  try {
    const u = new URL(withScheme)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    if (u.username || u.password || u.search || u.hash || !u.hostname.includes('.')) return null
    return (u.origin + u.pathname).replace(/\/+$/, '')
  } catch {
    return null
  }
}

/** Ergebnis der Pfad-Auswertung auf dem App-Server. */
export type RoutedPath =
  | { kind: 'page'; links: ShareLinks; shareId: string; fid?: string }
  | { kind: 'raw'; links: ShareLinks; shareId: string; fid?: string }
  | { kind: 'font'; font: 'Geist-Variable' | 'GeistMono-Variable' }
  /** Datei des 3D-Betrachters, relativ zu dessen Ordner (`view.html`, `draco/…`) */
  | { kind: 'viewer'; file: string }
  /** Datei des Einwurfs (`einwurf.html|js|css`), relativ zu dessen Ordner. */
  | { kind: 'einwurf'; file: EinwurfFile }
  /** Direkte Familie: Seite des Briefkastens (`/b/<B>`). Relay: `/<T>` kommt als `page`, der Server unterscheidet. */
  | { kind: 'inbox-page'; links: InboxLinks; inboxId: string }
  /** `GET …/e`: Auskunft des Briefkastens. */
  | { kind: 'inbox-info'; links: InboxLinks; inboxId: string }
  /** Alles unter `…/up`; `op` ist schon auf Form geprüft (IDs, Zahl, Hash). */
  | { kind: 'inbox-upload'; links: InboxLinks; inboxId: string; op: UploadOp }
  /** Relay-Pfad für ein fremdes Gerät (oder ohne eigene Geräte-ID) -> 404. */
  | { kind: 'foreign' }
  | null

/** Was unter `…/up` gemeint ist. `invalid` = falsche Form (zählt für die Bremse, Antwort 404). */
export type UploadOp =
  | { action: 'open' }
  | { action: 'state'; key: string }
  | { action: 'chunk'; key: string; offset: number; hash: string }
  | { action: 'done'; key: string }
  | { action: 'cancel'; key: string }
  | { action: 'invalid' }

/** Pfadteile hinter `up` (also ohne `up` selbst) auswerten. */
function parseUploadOp(rest: string[]): UploadOp {
  if (rest.length === 0) return { action: 'open' }
  const key = rest[0]
  if (!isUploadKey(key)) return { action: 'invalid' }
  if (rest.length === 1) return { action: 'state', key }
  if (rest.length === 2 && rest[1] === 'done') return { action: 'done', key }
  if (rest.length === 2 && rest[1] === 'cancel') return { action: 'cancel', key }
  if (rest.length === 3 && /^[0-9]{1,15}$/.test(rest[1]) && isChunkHash(rest[2])) {
    return { action: 'chunk', key, offset: Number(rest[1]), hash: rest[2] }
  }
  return { action: 'invalid' }
}

/** Alles hinter dem Token (Relay) bzw. hinter `/b/<B>` (direkt): `e` oder `up…`; sonst null. */
function routeInboxRest(
  rest: string[],
  links: InboxLinks,
  inboxId: string
): Extract<RoutedPath, { kind: 'inbox-info' | 'inbox-upload' }> | null {
  if (rest.length === 1 && rest[0] === 'e') return { kind: 'inbox-info', links, inboxId }
  if (rest.length >= 1 && rest[0] === 'up') {
    return { kind: 'inbox-upload', links, inboxId, op: parseUploadOp(rest.slice(1)) }
  }
  return null
}

const EINWURF_FILE_SET: ReadonlySet<string> = new Set(EINWURF_FILES)

const FONT_RE = /^(Geist-Variable|GeistMono-Variable)\.woff2$/
/** Dateiname im Betrachter-Ordner: kein führender Punkt, also auch kein `..`. */
const VIEWER_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const VIEWER_DIR_RE = /^[a-z0-9]{1,16}$/

/**
 * Freigabe-Pfad (bereits URL-dekodiert) auswerten. `ownDeviceId` ist die eigene
 * Geräte-ID oder null, solange es keine gibt. Liefert null für alles, was kein
 * Freigabe-/Schriften-Pfad ist.
 */
export function routeSharePath(path: string, ownDeviceId: string | null): RoutedPath {
  const parts = path.split('/')
  if (parts[0] !== '') return null
  const seg = parts.slice(1)

  // ---- 3D-Betrachter (beide Familien) -------------------------------------
  if (seg[0] === '_' && seg[1] === '3d') {
    const rest = seg.slice(2)
    if (rest.length === 1 && VIEWER_FILE_RE.test(rest[0])) return { kind: 'viewer', file: rest[0] }
    if (rest.length === 2 && VIEWER_DIR_RE.test(rest[0]) && VIEWER_FILE_RE.test(rest[1]))
      return { kind: 'viewer', file: `${rest[0]}/${rest[1]}` }
    return null
  }

  // ---- Einwurf (beide Familien): feste Dateien --------------------------------
  if (seg[0] === '_' && seg[1] === 'einwurf') {
    if (seg.length === 3 && EINWURF_FILE_SET.has(seg[2])) return { kind: 'einwurf', file: seg[2] as EinwurfFile }
    return null
  }

  // ---- Direkte Familie: Briefkasten /b/<B>… ---------------------------------
  if (seg[0] === 'b' && seg.length >= 2) {
    if (!isInboxId(seg[1])) return null
    const links = directInboxLinks(seg[1])
    if (seg.length === 2) return { kind: 'inbox-page', links, inboxId: seg[1] }
    return routeInboxRest(seg.slice(2), links, seg[1])
  }

  // ---- Direkte Familie (eigene Domain) -------------------------------------
  if (seg[0] === '_font' && seg.length === 2) {
    const m = FONT_RE.exec(seg[1])
    return m ? { kind: 'font', font: m[1] as 'Geist-Variable' | 'GeistMono-Variable' } : null
  }
  if ((seg[0] === 's' || seg[0] === 'f') && (seg.length === 2 || seg.length === 3)) {
    const [, id, fid] = seg
    if (!/^[A-Za-z0-9]+$/.test(id)) return null
    if (fid !== undefined && !/^[A-Za-z0-9]+$/.test(fid)) return null
    return { kind: seg[0] === 's' ? 'page' : 'raw', links: directLinks(id), shareId: id, fid }
  }

  // ---- Relay-Familie ---------------------------------------------------------
  if (!TOKEN_RE.test(seg[0] ?? '')) return null
  const token = seg[0]
  const deviceId = token.slice(0, 8)
  const shareId = token.slice(8)
  const rest = seg.slice(1)

  let routed: RoutedPath = null
  if (rest.length === 0) routed = { kind: 'page', links: relayLinks(deviceId, shareId), shareId }
  else if (rest.length === 1 && rest[0] === 'd')
    routed = { kind: 'raw', links: relayLinks(deviceId, shareId), shareId }
  else if (rest.length === 1 && FILE_ID_RE.test(rest[0]))
    routed = { kind: 'page', links: relayLinks(deviceId, shareId), shareId, fid: rest[0] }
  else if (rest.length === 2 && FILE_ID_RE.test(rest[0]) && rest[1] === 'd')
    routed = { kind: 'raw', links: relayLinks(deviceId, shareId), shareId, fid: rest[0] }
  else if (rest.length === 2 && rest[0] === '_font') {
    const m = FONT_RE.exec(rest[1])
    if (m) routed = { kind: 'font', font: m[1] as 'Geist-Variable' | 'GeistMono-Variable' }
  }
  if (!routed && isInboxId(shareId)) {
    // Briefkasten: `/<T>/e` und `/<T>/up…` (die Seite `/<T>` ist oben schon als `page` erkannt).
    routed = routeInboxRest(rest, relayInboxLinks(deviceId, shareId), shareId)
  }
  if (!routed) return null
  // Nur das eigene Gerät: Fremde T bekommen nichts, auch keine Schriften.
  if (!ownDeviceId || !DEVICE_ID_RE.test(ownDeviceId) || deviceId !== ownDeviceId) return { kind: 'foreign' }
  return routed
}
