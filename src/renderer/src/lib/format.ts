/** Größe lesbar machen, mit deutschem Dezimalkomma (die Oberfläche ist deutsch). */
export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  const value = bytes / Math.pow(1024, i)
  return `${value.toFixed(i === 0 ? 0 : 1).replace('.', ',')} ${units[i]}`
}

/** Gut lesbarer, unmissverständlicher Raum-Code (ohne 0/O/1/I). */
export function generateRoomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let code = ''
  const values = new Uint32Array(6)
  crypto.getRandomValues(values)
  for (let i = 0; i < 6; i++) code += alphabet[values[i] % alphabet.length]
  return code
}

export function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
}

/** Zeitpunkt für Eingänge: „heute 14:32“, „gestern 09:05“ oder „3. Dez., 18:20“. */
export function formatWhen(ts: number, now: number): string {
  const d = new Date(ts)
  const day = (t: Date): number => new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime()
  const diff = Math.round((day(new Date(now)) - day(d)) / 86_400_000)
  const time = formatTime(ts)
  if (diff === 0) return `heute ${time}`
  if (diff === 1) return `gestern ${time}`
  return `${d.toLocaleDateString('de-DE', { day: 'numeric', month: 'short' })}, ${time}`
}

/** Restlaufzeit menschenlesbar (z. B. "24 Std.", "7 Tage"). */
export function formatRemaining(ms: number): string {
  if (ms <= 0) return 'abgelaufen'
  const min = Math.round(ms / 60_000)
  if (min < 1) return 'unter 1 Min.'
  if (min < 60) return `${min} Min.`
  const h = Math.round(min / 60)
  if (h < 48) return h === 1 ? '1 Std.' : `${h} Std.`
  const d = Math.round(h / 24)
  return d === 1 ? '1 Tag' : `${d} Tage`
}
