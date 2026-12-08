import type { Share } from '../types'

const CHUNK_SIZE = 1024 * 1024 // 1 MiB pro IPC-Runde

/** Der Nutzer hat das Hochladen abgebrochen; keine Fehlermeldung zeigen. */
export class UploadCancelled extends Error {
  constructor() {
    super('Hochladen abgebrochen')
    this.name = 'UploadCancelled'
  }
}

export const isCancelled = (err: unknown): boolean => err instanceof UploadCancelled

/**
 * Der Main-Prozess hat die Datei bewusst abgelehnt (z. B. Schadsoftware gefunden). Ein
 * zweiter Versuch mit derselben Datei bringt nichts.
 */
export class UploadRejected extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UploadRejected'
  }
}

export interface UploadOptions {
  /** Abbrechen aus der Karte. */
  signal?: AbortSignal
  /** Alle Stücke sind drüben; jetzt kommen Virenscan und Ablage im Main-Prozess. */
  onFinishing?: () => void
}

function endError(done: { error?: string }): Error {
  return done.error
    ? new UploadRejected(done.error)
    : new Error('Das Teilen hat nicht geklappt. Versuch es noch einmal.')
}

function check(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UploadCancelled()
}

/**
 * Kam der Abbruch, während der Main-Prozess schon fertig gemacht hat (Virenscan), gibt
 * es die Freigabe bereits. Sie wird wieder gelöscht, damit kein Link ohne Karte bleibt.
 */
async function dropIfCancelled(share: Share, signal: AbortSignal | undefined): Promise<Share> {
  if (!signal?.aborted) return share
  await window.foldwing.deleteShare(share.id).catch(() => undefined)
  throw new UploadCancelled()
}

/**
 * Lädt eine Datei gestreamt in den eingebetteten Server (über den Main-Prozess).
 * Die Datei wird in Blöcken gelesen und übergeben, damit auch sehr große Dateien
 * den Arbeitsspeicher nicht überlasten.
 */
export async function uploadShare(
  file: File,
  onProgress: (progress: number) => void,
  { signal, onFinishing }: UploadOptions = {}
): Promise<Share> {
  const mime = file.type || 'application/octet-stream'
  const id = await window.foldwing.shareBegin(file.name, mime)

  try {
    let offset = 0
    while (offset < file.size) {
      check(signal)
      const slice = file.slice(offset, offset + CHUNK_SIZE)
      const buf = await slice.arrayBuffer()
      const res = await window.foldwing.shareChunk(id, buf)
      if (!res.ok) throw new Error('Die Datei ließ sich nicht in die Ablage schreiben. Versuch es noch einmal.')
      offset += buf.byteLength
      onProgress(file.size === 0 ? 1 : offset / file.size)
    }

    check(signal)
    onFinishing?.()
    const done = await window.foldwing.shareEnd(id)
    if (!done.ok) throw endError(done)
    return await dropIfCancelled(done.share, signal)
  } catch (err) {
    // Aufräumen nach einem Fehler, den der Aufrufer meldet; nach shareEnd ist das ein No-op.
    await window.foldwing.shareAbort(id).catch(() => {})
    throw err
  }
}

/**
 * Lädt mehrere Dateien als EINE Freigabe hoch – ein Link für alles.
 * Der Fortschritt zählt über alle Dateien zusammen (Bytes gesamt), damit der
 * Balken in der Karte einmal sauber von 0 auf 100 läuft.
 */
export async function uploadBundle(
  files: File[],
  onProgress: (progress: number) => void,
  { signal, onFinishing }: UploadOptions = {}
): Promise<Share> {
  const total = files.reduce((sum, f) => sum + f.size, 0)
  // Lehnt der Main-Prozess die Sammlung schon beim Anlegen ab (leer, mehr als 100 Dateien),
  // ändert ein zweiter Versuch mit denselben Dateien nichts.
  const { id, uploads } = await window.foldwing
    .bundleBegin(files.map((f) => ({ name: f.name, mime: f.type || 'application/octet-stream' })))
    .catch((err: unknown) => {
      throw new UploadRejected(String((err as Error)?.message ?? err))
    })

  try {
    if (uploads.length !== files.length) throw new UploadRejected('Die Sammlung ließ sich nicht anlegen.')

    let sent = 0
    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      const uploadId = uploads[i].uploadId
      let offset = 0
      while (offset < file.size) {
        check(signal)
        const slice = file.slice(offset, offset + CHUNK_SIZE)
        const buf = await slice.arrayBuffer()
        const res = await window.foldwing.shareChunk(uploadId, buf)
        if (!res.ok) throw new Error('Die Datei ließ sich nicht in die Ablage schreiben. Versuch es noch einmal.')
        offset += buf.byteLength
        sent += buf.byteLength
        onProgress(total === 0 ? 1 : sent / total)
      }
    }

    check(signal)
    onFinishing?.()
    const done = await window.foldwing.bundleEnd(id)
    if (!done.ok) throw endError(done)
    const share = await dropIfCancelled(done.share, signal)
    onProgress(1)
    return share
  } catch (err) {
    await window.foldwing.bundleAbort(id).catch(() => {})
    throw err
  }
}
