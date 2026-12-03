// Baut den Einwurf (src/einwurf), das Skript im Sandbox-iframe des Briefkastens, für beide
// Auslieferungswege:
//
//   resources/einwurf/            -> App (extraResources, server.ts liefert /_/einwurf/… aus)
//   worker/relay/public/_/einwurf/ -> Relay (Workers Static Assets, Header in public/_headers)
//
// Beide Ordner sind Build-Ausgaben und werden nicht eingecheckt. Inhalt: einwurf.html,
// einwurf.css, einwurf.js (ein Bündel ohne Abhängigkeiten, ohne WebAssembly und Worker).
//
// Aufruf: node scripts/build-einwurf.mjs
import { build } from 'esbuild'
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'src', 'einwurf')
const TARGETS = [join(ROOT, 'resources', 'einwurf'), join(ROOT, 'worker', 'relay', 'public', '_', 'einwurf')]

const stage = join(ROOT, '.einwurf-build')
rmSync(stage, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })

// IIFE statt Modul: ein klassisches Skript aus derselben Adresse braucht in der Sandbox
// (leere Herkunft) kein CORS.
await build({
  entryPoints: { einwurf: join(SRC, 'main.ts') },
  outdir: stage,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022', 'chrome111', 'firefox115', 'safari16'],
  minify: true,
  legalComments: 'none',
  logLevel: 'warning'
})

cpSync(join(SRC, 'einwurf.html'), join(stage, 'einwurf.html'))
cpSync(join(SRC, 'einwurf.css'), join(stage, 'einwurf.css'))

for (const target of TARGETS) {
  rmSync(target, { recursive: true, force: true })
  mkdirSync(dirname(target), { recursive: true })
  cpSync(stage, target, { recursive: true })
}
rmSync(stage, { recursive: true, force: true })

if (!existsSync(join(TARGETS[0], 'einwurf.js'))) throw new Error('einwurf.js fehlt')
console.log(`Einwurf gebaut: ${TARGETS.map((t) => t.slice(ROOT.length + 1)).join(', ')}`)
