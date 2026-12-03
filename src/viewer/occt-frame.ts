/**
 * Läuft in `/_/3d/occt.html`, einem versteckten iframe im Betrachter.
 *
 * OpenCascade (occt-import-js) ist mit Emscripten/embind gebaut und erzeugt beim
 * Start Funktionen per `new Function` – das braucht `'unsafe-eval'`. Damit die
 * Betrachter-Seite das nicht erlauben muss, läuft die Umrechnung hier, in einem
 * eigenen Dokument mit eigener CSP (OCCT_FRAME_CSP in formats.ts). In diesem
 * Dokument gibt es nichts außer dieser Datei und OpenCascade; es nimmt nur
 * Nachrichten vom Betrachter (parent) an und antwortet nur dorthin.
 *
 * Die eigentliche Arbeit macht ein Worker (aus einem Blob, weil ein Dokument mit
 * leerer Herkunft keinen Worker von einer URL starten darf).
 */

/** Läuft im Worker, hinter dem Text von occt-import-js.js. */
const WORKER_MAIN = `
self.onmessage = async function (ev) {
  try {
    var occt = await occtimportjs({ wasmBinary: ev.data.wasm });
    var bytes = new Uint8Array(ev.data.buffer);
    var params = { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.001, angularDeflection: 0.5 };
    var fn = ev.data.format === 'step' ? 'ReadStepFile' : ev.data.format === 'iges' ? 'ReadIgesFile' : 'ReadBrepFile';
    var res = occt[fn](bytes, params);
    if (!res || !res.success) { self.postMessage({ ok: false, error: 'read failed' }); return; }
    var out = [], transfer = [];
    for (var i = 0; i < res.meshes.length; i++) {
      var m = res.meshes[i];
      var pos = new Float32Array(m.attributes.position.array);
      var nor = m.attributes.normal ? new Float32Array(m.attributes.normal.array) : null;
      var idx = m.index ? new Uint32Array(m.index.array) : null;
      transfer.push(pos.buffer); if (nor) transfer.push(nor.buffer); if (idx) transfer.push(idx.buffer);
      out.push({ name: String(m.name || ''), position: pos, normal: nor, index: idx, color: m.color || null });
    }
    self.postMessage({ ok: true, meshes: out }, transfer);
  } catch (e) {
    self.postMessage({ ok: false, error: String((e && e.message) || e) });
  }
};
`

const FORMATS = new Set(['step', 'iges', 'brep'])

async function fetchOk(url: string): Promise<Response> {
  const res = await fetch(url, { credentials: 'omit' })
  if (!res.ok) throw new Error(`occt ${res.status}`)
  return res
}

function reply(msg: unknown, transfer: Transferable[] = []): void {
  // Leere Herkunft auf beiden Seiten: Ein Ziel-Origin lässt sich nicht angeben.
  // Empfänger ist immer genau window.parent; die Gegenseite prüft ev.source.
  window.parent.postMessage(msg, '*', transfer)
}

let busy = false

window.addEventListener('message', async (ev: MessageEvent) => {
  if (ev.source !== window.parent || busy) return
  const data = ev.data as { type?: string; format?: string; buffer?: ArrayBuffer }
  if (data?.type !== 'read' || !FORMATS.has(String(data.format)) || !(data.buffer instanceof ArrayBuffer)) return
  busy = true
  try {
    const [lib, wasm] = await Promise.all([
      fetchOk(new URL('occt/occt-import-js.js', location.href).href).then((r) => r.text()),
      fetchOk(new URL('occt/occt-import-js.wasm', location.href).href).then((r) => r.arrayBuffer())
    ])
    reply({ type: 'stage' })
    const blobUrl = URL.createObjectURL(new Blob([lib, '\n', WORKER_MAIN], { type: 'text/javascript' }))
    const worker = new Worker(blobUrl)
    worker.onmessage = (wev: MessageEvent<{ ok: boolean; meshes?: Array<{ position: Float32Array; normal: Float32Array | null; index: Uint32Array | null }>; error?: string }>) => {
      worker.terminate()
      URL.revokeObjectURL(blobUrl)
      const r = wev.data
      if (r?.ok && Array.isArray(r.meshes)) {
        const transfer: Transferable[] = []
        for (const m of r.meshes) {
          transfer.push(m.position.buffer)
          if (m.normal) transfer.push(m.normal.buffer)
          if (m.index) transfer.push(m.index.buffer)
        }
        reply({ type: 'done', meshes: r.meshes }, transfer)
      } else {
        reply({ type: 'error', error: String(r?.error ?? 'unbekannt') })
      }
    }
    worker.onerror = (wev) => {
      worker.terminate()
      URL.revokeObjectURL(blobUrl)
      reply({ type: 'error', error: `worker: ${wev.message || 'Startfehler'}` })
    }
    worker.postMessage({ format: data.format, buffer: data.buffer, wasm }, [data.buffer, wasm])
  } catch (e) {
    reply({ type: 'error', error: String((e as Error)?.message ?? e) })
  }
})

reply({ type: 'ready' })
