import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  scanFile,
  scanTimeoutMs,
  SCAN_TIMEOUT_MIN_MS,
  SCAN_TIMEOUT_MAX_MS,
  type ScanCommand
} from '../src/main/scanner'

/** Simuliert einen Scanner über `node -e "process.exit(N)"` – exakt kontrollierbarer Exit-Code. */
function nodeExitCommand(code: number): ScanCommand {
  return {
    bin: process.execPath,
    args: () => ['-e', `process.exit(${code})`],
    cleanCode: 0,
    infectedCode: 2
  }
}

test('scanFile: Exit-Code 0 -> "clean"', async () => {
  const result = await scanFile('irgendein-pfad.bin', 5000, nodeExitCommand(0))
  assert.equal(result, 'clean')
})

test('scanFile: Exit-Code == infectedCode (2) -> "infected"', async () => {
  const result = await scanFile('irgendein-pfad.bin', 5000, nodeExitCommand(2))
  assert.equal(result, 'infected')
})

test('scanFile: sonstiger Exit-Code (weder clean noch infected) -> "unavailable"', async () => {
  const result = await scanFile('irgendein-pfad.bin', 5000, nodeExitCommand(7))
  assert.equal(result, 'unavailable')
})

test('scanFile: nicht existierendes Scanner-Binary -> "unavailable"', { timeout: 10_000 }, async () => {
  const cmd: ScanCommand = {
    bin: join(tmpdir(), 'foldwing-test-definitely-missing-binary-xyz'),
    args: () => [],
    cleanCode: 0,
    infectedCode: 1
  }
  const result = await scanFile('irgendein-pfad.bin', 5000, cmd)
  assert.equal(result, 'unavailable')
})

test('scanFile: Timeout killt den Prozess -> "timeout"', { timeout: 10_000 }, async () => {
  const cmd: ScanCommand = {
    bin: process.execPath,
    // Läuft absichtlich viel länger als das Timeout unten.
    args: () => ['-e', 'setTimeout(() => {}, 60000)'],
    cleanCode: 0,
    infectedCode: 1
  }
  const start = Date.now()
  const result = await scanFile('irgendein-pfad.bin', 300, cmd)
  const elapsed = Date.now() - start
  assert.equal(result, 'timeout')
  assert.ok(elapsed < 5000, `sollte durch das Timeout schnell zurückkommen, dauerte ${elapsed}ms`)
})

test('scanTimeoutMs: Untergrenze wie bisher, wächst mit der Größe, ist gedeckelt', () => {
  const GiB = 1024 ** 3
  assert.equal(scanTimeoutMs(0), SCAN_TIMEOUT_MIN_MS)
  assert.equal(scanTimeoutMs(10 * 1024 * 1024), SCAN_TIMEOUT_MIN_MS + Math.ceil((10 / 1024) * 90_000))
  assert.ok(scanTimeoutMs(1 * GiB) > scanTimeoutMs(100 * 1024 * 1024))
  assert.ok(scanTimeoutMs(10 * GiB) > scanTimeoutMs(1 * GiB))
  assert.equal(scanTimeoutMs(1000 * GiB), SCAN_TIMEOUT_MAX_MS)
})

test('scanTimeoutMs: ungültige Größen fallen auf die Untergrenze', () => {
  for (const bad of [-5, NaN, Infinity, -Infinity]) {
    const t = scanTimeoutMs(bad)
    assert.ok(t >= SCAN_TIMEOUT_MIN_MS && t <= SCAN_TIMEOUT_MAX_MS, String(bad))
  }
  assert.equal(scanTimeoutMs(-5), SCAN_TIMEOUT_MIN_MS)
  assert.equal(scanTimeoutMs(NaN), SCAN_TIMEOUT_MIN_MS)
})
