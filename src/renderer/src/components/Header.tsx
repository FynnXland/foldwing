import { Logo } from './Logo'
import { Icon } from './Icon'
import { AREAS, type Area, type AreaId, type View } from '../areas'
import { dotClass, shortState } from '../lib/link-status'
import type { LinkStatus } from '../types'

interface Props {
  view: View
  onNavigate: (view: View) => void
  linkStatus: LinkStatus | null
  /** Klick auf den Status: Einstellungen, Abschnitt Links. */
  onOpenLinkSettings: () => void
  /** Ungelesenes im Bereich „Empfangen“; 0 oder leer zeigt keinen Zähler. */
  inboxCount?: number
  /** Welche Bereiche der Umschalter zeigt; ohne alle. */
  areas?: Area[]
}

/**
 * Kopfzeile = Titelleiste: kleines Logo links, mittig der Umschalter der Bereiche
 * (erst ab zwei Bereichen), rechts der Zustand der Links und die Einstellungen. Sie ist so
 * hoch wie die nativen Fenster-Knöpfe, die Windows oben rechts zeichnet; dort hält das CSS
 * Platz frei.
 */
export function Header({
  view,
  onNavigate,
  linkStatus,
  onOpenLinkSettings,
  inboxCount = 0,
  areas = AREAS
}: Props): JSX.Element {
  const home = areas[0].id
  // Die Einstellungen sind ein Schalter: ein zweiter Klick geht zurück zum ersten Bereich.
  const back = (): void => onNavigate(view === 'settings' ? home : 'settings')
  const count = (id: AreaId): number => (id === 'inbox' ? inboxCount : 0)

  return (
    <header className="topbar">
      <button className="topbar__brand" onClick={() => onNavigate(home)} aria-label={areas[0].label} title={areas[0].label}>
        <Logo size={20} />
      </button>

      {areas.length > 1 && (
        <nav className="seg" aria-label="Bereiche">
          {areas.map((a, i) => {
            const n = count(a.id)
            return (
              <button
                key={a.id}
                className="seg__item"
                aria-current={view === a.id ? 'page' : undefined}
                aria-keyshortcuts={`Control+${i + 1}`}
                title={`${a.label} (Strg+${i + 1})`}
                onClick={() => onNavigate(a.id)}
              >
                {a.label}
                {n > 0 && (
                  <span className="seg__badge" aria-label={`${n} neu`}>
                    {n}
                  </span>
                )}
              </button>
            )
          })}
        </nav>
      )}

      <div className="topbar__end">
        {linkStatus && (
          <button
            className="statuschip"
            title={linkStatus.text}
            aria-label={`Links: ${shortState(linkStatus).replace(/[\s.…]+$/, '')}. Zu den Einstellungen`}
            onClick={onOpenLinkSettings}
          >
            <span className={`dot ${dotClass(linkStatus)}`} aria-hidden />
            <span className="statuschip__text">{shortState(linkStatus)}</span>
          </button>
        )}
        <button
          className="icon-btn topbar__gear"
          aria-label="Einstellungen"
          aria-keyshortcuts="Control+,"
          title="Einstellungen (Strg+,)"
          aria-current={view === 'settings' ? 'page' : undefined}
          onClick={back}
        >
          <Icon name="gear" size={18} />
        </button>
      </div>
    </header>
  )
}
