import { useRef } from 'react'
import { Icon } from './Icon'

interface Props {
  onUpload: (files: FileList | File[]) => void
  /** Flach, sobald es Freigaben gibt: die Liste soll oben bleiben. */
  compact?: boolean
}

/**
 * Ablage-Fläche, der Fokus der Teilen-Ansicht. Ein echter Knopf: Klick, Enter
 * oder Leertaste öffnen die Dateiauswahl. Ziehen und Ablegen nimmt das ganze
 * Fenster an (App.tsx), nicht nur diese Fläche.
 */
export function Dropzone({ onUpload, compact = false }: Props): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null)

  return (
    <>
      <button
        type="button"
        className={`dropzone ${compact ? 'dropzone--compact' : ''}`}
        onClick={() => inputRef.current?.click()}
      >
        <span className="dropzone__icon" aria-hidden>
          <Icon name="upload" size={compact ? 20 : 24} />
        </span>
        <span>
          <span className="dropzone__title">
            {compact ? 'Weitere Dateien hier ablegen' : 'Dateien hier ablegen'}
          </span>
          <span className="dropzone__hint" style={{ display: 'block' }}>
            oder klicken und auswählen. Mehrere Dateien bekommen einen gemeinsamen Link.
          </span>
        </span>
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) onUpload(e.target.files)
          e.target.value = ''
        }}
      />
    </>
  )
}
