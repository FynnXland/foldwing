import { useEffect, useId, useState } from 'react'
import { MAX_NOTE_CHARS, MAX_TITLE_CHARS } from '../../../einwurf/protocol'
import type { InboxList, LinksInfo } from '../types'
import { InboxCard, errorText } from './InboxCard'
import { RelayNotice } from './RelayNotice'
import { Icon } from './Icon'
import { INBOX_NOTICE_ACCEPT, INBOX_NOTICE_TEXT, INBOX_NOTICE_TITLE } from '../inbox-notice'

interface Props {
  list: InboxList
  links: LinksInfo | null
  onRefresh: () => Promise<void>
  /** Der Hinweis zum ersten Internet-Link (RelayNotice in App.tsx) soll noch einmal erscheinen. */
  onShowRelayNotice: () => void
}

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** Die festen Ablauf-Wahlmöglichkeiten; der Main-Prozess lässt nur diese zu. */
const TTL_CHOICES: { value: string; label: string }[] = [
  { value: String(DAY), label: '24 Stunden' },
  { value: String(7 * DAY), label: '7 Tage' },
  { value: String(30 * DAY), label: '30 Tage' },
  { value: 'never', label: 'Bis ich schließe' }
]

function defaultTtl(hours: number): string {
  const ms = hours * HOUR
  return TTL_CHOICES.some((c) => c.value === String(ms)) ? String(ms) : String(7 * DAY)
}

const clampGb = (n: number): number => (Number.isFinite(n) ? Math.min(100, Math.max(1, Math.round(n))) : 10)

/** Empfangen: Briefkästen anlegen, den Link verteilen und sehen, was ankommt. */
export function ReceiveView({ list, links, onRefresh, onShowRelayNotice }: Props): JSX.Element {
  const fid = useId()
  const hasAny = list.inboxes.length > 0
  const [formOpen, setFormOpen] = useState(!hasAny)
  const [title, setTitle] = useState('')
  const [note, setNote] = useState('')
  const [ttl, setTtl] = useState(() => defaultTtl(list.defaults.ttlHours))
  const [gib, setGib] = useState(() => String(clampGb(list.defaults.maxGiB)))
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const [askNotice, setAskNotice] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(iv)
  }, [])

  // Der letzte Briefkasten ist weg: das Formular wieder aufklappen.
  useEffect(() => {
    if (!hasAny) setFormOpen(true)
  }, [hasAny])

  const create = async (): Promise<void> => {
    setCreating(true)
    setError('')
    try {
      const r = await window.foldwing.inboxCreate({
        title: title.trim(),
        note: note.trim(),
        ttlMs: ttl === 'never' ? null : Number(ttl),
        maxGiB: clampGb(Number(gib))
      })
      if (!r.ok) {
        if (r.error === 'notice') setAskNotice(true)
        else setError(errorText(r.error))
        return
      }
      setTitle('')
      setNote('')
      setFormOpen(false)
      await onRefresh()
      // Der Link geht erst nach dem Hinweis zum Internet-Link.
      if (!list.relayAccepted) onShowRelayNotice()
    } catch {
      setError(errorText('failed'))
    } finally {
      setCreating(false)
    }
  }

  const submit = (e: React.FormEvent): void => {
    e.preventDefault()
    if (creating) return
    if (!list.noticeAccepted) {
      setAskNotice(true)
      return
    }
    void create()
  }

  const acceptNotice = async (): Promise<void> => {
    const r = await window.foldwing.inboxAcceptNotice()
    setAskNotice(false)
    if (!r.ok) {
      setError(errorText(r.error))
      return
    }
    await onRefresh()
    await create()
  }

  const pickDir = async (): Promise<void> => {
    const r = await window.foldwing.inboxPickDir()
    if (r.ok) await onRefresh()
  }

  return (
    <>
      {!hasAny && (
        <div className="intro">
          <h1>Dateien empfangen</h1>
          <p>
            Leg einen Briefkasten an und schick den Link los. Wer ihn öffnet, kann dir Dateien
            schicken, und sie landen direkt bei dir im Ordner, ohne Umweg über eine fremde Cloud.
          </p>
        </div>
      )}

      {formOpen ? (
        <form className="card inbox-form" onSubmit={submit} aria-labelledby={`${fid}-h`}>
          <h2 className="inbox-form__title" id={`${fid}-h`}>
            Neuer Briefkasten
          </h2>
          <div className="inbox-form__grid">
            <div className="field">
              <label className="field__label" htmlFor={`${fid}-title`}>
                Titel
              </label>
              <input
                id={`${fid}-title`}
                className="input"
                value={title}
                maxLength={MAX_TITLE_CHARS}
                placeholder="z. B. Fotos vom Wochenende"
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="field__label" htmlFor={`${fid}-ttl`}>
                Offen für
              </label>
              <select id={`${fid}-ttl`} className="select inbox-form__select" value={ttl} onChange={(e) => setTtl(e.target.value)}>
                {TTL_CHOICES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field inbox-form__wide">
              <label className="field__label" htmlFor={`${fid}-note`}>
                Hinweis für die Absender
              </label>
              <textarea
                id={`${fid}-note`}
                className="input inbox-form__textarea"
                value={note}
                rows={2}
                maxLength={MAX_NOTE_CHARS}
                placeholder="Optional, z. B. „Bitte nur Bilder, keine Videos.“"
                onChange={(e) => setNote(e.target.value)}
              />
              <span className="field__hint">Die Absender sehen Titel und Hinweis als reinen Text, ohne Links.</span>
            </div>
            <div className="field">
              <label className="field__label" htmlFor={`${fid}-gib`}>
                Platz insgesamt
              </label>
              <div className="setting-row">
                <input
                  id={`${fid}-gib`}
                  className="input inbox-form__gib"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={100}
                  step={1}
                  value={gib}
                  onChange={(e) => setGib(e.target.value)}
                  onBlur={() => setGib(String(clampGb(Number(gib))))}
                />
                <span className="inbox-form__unit">GB (1 bis 100)</span>
              </div>
            </div>
          </div>
          {error && (
            <p className="share-card__error" role="alert">
              {error}
            </p>
          )}
          <div className="inbox-form__actions">
            {hasAny && (
              <button type="button" className="btn btn--ghost" onClick={() => setFormOpen(false)} disabled={creating}>
                Abbrechen
              </button>
            )}
            <button type="submit" className="btn btn--primary" disabled={creating}>
              {creating ? 'Wird angelegt …' : 'Briefkasten anlegen'}
            </button>
          </div>
        </form>
      ) : (
        <div className="list-head">
          <h2>
            Deine Briefkästen<span className="list-head__count">{list.inboxes.length}</span>
          </h2>
          <button className="btn btn--sm" onClick={() => setFormOpen(true)}>
            <Icon name="plus" size={14} />
            Neuer Briefkasten
          </button>
        </div>
      )}

      {hasAny ? (
        <div className="share-list">
          {[...list.inboxes]
            .sort((a, b) => b.createdAt - a.createdAt)
            .map((b) => (
              <InboxCard
                key={b.id}
                inbox={b}
                now={now}
                relayAccepted={list.relayAccepted}
                onShowRelayNotice={onShowRelayNotice}
                onChanged={() => void onRefresh()}
              />
            ))}
        </div>
      ) : (
        <div className="inbox-empty">
          <Icon name="inbox" size={26} />
          <p>
            Noch kein Briefkasten. Sobald du einen anlegst, bekommst du einen Link, den du verschicken
            kannst, und siehst hier, was ankommt.
          </p>
        </div>
      )}

      <p className="linkline inbox-dir">
        <span className="linkline__status">
          <Icon name="folder" size={14} />
          <span className="linkline__where" title={list.dir}>
            Eingänge landen in {list.dir}
          </span>
        </span>
        <button className="textlink" onClick={() => void pickDir()}>
          Ordner ändern
        </button>
      </p>

      {askNotice && (
        <RelayNotice
          rulesUrl={links?.relayRulesUrl ?? ''}
          privacyUrl={links?.relayPrivacyUrl ?? ''}
          title={INBOX_NOTICE_TITLE}
          text={INBOX_NOTICE_TEXT}
          acceptLabel={INBOX_NOTICE_ACCEPT}
          laterLabel="Abbrechen"
          onAccept={acceptNotice}
          onLater={() => setAskNotice(false)}
        />
      )}
    </>
  )
}
