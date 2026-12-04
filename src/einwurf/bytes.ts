// Größenformat der Oberfläche („4,5 MB“, „100,0 GB“), gerechnet in 1024er-Schritten, mit
// deutschem Komma. Eine Stelle für App-Karte (Renderer) und Einwurf-Skript, damit der
// Balken des Absenders und der Balken des Empfängers dieselben Zeichen zeigen.
export function formatBytesDe(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / Math.pow(1024, i)
  // Geschütztes Leerzeichen: „10,0 GB“ soll auf schmalen Schirmen nicht zwischen Zahl und Einheit umbrechen.
  return `${value.toFixed(i === 0 ? 0 : 1).replace('.', ',')} ${units[i]}`
}
