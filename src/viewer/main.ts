/**
 * 3D-Betrachter der Freigabe-Seiten. Läuft in einem iframe mit
 * `sandbox allow-scripts` (leere, eigene Herkunft) unter `/_/3d/view.html`.
 * Was er zeigen soll, steht im Hash (formats.ts); er lädt nur die Modelldatei
 * und deren Begleitdateien derselben Freigabe. Die Datei wird nur gelesen,
 * nie verändert – der Download auf der Seite bleibt das Original.
 */
import {
  AnimationMixer,
  Box3,
  Color,
  DirectionalLight,
  Group,
  HemisphereLight,
  LoadingManager,
  Mesh,
  NeutralToneMapping,
  PerspectiveCamera,
  PMREMGenerator,
  Points,
  PointsMaterial,
  Scene,
  SRGBColorSpace,
  Timer,
  Vector3,
  WebGLRenderer,
  type Material,
  type Object3D
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { isCadFormat, modelLimit, parseViewerHash, resolveModelUrl, type ViewerParams } from './formats'
import { BLOCKED_URL, ensureNormals, loadModel } from './loaders'

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

const statusBox = $('status')
const statusText = $('status-text')
const statusBar = $('status-bar')
const statusFill = $('status-fill')

function showStatus(text: string, progress?: number | null): void {
  statusBox.hidden = false
  statusBox.classList.remove('status--error')
  statusText.textContent = text
  statusBar.hidden = progress === undefined
  statusFill.style.width = progress == null ? '0' : `${Math.round(progress * 100)}%`
}

function showError(text: string): void {
  statusBox.hidden = false
  statusBox.classList.add('status--error')
  statusText.textContent = text
  statusBar.hidden = true
}

const MSG = {
  badLink: 'Dieser Link zur 3D-Ansicht ist unvollständig. Lad die Datei über die Seite herunter.',
  noWebGL:
    'Dein Browser kann hier keine 3D-Grafik zeigen. Lad die Datei herunter und öffne sie in einem 3D-Programm.',
  offline: 'Die Datei ist gerade nicht erreichbar. Vielleicht ist der Rechner aus, der sie teilt.',
  tooBig: 'Das Modell ist zu groß für die Vorschau im Browser. Lad es herunter, um es anzusehen.',
  broken: 'Dieses Modell lässt sich hier nicht anzeigen. Lad es herunter und öffne es in deinem 3D-Programm.',
  empty: 'In dieser Datei ist nichts, was sich zeigen ließe.'
}

class ViewerError extends Error {}

const nf = new Intl.NumberFormat('de-DE')

function mb(bytes: number): string {
  return `${new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 }).format(bytes / 1024 / 1024)} MB`
}

/** Modelldatei holen, mit Fortschritt und Größengrenze. */
async function fetchModel(params: ViewerParams): Promise<ArrayBuffer> {
  const limit = modelLimit(params.format)
  let res: Response
  try {
    res = await fetch(params.url, { credentials: 'omit', redirect: 'follow' })
  } catch {
    throw new ViewerError(MSG.offline)
  }
  if (!res.ok || !res.body) throw new ViewerError(MSG.offline)
  const total = Number(res.headers.get('Content-Length')) || 0
  if (total > limit) {
    await res.body.cancel().catch(() => undefined)
    throw new ViewerError(MSG.tooBig)
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let got = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    got += value.byteLength
    if (got > limit) {
      await reader.cancel().catch(() => undefined)
      throw new ViewerError(MSG.tooBig)
    }
    chunks.push(value)
    if (total) showStatus('Modell wird geladen …', got / total)
    else showStatus(`Modell wird geladen … ${mb(got)}`, null)
  }
  const all = new Uint8Array(got)
  let off = 0
  for (const c of chunks) {
    all.set(c, off)
    off += c.byteLength
  }
  return all.buffer
}

function createRenderer(): WebGLRenderer {
  try {
    const r = new WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' })
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    r.outputColorSpace = SRGBColorSpace
    r.toneMapping = NeutralToneMapping
    return r
  } catch {
    throw new ViewerError(MSG.noWebGL)
  }
}

function stageColor(): Color {
  const css = getComputedStyle(document.documentElement).getPropertyValue('--stage').trim()
  return new Color(css || '#f6f8fa')
}

function countTriangles(root: Object3D): { tris: number; points: number; lines: boolean } {
  let tris = 0
  let points = 0
  let lines = false
  root.traverse((o) => {
    const m = o as Mesh
    if ((o as Points).isPoints) {
      points += (o as Points).geometry.getAttribute('position')?.count ?? 0
    } else if (m.isMesh && m.geometry) {
      const g = m.geometry
      tris += Math.floor((g.index ? g.index.count : (g.getAttribute('position')?.count ?? 0)) / 3)
    } else if ((o as { isLine?: boolean }).isLine) {
      lines = true
    }
  })
  return { tris, points, lines }
}

const MAP_SLOTS = [
  'map', 'normalMap', 'bumpMap', 'roughnessMap', 'metalnessMap', 'aoMap',
  'emissiveMap', 'alphaMap', 'specularMap', 'lightMap', 'displacementMap'
] as const

/** Hat die Textur ein brauchbares Bild? (Fehlgeschlagene Bilder haben Breite 0.) */
function hasImage(tex: { image?: unknown }): boolean {
  const img = tex.image as { width?: number; naturalWidth?: number } | undefined | null
  if (!img) return false
  const w = img.naturalWidth ?? img.width
  return typeof w !== 'number' || w > 0
}

/** Texturen ohne Bild aus den Materialien nehmen, damit nichts schwarz bleibt. */
function dropBrokenMaps(root: Object3D): void {
  root.traverse((o) => {
    for (const m of materialsOf(o)) {
      const slots = m as unknown as Record<string, { image?: unknown } | null | undefined>
      let changed = false
      for (const slot of MAP_SLOTS) {
        const tex = slots[slot]
        if (tex && !hasImage(tex)) {
          slots[slot] = null
          changed = true
          // Die Farbe kam aus der Textur; Weiß als Grundfarbe verschwände im hellen Hintergrund.
          const color = (m as Material & { color?: Color }).color
          if (slot === 'map' && color && color.r > 0.9 && color.g > 0.9 && color.b > 0.9) color.set(0x98a3b0)
        }
      }
      if (changed) m.needsUpdate = true
    }
  })
}

function materialsOf(o: Object3D): Material[] {
  const m = (o as Mesh).material
  if (!m) return []
  return Array.isArray(m) ? m : [m]
}

async function main(): Promise<void> {
  const params = parseViewerHash(location.hash)
  if (!params) throw new ViewerError(MSG.badLink)

  const stage = $('stage')
  const renderer = createRenderer()
  stage.appendChild(renderer.domElement)
  renderer.domElement.setAttribute('aria-label', '3D-Ansicht des Modells')
  renderer.domElement.tabIndex = 0

  const scene = new Scene()
  scene.background = stageColor()
  const pmrem = new PMREMGenerator(renderer)
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
  scene.environmentIntensity = 0.75
  scene.add(new HemisphereLight(0xffffff, 0x6b7280, 0.7))

  const camera = new PerspectiveCamera(40, 1, 0.01, 1000)
  // Licht, das mit der Kamera mitgeht: Die sichtbare Seite ist immer beleuchtet.
  const headlight = new DirectionalLight(0xffffff, 1.4)
  headlight.position.set(0.5, 1, 0.8)
  camera.add(headlight)
  scene.add(camera)

  // Neu zeichnen nur bei Bedarf (Akku). Texturen kommen oft erst nach dem ersten Bild an
  // (über den Tunnel erst recht), deshalb setzt auch der Lade-Manager das Flag.
  let dirty = true
  let loadedRoot: Object3D | null = null
  let loadsDone = true

  // Alle Verweise des Modells laufen hier durch: nur Begleitdateien derselben Freigabe.
  const manager = new LoadingManager()
  manager.setURLModifier((url) => resolveModelUrl(url, params) ?? BLOCKED_URL)
  manager.onStart = () => {
    loadsDone = false
  }
  manager.onProgress = () => {
    dirty = true
  }
  manager.onLoad = () => {
    // Fehlt eine Textur (nicht in der Sammlung, kaputt), bliebe das Material schwarz.
    // Dann lieber ohne diese Textur zeigen.
    loadsDone = true
    if (loadedRoot) dropBrokenMaps(loadedRoot)
    dirty = true
  }

  const buffer = await fetchModel(params)
  showStatus(isCadFormat(params.format) ? 'CAD-Datei wird umgerechnet …' : 'Modell wird aufbereitet …')
  // Einen Frame Luft lassen, damit die Meldung sichtbar ist, bevor das Parsen blockiert.
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))

  const basePath = params.url.slice(0, params.url.lastIndexOf('/') + 1)
  let loaded
  try {
    loaded = await loadModel(params.format, buffer, {
      params,
      manager,
      renderer,
      basePath,
      onStage: (t) => showStatus(t)
    })
  } catch (e) {
    if (e instanceof ViewerError) throw e
    console.warn('3D-Betrachter:', e)
    throw new ViewerError(MSG.broken)
  }

  const model = loaded.object
  loadedRoot = model
  if (loadsDone) dropBrokenMaps(model)
  model.traverse((o) => {
    const mesh = o as Mesh
    if (mesh.isMesh && mesh.geometry?.getAttribute('position')) ensureNormals(mesh.geometry)
  })
  const pivot = new Group()
  const turn = new Group()
  turn.add(model)
  pivot.add(turn)
  scene.add(pivot)
  if (loaded.zUp) turn.rotation.x = -Math.PI / 2

  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.1
  controls.screenSpacePanning = true
  controls.listenToKeyEvents(renderer.domElement)

  let home = { pos: new Vector3(), target: new Vector3() }
  controls.addEventListener('change', () => {
    dirty = true
  })

  /** Modell in die Mitte, Kamera so weit weg, dass alles drauf ist. */
  function fit(): void {
    pivot.position.set(0, 0, 0)
    pivot.updateMatrixWorld(true)
    const box = new Box3().setFromObject(pivot, true)
    const size = box.getSize(new Vector3())
    const radius = size.length() / 2
    if (box.isEmpty() || !Number.isFinite(radius) || radius <= 0) throw new ViewerError(MSG.empty)
    pivot.position.copy(box.getCenter(new Vector3())).multiplyScalar(-1)

    const fov = (camera.fov * Math.PI) / 180
    const dist = (radius / Math.sin(fov / 2)) * 1.15
    camera.near = Math.max(radius / 1000, dist / 10000)
    camera.far = dist + radius * 20
    camera.position.copy(new Vector3(1, 0.75, 1.1).normalize().multiplyScalar(dist))
    camera.updateProjectionMatrix()
    controls.target.set(0, 0, 0)
    controls.minDistance = radius * 0.02
    controls.maxDistance = dist * 20
    controls.update()
    home = { pos: camera.position.clone(), target: controls.target.clone() }

    // Punktwolken: Punktgröße passend zur Modellgröße.
    model.traverse((o) => {
      if ((o as Points).isPoints) {
        const pm = (o as Points).material as PointsMaterial
        if (pm.isPointsMaterial) pm.size = radius / 300
      }
    })
    dirty = true
  }
  fit()

  // Animationen (glTF, FBX, Collada): die erste Spur in Schleife.
  const mixer = loaded.animations.length ? new AnimationMixer(model) : null
  if (mixer) mixer.clipAction(loaded.animations[0]).play()

  function resize(): void {
    const w = stage.clientWidth || 1
    const h = stage.clientHeight || 1
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    dirty = true
  }
  new ResizeObserver(resize).observe(stage)
  resize()

  const timer = new Timer()
  renderer.setAnimationLoop((time) => {
    timer.update(time)
    const dt = timer.getDelta()
    controls.update()
    if (mixer) {
      mixer.update(dt)
      dirty = true
    }
    if (dirty) {
      renderer.render(scene, camera)
      dirty = false
    }
  })

  // ---- Bedienleiste -------------------------------------------------------
  statusBox.hidden = true
  $('bar').hidden = false

  $('btn-reset').addEventListener('click', () => {
    camera.position.copy(home.pos)
    controls.target.copy(home.target)
    controls.update()
  })

  const wire = $('btn-wire')
  const stats = countTriangles(model)
  if (stats.tris === 0) wire.hidden = true
  wire.addEventListener('click', () => {
    const on = wire.getAttribute('aria-pressed') !== 'true'
    wire.setAttribute('aria-pressed', String(on))
    model.traverse((o) => {
      if ((o as Mesh).isMesh) for (const m of materialsOf(o)) (m as Material & { wireframe?: boolean }).wireframe = on
    })
    dirty = true
  })

  $('btn-up').addEventListener('click', () => {
    turn.rotation.x = turn.rotation.x === 0 ? -Math.PI / 2 : 0
    fit()
  })

  const full = $('btn-full')
  if (!document.fullscreenEnabled) full.hidden = true
  full.addEventListener('click', () => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void document.documentElement.requestFullscreen().catch(() => undefined)
  })

  const statsBox = $('stats')
  if (stats.tris > 0) statsBox.textContent = `${nf.format(stats.tris)} Dreiecke`
  else if (stats.points > 0) statsBox.textContent = `${nf.format(stats.points)} Punkte`
  statsBox.hidden = !statsBox.textContent

  // Kurzer Hinweis zur Bedienung, verschwindet bei der ersten Bewegung.
  const hint = $('hint')
  const touch = window.matchMedia('(pointer: coarse)').matches
  hint.textContent = touch
    ? 'Ein Finger dreht, zwei Finger zoomen und verschieben'
    : 'Ziehen dreht · Mausrad zoomt · rechte Maustaste verschiebt'
  hint.hidden = false
  const hideHint = (): void => hint.classList.add('hint--gone')
  controls.addEventListener('start', hideHint)
  setTimeout(hideHint, 7000)

  // Hell/Dunkel wechselt mit dem System.
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    scene.background = stageColor()
    dirty = true
  })
}

main().catch((e) => {
  showError(e instanceof ViewerError ? e.message : MSG.broken)
})
