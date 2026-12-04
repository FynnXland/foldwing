// Durchlauf des Einwurfs in Electron ohne Tunnel (Ablauf: scripts/einwurf-durchlauf/main.ts).
// Baut zuerst den Einwurf, bündelt den Durchlauf nach .einwurf-run/ und startet Electron.
// Ergebnis und Screenshot landen im Ordner aus dem ersten Argument
// (Standard: privat/plan/p4-durchlauf).
//
// Aufruf: node scripts/einwurf-durchlauf.mjs [ausgabeordner] [thema=hell|dunkel] [breite=px]
//                                           [szenario=durchlauf|leer|dateien] [name=bilddatei]
// Ohne Optionen: voller Durchlauf mit Prüfungen. `leer` und `dateien` machen nur ein Bild
// der ganzen Seite (leer, bzw. eine fertige und eine laufende Datei).
import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = resolve(process.argv[2] ?? join(ROOT, 'privat', 'plan', 'p4-durchlauf'))
const opt = Object.fromEntries(process.argv.slice(3).map((a) => a.split('=')))
const run = join(ROOT, '.einwurf-run')

const built = spawnSync(process.execPath, [join(ROOT, 'scripts', 'build-einwurf.mjs')], { stdio: 'inherit', cwd: ROOT })
if (built.status !== 0) process.exit(built.status ?? 1)

rmSync(run, { recursive: true, force: true })
mkdirSync(run, { recursive: true })
mkdirSync(out, { recursive: true })
await build({
  entryPoints: [join(ROOT, 'scripts', 'einwurf-durchlauf', 'main.ts')],
  outfile: join(run, 'main.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  logLevel: 'warning',
  external: ['electron', 'mammoth', 'xlsx']
})

const electron = createRequire(import.meta.url)('electron')
const tmp = mkdtempSync(join(tmpdir(), 'foldwing-einwurf-run-'))
const env = {
  ...process.env,
  EINWURF_OUT: out,
  EINWURF_ROOT: ROOT,
  EINWURF_TMP: tmp,
  ...(opt.thema ? { EINWURF_THEME: opt.thema === 'hell' ? 'light' : 'dark' } : {}),
  ...(opt.breite ? { EINWURF_WIDTH: opt.breite } : {}),
  ...(opt.szenario ? { EINWURF_SZENARIO: opt.szenario } : {}),
  ...(opt.name ? { EINWURF_NAME: opt.name } : {})
}
delete env.ELECTRON_RUN_AS_NODE
const r = spawnSync(electron, [join(run, 'main.cjs')], { stdio: 'inherit', cwd: ROOT, env })
rmSync(run, { recursive: true, force: true })
rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
process.exit(r.status ?? 1)
