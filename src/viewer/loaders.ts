/**
 * Format -> three.js-Objekt. Jeder Lader wird erst geladen, wenn jemand so eine
 * Datei öffnet (eigene Bündel-Teile, esbuild `splitting`).
 *
 * Die Modelldatei selbst holt main.ts vorher als ArrayBuffer; hier wird nur noch
 * geparst. Was ein Modell nachlädt (Texturen, .mtl, .bin), läuft über `manager`,
 * dessen URL-Umbieger nur Begleitdateien derselben Sammlung durchlässt.
 */
import {
  BufferGeometry,
  Color,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  LoadingManager,
  Mesh,
  MeshStandardMaterial,
  Points,
  PointsMaterial,
  Uint32BufferAttribute,
  type AnimationClip,
  type Object3D,
  type WebGLRenderer
} from 'three'
import type { ViewerParams } from './formats'
import { readCad } from './occt'

export interface LoadedModel {
  object: Object3D
  animations: AnimationClip[]
  /** Liegt das Modell in der Regel mit Z nach oben (3D-Druck, CAD)? */
  zUp: boolean
}

export interface LoadContext {
  params: ViewerParams
  manager: LoadingManager
  renderer: WebGLRenderer
  /** Basis-URL für relative Verweise im Modell */
  basePath: string
  /** Fortschritt einer Umrechnung (nur CAD) */
  onStage?: (text: string) => void
}

/** Ziel für alles, was ein Modell nicht nachladen darf: lädt nichts, schlägt still fehl. */
export const BLOCKED_URL = 'data:,'

/** Grau für Modelle ohne eigenes Material. */
export function defaultMaterial(vertexColors: boolean): MeshStandardMaterial {
  return new MeshStandardMaterial({
    color: vertexColors ? 0xffffff : 0x98a3b0,
    roughness: 0.6,
    metalness: 0.05,
    side: DoubleSide,
    vertexColors
  })
}

/**
 * Normalen prüfen und bei Bedarf neu berechnen. Viele STL-Exporte schreiben nur
 * Nullen hinein; ein Netz mit Null-Normalen wäre im Licht komplett schwarz.
 */
export function ensureNormals(geometry: BufferGeometry): void {
  const n = geometry.getAttribute('normal')
  if (n) {
    let ok = true
    for (let i = 0; i < n.count; i++) {
      const x = n.getX(i), y = n.getY(i), z = n.getZ(i)
      const len = x * x + y * y + z * z
      if (!(len > 1e-8)) {
        ok = false
        break
      }
    }
    if (ok) return
  }
  geometry.computeVertexNormals()
}

/** Reine Geometrie zu Netz bzw. Punktwolke machen. */
function fromGeometry(geometry: BufferGeometry, asPoints = false): Object3D {
  const hasColor = !!geometry.getAttribute('color')
  if (asPoints) {
    const m = new PointsMaterial({ size: 1, sizeAttenuation: true, vertexColors: hasColor, color: hasColor ? 0xffffff : 0x8fa2b8 })
    return new Points(geometry, m)
  }
  return new Mesh(geometry, defaultMaterial(hasColor))
}

function text(buf: ArrayBuffer): string {
  return new TextDecoder('utf-8').decode(buf)
}

function withCallbacks<T>(run: (ok: (v: T) => void, fail: (e: unknown) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    try {
      run(resolve, reject)
    } catch (e) {
      reject(e)
    }
  })
}

const plain = (object: Object3D, zUp = false): LoadedModel => ({ object, animations: [], zUp })

export async function loadModel(format: string, buf: ArrayBuffer, ctx: LoadContext): Promise<LoadedModel> {
  const { manager, basePath } = ctx
  switch (format) {
    case 'gltf': {
      const [{ GLTFLoader }, { DRACOLoader }, { KTX2Loader }, { MeshoptDecoder }] = await Promise.all([
        import('three/examples/jsm/loaders/GLTFLoader.js'),
        import('three/examples/jsm/loaders/DRACOLoader.js'),
        import('three/examples/jsm/loaders/KTX2Loader.js'),
        import('three/examples/jsm/libs/meshopt_decoder.module.js')
      ])
      // Decoder vom eigenen Server (eigener, ungefilterter Manager: das sind keine
      // Modell-Verweise, sondern feste Dateien neben dem Betrachter).
      const draco = new DRACOLoader().setDecoderPath(new URL('draco/', import.meta.url).href)
      const ktx2 = new KTX2Loader().setTranscoderPath(new URL('basis/', import.meta.url).href).detectSupport(ctx.renderer)
      const loader = new GLTFLoader(manager).setDRACOLoader(draco).setKTX2Loader(ktx2).setMeshoptDecoder(MeshoptDecoder)
      try {
        const gltf = await withCallbacks<{ scene: Group; scenes: Group[]; animations: AnimationClip[] }>((ok, fail) =>
          loader.parse(buf, basePath, ok as never, fail)
        )
        return { object: gltf.scene ?? gltf.scenes[0], animations: gltf.animations ?? [], zUp: false }
      } finally {
        draco.dispose()
        ktx2.dispose()
      }
    }
    case 'obj': {
      const { OBJLoader } = await import('three/examples/jsm/loaders/OBJLoader.js')
      const source = text(buf)
      const loader = new OBJLoader(manager)
      const mtlName = /^\s*mtllib\s+(.+?)\s*$/m.exec(source)?.[1]
      let hasMaterials = false
      if (mtlName) {
        const mtlUrl = manager.resolveURL(basePath + mtlName)
        if (mtlUrl !== BLOCKED_URL) {
          try {
            const { MTLLoader } = await import('three/examples/jsm/loaders/MTLLoader.js')
            const res = await fetch(mtlUrl, { credentials: 'omit' })
            if (res.ok) {
              const mtl = new MTLLoader(manager)
              mtl.setMaterialOptions({ side: DoubleSide })
              const materials = mtl.parse(await res.text(), basePath)
              materials.preload()
              loader.setMaterials(materials)
              hasMaterials = true
            }
          } catch {
            // Ohne Materialien weiter: lieber grau als gar nicht.
          }
        }
      }
      const object = loader.parse(source)
      if (!hasMaterials) {
        object.traverse((o) => {
          const mesh = o as Mesh
          if (mesh.isMesh) mesh.material = defaultMaterial(!!mesh.geometry.getAttribute('color'))
        })
      }
      return plain(object)
    }
    case 'stl': {
      const { STLLoader } = await import('three/examples/jsm/loaders/STLLoader.js')
      const geometry = new STLLoader().parse(buf) as BufferGeometry & { hasColors?: boolean }
      return plain(fromGeometry(geometry), true)
    }
    case 'ply': {
      const { PLYLoader } = await import('three/examples/jsm/loaders/PLYLoader.js')
      const geometry = new PLYLoader().parse(buf)
      return plain(fromGeometry(geometry, geometry.index === null))
    }
    case 'vtk': {
      const { VTKLoader } = await import('three/examples/jsm/loaders/VTKLoader.js')
      return plain(fromGeometry(new VTKLoader().parse(buf, '')))
    }
    case 'pcd': {
      const { PCDLoader } = await import('three/examples/jsm/loaders/PCDLoader.js')
      return plain(new PCDLoader().parse(buf))
    }
    case 'fbx': {
      const { FBXLoader } = await import('three/examples/jsm/loaders/FBXLoader.js')
      const object = new FBXLoader(manager).parse(buf, basePath)
      return { object, animations: object.animations ?? [], zUp: false }
    }
    case '3mf': {
      const { ThreeMFLoader } = await import('three/examples/jsm/loaders/3MFLoader.js')
      return plain(new ThreeMFLoader(manager).parse(buf), true)
    }
    case 'dae': {
      const { ColladaLoader } = await import('three/examples/jsm/loaders/ColladaLoader.js')
      const res = new ColladaLoader(manager).parse(text(buf), basePath) as unknown as {
        scene: Group
        animations?: AnimationClip[]
      } | null
      if (!res) throw new Error('collada')
      return { object: res.scene, animations: res.animations ?? res.scene.animations ?? [], zUp: false }
    }
    case 'kmz': {
      const { KMZLoader } = await import('three/examples/jsm/loaders/KMZLoader.js')
      const res = new KMZLoader().parse(buf)
      return { object: res.scene, animations: [], zUp: false }
    }
    case '3ds': {
      const { TDSLoader } = await import('three/examples/jsm/loaders/TDSLoader.js')
      return plain(new TDSLoader(manager).parse(buf, basePath), true)
    }
    case 'amf': {
      const { AMFLoader } = await import('three/examples/jsm/loaders/AMFLoader.js')
      return plain(new AMFLoader().parse(buf), true)
    }
    case 'vrml': {
      const { VRMLLoader } = await import('three/examples/jsm/loaders/VRMLLoader.js')
      return plain(new VRMLLoader(manager).parse(text(buf), basePath))
    }
    case 'usd': {
      const { USDLoader } = await import('three/examples/jsm/loaders/USDLoader.js')
      const loader = new USDLoader(manager)
      const group = await withCallbacks<Group>((ok, fail) => loader.parse(buf, basePath, ok, fail))
      return { object: group, animations: group.animations ?? [], zUp: false }
    }
    case 'gcode': {
      const { GCodeLoader } = await import('three/examples/jsm/loaders/GCodeLoader.js')
      return plain(new GCodeLoader().parse(text(buf)))
    }
    case 'lwo': {
      const { LWOLoader } = await import('three/examples/jsm/loaders/LWOLoader.js')
      const res = new LWOLoader(manager).parse(buf, basePath, 'model') as { meshes: Object3D[] }
      const group = new Group()
      for (const m of res.meshes) group.add(m)
      return plain(group)
    }
    case 'vox': {
      const { VOXLoader } = await import('three/examples/jsm/loaders/VOXLoader.js')
      const res = new VOXLoader().parse(buf) as unknown as { scene?: Object3D }
      if (!res.scene) throw new Error('vox')
      return plain(res.scene, true)
    }
    case 'step':
    case 'iges':
    case 'brep':
      return plain(await cadModel(format, buf, ctx), true)
    default:
      throw new Error('unsupported')
  }
}

/** CAD über OpenCascade: Flächen werden im Worker trianguliert. */
async function cadModel(format: 'step' | 'iges' | 'brep', buf: ArrayBuffer, ctx: LoadContext): Promise<Object3D> {
  const meshes = await readCad(format, buf, ctx.onStage)
  const group = new Group()
  for (const m of meshes) {
    const g = new BufferGeometry()
    g.setAttribute('position', new Float32BufferAttribute(m.position, 3))
    if (m.normal && m.normal.length === m.position.length) g.setAttribute('normal', new Float32BufferAttribute(m.normal, 3))
    if (m.index) g.setIndex(new Uint32BufferAttribute(m.index, 1))
    const mat = defaultMaterial(false)
    if (m.color) mat.color = new Color(m.color[0], m.color[1], m.color[2])
    const mesh = new Mesh(g, mat)
    mesh.name = m.name
    group.add(mesh)
  }
  if (group.children.length === 0) throw new Error('empty')
  return group
}
