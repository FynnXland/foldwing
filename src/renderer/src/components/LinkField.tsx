import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'

/** So lange steht „Kopiert“ bzw. „Nicht kopiert“ im Knopf. */
const FEEDBACK_MS = 1800

/**
 * Link mit Kopier-Knopf, für Freigaben und Briefkästen. Der Knopf sagt, ob es geklappt
 * hat; Screenreader hören dasselbe, bei einem Fehler mit dem Weg von Hand.
 */
export function LinkField({ url }: { url: string }): JSX.Element {
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(url)
      setCopied('ok')
    } catch {
      setCopied('fail')
    }
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(null), FEEDBACK_MS)
  }

  return (
    <div className="linkfield">
      <Icon name="link" size={16} />
      <span className="linkfield__url" title={url}>
        {url}
      </span>
      <button
        className={`linkfield__btn ${copied === 'ok' ? 'linkfield__btn--copied' : ''}`}
        onClick={() => void copy()}
      >
        <Icon name={copied === 'ok' ? 'check' : 'copy'} size={14} />
        {copied === 'ok' ? 'Kopiert' : copied === 'fail' ? 'Nicht kopiert' : 'Link kopieren'}
      </button>
      <span className="sr-only" aria-live="polite">
        {copied === 'ok'
          ? 'Link kopiert'
          : copied === 'fail'
            ? 'Kopieren hat nicht geklappt. Markier den Link und kopier ihn von Hand.'
            : ''}
      </span>
    </div>
  )
}
