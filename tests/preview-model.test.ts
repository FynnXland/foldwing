import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildPreview } from '../src/main/preview'
import { CAD_LIMIT, MODEL_LIMIT } from '../src/viewer/formats'
import type { ShareMeta } from '../src/main/store'

function meta(name: string, size: number, mime = 'application/octet-stream'): ShareMeta {
  return { id: 'abc123', name, mime, size, createdAt: 0, expiresAt: null } as unknown as ShareMeta
}

test('buildPreview: 3D-Modell bekommt den Betrachter, zu große nur einen Hinweis', async () => {
  const ok = await buildPreview(meta('teil.glb', 1024), '/gibt/es/nicht', '/f/abc123')
  assert.match(ok, /<iframe class="model__frame" src="\/_\/3d\/view\.html#v=1&amp;u=%2Ff%2Fabc123&amp;x=gltf"/)
  assert.match(ok, /sandbox="allow-scripts"/)
  assert.doesNotMatch(ok, /allow-same-origin/)

  const big = await buildPreview(meta('teil.glb', MODEL_LIMIT + 1), '/gibt/es/nicht', '/f/abc123')
  assert.doesNotMatch(big, /<iframe/)
  assert.match(big, /zu groß für die Vorschau/)

  const cad = await buildPreview(meta('gehaeuse.step', CAD_LIMIT + 1), '/gibt/es/nicht', '/f/abc123')
  assert.doesNotMatch(cad, /<iframe/)
})

test('buildPreview: 3D vor Bild und Text, auch bei irreführendem MIME', async () => {
  const tds = await buildPreview(meta('haus.3ds', 10, 'image/x-3ds'), '/x', '/f/abc123')
  assert.match(tds, /model__frame/)
  const obj = await buildPreview(meta('teil.obj', 10, 'text/plain'), '/x', '/f/abc123')
  assert.match(obj, /model__frame/)
})

test('buildPreview: Dateiname mit Sonderzeichen landet escaped im title', async () => {
  const html = await buildPreview(meta('"><img src=x>.stl', 10), '/x', '/f/abc123')
  assert.doesNotMatch(html, /"><img/)
  assert.match(html, /title="3D-Ansicht von &quot;&gt;&lt;img src=x&gt;\.stl"/)
})

test('buildPreview: Begleitdateien nur für Formate, die nachladen', async () => {
  const companions = [{ name: 'a.png', url: '/f/abc123/x2' }]
  const stl = await buildPreview(meta('teil.stl', 10), '/x', '/f/abc123/x1', { companions })
  assert.doesNotMatch(stl, /a\.png/)
  const obj = await buildPreview(meta('teil.obj', 10), '/x', '/f/abc123/x1', { companions })
  assert.match(obj, /c=%2Ff%2Fabc123%2Fx2\+a\.png/)
})
