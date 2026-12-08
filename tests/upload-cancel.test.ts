// Abbrechen beim Hochladen (src/renderer/src/lib/upload.ts) gegen eine Attrappe der
// Brücke window.foldwing: Welche IPC-Aufrufe gehen raus, und bleibt keine Freigabe übrig?
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isCancelled, UploadRejected, uploadBundle, uploadShare } from '../src/renderer/src/lib/upload'

const MiB = 1024 * 1024

interface Bridge {
  calls: string[]
  /** Wird vor jeder Antwort aufgerufen; so lässt sich mitten im Ablauf abbrechen. */
  onCall?: (name: string) => void
}

function install(b: Bridge): void {
  const log = (name: string): void => {
    b.calls.push(name)
    b.onCall?.(name)
  }
  const share = (id: string) => ({ id, name: 'a.bin', mime: '', size: 1, createdAt: 0, url: `https://example.com/${id}` })
  ;(globalThis as unknown as { window: unknown }).window = {
    foldwing: {
      shareBegin: async () => (log('shareBegin'), 'u1'),
      shareChunk: async () => (log('shareChunk'), { ok: true }),
      shareEnd: async () => (log('shareEnd'), { ok: true, share: share('S1') }),
      shareAbort: async () => (log('shareAbort'), { ok: true }),
      bundleBegin: async (files: unknown[]) => (
        log('bundleBegin'), { id: 'B1', uploads: files.map((_, i) => ({ uploadId: `u${i}` })) }
      ),
      bundleEnd: async () => (log('bundleEnd'), { ok: true, share: share('B1') }),
      bundleAbort: async () => (log('bundleAbort'), { ok: true }),
      deleteShare: async (id: string) => (log(`deleteShare:${id}`), { ok: true })
    }
  }
}

const file = (bytes: number, name = 'a.bin'): File => new File([new Uint8Array(bytes)], name)

test('ohne Abbruch läuft alles wie bisher', async () => {
  const b: Bridge = { calls: [] }
  install(b)
  const share = await uploadShare(file(3 * MiB), () => {}, { signal: new AbortController().signal })
  assert.equal(share.id, 'S1')
  assert.deepEqual(b.calls, ['shareBegin', 'shareChunk', 'shareChunk', 'shareChunk', 'shareEnd'])
})

test('Abbruch mitten in den Stücken: kein shareEnd, Teildatei wird verworfen', async () => {
  const ctrl = new AbortController()
  let chunks = 0
  const b: Bridge = {
    calls: [],
    onCall: (n) => {
      if (n === 'shareChunk' && ++chunks === 2) ctrl.abort()
    }
  }
  install(b)
  await assert.rejects(uploadShare(file(5 * MiB), () => {}, { signal: ctrl.signal }), (err) => isCancelled(err))
  assert.deepEqual(b.calls, ['shareBegin', 'shareChunk', 'shareChunk', 'shareAbort'])
})

test('Abbruch während des Virenscans: die fertige Freigabe wird wieder gelöscht', async () => {
  const ctrl = new AbortController()
  const b: Bridge = { calls: [], onCall: (n) => n === 'shareEnd' && ctrl.abort() }
  install(b)
  await assert.rejects(uploadShare(file(MiB), () => {}, { signal: ctrl.signal }), (err) => isCancelled(err))
  assert.ok(b.calls.includes('deleteShare:S1'), b.calls.join(','))
})

test('ein echter Fehler ist kein Abbruch', async () => {
  const b: Bridge = { calls: [] }
  install(b)
  ;(window.foldwing as unknown as { shareChunk: () => Promise<{ ok: boolean }> }).shareChunk = async () => ({ ok: false })
  await assert.rejects(uploadShare(file(MiB), () => {}), (err) => !isCancelled(err))
})

test('Sammlung: Abbruch zwischen zwei Dateien verwirft die ganze Sammlung', async () => {
  const ctrl = new AbortController()
  let chunks = 0
  const b: Bridge = {
    calls: [],
    onCall: (n) => {
      if (n === 'shareChunk' && ++chunks === 1) ctrl.abort()
    }
  }
  install(b)
  await assert.rejects(
    uploadBundle([file(MiB, 'a.bin'), file(MiB, 'b.bin')], () => {}, { signal: ctrl.signal }),
    (err) => isCancelled(err)
  )
  assert.deepEqual(b.calls, ['bundleBegin', 'shareChunk', 'bundleAbort'])
})

test('Sammlung: Abbruch während bundleEnd löscht die Freigabe', async () => {
  const ctrl = new AbortController()
  const b: Bridge = { calls: [], onCall: (n) => n === 'bundleEnd' && ctrl.abort() }
  install(b)
  await assert.rejects(
    uploadBundle([file(10, 'a.bin'), file(10, 'b.bin')], () => {}, { signal: ctrl.signal }),
    (err) => isCancelled(err)
  )
  assert.ok(b.calls.indexOf('deleteShare:B1') > b.calls.indexOf('bundleEnd'), b.calls.join(','))
})

test('onFinishing kommt nach dem letzten Stück und vor shareEnd', async () => {
  const b: Bridge = { calls: [] }
  install(b)
  await uploadShare(file(2 * MiB), () => {}, { onFinishing: () => b.calls.push('finishing') })
  assert.deepEqual(b.calls, ['shareBegin', 'shareChunk', 'shareChunk', 'finishing', 'shareEnd'])
})

test('abgelehnt vom Main-Prozess (Schadsoftware) ist kein Fall für „Noch einmal“', async () => {
  const b: Bridge = { calls: [] }
  install(b)
  const bridge = window.foldwing as unknown as Record<string, unknown>
  bridge.shareEnd = async () => ({ ok: false, error: 'Der Virenscan hat in der Datei Schadsoftware gefunden.' })
  await assert.rejects(uploadShare(file(10), () => {}), (err) => err instanceof UploadRejected)
  bridge.shareEnd = async () => ({ ok: false })
  await assert.rejects(uploadShare(file(10), () => {}), (err) => !(err instanceof UploadRejected) && !isCancelled(err))
})

test('Sammlung mit zu vielen Dateien: abgelehnt, kein „Noch einmal“', async () => {
  const b: Bridge = { calls: [] }
  install(b)
  ;(window.foldwing as unknown as Record<string, unknown>).bundleBegin = async () => {
    throw new Error("Error invoking remote method 'bundle:begin': Error: Höchstens 100 Dateien passen in eine Freigabe.")
  }
  await assert.rejects(
    uploadBundle([file(1, 'a'), file(1, 'b')], () => {}),
    (err) => err instanceof UploadRejected && /Höchstens 100/.test((err as Error).message)
  )
})
