// Dateinamen im Briefkasten: Fremde bestimmen den Namen, wir bestimmen, was auf die
// Platte kommt. Rein und electron-frei, damit es sich mit vielen feindlichen Namen testen
// lässt. Der Originalname bleibt in den Metadaten (Anzeige als Text); auf der Platte
// liegt nur das Ergebnis von safeDiskName().

/** Länge des Dateinamens auf der Platte, Endung eingerechnet. */
export const MAX_DISK_NAME = 200
/** Ersatzname, wenn nach der Bereinigung nichts übrig bleibt (gleich wie in store.ts). */
export const FALLBACK_NAME = 'datei'
/** Zusatzendung für Typen, die Windows schon beim bloßen Anzeigen auswertet. */
export const INBOX_SUFFIX = '.eingang'

// Steuerzeichen (C0, DEL, C1), Zeilen-/Absatztrenner, Bidi-Steuerzeichen (LRM/RLM/ALM,
// Einbettungen/Überschreibungen, Isolate), unsichtbare Breiten-/Verbindungszeichen und
// die BOM. Alles als \uXXXX-Escapes (CLAUDE.md §6: rohe Steuerzeichen brechen Heredocs).
// eslint-disable-next-line no-control-regex
const INVISIBLE_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g
// Zeichen, die unter Windows nie in Dateinamen stehen dürfen, plus beide Pfadtrenner.
const FORBIDDEN_RE = /[<>:"/\\|?*]/g
// Windows-Gerätenamen (auch mit hochgestellten Ziffern, die Windows ebenfalls so deutet).
const DEVICE_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i

/**
 * Endungen, die der Explorer beim Anzeigen auswertet (Symbolgröße/Vorschau, Suche,
 * Verknüpfungen): .lnk und .url laden Symbole aus fremden Pfaden, .scf, .library-ms
 * und .searchConnector-ms lösen Netzwerkzugriffe aus (NTLM-Hash-Abfluss), .pif ist
 * eine Verknüpfung, .search-ms und .appref-ms starten Suchen bzw. Anwendungen.
 */
const DISPLAY_EVAL_EXTS = new Set(['lnk', 'url', 'scf', 'library-ms', 'searchconnector-ms', 'pif', 'search-ms', 'appref-ms'])

/**
 * Ausführbare Typen für das Kennzeichen „Programm“. Grundlage ist EXECUTABLE_EXTS aus
 * pages.ts; ergänzt um weitere Skript-, Installer- und Verknüpfungsformate, die man
 * als Empfänger nicht „mal eben“ öffnen sollte.
 */
const EXECUTABLE_EXTS = new Set([
  'exe', 'msi', 'bat', 'cmd', 'scr', 'ps1', 'vbs', 'js', 'jar', 'com', 'pif', 'hta', 'wsf', 'reg', 'dll',
  'vbe', 'jse', 'wsh', 'wsc', 'msp', 'msc', 'cpl', 'sys', 'ps1xml', 'psm1', 'application', 'gadget',
  'msix', 'msixbundle', 'appx', 'appxbundle', 'apk', 'sh', 'run', 'appimage', 'deb', 'rpm', 'command', 'app',
  'lnk', 'url', 'scf', 'library-ms', 'searchconnector-ms', 'search-ms', 'appref-ms'
])

/** Endung nach dem letzten Punkt (klein), nur wenn der Name nicht mit dem Punkt beginnt. */
function extOf(name: string): string {
  const i = name.lastIndexOf('.')
  if (i <= 0 || i === name.length - 1) return ''
  return name.slice(i + 1).toLowerCase()
}

/** Wie viele Zeichen (UTF-16-Einheiten) bleiben, ohne ein Ersatzpaar zu zerreißen. */
function cutUnits(s: string, max: number): string {
  if (s.length <= max) return s
  let end = max
  const code = s.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end-- // halbes Ersatzpaar am Ende
  return s.slice(0, end)
}

/** Kürzt `name` auf `max` Einheiten und behält dabei eine kurze Endung. */
function cutKeepingExt(name: string, max: number): string {
  if (name.length <= max) return name
  const i = name.lastIndexOf('.')
  const ext = i > 0 && name.length - i <= 17 ? name.slice(i) : ''
  const stem = cutUnits(name.slice(0, name.length - ext.length), Math.max(1, max - ext.length))
  return stem.replace(/[. ]+$/, '') + ext
}

/** Gemeinsame Bereinigung ohne Zusatzendung und Längenregel. */
function baseClean(name: unknown): string {
  let s = typeof name === 'string' ? name : String(name ?? '')
  try {
    s = s.normalize('NFC')
  } catch {
    // ungültige Zeichenfolge: unverändert lassen, die Filter unten greifen trotzdem
  }
  s = s.replace(INVISIBLE_RE, '').replace(FORBIDDEN_RE, '_')
  // Lose Ersatzpaare-Hälften (kaputtes UTF-16) sind auf der Platte unzulässig.
  s = s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '_')
  // Führende Punkte und Leerzeichen weg: kein „.bashrc“, kein „..“, kein „ x“.
  s = s.replace(/^[.\s]+/, '')
  // Am Ende schluckt Windows Punkte und Leerzeichen: „a.exe.“ wäre sonst „a.exe“.
  s = s.replace(/[.\s]+$/, '')
  return s
}

/** Ist der Name (ohne Endung) ein Windows-Gerätename wie „CON“ oder „com1“? */
function isDeviceName(name: string): boolean {
  // Windows prüft den Teil vor dem ERSTEN Punkt, Leerzeichen davor werden ignoriert.
  const head = name.split('.')[0].replace(/\s+$/, '')
  return DEVICE_RE.test(head)
}

/**
 * Name, unter dem die Datei auf die Platte kommt. Wirft nie. Ergebnis ist nie leer,
 * hat höchstens MAX_DISK_NAME Einheiten, enthält weder Pfadtrenner noch Steuer- oder
 * Bidi-Zeichen, endet nicht auf Punkt/Leerzeichen, ist kein Gerätename und trägt bei
 * Anzeige-auswertenden Typen die Zusatzendung .eingang. Wiederholtes Anwenden ändert
 * nichts mehr.
 */
export function safeDiskName(name: unknown): string {
  let s = baseClean(name)
  if (s === '') s = FALLBACK_NAME
  if (isDeviceName(s)) s = '_' + s
  const lower = s.toLowerCase()
  const suffix = DISPLAY_EVAL_EXTS.has(extOf(s)) || lower === 'desktop.ini' ? INBOX_SUFFIX : ''
  s = cutKeepingExt(s, MAX_DISK_NAME - suffix.length)
  // Nach dem Kürzen kann ein Punkt/Leerzeichen am Ende stehen oder der Rest leer sein.
  s = s.replace(/[.\s]+$/, '') || FALLBACK_NAME
  // Kürzen darf die Endung nicht verschluckt haben (z. B. „.lnk“ bei langem Stamm).
  if (suffix && !s.endsWith(INBOX_SUFFIX) && (DISPLAY_EVAL_EXTS.has(extOf(s)) || s.toLowerCase() === 'desktop.ini')) {
    s += suffix
  }
  return s
}

/**
 * Freier Text von Fremden (Titel, Notiz, Anzeigename): Steuer- und Bidi-Zeichen weg,
 * Zeilenumbrüche und Mehrfach-Leerzeichen zu einem Leerzeichen, auf `max` Einheiten
 * gekürzt. Kann leer sein.
 */
export function cleanText(text: unknown, max: number): string {
  let s = typeof text === 'string' ? text : String(text ?? '')
  s = s.replace(INVISIBLE_RE, ' ').replace(/\s+/g, ' ').trim()
  return cutUnits(s, max).trim()
}

/**
 * Anzeigename für die Oberfläche und die Metadaten: gleiche Bereinigung der
 * Zeichen, aber ohne Zusatzendung und ohne Gerätenamen-Umbau (es ist nur Text).
 * Länge höchstens `max`.
 */
export function cleanDisplayName(name: unknown, max = MAX_DISK_NAME): string {
  return cleanText(name, max) || FALLBACK_NAME
}

/** Gilt der Name als ausführbar („Programm“)? Bewertet den Namen, wie er auf der Platte stünde. */
export function isRiskyName(name: unknown): boolean {
  const s = baseClean(name)
  return EXECUTABLE_EXTS.has(extOf(s))
}

/**
 * Freier Name im Ordner: ist `name` schon belegt (Groß-/Kleinschreibung egal, wie auf
 * Windows und macOS), kommt „ (2)“, „ (3)“ … vor die Endung. Überschreibt nie.
 * `existing` sind die vorhandenen Dateinamen.
 */
export function uniqueName(existing: Iterable<string>, name: string): string {
  const taken = new Set<string>()
  for (const e of existing) taken.add(String(e).toLowerCase())
  if (!taken.has(name.toLowerCase())) return name
  const i = name.lastIndexOf('.')
  const ext = i > 0 && name.length - i <= 17 ? name.slice(i) : ''
  const stem = name.slice(0, name.length - ext.length)
  for (let n = 2; ; n++) {
    const tail = ` (${n})${ext}`
    const candidate = cutUnits(stem, Math.max(1, MAX_DISK_NAME - tail.length)) + tail
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
}

/** Länge des Titelanteils im Ordnernamen. */
const DIR_TITLE_MAX = 60

/**
 * Ordnername eines Briefkastens im Zielordner: Titel plus die ersten sechs Zeichen der
 * ID, damit zwei Briefkästen mit gleichem Titel nicht in einen Ordner fallen. Die ID
 * allein reicht nicht zum Einwerfen (dazu gehört die Geräte-ID), verrät aber nichts
 * Wichtiges.
 */
export function inboxDirName(title: unknown, id: string): string {
  let t = baseClean(title)
  t = cutUnits(t, DIR_TITLE_MAX).replace(/[.\s]+$/, '')
  if (t === '') t = 'Briefkasten'
  if (isDeviceName(t)) t = '_' + t
  return `${t} (${String(id).slice(0, 6)})`
}
