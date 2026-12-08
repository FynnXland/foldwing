import { useEffect, useRef } from 'react'

interface Props {
  /** Was passiert, in einem Satz: Objekt und Folge. */
  text: string
  /** Beschriftung des Knopfs, der die Aktion ausführt. */
  confirmLabel: string
  onConfirm: () => void
  onCancel: () => void
  /** Name der Gruppe für Screenreader, z. B. „Freigabe löschen“. */
  label: string
  /** Ohne Trennlinie oben, für die Zeile eines Eingangs. */
  inline?: boolean
}

/**
 * So lange nach dem Erscheinen nimmt der Bestätigen-Knopf keinen Klick an. Ein
 * Doppelklick auf den Auslöser soll nicht gleich die Aktion auslösen.
 */
export const CONFIRM_GUARD_MS = 400

/**
 * Rückfrage in der Karte, bevor ein Link oder eine Datei verloren geht. Der Fokus springt
 * auf „Abbrechen“, Esc bricht ab. Ein Zeitlimit gibt es nicht: Die Frage bleibt stehen,
 * bis man sich entscheidet.
 */
export function Confirm({ text, confirmLabel, onConfirm, onCancel, label, inline }: Props): JSX.Element {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const shownAt = useRef(0)

  useEffect(() => {
    shownAt.current = Date.now()
    cancelRef.current?.focus()
  }, [])

  return (
    <div
      className={`confirm ${inline ? 'confirm--inline' : ''}`}
      role="group"
      aria-label={label}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          onCancel()
        }
      }}
    >
      <span className="confirm__text">{text}</span>
      <span className="confirm__actions">
        <button ref={cancelRef} className="btn btn--sm" onClick={onCancel}>
          Abbrechen
        </button>
        <button
          className="btn btn--danger btn--sm"
          onClick={() => {
            if (Date.now() - shownAt.current >= CONFIRM_GUARD_MS) onConfirm()
          }}
        >
          {confirmLabel}
        </button>
      </span>
    </div>
  )
}
