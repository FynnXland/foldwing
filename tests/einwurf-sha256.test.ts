import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { Sha256, sha256, toHex, toBase64Url, lengthWords } from '../src/einwurf/sha256'

// Bauplan 2.6: eigenes, fortlaufendes SHA-256 für die ganze Datei, gegen node:crypto geprüft.

const ref = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')

test('leere Eingabe ergibt den bekannten Hash', () => {
  const empty = new Uint8Array(0)
  assert.equal(toHex(sha256(empty)), ref(empty))
  assert.equal(new Sha256().hex(), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  assert.equal(new Sha256().update(empty).update(empty).hex(), ref(empty))
})

test('bekannter Wert „abc“', () => {
  const abc = new TextEncoder().encode('abc')
  assert.equal(new Sha256().update(abc).hex(), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

test('jede Länge von 0 bis 300 Bytes stimmt mit node:crypto überein (alle Füllfälle um 55/56/64)', () => {
  const data = randomBytes(300)
  for (let n = 0; n <= 300; n++) {
    const part = data.subarray(0, n)
    assert.equal(new Sha256().update(part).hex(), ref(part), `Länge ${n}`)
  }
})

test('stückweise update() über die Grenzen 55/56/64 hinweg ergibt denselben Hash', () => {
  const data = randomBytes(1000)
  const want = ref(data)
  // Teilungen, die genau an und um die Blockgrenzen schneiden.
  const splits: number[][] = [
    [55, 1, 8, 64],
    [56, 8],
    [63, 1, 1, 63],
    [64, 64, 64],
    [1, 54, 1, 1, 7],
    [65, 55, 56, 57],
    [0, 0, 64, 0, 1]
  ]
  for (const sizes of splits) {
    const h = new Sha256()
    let off = 0
    let i = 0
    while (off < data.length) {
      const n = sizes[i++ % sizes.length]
      h.update(data.subarray(off, off + n))
      off += n
    }
    assert.equal(h.hex(), want, `Teilung ${sizes.join(',')}`)
  }
  // Byte für Byte.
  const h = new Sha256()
  for (let k = 0; k < data.length; k++) h.update(data.subarray(k, k + 1))
  assert.equal(h.hex(), want)
})

test('Grenzlängen der Nachricht in Teilstücken: 55, 56, 63, 64, 119, 120, 128 Bytes', () => {
  for (const n of [55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129]) {
    const data = randomBytes(n)
    for (let cut = 0; cut <= n; cut++) {
      const h = new Sha256().update(data.subarray(0, cut)).update(data.subarray(cut))
      assert.equal(h.hex(), ref(data), `Länge ${n}, Schnitt bei ${cut}`)
    }
  }
})

test('große, zufällig zerteilte Eingabe (mehrere MiB) stimmt', () => {
  const data = randomBytes(3 * 1024 * 1024 + 17)
  const h = new Sha256()
  let off = 0
  while (off < data.length) {
    const n = Math.min(data.length - off, 1 + Math.floor(Math.random() * 200_000))
    h.update(data.subarray(off, off + n))
    off += n
  }
  assert.equal(h.hex(), ref(data))
  assert.equal(h.length, data.length)
})

test('digest() verändert den Zustand nicht; danach lässt sich weiter hashen', () => {
  const a = randomBytes(100)
  const b = randomBytes(77)
  const h = new Sha256().update(a)
  assert.equal(h.hex(), ref(a))
  assert.equal(h.hex(), ref(a), 'zweimal digest gibt dasselbe')
  h.update(b)
  assert.equal(h.hex(), ref(Buffer.concat([a, b])))
})

test('copy() ist unabhängig vom Original', () => {
  const a = randomBytes(70)
  const h = new Sha256().update(a)
  const c = h.copy()
  c.update(randomBytes(5))
  assert.equal(h.hex(), ref(a), 'Original unverändert')
  const tail = randomBytes(90)
  h.update(tail)
  const c2 = new Sha256().update(a).copy().update(tail)
  assert.equal(c2.hex(), h.hex())
})

test('base64url: ohne Füllzeichen, 43 Zeichen, gleich wie Buffer', () => {
  for (let n = 0; n < 40; n++) {
    const data = randomBytes(n)
    assert.equal(toBase64Url(data), data.toString('base64url'), `Länge ${n}`)
  }
  const data = randomBytes(500)
  const b64 = new Sha256().update(data).base64url()
  assert.equal(b64.length, 43)
  assert.equal(b64, createHash('sha256').update(data).digest('base64url'))
})

test('Bitlänge wird nicht in 32 Bit gezählt (Dateien über 512 MiB)', () => {
  // 512 MiB = 2^32 Bit: hier würde eine 32-Bit-Zählung überlaufen.
  assert.deepEqual(lengthWords(0), { hi: 0, lo: 0 })
  assert.deepEqual(lengthWords(1), { hi: 0, lo: 8 })
  assert.deepEqual(lengthWords(2 ** 29), { hi: 1, lo: 0 })
  assert.deepEqual(lengthWords(2 ** 29 + 1), { hi: 1, lo: 8 })
  const n = 20 * 1024 ** 3 + 3 // 20 GiB + 3
  const bits = BigInt(n) * 8n
  assert.deepEqual(lengthWords(n), { hi: Number(bits >> 32n), lo: Number(bits & 0xffffffffn) })
})
