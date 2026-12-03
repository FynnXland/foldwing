import type { LinkStatus } from '../types'

/** Punkt-Farbe je Zustand der Links. */
export function dotClass(s: LinkStatus | null): string {
  switch (s?.state) {
    case 'online':
      return 'dot--ok'
    case 'connecting':
    case 'waiting':
      return 'dot--busy'
    case 'offline':
    case 'error':
    case 'blocked':
      return 'dot--problem'
    default:
      return ''
  }
}

/**
 * Zustand der Links in ein, zwei Worten (Kopfzeile). Mit `more` kommt der Zusatz dazu,
 * den die Zeile im leeren Zustand verträgt. Den ganzen Satz liefert `LinkStatus.text`.
 */
export function shortState(s: LinkStatus, more = false): string {
  switch (s.state) {
    case 'online':
      return 'erreichbar'
    case 'connecting':
      return more ? 'verbindet … dauert meist ein paar Sekunden' : 'verbindet …'
    case 'waiting':
      return 'wartet auf dich'
    case 'resting':
      return more ? 'ruht, bis du etwas teilst' : 'ruht'
    case 'offline':
      return 'nicht erreichbar'
    case 'blocked':
      return 'gesperrt'
    default:
      return more ? 'Störung, Näheres in den Einstellungen' : 'Störung'
  }
}
