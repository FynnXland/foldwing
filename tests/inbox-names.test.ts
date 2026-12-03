import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  safeDiskName,
  cleanText,
  cleanDisplayName,
  isRiskyName,
  uniqueName,
  inboxDirName,
  MAX_DISK_NAME,
  FALLBACK_NAME,
  INBOX_SUFFIX
} from '../src/main/inbox-names'

// Bauplan 4, „Feindliche Dateinamen“ und „Dateitypen, die Windows schon beim Anzeigen auswertet“.
// Unsichtbare Zeichen werden hier aus Zahlen gebaut (CLAUDE.md §6: keine rohen Steuerzeichen im Quelltext).
const ch = (...codes: number[]): string => String.fromCharCode(...codes)

/** Eigenschaften, die jeder Name auf der Platte erfüllen muss. */
function assertSafe(out: string, input: unknown): void {
  const label = JSON.stringify(input)
  assert.ok(out.length > 0, `leer: ${label}`)
  assert.ok(out.length <= MAX_DISK_NAME, `zu lang (${out.length}): ${label}`)
  assert.doesNotMatch(out, /[<>:"/\\|?*]/, `verbotenes Zeichen: ${label}`)
  for (const c of out) {
    const n = c.codePointAt(0)!
    assert.ok(n >= 0x20 && !(n >= 0x7f && n <= 0x9f), `Steuerzeichen ${n.toString(16)}: ${label}`)
    assert.ok(!(n >= 0x202a && n <= 0x202e) && !(n >= 0x2066 && n <= 0x2069) && n !== 0x200e && n !== 0x200f && n !== 0x061c, `Bidi ${n.toString(16)}: ${label}`)
  }
  assert.doesNotMatch(out, /[. ]$/, `Punkt/Leerzeichen am Ende: ${label}`)
  assert.doesNotMatch(out, /^\./, `führender Punkt: ${label}`)
  const head = out.split('.')[0].trimEnd()
  assert.doesNotMatch(head, /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i, `Gerätename: ${label}`)
  assert.equal(safeDiskName(out), out, `nicht stabil: ${label}`)
}

test('harmlose Namen bleiben, wie sie sind', () => {
  for (const n of ['Rechnung 2026.pdf', 'foto.JPG', 'Übersicht – Q3.xlsx', 'a', 'README', '日本語.txt', 'x.tar.gz']) {
    assert.equal(safeDiskName(n), n)
  }
})

test('Pfadtrenner und verbotene Zeichen werden ersetzt: kein Ausbruch per ..', () => {
  const cases = ['../../evil.txt', '..\\..\\Windows\\System32\\x.dll', '/etc/passwd', 'C:\\Windows\\win.ini', 'a<b>c:d"e|f?g*h.txt', '..', '.', '...', './.', 'a/../../b']
  for (const n of cases) {
    const out = safeDiskName(n)
    assertSafe(out, n)
    assert.ok(!out.includes('/') && !out.includes('\\'), n)
    assert.notEqual(out, '..')
  }
  assert.equal(safeDiskName('..'), FALLBACK_NAME)
  assert.equal(safeDiskName(''), FALLBACK_NAME)
  assert.equal(safeDiskName('   '), FALLBACK_NAME)
})

test('Steuer- und Bidi-Zeichen fallen weg (auch die „exe-Tarnung“ mit U+202E)', () => {
  const rlo = ch(0x202e)
  const out = safeDiskName('rechnung' + rlo + 'fdp.exe')
  assert.equal(out, 'rechnungfdp.exe')
  assert.equal(isRiskyName('rechnung' + rlo + 'fdp.exe'), true)
  const nasty = 'a' + ch(0) + 'b' + ch(7, 10, 13, 27, 0x7f, 0x85, 0x9f, 0x200b, 0x200e, 0x200f, 0x2066, 0x2069, 0x2028, 0x2029, 0xfeff, 0x061c, 0x00ad) + 'c.txt'
  assert.equal(safeDiskName(nasty), 'abc.txt')
  for (let c = 0; c < 0x20; c++) assertSafe(safeDiskName('x' + ch(c) + 'y.txt'), c)
})

test('Windows-Gerätenamen bekommen einen Unterstrich, auch mit Endung und in jeder Schreibung', () => {
  for (const n of ['CON', 'con', 'Prn', 'AUX', 'NUL', 'nul.txt', 'COM1', 'com9.log', 'LPT1', 'lpt3.pdf', 'CON .txt', 'aux.tar.gz', 'NUL.', 'CONIN$', 'conout$.txt', 'COM' + ch(0xb9)]) {
    const out = safeDiskName(n)
    assertSafe(out, n)
    assert.ok(out.startsWith('_'), `${n} -> ${out}`)
  }
  // Nur der Teil vor dem ersten Punkt zählt; ähnliche Namen bleiben.
  assert.equal(safeDiskName('console.txt'), 'console.txt')
  assert.equal(safeDiskName('com10.txt'), 'com10.txt')
  assert.equal(safeDiskName('my.con'), 'my.con')
})

test('Punkte und Leerzeichen am Ende sowie führende Punkte fallen weg', () => {
  assert.equal(safeDiskName('rechnung.pdf.'), 'rechnung.pdf')
  assert.equal(safeDiskName('rechnung.pdf . . '), 'rechnung.pdf')
  assert.equal(safeDiskName('.bashrc'), 'bashrc')
  assert.equal(safeDiskName('  ..  x.txt'), 'x.txt')
  // „a.exe.“ wäre unter Windows sonst „a.exe“: Kennzeichen „Programm“ muss trotzdem greifen.
  assert.equal(isRiskyName('a.exe.'), true)
  assert.equal(isRiskyName('a.exe  '), true)
})

test('Länge: höchstens 200 Zeichen, Endung bleibt erhalten, Ersatzpaare werden nicht zerrissen', () => {
  const long = 'x'.repeat(500) + '.pdf'
  const out = safeDiskName(long)
  assert.equal(out.length, MAX_DISK_NAME)
  assert.ok(out.endsWith('.pdf'))
  const emoji = String.fromCodePoint(0x1f600)
  const out2 = safeDiskName(emoji.repeat(150) + '.txt')
  assertSafe(out2, 'emoji')
  assert.ok(out2.endsWith('.txt'))
  // Kein halbes Ersatzpaar übrig.
  assert.doesNotMatch(out2, /[\ud800-\udbff](?![\udc00-\udfff])/)
  // Kaputtes UTF-16 (einzelne Hälfte) wird ersetzt.
  assertSafe(safeDiskName('a' + ch(0xd800) + 'b.txt'), 'lone surrogate')
  assert.doesNotMatch(safeDiskName('a' + ch(0xd800) + 'b.txt'), /[\ud800-\udfff]/)
})

test('Anzeige-auswertende Typen bekommen die Zusatzendung .eingang', () => {
  assert.equal(INBOX_SUFFIX, '.eingang')
  for (const n of ['link.lnk', 'seite.URL', 'x.scf', 'bib.library-ms', 'desktop.ini', 'Desktop.INI', 'a.searchConnector-ms']) {
    const out = safeDiskName(n)
    assertSafe(out, n)
    assert.ok(out.endsWith('.eingang'), `${n} -> ${out}`)
  }
  assert.equal(safeDiskName('link.lnk'), 'link.lnk.eingang')
  // Mit Punkt/Leerzeichen am Ende getarnt.
  assert.ok(safeDiskName('link.lnk. ').endsWith('.eingang'))
  // Langer Name: die Zusatzendung bleibt trotz Kürzen erhalten.
  const out = safeDiskName('y'.repeat(400) + '.lnk')
  assert.ok(out.length <= MAX_DISK_NAME)
  assert.ok(out.endsWith('.lnk.eingang'), out.slice(-20))
  // Andere Namen nicht.
  assert.equal(safeDiskName('foto.png'), 'foto.png')
})

test('Viele feindliche Zufallsnamen: jedes Ergebnis ist sicher und stabil', () => {
  const alphabet = ['a', 'Z', '.', ' ', '/', '\\', ':', '*', '?', '"', '<', '>', '|', 'con', 'NUL', '.lnk', 'ä', ch(0), ch(0x1f), ch(0x202e), ch(0x2028), ch(0xfeff), ch(0xd83d), String.fromCodePoint(0x1f4a9), '..', 'x'.repeat(60)]
  let seed = 12345
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed
  }
  for (let i = 0; i < 2000; i++) {
    let s = ''
    const len = rnd() % 12
    for (let k = 0; k < len; k++) s += alphabet[rnd() % alphabet.length]
    assertSafe(safeDiskName(s), s)
  }
  for (const odd of [null, undefined, 42, {}, ['a', 'b']]) assertSafe(safeDiskName(odd), odd)
})

test('Programme werden erkannt (Kennzeichen „Programm“), andere nicht', () => {
  for (const n of ['setup.exe', 'A.MSI', 'x.bat', 'x.cmd', 'x.ps1', 'x.vbs', 'x.js', 'x.jar', 'x.scr', 'x.hta', 'x.reg', 'x.lnk', 'x.sh', 'x.AppImage', 'x.deb']) {
    assert.equal(isRiskyName(n), true, n)
  }
  for (const n of ['x.pdf', 'x.png', 'x.txt', 'exe', '.exe', 'x.exe.txt', 'x.docx']) {
    assert.equal(isRiskyName(n), false, n)
  }
})

test('uniqueName: nie überschreiben, „(2)“, „(3)“ vor der Endung, Groß/klein egal', () => {
  assert.equal(uniqueName([], 'a.txt'), 'a.txt')
  assert.equal(uniqueName(['a.txt'], 'a.txt'), 'a (2).txt')
  assert.equal(uniqueName(['A.TXT', 'a (2).txt'], 'a.txt'), 'a (3).txt')
  assert.equal(uniqueName(['README'], 'readme'), 'readme (2)')
  assert.equal(uniqueName(['x.lnk.eingang'], 'x.lnk.eingang'), 'x.lnk (2).eingang')
  const long = 'z'.repeat(196) + '.pdf'
  const u = uniqueName([long], long)
  assert.ok(u.length <= MAX_DISK_NAME && u.endsWith(' (2).pdf'), u)
})

test('cleanText: Steuerzeichen weg, Leerraum zusammengefasst, gekürzt, darf leer sein', () => {
  assert.equal(cleanText('  Hallo' + ch(10, 10) + 'Welt' + ch(9) + '!  ', 80), 'Hallo Welt !')
  assert.equal(cleanText('a' + ch(0x202e) + 'b', 80), 'a b')
  assert.equal(cleanText('x'.repeat(100), 80).length, 80)
  assert.equal(cleanText('', 80), '')
  assert.equal(cleanText(null, 80), '')
  assert.equal(cleanDisplayName(''), FALLBACK_NAME)
  // Anzeige ist nur Text: Gerätenamen bleiben, nichts wird angehängt.
  assert.equal(cleanDisplayName('CON'), 'CON')
  assert.equal(cleanDisplayName('a.lnk'), 'a.lnk')
})

test('inboxDirName: sicherer Ordnername mit ID-Anfang, gleiche Titel kollidieren nicht', () => {
  const a = inboxDirName('Fotos', 'Ab3dE6gH9k')
  const b = inboxDirName('Fotos', 'Zz3dE6gH9k')
  assert.notEqual(a, b)
  assert.ok(a.includes('Ab3dE6'))
  for (const t of ['..', '../../x', 'C:\\Windows', 'CON', '', '   ', 'a' + ch(0) + 'b', 'x'.repeat(300), '.versteckt']) {
    const d = inboxDirName(t, 'Ab3dE6gH9k')
    assertSafe(d, t)
    assert.ok(d.length <= 80, d)
  }
  assert.ok(inboxDirName('', 'Ab3dE6gH9k').startsWith('Briefkasten'))
})
