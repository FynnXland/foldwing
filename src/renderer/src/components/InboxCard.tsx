import { useEffect, useRef, useState } from 'react'
import type { Inbox, InboxEntry, InboxError } from '../types'
import { formatBytes, formatRemaining, formatWhen } from '../lib/format'
import { Icon } from './Icon'
import { detectKind, KIND_ICON, KIND_LABEL } from './ShareCard'

interface Props {
  inbox: Inbox
  now: number
  /** Hinweis zum Internet-Link schon bestätigt? Ohne geht der Link noch nicht. */
  relayAccepted: boolean
  onShowRelayNotice: () => void
  /** Etwas hat sich geändert: Liste neu holen. */
  onChanged: () => void
}

const VISIBLE_ENTRIES = 6
/** So lange wartet „Wirklich löschen?“ auf den zweiten Klick. */
const CONFIRM_MS = 5000

const ERRORS: Partial<Record<InboxError, string>> = {
  not_found: 'Den gibt es nicht mehr.',
  missing: 'Die Datei liegt nicht mehr im Ordner.',
  trash: 'Der Papierkorb hat die Datei nicht genommen. Lösch sie im Ordner von Hand.',
  cancelled: '',
  too_many: 'Du hast schon sehr viele Briefkästen offen. Schließ oder lösch einen alten.'
}

export function errorText(code: InboxError): string {
  return ERRORS[code] ?? 'Das hat nicht geklappt. Versuch es noch einmal.'
}

/** Wie lange der Briefkasten noch offen ist, in Worten. */
function stateText(b: Inbox, now: number): string {
  switch (b.availability) {
    case 'open':
      return b.expiresAt === null ? 'Offen, ohne Ablauf' : `Offen, noch ${formatRemaining(b.expiresAt - now)}`
    case 'closed':
      return 'Geschlossen'
    case 'expired':
      return 'Abgelaufen'
    default:
      return 'Gesperrt'
  }
}

function gb(bytes: number): string {
  return formatBytes(bytes)
}

/** Ein Eintrag in der Liste: Datei, Zustand, Aktionen. */
function EntryRow({
  inboxId,
  e,
  now,
  onChanged,
  onError
}: {
  inboxId: string
  e: InboxEntry
  now: number
  onChanged: () => void
  onError: (text: string) => void
}): JSX.Element {
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const kind = detectKind(e.name, '')
  const pct = e.size > 0 ? Math.min(100, Math.round(((e.received ?? 0) / e.size) * 100)) : 0

  let status: { text: string; tone: 'ok' | 'busy' | 'warn' | 'bad' }
  switch (e.state) {
    case 'receiving':
      status = { text: `Wird empfangen · ${pct} %`, tone: 'busy' }
      break
    case 'checking':
      status = { text: 'Wird geprüft', tone: 'busy' }
      break
    case 'infected':
      status = { text: 'Schadsoftware gefunden, gelöscht', tone: 'bad' }
      break
    case 'failed':
      status = { text: 'Kam nicht heil an', tone: 'bad' }
      break
    default:
      status =
        e.scan === 'unscanned'
          ? { text: 'Angekommen, nicht geprüft', tone: 'warn' }
          : { text: 'Angekommen, geprüft', tone: 'ok' }
  }

  const run = async (fn: () => Promise<{ ok: true } | { ok: false; error: InboxError }>): Promise<void> => {
    setBusy(true)
    try {
      const r = await fn()
      if (!r.ok) {
        const t = errorText(r.error)
        if (t) onError(t)
      }
      onChanged()
    } catch {
      onError(errorText('failed'))
    } finally {
      setBusy(false)
    }
  }

  const askDelete = (): void => {
    if (!confirm) {
      setConfirm(true)
      timer.current = window.setTimeout(() => setConfirm(false), CONFIRM_MS)
      return
    }
    window.clearTimeout(timer.current)
    setConfirm(false)
    // Nur eine fertige Datei liegt im Ordner; sie geht in den Papierkorb.
    void run(() => window.foldwing.inboxEntryDelete(inboxId, e.id, e.state === 'ready'))
  }

  const canTouch = e.state === 'ready'

  return (
    <li className="entry">
      <div className={`ftile__icon kind--${kind} entry__icon`} aria-hidden>
        <Icon name={KIND_ICON[kind]} size={18} />
      </div>
      <div className="entry__body">
        <div className="entry__name">
          <span className="entry__file" title={e.name}>
            {e.name}
          </span>
          {e.risky && (
            <span className="tag tag--warn" title="Ein Programm kann Schaden anrichten. Foldwing startet es nie.">
              Programm
            </span>
          )}
        </div>
        <div className="entry__meta">
          <span className={`entry__status entry__status--${status.tone}`}>{status.text}</span>
          <span aria-hidden>·</span>
          <span>{KIND_LABEL[kind]}</span>
          <span aria-hidden>·</span>
          <span>{formatBytes(e.size)}</span>
          {e.receivedAt !== undefined && (
            <>
              <span aria-hidden>·</span>
              <span>{formatWhen(e.receivedAt, now)}</span>
            </>
          )}
        </div>
        {e.state === 'receiving' && (
          <span
            className="ftile__bar entry__bar"
            role="progressbar"
            aria-label={`${e.name} wird empfangen`}
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span style={{ width: `${pct}%` }} />
          </span>
        )}
        {e.note && <p className="entry__note">„{e.note}“</p>}
        {e.risky && canTouch && (
          <p className="entry__hint">Ein Programm. Starte es nur, wenn du dem Absender traust.</p>
        )}
      </div>
      <div className="entry__actions">
        {canTouch && (
          <>
            <button
              className="icon-btn"
              title="Im Ordner zeigen"
              aria-label={`${e.name} im Ordner zeigen`}
              disabled={busy}
              onClick={() => void run(() => window.foldwing.inboxEntryReveal(inboxId, e.id))}
            >
              <Icon name="folder" size={16} />
            </button>
            <button
              className="icon-btn"
              title="Speichern unter"
              aria-label={`${e.name} speichern unter`}
              disabled={busy}
              onClick={() => void run(() => window.foldwing.inboxEntrySaveAs(inboxId, e.id))}
            >
              <Icon name="save" size={16} />
            </button>
          </>
        )}
        {e.state !== 'receiving' &&
          e.state !== 'checking' &&
          (confirm ? (
            <button className="btn btn--danger btn--sm" onClick={askDelete} disabled={busy}>
              {canTouch ? 'In den Papierkorb?' : 'Entfernen?'}
            </button>
          ) : (
            <button
              className="icon-btn icon-btn--danger"
              title={canTouch ? 'Löschen (in den Papierkorb)' : 'Aus der Liste entfernen'}
              aria-label={`${e.name} ${canTouch ? 'löschen' : 'aus der Liste entfernen'}`}
              disabled={busy}
              onClick={askDelete}
            >
              <Icon name="trash" size={16} />
            </button>
          ))}
      </div>
    </li>
  )
}

/** Ein Briefkasten: Titel, Link, Füllstand, Eingänge, Schließen, Neuer Link, Löschen. */
export function InboxCard({ inbox, now, relayAccepted, onShowRelayNotice, onChanged }: Props): JSX.Element {
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null)
  const [busy, setBusy] = useState<'close' | 'renew' | 'delete' | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [error, setError] = useState('')
  const timers = useRef<number[]>([])
  useEffect(
    () => () => {
      for (const t of timers.current) window.clearTimeout(t)
    },
    []
  )

  const isOpen = inbox.availability === 'open'
  const { usedBytes, fileCount } = inbox.usage
  const full = inbox.limits.maxTotalBytes > 0 ? Math.min(1, usedBytes / inbox.limits.maxTotalBytes) : 0
  // Was gerade ankommt, steht oben, danach die neuesten.
  const live = (e: InboxEntry): number => (e.state === 'receiving' || e.state === 'checking' ? 1 : 0)
  const entries = [...inbox.entries].sort(
    (a, b) => live(b) - live(a) || (b.receivedAt ?? b.startedAt) - (a.receivedAt ?? a.startedAt)
  )
  const shown = expanded ? entries : entries.slice(0, VISIBLE_ENTRIES)

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(inbox.url)
      setCopied('ok')
    } catch {
      setCopied('fail')
    }
    timers.current.push(window.setTimeout(() => setCopied(null), 1800))
  }

  // renew und delete können bis zu 30 s dauern (laufende Teile geben ihre Sperre erst frei):
  // der Knopf zeigt „…“, der Rest der Oberfläche bleibt bedienbar.
  const act = async (
    kind: 'close' | 'renew' | 'delete',
    fn: () => Promise<{ ok: true } | { ok: false; error: InboxError }>
  ): Promise<void> => {
    setBusy(kind)
    setError('')
    try {
      const r = await fn()
      if (!r.ok) setError(errorText(r.error))
    } catch {
      setError(errorText('failed'))
    } finally {
      setBusy(null)
      onChanged()
    }
  }

  const title = inbox.title || 'Briefkasten ohne Titel'

  return (
    <article className={`card inbox-card ${isOpen ? '' : 'inbox-card--shut'}`} aria-label={title}>
      <div className="inbox-card__head">
        <div className="inbox-card__titles">
          <h3 className="inbox-card__title" title={title}>
            {title}
          </h3>
          {inbox.note && <p className="inbox-card__note">{inbox.note}</p>}
        </div>
        <span className={`tag ${isOpen ? 'tag--ok' : 'tag--idle'}`}>{stateText(inbox, now)}</span>
      </div>

      {isOpen ? (
        <div className="linkfield">
          <Icon name="link" size={16} />
          <span className="linkfield__url" title={inbox.url}>
            {inbox.url}
          </span>
          <button
            className={`linkfield__btn ${copied === 'ok' ? 'linkfield__btn--copied' : ''}`}
            onClick={() => void copy()}
          >
            <Icon name={copied === 'ok' ? 'check' : 'copy'} size={14} />
            {copied === 'ok' ? 'Kopiert' : copied === 'fail' ? 'Nicht kopiert' : 'Link kopieren'}
          </button>
          <span className="sr-only" aria-live="polite">
            {copied === 'ok' ? 'Link kopiert' : ''}
          </span>
        </div>
      ) : (
        <p className="inbox-card__shut">
          {inbox.availability === 'blocked'
            ? 'Dieses Gerät ist für foldwing.online gesperrt, deshalb nimmt der Briefkasten gerade nichts an.'
            : 'Der Link nimmt nichts mehr an. Mit „Neuer Link“ machst du den Briefkasten wieder auf.'}
        </p>
      )}

      {isOpen && !relayAccepted && (
        <p className="inbox-card__wait" role="status">
          Der Link geht erst, wenn du den Hinweis zum Internet-Link bestätigt hast.{' '}
          <button className="textlink" onClick={onShowRelayNotice}>
            Hinweis ansehen
          </button>
        </p>
      )}

      <div className="fill">
        <span
          className="ftile__bar"
          role="progressbar"
          aria-label="Belegter Platz"
          aria-valuenow={Math.round(full * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span style={{ width: `${full * 100}%` }} />
        </span>
        <span className="fill__text">
          {gb(usedBytes)} von {gb(inbox.limits.maxTotalBytes)} belegt ·{' '}
          {fileCount === 1 ? '1 Datei' : `${fileCount} Dateien`}
        </span>
      </div>

      {entries.length === 0 ? (
        <p className="inbox-card__empty">
          {isOpen ? 'Noch nichts angekommen. Schick den Link los, dann erscheint es hier.' : 'Hier ist nichts angekommen.'}
        </p>
      ) : (
        <ul className="entries" aria-label={`Eingänge in ${title}`}>
          {shown.map((e) => (
            <EntryRow
              key={e.id}
              inboxId={inbox.id}
              e={e}
              now={now}
              onChanged={onChanged}
              onError={setError}
            />
          ))}
          {(entries.length > VISIBLE_ENTRIES) && (
            <li>
              <button className="bundle-list__more" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}>
                {expanded ? 'Weniger zeigen' : `${entries.length - shown.length} weitere zeigen`}
              </button>
            </li>
          )}
        </ul>
      )}

      {error && (
        <p className="share-card__error" role="alert">
          {error}
        </p>
      )}

      {confirmDelete ? (
        <div className="inbox-card__confirm" role="group" aria-label="Briefkasten löschen">
          <span>Briefkasten löschen? Die angekommenen Dateien bleiben in deinem Ordner.</span>
          <button className="btn btn--sm" onClick={() => setConfirmDelete(false)}>
            Abbrechen
          </button>
          <button
            className="btn btn--danger btn--sm"
            disabled={busy === 'delete'}
            onClick={() => {
              setConfirmDelete(false)
              void act('delete', () => window.foldwing.inboxDelete(inbox.id))
            }}
          >
            {busy === 'delete' ? '…' : 'Löschen'}
          </button>
        </div>
      ) : (
        <div className="inbox-card__actions">
          {isOpen && (
            <button
              className="btn btn--sm"
              disabled={busy === 'close'}
              onClick={() => void act('close', () => window.foldwing.inboxClose(inbox.id))}
            >
              {busy === 'close' ? '…' : 'Schließen'}
            </button>
          )}
          <button
            className={`btn btn--sm ${isOpen ? '' : 'btn--primary'}`}
            disabled={busy === 'renew'}
            title="Der Briefkasten bekommt eine neue Adresse. Der alte Link geht danach nicht mehr."
            onClick={() => void act('renew', () => window.foldwing.inboxRenew(inbox.id))}
          >
            {busy === 'renew' ? '…' : 'Neuer Link'}
          </button>
          <span className="inbox-card__spacer" />
          <button
            className="btn btn--ghost btn--sm"
            disabled={busy === 'delete'}
            onClick={() => setConfirmDelete(true)}
          >
            {busy === 'delete' ? '…' : 'Löschen'}
          </button>
        </div>
      )}
    </article>
  )
}
