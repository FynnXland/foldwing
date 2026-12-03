import { APP_NAME } from './brand'
/**
 * Teilen nach Bedarf – reine, elektronfreie Entscheidungslogik (getestet in
 * tests/sharing-policy.test.ts).
 *
 * Server und Tunnel laufen genau dann, wenn es etwas zu teilen gibt: eine noch
 * gültige Freigabe, einen offenen Briefkasten (Empfangen), einen laufenden Upload
 * (Teilen oder Einwerfen) oder ein kurzes „Festhalten" (z. B.
 * während jemand die Verbindung testet oder die Betriebsart wechselt). Fällt der
 * letzte Grund weg, läuft erst eine Schonfrist ab – wer eine Freigabe löscht und
 * gleich die nächste anlegt, soll keinen Stopp mit Neustart auslösen.
 */

/** Schonfrist zwischen „nichts mehr zu teilen" und dem Stoppen. */
export const IDLE_GRACE_MS = 60_000

/** So lange bleibt das Teilen nach Wechsel der Betriebsart oder einem Verbindungstest an. */
export const HOLD_MS = 2 * 60_000

export type SharingReason = 'shares' | 'inbox' | 'upload' | 'hold'

export interface SharingInput {
  now: number
  /** Ablaufzeitpunkte aller vorhandenen Freigaben; fehlend/0 = permanent. */
  shareExpiries: readonly (number | null | undefined)[]
  /**
   * Ablaufzeitpunkte der OFFENEN Briefkästen (geschlossene lässt der Aufrufer weg);
   * null/0 = ohne Ablauf. Ein offener Briefkasten hält Server und Tunnel am Leben,
   * sonst kämen Absender nicht an. Fehlt das Feld, gibt es keine Briefkästen.
   */
  inboxExpiries?: readonly (number | null | undefined)[]
  /** Läuft gerade ein Upload (eigene Freigabe oder Einwurf eines Absenders)? */
  uploading: boolean
  /** Bis wann das Teilen festgehalten wird (0 = gar nicht). */
  holdUntil: number
  /** Läuft das Teilen gerade (Server an)? */
  running: boolean
  /** Seit wann es keinen Grund mehr gibt; null, solange es einen gab. */
  idleSince: number | null
  /** Schonfrist, Standard IDLE_GRACE_MS. */
  graceMs?: number
}

export type SharingDecision =
  /** Laufen bzw. starten. `recheckAt`: frühester Moment, an dem ein Grund von selbst wegfällt. */
  | { action: 'run'; reasons: SharingReason[]; idleSince: null; recheckAt: number | null }
  /** Nichts mehr zu teilen, Schonfrist läuft: weiterlaufen und um `recheckAt` neu entscheiden. */
  | { action: 'wait'; reasons: []; idleSince: number; recheckAt: number }
  /** Stoppen bzw. aus bleiben. */
  | { action: 'stop'; reasons: []; idleSince: null; recheckAt: null }

/** Noch gültig? Dieselbe Regel wie isExpired() in store.ts (fehlend/0 = permanent). */
function isActive(expiresAt: number | null | undefined, now: number): boolean {
  return !expiresAt || expiresAt > now
}

/** Anzahl der noch gültigen Freigaben. */
export function countActiveShares(
  expiries: readonly (number | null | undefined)[],
  now: number
): number {
  return expiries.filter((e) => isActive(e, now)).length
}

/** Soll geteilt werden – jetzt, gleich noch oder nicht mehr? */
export function decideSharing(input: SharingInput): SharingDecision {
  const { now } = input
  const grace = Math.max(0, input.graceMs ?? IDLE_GRACE_MS)
  const active = input.shareExpiries.filter((e) => isActive(e, now))
  const activeInboxes = (input.inboxExpiries ?? []).filter((e) => isActive(e, now))
  const held = input.holdUntil > now

  const reasons: SharingReason[] = []
  if (active.length > 0) reasons.push('shares')
  if (activeInboxes.length > 0) reasons.push('inbox')
  if (input.uploading) reasons.push('upload')
  if (held) reasons.push('hold')

  if (reasons.length > 0) {
    // Ohne äußeres Ereignis kann ein Grund nur wegfallen, wenn eine Freigabe oder
    // ein Briefkasten abläuft oder das Festhalten endet – dann neu entscheiden.
    let recheckAt: number | null = held ? input.holdUntil : null
    for (const e of [...active, ...activeInboxes]) {
      if (e && (recheckAt === null || e < recheckAt)) recheckAt = e
    }
    return { action: 'run', reasons, idleSince: null, recheckAt }
  }

  if (!input.running) return { action: 'stop', reasons: [], idleSince: null, recheckAt: null }

  // Läuft noch, aber nichts mehr zu teilen: Schonfrist abwarten. Ging die Uhr
  // zurück, zählt die Frist ab jetzt neu – sonst würde ewig gewartet.
  const since = input.idleSince !== null && input.idleSince <= now ? input.idleSince : now
  const until = since + grace
  if (now >= until) return { action: 'stop', reasons: [], idleSince: null, recheckAt: null }
  return { action: 'wait', reasons: [], idleSince: since, recheckAt: until }
}

// ---- Kurzbeschreibung für den Infobereich ----------------------------------

const KEY_LABELS: Record<string, string> = {
  control: 'Strg',
  ctrl: 'Strg',
  commandorcontrol: 'Strg',
  cmdorctrl: 'Strg',
  shift: 'Umschalt',
  alt: 'Alt',
  option: 'Alt',
  altgr: 'AltGr',
  printscreen: 'Druck',
  esc: 'Esc',
  escape: 'Esc',
  return: 'Enter',
  enter: 'Enter',
  space: 'Leertaste',
  backspace: 'Rücktaste',
  delete: 'Entf',
  insert: 'Einfg',
  home: 'Pos1',
  end: 'Ende',
  pageup: 'Bild auf',
  pagedown: 'Bild ab',
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  menu: 'Menü',
  plus: '+'
}

/** Electron-Accelerator lesbar machen: "Control+Shift+S" -> "Strg+Umschalt+S", "PrintScreen" -> "Druck". */
export function hotkeyLabel(accelerator: string, platform: string): string {
  return accelerator
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const k = part.toLowerCase()
      if (k === 'super' || k === 'meta' || k === 'cmd' || k === 'command') {
        return platform === 'win32' ? 'Win' : 'Super'
      }
      return KEY_LABELS[k] ?? part
    })
    .join('+')
}

// ---- Zustand der Links -----------------------------------------------------

export type LinkMode = 'relay' | 'domain'

/**
 * Aktuelle Version des Hinweises vor der Anmeldung beim Relay (RelayNotice.tsx).
 * Ändert sich, was der Hinweis zusagt, wird sie erhöht – dann fragt die App jeden
 * einmal neu. 1: der Hinweis aus 1.4 (altes Häkchen), 2: neuer Text mit 1.5. Nur
 * erhöhen, wenn sich die Zusage wirklich ändert, nicht für Umformulierungen.
 */
export const RELAY_NOTICE_VERSION = 2

/** Gilt der Hinweis als bestätigt? Nur, wenn die gespeicherte Version aktuell ist. */
export function relayNoticeAccepted(noticeVersion: number): boolean {
  return Number.isFinite(noticeVersion) && noticeVersion >= RELAY_NOTICE_VERSION
}

export interface TunnelChoiceInput {
  mode: LinkMode
  /** relay.noticeVersion aus der Config. */
  noticeVersion: number
  /** Modus 'domain': Adresse und Tunnel-Token eingetragen? */
  domainReady: boolean
}

/**
 * Welcher Tunnel passt zur Betriebsart? 'quick' = Quick Tunnel mit Anmeldung beim
 * Relay, 'token' = eigener Tunnel der Domain, null = keiner. Ohne bestätigten
 * Hinweis gibt es im Relay-Modus nie einen Tunnel – so wird keine Freigabe ohne
 * „Okay“ aus dem Internet erreichbar.
 */
export function chooseTunnel(i: TunnelChoiceInput): 'quick' | 'token' | null {
  if (i.mode === 'relay') return relayNoticeAccepted(i.noticeVersion) ? 'quick' : null
  if (i.mode === 'domain' && i.domainReady) return 'token'
  return null
}

/** Was die Oberfläche über die Erreichbarkeit der Links sagt. */
export type LinkState =
  | 'resting'
  /** Relay: Der Hinweis vor der ersten Anmeldung ist noch nicht bestätigt. */
  | 'waiting'
  | 'connecting'
  | 'online'
  | 'offline'
  | 'blocked'
  | 'error'

export interface LinkStatus {
  mode: LinkMode
  state: LinkState
  /** Kurzer, menschlicher Satz für Kopfzeile, Banner und Einstellungen. */
  text: string
}

export interface LinkStatusInput {
  mode: LinkMode
  /** Server läuft (sonst ruht alles, weil nichts geteilt ist). */
  running: boolean
  tunnel: { status: 'off' | 'starting' | 'connected' | 'error'; detail: string; cloudflaredFound: boolean }
  /** Relay-Anmeldung (nur Modus 'relay'). */
  relay: { state: 'idle' | 'connecting' | 'online' | 'offline' | 'blocked' | 'error'; text: string }
  /** Modus 'domain': Tunnel-Token und Adresse eingetragen? */
  domainReady: boolean
  /** Modus 'relay': Hinweis vor der ersten Anmeldung bestätigt? */
  relayAccepted: boolean
}

const RESTING = 'Ruht, bis du etwas teilst.'
const CONNECTING = 'Verbindet … Das dauert meist ein paar Sekunden.'

/** Ein Zustand für beide Betriebsarten – rein, damit testbar. */
export function describeLinkStatus(i: LinkStatusInput): LinkStatus {
  const out = (state: LinkState, text: string): LinkStatus => ({ mode: i.mode, state, text })

  if (i.mode === 'domain' && !i.domainReady) {
    return out('error', 'Für die eigene Domain fehlen noch Adresse oder Tunnel-Token.')
  }
  if (!i.running) return out('resting', RESTING)

  if (i.mode === 'relay' && !i.relayAccepted) {
    return out('waiting', 'Wartet auf dich: Bestätige kurz den Hinweis zum Internet-Link.')
  }

  if (!i.tunnel.cloudflaredFound && i.tunnel.status === 'error') {
    return out('error', `Ein Programmteil fehlt (cloudflared). Installier ${APP_NAME} neu, dann geht es wieder.`)
  }
  if (i.tunnel.status === 'error') {
    return out('offline', 'Die Verbindung zu Cloudflare ist weg. Ein neuer Versuch läuft.')
  }
  if (i.tunnel.status !== 'connected') return out('connecting', CONNECTING)

  if (i.mode === 'domain') return out('online', 'Über deine Domain erreichbar.')

  switch (i.relay.state) {
    case 'online':
      return out('online', i.relay.text)
    case 'blocked':
      return out('blocked', i.relay.text)
    case 'error':
      return out('error', i.relay.text)
    case 'offline':
      return out('offline', i.relay.text)
    default:
      return out('connecting', i.relay.text || CONNECTING)
  }
}

export interface TrayInput {
  hotkey: string
  hotkeyActive: boolean
  activeShares: number
  /** Offene Briefkästen; fehlt = 0. */
  openInboxes?: number
  /** Zustand der Links (describeLinkStatus). */
  link: LinkState
  platform: string
}

/**
 * Tooltip des Infobereich-Symbols – kurz und nur, was stimmt: den Hotkey nur,
 * wenn er wirklich belegt ist, „erreichbar" nur, wenn die Links es auch sind.
 */
export function trayTooltip(t: TrayInput): string {
  let text = APP_NAME
  const key = t.hotkeyActive ? hotkeyLabel(t.hotkey, t.platform) : ''
  if (key) text += ` · Screenshot mit ${key}`
  if (t.activeShares > 0) {
    const links = t.activeShares === 1 ? '1 Link' : `${t.activeShares} Links`
    if (t.link === 'online') text += ` · ${links} erreichbar`
    else if (t.link === 'connecting') text += ` · ${links}, verbindet …`
    else if (t.link === 'waiting') text += ` · ${links}, wartet auf dich`
    else if (t.link === 'blocked') text += ` · ${links} gesperrt`
    else text += ` · ${links} nicht erreichbar`
  }
  const boxes = t.openInboxes ?? 0
  if (boxes > 0) {
    const what = boxes === 1 ? '1 Briefkasten' : `${boxes} Briefkästen`
    if (t.link === 'online') text += ` · ${what} offen`
    else if (t.link === 'connecting') text += ` · ${what}, verbindet …`
    else if (t.link === 'waiting') text += ` · ${what}, wartet auf dich`
    else if (t.link === 'blocked') text += ` · ${what} gesperrt`
    else text += ` · ${what} nicht erreichbar`
  }
  return text
}
