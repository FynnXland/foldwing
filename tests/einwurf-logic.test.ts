import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EINWURF_CSP, einwurfCsp } from '../src/einwurf/protocol'
import { RELAY_PAGE_ORIGINS } from '../src/viewer/formats'
import {
  closedText,
  einwurfPaths,
  formatBytes,
  itemView,
  leftText,
  precheckCode,
  usagePercent,
  usageText,
  parseEinwurfHash,
  progressPercent,
  rejectText,
  summaryText,
  waitText,
  type ItemState
} from '../src/einwurf/logic'
import { formatBytes as appFormatBytes } from '../src/renderer/src/lib/format'
import { directInboxLinks, relayInboxLinks } from '../src/main/links'

const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
const B = 'AbCdEfGh12'
const D = 'Dev12345'

test('Hash: Relay-Familie (T = 18 Zeichen) und direkte Familie (&f=b, 10 Zeichen)', () => {
  assert.deepEqual(parseEinwurfHash(`#v=1&t=${D}${B}`), { family: 'relay', token: D + B })
  assert.deepEqual(parseEinwurfHash(`v=1&t=${B}&f=b`), { family: 'direct', token: B })
})

test('Hash: falsche Version, Länge, Zeichen oder Zusatz -> null', () => {
  for (const h of [
    '',
    '#',
    '#v=2&t=' + D + B,
    '#t=' + D + B,
    '#v=1&t=' + B, // zehn Zeichen ohne f=b
    '#v=1&t=' + D + B + '&f=b', // achtzehn mit f=b
    '#v=1&t=' + D + B.slice(1),
    '#v=1&t=../../x12345678901',
    '#v=1&t=' + D + 'AbCdEfG/12',
    '#v=1&t=' + B + '&f=x',
    '#v=1&t=' + 'A'.repeat(300)
  ]) {
    assert.equal(parseEinwurfHash(h), null, h)
  }
})

test('Pfade stimmen mit links.ts überein (beide Familien)', () => {
  const rel = einwurfPaths({ family: 'relay', token: D + B })
  const rl = relayInboxLinks(D, B)
  assert.equal(rel.info, rl.info())
  assert.equal(rel.up, rl.up())
  const dir = einwurfPaths({ family: 'direct', token: B })
  const dl = directInboxLinks(B)
  assert.equal(dir.info, dl.info())
  assert.equal(dir.up, dl.up())
  assert.equal(dir.chunk('U'.repeat(22), 1048576, 'h'), `/b/${B}/up/${'U'.repeat(22)}/1048576/h`)
  assert.equal(rel.state('K'), `/${D}${B}/up/K`)
  assert.equal(rel.done('K'), `/${D}${B}/up/K/done`)
  assert.equal(rel.cancel('K'), `/${D}${B}/up/K/cancel`)
  // Das iframe-Ziel aus links.ts wird von parseEinwurfHash gelesen.
  assert.deepEqual(parseEinwurfHash(rl.frameSrc().slice(rl.frameSrc().indexOf('#'))), { family: 'relay', token: D + B })
  assert.deepEqual(parseEinwurfHash(dl.frameSrc().slice(dl.frameSrc().indexOf('#'))), { family: 'direct', token: B })
})

test('Größen und Wartezeit lesbar', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1536), '1,50 KB')
  assert.equal(formatBytes(12.4 * 1024 * 1024), '12,4 MB')
  assert.equal(formatBytes(250 * 1024 * 1024), '250 MB')
  assert.equal(formatBytes(-1), '–')
  assert.equal(waitText(1000), '1 Sekunde')
  assert.equal(waitText(12_000), '12 Sekunden')
  assert.equal(waitText(300_000), '5 Minuten')
  assert.equal(progressPercent(50, 200), 25)
  assert.equal(progressPercent(5, 0), 100)
  assert.equal(progressPercent(300, 200), 100)
})

test('Texte: kein Scan-Ergebnis, keine Codes, keine Absender-Hinweise auf Schadsoftware', () => {
  const codes = ['too_large', 'too_many_files', 'no_space', 'closed', 'expired', 'blocked', 'empty', 'unreadable', 'final', 'hash', 'zzz']
  for (const c of codes) {
    const t = rejectText(c, { maxFileBytes: 5 * 1024 * 1024 })
    assert.ok(t.length > 5 && !/virus|schadsoftware|infiz|scan/i.test(t), t)
  }
  assert.match(rejectText('too_large', { maxFileBytes: 5 * 1024 * 1024 }), /5,00 MB/)
  assert.match(closedText('expired'), /abgelaufen/)
  assert.match(closedText('blocked'), /gesperrt/)
  assert.match(closedText(undefined), /nimmt gerade nichts an/)
})

test('Zustände: Texte, Balken und Knöpfe', () => {
  assert.deepEqual(itemView({ kind: 'done' }), { text: 'Angekommen', percent: null, action: null })
  assert.equal(itemView({ kind: 'sending', sent: 50, size: 100 }).percent, 50)
  assert.equal(itemView({ kind: 'sending', sent: 50, size: 100 }).action, 'cancel')
  assert.equal(itemView({ kind: 'lost', delayMs: 4000 }).text, 'Die Verbindung ist weg. Neuer Versuch in 4 Sekunden.')
  assert.equal(itemView({ kind: 'stopped' }).action, 'resume')
  assert.equal(itemView({ kind: 'rejected', code: 'final' }).action, 'retry')
  assert.equal(itemView({ kind: 'rejected', code: 'too_large' }).action, null)
  assert.equal(itemView({ kind: 'cancelled' }).action, null)
})

test('Zusammenfassung', () => {
  const s = (...k: ItemState['kind'][]): ItemState[] =>
    k.map((kind) => (kind === 'rejected' ? { kind, code: 'x' } : kind === 'sending' ? { kind, sent: 1, size: 2 } : kind === 'lost' ? { kind, delayMs: 1 } : ({ kind } as ItemState)))
  assert.equal(summaryText([]), '')
  assert.equal(summaryText(s('done')), 'Angekommen. Danke dir!')
  assert.equal(summaryText(s('done', 'done')), 'Alles angekommen. Danke dir!')
  assert.match(summaryText(s('done', 'sending', 'waiting')), /^1 von 3 angekommen\. Lass die Seite offen/)
  assert.match(summaryText(s('done', 'stopped')), /angehalten/)
  assert.equal(summaryText(s('done', 'rejected')), '1 von 2 angekommen.')
})

test('einwurf.html: ein Skript und ein Stil aus derselben Adresse, nichts Eingebettetes', () => {
  const html = readFileSync(join(ROOT, 'src', 'einwurf', 'einwurf.html'), 'utf8')
  assert.equal((html.match(/<script\b/g) ?? []).length, 1)
  assert.match(html, /<script src="einwurf\.js"><\/script>/)
  assert.match(html, /<link rel="stylesheet" href="einwurf\.css">/)
  assert.doesNotMatch(html, /<script[^>]*>[^<]+<\/script>|\son[a-z]+=|\sstyle=|<style/i)
})

test('Quelltext des Einwurfs: kein innerHTML, kein eval, kein Worker, kein blob:, keine Abhängigkeit', () => {
  for (const f of ['main.ts', 'upload.ts', 'logic.ts']) {
    const src = readFileSync(join(ROOT, 'src', 'einwurf', f), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|new Worker|SharedWorker|WebAssembly|blob:|createObjectURL|localStorage|document\.cookie/, f)
    const imports = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1])
    for (const i of imports) assert.match(i, /^\.\//, `${f}: fremder Import ${i}`)
  }
})

test('_headers: einwurf.html trägt EINWURF_CSP, /_/einwurf/* hat CORS und nosniff', () => {
  const headers = readFileSync(join(ROOT, 'worker', 'relay', 'public', '_headers'), 'utf8').replace(/\r\n/g, '\n')
  const block = /^\/_\/einwurf\/einwurf\.html\n((?: {2}.+\n?)+)/m.exec(headers)
  assert.ok(block, '_headers: Block für /_/einwurf/einwurf.html fehlt')
  const csp = /^ {2}Content-Security-Policy: (.+)$/m.exec(block[1])
  // Der Relay nennt seine Adressen zusätzlich zu 'self': WebKit lässt 'self' in der
  // Sandbox auf nichts passen, sonst scheitert die Auskunft /<T>/e auf dem iPhone.
  assert.equal(csp?.[1], einwurfCsp(RELAY_PAGE_ORIGINS))
  assert.match(csp?.[1] ?? '', /connect-src 'self' https:\/\/foldwing\.online https:\/\/share\.fynn\.land https:\/\/\*\.trycloudflare\.com;/)
  const all =/^\/_\/einwurf\/\*\n((?: {2}.+\n)+)/m.exec(headers)
  assert.ok(all, '_headers: Block für /_/einwurf/* fehlt')
  assert.match(all[1], /Access-Control-Allow-Origin: \*/)
  assert.match(all[1], /Cross-Origin-Resource-Policy: cross-origin/)
  assert.match(all[1], /X-Content-Type-Options: nosniff/)
  assert.match(all[1], /Referrer-Policy: no-referrer/)
})

test('EINWURF_CSP: Sandbox ohne Herkunft, kein unsafe, kein Worker, kein blob:', () => {
  assert.match(EINWURF_CSP, /^sandbox allow-scripts;/)
  assert.doesNotMatch(EINWURF_CSP, /allow-same-origin|allow-top-navigation|allow-popups|allow-forms|allow-modals/)
  assert.doesNotMatch(EINWURF_CSP, /unsafe-|wasm|worker-src|blob:/)
  assert.match(EINWURF_CSP, /connect-src 'self' https:\/\/\*\.trycloudflare\.com;/)
})

const GiB = 1024 ** 3
const MiB = 1024 ** 2

test('Füllstandszeile: gleiche Zeichen wie der Balken der App-Karte', () => {
  assert.equal(usageText(4.5 * MiB, 100 * GiB, 3), '4,5 MB von 100,0 GB belegt · 3 Dateien')
  assert.equal(usageText(0, 100 * GiB, 0), '0 B von 100,0 GB belegt · 0 Dateien')
  assert.equal(usageText(1, 1024, 1), '1 B von 1,0 KB belegt · 1 Datei')
  // Die App zeigt `formatBytes(used) von formatBytes(max) belegt · n Dateien` (InboxCard.tsx).
  for (const [used, max] of [[0, GiB], [12_345, GiB], [3 * MiB + 17, 100 * GiB], [999, 1024 ** 4]]) {
    assert.equal(usageText(used, max, 2), `${appFormatBytes(used)} von ${appFormatBytes(max)} belegt · 2 Dateien`)
  }
  assert.equal(usagePercent(25, 100), 25)
  assert.equal(usagePercent(5, 0), 0)
  assert.equal(usagePercent(500, 100), 100)
})

test('Vorab-Prüfung: gegen den Platz für alle Dateien zusammen, nicht nur je Datei', () => {
  const room = { maxFileBytes: 100 * GiB, freeBytes: 2 * GiB, filesLeft: 5 }
  assert.equal(precheckCode(0, room), 'empty')
  assert.equal(precheckCode(1 * GiB, room), null)
  assert.equal(precheckCode(3 * GiB, room), 'no_space')
  assert.equal(precheckCode(3 * GiB, null), null, 'ohne Auskunft entscheidet der Server')
  assert.equal(precheckCode(10, { ...room, filesLeft: 0 }), 'too_many_files')
  assert.equal(precheckCode(10, { ...room, freeBytes: 0 }), 'no_space')
  // Ein engeres Limit je Datei greift nur, wenn es unter dem freien Platz liegt.
  assert.equal(precheckCode(GiB, { maxFileBytes: GiB / 2, freeBytes: 2 * GiB, filesLeft: 5 }), 'too_large')
  assert.equal(precheckCode(3 * GiB, { maxFileBytes: GiB / 2, freeBytes: 2 * GiB, filesLeft: 5 }), 'too_large')
})

test('Ablehnungstexte: voll, passt nicht mehr rein, kein „Pro Datei“ als Vorab-Hinweis', () => {
  assert.equal(rejectText('no_space', { freeBytes: 1.5 * GiB }), 'Passt nicht mehr rein. Im Briefkasten ist noch 1,5 GB frei.')
  assert.equal(rejectText('no_space', { freeBytes: 0 }), 'Der Briefkasten ist voll.')
  assert.equal(rejectText('no_space'), 'Der Briefkasten ist voll.')
  assert.equal(rejectText('too_many_files'), 'Der Briefkasten ist voll.')
  assert.equal(itemView({ kind: 'rejected', code: 'no_space', ctx: { freeBytes: MiB } }).text, 'Passt nicht mehr rein. Im Briefkasten ist noch 1,0 MB frei.')
  assert.equal(leftText(2 * GiB, 4), 'Du kannst mehrere auf einmal schicken. Noch 2,0 GB frei.')
  assert.equal(leftText(0, 4), 'Der Briefkasten ist voll.')
  assert.equal(leftText(GiB, 0), 'Der Briefkasten ist voll.')
})

test('Einwurf-Seite: keine eigene Überschrift, kein „Pro Datei“, Füllstand und Liste vorhanden', () => {
  const html = readFileSync(join(ROOT, 'src', 'einwurf', 'einwurf.html'), 'utf8')
  assert.doesNotMatch(html, /<h1|id="title"|id="limits"/)
  assert.doesNotMatch(readFileSync(join(ROOT, 'src', 'einwurf', 'main.ts'), 'utf8'), /Pro Datei/)
  assert.match(html, /<progress[^>]*id="fillbar"/)
  assert.doesNotMatch(html, /style=/)
  assert.match(html, /Von dir geschickt/)
})
