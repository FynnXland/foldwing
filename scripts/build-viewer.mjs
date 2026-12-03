// Baut den 3D-Betrachter (src/viewer) für beide Auslieferungswege:
//
//   resources/viewer/          -> App (extraResources, server.ts liefert /_/3d/… aus)
//   worker/relay/public/_/3d/  -> Relay (Workers Static Assets, Header in public/_headers)
//
// Beide Ordner sind Build-Ausgaben und werden nicht eingecheckt. Inhalt:
//   view.html, view.css, viewer.js (+ Teile je Format, per import() nachgeladen)
//   occt.html, occt-frame.js  versteckter Unter-Frame für die CAD-Umrechnung
//   draco/   Draco-Decoder (three.js, Apache-2.0)        für komprimierte glTF
//   basis/   Basis-Transcoder (three.js, Apache-2.0)     für KTX2-Texturen
//   occt/    occt-import-js (LGPL-2.1) + Lizenztexte     für STEP/IGES/BREP
//   LICENSES.txt  Lizenzen der gebündelten Bibliotheken
//
// Aufruf: node scripts/build-viewer.mjs
import { build } from 'esbuild'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'src', 'viewer')
const NM = join(ROOT, 'node_modules')
const TARGETS = [join(ROOT, 'resources', 'viewer'), join(ROOT, 'worker', 'relay', 'public', '_', '3d')]

const stage = join(ROOT, '.viewer-build')
rmSync(stage, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })

await build({
  entryPoints: { viewer: join(SRC, 'main.ts'), 'occt-frame': join(SRC, 'occt-frame.ts') },
  outdir: stage,
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022', 'chrome111', 'firefox115', 'safari16'],
  minify: true,
  legalComments: 'none',
  chunkNames: 'c-[hash]',
  logLevel: 'warning'
})

cpSync(join(SRC, 'view.html'), join(stage, 'view.html'))
cpSync(join(SRC, 'view.css'), join(stage, 'view.css'))
cpSync(join(SRC, 'occt.html'), join(stage, 'occt.html'))

const libs = join(NM, 'three', 'examples', 'jsm', 'libs')
mkdirSync(join(stage, 'draco'))
for (const f of ['draco_decoder.wasm', 'draco_wasm_wrapper.js']) cpSync(join(libs, 'draco', f), join(stage, 'draco', f))
mkdirSync(join(stage, 'basis'))
for (const f of ['basis_transcoder.js', 'basis_transcoder.wasm']) cpSync(join(libs, 'basis', f), join(stage, 'basis', f))

const occt = join(NM, 'occt-import-js', 'dist')
mkdirSync(join(stage, 'occt'))
for (const f of ['occt-import-js.js', 'occt-import-js.wasm', 'license.occt-import-js.txt', 'license.occt.txt']) {
  cpSync(join(occt, f), join(stage, 'occt', f))
}

const version = (pkg) => JSON.parse(readFileSync(join(NM, pkg, 'package.json'), 'utf8')).version
const threeLicense = readFileSync(join(NM, 'three', 'LICENSE'), 'utf8').trim()
writeFileSync(
  join(stage, 'LICENSES.txt'),
  [
    'Foldwing 3D-Betrachter – enthaltene Bibliotheken',
    '',
    `three.js ${version('three')} (viewer.js, c-*.js) – MIT – https://github.com/mrdoob/three.js`,
    threeLicense,
    '',
    'Draco-Decoder (draco/) und Basis-Universal-Transcoder (basis/), mitgeliefert mit three.js –',
    'Apache-2.0 – https://github.com/google/draco, https://github.com/BinomialLLC/basis_universal',
    '',
    `occt-import-js ${version('occt-import-js')} (occt/) – LGPL-2.1 – https://github.com/kovacsv/occt-import-js`,
    'mit Open CASCADE Technology – LGPL-2.1 mit Ausnahme – https://dev.opencascade.org',
    'Die Bibliothek liegt als eigene, austauschbare Datei vor und wird erst geladen, wenn',
    'jemand eine CAD-Datei öffnet. Lizenztexte: occt/license.occt-import-js.txt, occt/license.occt.txt.',
    ''
  ].join('\n')
)

for (const target of TARGETS) {
  rmSync(target, { recursive: true, force: true })
  mkdirSync(dirname(target), { recursive: true })
  cpSync(stage, target, { recursive: true })
}
rmSync(stage, { recursive: true, force: true })

if (!existsSync(join(TARGETS[0], 'viewer.js'))) throw new Error('viewer.js fehlt')
console.log(`3D-Betrachter gebaut: ${TARGETS.map((t) => t.slice(ROOT.length + 1)).join(', ')}`)
