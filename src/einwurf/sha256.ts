// Fortlaufendes SHA-256 ohne Abhängigkeiten, rein (kein DOM, kein Node). Läuft im
// Einwurf-Skript im Browser, weil dort für die GANZE Datei kein Hash-Dienst bereitsteht:
// `crypto.subtle.digest` kennt keinen fortlaufenden Zustand, und eine 20-GB-Datei lässt
// sich nicht auf einmal in den Speicher laden. Für die einzelnen Teile nimmt das Skript
// weiterhin `crypto.subtle` und fällt nur im Notfall auf diese Datei zurück.
//
// Schwerpunkte: die Länge wird als Zahl in BYTES gezählt (sicher bis 2^53, also weit über
// 100 GB) und erst im Abschluss in zwei 32-Bit-Hälften der Bitlänge zerlegt. Eine
// 32-Bit-Zählung würde ab 512 MiB falsche Hashes liefern. Je Block keine Allokation.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
])

const H0 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]

/** Mehr Bytes zählt die Doppel-Zahl nicht mehr sicher (Bitlänge < 2^53); 1 PiB reicht weit. */
export const SHA256_MAX_BYTES = 2 ** 50

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const HEX = '0123456789abcdef'

/** Zerlegt die Bitlänge einer Nachricht aus `byteCount` Bytes in die zwei 32-Bit-Hälften des Abschlussblocks. */
export function lengthWords(byteCount: number): { hi: number; lo: number } {
  const bits = byteCount * 8
  return { hi: Math.floor(bits / 4294967296) >>> 0, lo: bits % 4294967296 >>> 0 }
}

export function toHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15]
  return out
}

/** base64url ohne Füllzeichen (32 Bytes -> 43 Zeichen). Ohne btoa/Buffer, damit es überall läuft. */
export function toBase64Url(bytes: Uint8Array): string {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += B64URL[n >> 18] + B64URL[(n >> 12) & 63] + B64URL[(n >> 6) & 63] + B64URL[n & 63]
  }
  if (i + 1 === bytes.length) {
    const n = bytes[i] << 16
    out += B64URL[n >> 18] + B64URL[(n >> 12) & 63]
  } else if (i + 2 === bytes.length) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    out += B64URL[n >> 18] + B64URL[(n >> 12) & 63] + B64URL[(n >> 6) & 63]
  }
  return out
}

export class Sha256 {
  private st = new Uint32Array(8)
  private buf = new Uint8Array(64)
  private bufLen = 0
  /** Bisher verarbeitete Bytes. Eine normale Zahl: bis 2^50 exakt. */
  private total = 0
  private w = new Uint32Array(64)

  constructor() {
    this.st.set(H0)
  }

  /** Gesamtzahl der bisher eingespeisten Bytes. */
  get length(): number {
    return this.total
  }

  update(data: Uint8Array): this {
    let len = data.length
    if (this.total + len > SHA256_MAX_BYTES) throw new RangeError('SHA-256: Eingabe zu lang')
    this.total += len
    let off = 0
    if (this.bufLen > 0) {
      const n = Math.min(64 - this.bufLen, len)
      this.buf.set(n === len ? data : data.subarray(0, n), this.bufLen)
      this.bufLen += n
      off = n
      if (this.bufLen < 64) return this
      this.block(this.buf, 0)
      this.bufLen = 0
    }
    // Ganze Blöcke direkt aus der Eingabe lesen, ohne Zwischenkopie.
    len -= off
    const whole = len - (len % 64)
    for (const end = off + whole; off < end; off += 64) this.block(data, off)
    if (off < data.length) {
      this.buf.set(data.subarray(off), 0)
      this.bufLen = data.length - off
    }
    return this
  }

  /** Unabhängige Kopie des Zustands (zum Weiterhashen auf Probe). */
  copy(): Sha256 {
    const c = new Sha256()
    c.st.set(this.st)
    c.buf.set(this.buf)
    c.bufLen = this.bufLen
    c.total = this.total
    return c
  }

  /** Hash der bisherigen Eingabe; verändert diesen Zustand nicht, man kann weiter `update`n. */
  digest(): Uint8Array {
    const f = this.copy()
    const { hi, lo } = lengthWords(f.total)
    const b = f.buf
    b[f.bufLen++] = 0x80
    if (f.bufLen > 56) {
      b.fill(0, f.bufLen, 64)
      f.block(b, 0)
      f.bufLen = 0
    }
    b.fill(0, f.bufLen, 56)
    b[56] = hi >>> 24
    b[57] = hi >>> 16
    b[58] = hi >>> 8
    b[59] = hi
    b[60] = lo >>> 24
    b[61] = lo >>> 16
    b[62] = lo >>> 8
    b[63] = lo
    f.block(b, 0)
    const out = new Uint8Array(32)
    for (let i = 0; i < 8; i++) {
      out[i * 4] = f.st[i] >>> 24
      out[i * 4 + 1] = f.st[i] >>> 16
      out[i * 4 + 2] = f.st[i] >>> 8
      out[i * 4 + 3] = f.st[i]
    }
    return out
  }

  hex(): string {
    return toHex(this.digest())
  }

  base64url(): string {
    return toBase64Url(this.digest())
  }

  private block(src: Uint8Array, off: number): void {
    const w = this.w
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4
      w[i] = (src[j] << 24) | (src[j + 1] << 16) | (src[j + 2] << 8) | src[j + 3]
    }
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]
      const b = w[i - 2]
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10)
      // Die Summe bleibt unter 2^53; die Uint32Array-Zuweisung rechnet modulo 2^32.
      w[i] = w[i - 16] + s0 + w[i - 7] + s1
    }
    const st = this.st
    let a = st[0] | 0
    let b = st[1] | 0
    let c = st[2] | 0
    let d = st[3] | 0
    let e = st[4] | 0
    let f = st[5] | 0
    let g = st[6] | 0
    let h = st[7] | 0
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + K[i] + w[i]) | 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) | 0
      h = g
      g = f
      f = e
      e = (d + t1) | 0
      d = c
      c = b
      b = a
      a = (t1 + t2) | 0
    }
    st[0] += a
    st[1] += b
    st[2] += c
    st[3] += d
    st[4] += e
    st[5] += f
    st[6] += g
    st[7] += h
  }
}

/** Bequem für kleine Eingaben: Hash als Bytes. */
export function sha256(data: Uint8Array): Uint8Array {
  return new Sha256().update(data).digest()
}
