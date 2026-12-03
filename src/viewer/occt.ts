/**
 * CAD-Dateien (STEP, IGES, BREP) über OpenCascade (occt-import-js, LGPL-2.1,
 * als eigene, austauschbare Datei neben dem Betrachter).
 *
 * OpenCascade braucht `'unsafe-eval'` (embind). Die Betrachter-Seite erlaubt das
 * nicht; die Umrechnung läuft deshalb in einem versteckten Unter-iframe
 * (`occt.html`, eigene CSP, siehe occt-frame.ts). Hier wird nur das iframe
 * angelegt, die Datei hingeschickt und das Ergebnis abgeholt.
 */

export interface CadMesh {
  name: string
  position: Float32Array
  normal: Float32Array | null
  index: Uint32Array | null
  color: [number, number, number] | null
}

/** Länger darf eine Umrechnung nicht dauern (große Baugruppen brauchen Sekunden). */
const CAD_TIMEOUT_MS = 180_000
const READY_TIMEOUT_MS = 20_000

export function readCad(
  format: 'step' | 'iges' | 'brep',
  buffer: ArrayBuffer,
  onStage?: (text: string) => void
): Promise<CadMesh[]> {
  onStage?.('CAD-Modul wird geladen …')
  const frame = document.createElement('iframe')
  frame.hidden = true
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.setAttribute('aria-hidden', 'true')
  frame.src = new URL('occt.html', location.href).href

  return new Promise<CadMesh[]>((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('occt: Zeit abgelaufen')), CAD_TIMEOUT_MS)
    // Meldet sich das iframe gar nicht (blockiert, Datei fehlt), nicht drei Minuten warten.
    const readyTimer = setTimeout(() => finish(new Error('occt: Modul meldet sich nicht')), READY_TIMEOUT_MS)
    function finish(err: Error | null, meshes?: CadMesh[]): void {
      clearTimeout(timer)
      clearTimeout(readyTimer)
      window.removeEventListener('message', onMessage)
      frame.remove()
      if (err) reject(err)
      else resolve(meshes ?? [])
    }
    function onMessage(ev: MessageEvent): void {
      // Nur Antworten genau dieses iframes zählen.
      if (ev.source !== frame.contentWindow) return
      const data = ev.data as { type?: string; meshes?: CadMesh[]; error?: string }
      if (data?.type === 'ready') {
        clearTimeout(readyTimer)
        frame.contentWindow?.postMessage({ type: 'read', format, buffer }, '*', [buffer])
      } else if (data?.type === 'stage') {
        onStage?.('CAD-Datei wird in Flächen umgerechnet …')
      } else if (data?.type === 'done' && Array.isArray(data.meshes)) {
        finish(null, data.meshes)
      } else if (data?.type === 'error') {
        finish(new Error(`occt: ${String(data.error)}`))
      }
    }
    window.addEventListener('message', onMessage)
    document.body.appendChild(frame)
  })
}
