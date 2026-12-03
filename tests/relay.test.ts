import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  RelayClient,
  DEFAULT_RELAY_URL,
  HEARTBEAT_MS,
  UNREACHABLE_RETRY_MS,
  UNREACHABLE_MAX_TRIES,
  SELFTEST_TIMEOUT_MS,
  SELFTEST_INTERVAL_MS,
  SELFTEST_FALLBACK_INTERVAL_MS,
  DNS_POLL_INTERVAL_MS,
  DNS_PROBE_TIMEOUT_MS,
  DNS_MAX_FAILURES,
  DNS_WAIT_MAX_MS,
  SECRET_RE,
  DEVICE_ID_RE,
  randomBase62,
  makeDeviceId,
  makeSecret,
  relayBaseUrl,
  relayShareUrl,
  splitToken,
  parseQuickTunnelUrl,
  encodeSecret,
  decodeSecret,
  interpretRegisterResponse,
  retryDelay,
  type DnsProbeResult,
  type RelayIdentity,
  type RelayStatus,
  type RelayStep,
  type SecretCipher
} from '../src/main/relay'

// ---- Kennungen und Links --------------------------------------------------------

test('makeDeviceId/makeSecret: Formate laut SPEC, zufällig', () => {
  const ids = new Set<string>()
  for (let i = 0; i < 200; i++) {
    const d = makeDeviceId()
    assert.match(d, DEVICE_ID_RE)
    ids.add(d)
    const s = makeSecret()
    assert.equal(s.length, 43)
    assert.match(s, SECRET_RE)
  }
  assert.ok(ids.size > 195, 'Geräte-IDs wiederholen sich auffällig oft')
})

test('randomBase62: Bytes ab 248 werden verworfen (kein Modulo-Bias)', () => {
  // Erster Aufruf liefert nur unbrauchbare Bytes, der zweite brauchbare.
  let call = 0
  const rand = (n: number): Buffer => Buffer.alloc(n, call++ === 0 ? 250 : 1)
  assert.equal(randomBase62(4, rand), 'BBBB')
  assert.equal(call, 2)
})

test('relayBaseUrl: Standard foldwing.online, nur gültige Überschreibung', () => {
  assert.equal(relayBaseUrl({}), DEFAULT_RELAY_URL)
  assert.equal(DEFAULT_RELAY_URL, 'https://foldwing.online')
  assert.equal(relayBaseUrl({ FOLDWING_RELAY_URL: 'http://127.0.0.1:8011/' }), 'http://127.0.0.1:8011')
  for (const bad of ['ftp://x.example.com', 'kein url', 'https://u:p@example.com', 'https://example.com/?a=1']) {
    assert.equal(relayBaseUrl({ FOLDWING_RELAY_URL: bad }), DEFAULT_RELAY_URL, bad)
  }
})

test('relayShareUrl und splitToken: T = Geräte-ID + Freigabe-ID', () => {
  assert.equal(relayShareUrl('https://foldwing.online/', 'Ab3dEf7h', 'Q1w2E3r4T5'), 'https://foldwing.online/Ab3dEf7hQ1w2E3r4T5')
  assert.deepEqual(splitToken('Ab3dEf7hQ1w2E3r4T5'), { deviceId: 'Ab3dEf7h', shareId: 'Q1w2E3r4T5' })
  assert.equal(splitToken('Ab3dEf7hQ1w2E3r4T'), null)
  assert.equal(splitToken('Ab3dEf7hQ1w2E3r4T5x'), null)
  assert.equal(splitToken('Ab3dEf7h-1w2E3r4T5'), null)
})

// ---- Quick-Tunnel-Adresse aus der cloudflared-Ausgabe ------------------------------

test('parseQuickTunnelUrl: liest die Adresse aus der Kasten-Zeile', () => {
  const out = [
    '2026-11-03T22:15:34Z INF Thank you for trying Cloudflare Tunnel. ... (https://www.cloudflare.com/website-terms/) ...',
    '2026-11-03T22:15:34Z INF Requesting new quick Tunnel on trycloudflare.com...',
    '2026-11-03T22:15:39Z INF +--------------------------------------------------------------------------------------------+',
    '2026-11-03T22:15:39Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |',
    '2026-11-03T22:15:39Z INF |  https://childrens-enjoy-area-pull.trycloudflare.com                                       |'
  ].join('\n')
  assert.equal(parseQuickTunnelUrl(out), 'https://childrens-enjoy-area-pull.trycloudflare.com')
})

test('parseQuickTunnelUrl: ignoriert api.trycloudflare.com, fremde Hosts und Halbes', () => {
  assert.equal(
    parseQuickTunnelUrl('ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": EOF'),
    null
  )
  assert.equal(parseQuickTunnelUrl('Requesting new quick Tunnel on trycloudflare.com...'), null)
  assert.equal(parseQuickTunnelUrl('https://abc.trycloudflare.com.evil.example'), null)
  assert.equal(parseQuickTunnelUrl('https://ABC.trycloudflare.com'), null)
  assert.equal(parseQuickTunnelUrl(''), null)
})

// ---- Geheimnis ablegen ---------------------------------------------------------

/** Spielzeug-Verschlüsselung: Bytes umdrehen – reicht, um den Weg zu prüfen. */
function cipher(available = true): SecretCipher {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (p) => Buffer.from(p, 'utf8').reverse(),
    decryptString: (b) => Buffer.from(b).reverse().toString('utf8')
  }
}

test('encodeSecret/decodeSecret: safeStorage, sonst base64 mit Kennzeichen', () => {
  const secret = makeSecret()
  const safe = encodeSecret(secret, cipher())
  assert.match(safe, /^safe:/)
  assert.ok(!safe.includes(secret), 'Klartext darf nicht in der Ablage stehen')
  assert.equal(decodeSecret(safe, cipher()), secret)

  const plain = encodeSecret(secret, cipher(false))
  assert.match(plain, /^b64:/)
  assert.equal(decodeSecret(plain, null), secret)
  assert.equal(encodeSecret(secret, null).slice(0, 4), 'b64:')

  // Verschlüsselt, aber safeStorage jetzt nicht verfügbar -> nicht lesbar.
  assert.equal(decodeSecret(safe, cipher(false)), null)
  assert.equal(decodeSecret(safe, null), null)
  // Unsinn und falsche Formen -> null statt Ausnahme.
  assert.equal(decodeSecret('', cipher()), null)
  assert.equal(decodeSecret('b64:' + Buffer.from('zu kurz').toString('base64'), null), null)
  assert.equal(decodeSecret('was anderes', cipher()), null)
  const broken: SecretCipher = { ...cipher(), decryptString: () => { throw new Error('kaputt') } }
  assert.equal(decodeSecret(safe, broken), null)
})

// ---- Antworten auswerten -----------------------------------------------------------

test('interpretRegisterResponse: Statuscodes laut SPEC', () => {
  assert.deepEqual(interpretRegisterResponse(200, { ok: true }), { kind: 'ok' })
  assert.deepEqual(interpretRegisterResponse(200, { ok: false }), { kind: 'retry' })
  assert.deepEqual(interpretRegisterResponse(409, { ok: false, error: 'taken' }), { kind: 'taken' })
  assert.deepEqual(interpretRegisterResponse(403, { ok: false, error: 'blocked' }), { kind: 'blocked' })
  assert.deepEqual(interpretRegisterResponse(422, null), { kind: 'unreachable' })
  assert.deepEqual(interpretRegisterResponse(429, null), { kind: 'retry' })
  assert.deepEqual(interpretRegisterResponse(503, 'kein json'), { kind: 'retry' })
  assert.deepEqual(interpretRegisterResponse(null, null), { kind: 'retry' })
  assert.deepEqual(interpretRegisterResponse(400, { ok: false }), { kind: 'invalid', status: 400 })
  assert.deepEqual(interpretRegisterResponse(404, null), { kind: 'invalid', status: 404 })
})

test('retryDelay: 30 s, 2 min, 10 min, danach bleibt es bei 10 min', () => {
  assert.deepEqual([0, 1, 2, 3, 9].map(retryDelay), [30_000, 120_000, 600_000, 600_000, 600_000])
})

// ---- Der Client mit gemocktem fetch und eigener Uhr ------------------------------------

const TUNNEL = 'https://alpha-beta-gamma.trycloudflare.com'
const TUNNEL_HOST = 'alpha-beta-gamma.trycloudflare.com'
const BASE = 'http://relay.test'

interface Call {
  url: string
  method: string
  body: Record<string, unknown> | null
  /** Zeit seit dem Start der Uhr, in ms. */
  at: number
}

/** Uhr und Timer zum Vorspulen. */
function fakeClock(): {
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  advance: (ms: number) => Promise<void>
  pending: () => number
} {
  let now = 1_000_000
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      const id = ++seq
      timers.set(id, { at: now + ms, fn })
      return id
    },
    clearTimer: (t) => void timers.delete(t as number),
    async advance(ms) {
      const end = now + ms
      for (;;) {
        await settle()
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = due[1].at
        due[1].fn()
      }
      now = end
      await settle()
    },
    pending: () => timers.size
  }
}

/** Alle anstehenden Mikro- und Makroaufgaben abarbeiten (Antworten des Mock-fetch). */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

interface Scenario {
  health?: (call: number, deviceId: string) => { status: number; body: unknown } | 'network'
  register?: (call: number, body: Record<string, unknown>) => { status: number; body: unknown } | 'network'
  /**
   * Antwort der DNS-Abfrage je Aufruf. 'hang' antwortet nie, 'reject' und 'throw'
   * scheitern. Ohne Angabe ist der Name sofort bekannt; `false` baut gar keine
   * Abfrage ein (wie vor dem DNS-Startsignal).
   */
  dns?: ((call: number, hostname: string) => DnsProbeResult | 'hang' | 'reject' | 'throw') | false
}

function setup(sc: Scenario = {}): {
  client: RelayClient
  clock: ReturnType<typeof fakeClock>
  calls: Call[]
  states: RelayStatus[]
  /** Zustandswechsel mit Zeitpunkt (ms seit Start der Uhr). */
  stamps: { state: string; at: number }[]
  /** Zeitpunkte und Namen der DNS-Abfragen. */
  dnsCalls: { hostname: string; at: number }[]
  steps: RelayStep[]
  identity: { current: RelayIdentity; renewed: number }
  /** Stand der Uhr beim Aufbau. */
  t0: number
} {
  const clock = fakeClock()
  const t0 = clock.now()
  const calls: Call[] = []
  const states: RelayStatus[] = []
  const stamps: { state: string; at: number }[] = []
  const dnsCalls: { hostname: string; at: number }[] = []
  const steps: RelayStep[] = []
  const identity = { current: { deviceId: 'Ab3dEf7h', secret: 'S'.repeat(43) }, renewed: 0 }
  let healthCalls = 0
  let registerCalls = 0
  const dnsScenario = sc.dns
  const dnsProbe =
    dnsScenario === false
      ? undefined
      : (hostname: string): Promise<DnsProbeResult> => {
          const r = dnsScenario ? dnsScenario(dnsCalls.length, hostname) : 'known'
          dnsCalls.push({ hostname, at: clock.now() - t0 })
          if (r === 'throw') throw new Error('kein DNS')
          if (r === 'reject') return Promise.reject(new Error('kein DNS'))
          if (r === 'hang') return new Promise<DnsProbeResult>(() => {})
          return Promise.resolve(r)
        }
  const client = new RelayClient({
    baseUrl: BASE,
    version: '1.4.0',
    identity: () => identity.current,
    renewIdentity: () => {
      identity.renewed++
      identity.current = { deviceId: `Neu${identity.renewed}xxxx`.slice(0, 8), secret: 'T'.repeat(43) }
      return identity.current
    },
    onStatus: (s) => {
      states.push(s)
      stamps.push({ state: s.state, at: clock.now() - t0 })
    },
    onProgress: (step) => steps.push(step),
    dnsProbe,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: clock.now,
    fetch: async (url, init) => {
      const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : null
      calls.push({ url, method: init.method, body, at: clock.now() - t0 })
      let r: { status: number; body: unknown } | 'network'
      if (url === `${TUNNEL}/api/health`) {
        r = sc.health
          ? sc.health(healthCalls++, identity.current.deviceId)
          : { status: 200, body: { ok: true, app: 'Foldwing', device: identity.current.deviceId } }
      } else if (url === `${BASE}/_/api/register`) {
        r = sc.register ? sc.register(registerCalls++, body ?? {}) : { status: 200, body: { ok: true } }
      } else if (url === `${BASE}/_/api/unregister`) {
        r = { status: 200, body: { ok: true } }
      } else {
        r = { status: 404, body: null }
      }
      if (r === 'network') throw new Error('Netzfehler')
      const res = r
      return { status: res.status, json: async () => res.body }
    }
  })
  return { client, clock, calls, states, stamps, dnsCalls, steps, identity, t0 }
}

const registers = (calls: Call[]): Call[] => calls.filter((c) => c.url.endsWith('/_/api/register'))
const healths = (calls: Call[]): Call[] => calls.filter((c) => c.url.endsWith('/api/health'))

test('RelayClient: Selbsttest, Anmeldung mit id/secret/url/version, dann online', async () => {
  const { client, calls, states } = setup()
  client.connect(TUNNEL)
  await settle()
  assert.equal(client.getStatus().state, 'online')
  assert.equal(client.isRegistered(), true)
  assert.equal(calls[0].url, `${TUNNEL}/api/health`)
  assert.equal(calls[0].method, 'GET')
  const reg = registers(calls)
  assert.equal(reg.length, 1)
  assert.equal(reg[0].method, 'POST')
  assert.deepEqual(reg[0].body, { id: 'Ab3dEf7h', secret: 'S'.repeat(43), url: TUNNEL, version: '1.4.0' })
  assert.ok(JSON.stringify(reg[0].body).length < 2048, 'Anmeldung bleibt unter 2 KB')
  assert.deepEqual(
    states.map((s) => s.state),
    ['connecting', 'connecting', 'online']
  )
})

test('RelayClient: Heartbeat meldet alle 6 Stunden erneut an', async () => {
  const { client, clock, calls } = setup()
  client.connect(TUNNEL)
  await settle()
  assert.equal(registers(calls).length, 1)
  await clock.advance(HEARTBEAT_MS - 1)
  assert.equal(registers(calls).length, 1)
  await clock.advance(1)
  assert.equal(registers(calls).length, 2)
  await clock.advance(HEARTBEAT_MS)
  assert.equal(registers(calls).length, 3)
  assert.equal(client.getStatus().state, 'online')
})

test('RelayClient: wartet, bis der eigene Tunnel mit der eigenen Geräte-ID antwortet', async () => {
  const { client, clock, calls } = setup({
    health: (n, dev) =>
      n === 0
        ? 'network'
        : n === 1
          ? { status: 200, body: { ok: true, app: 'Foldwing', device: 'Fremd123' } }
          : { status: 200, body: { ok: true, app: 'Foldwing', device: dev } }
  })
  client.connect(TUNNEL)
  await settle()
  assert.equal(registers(calls).length, 0, 'ohne bestandenen Selbsttest keine Anmeldung')
  assert.equal(client.getStatus().state, 'connecting')
  await clock.advance(10_000)
  assert.equal(registers(calls).length, 1)
  assert.equal(client.getStatus().state, 'online')
})

test('RelayClient: 409 -> einmal neue Identität und neu anmelden; zweites 409 -> Fehler', async () => {
  const ok = setup({ register: (n) => (n === 0 ? { status: 409, body: { ok: false, error: 'taken' } } : { status: 200, body: { ok: true } }) })
  ok.client.connect(TUNNEL)
  await settle()
  assert.equal(ok.identity.renewed, 1)
  const reg = registers(ok.calls)
  assert.equal(reg.length, 2)
  assert.notEqual(reg[1].body?.id, reg[0].body?.id, 'zweiter Versuch mit neuer Geräte-ID')
  assert.equal(ok.client.getStatus().state, 'online')

  const bad = setup({ register: () => ({ status: 409, body: { ok: false, error: 'taken' } }) })
  bad.client.connect(TUNNEL)
  await settle()
  assert.equal(bad.identity.renewed, 1, 'nur einmal erneuern')
  assert.equal(registers(bad.calls).length, 2)
  assert.equal(bad.client.getStatus().state, 'error')
  assert.equal(bad.clock.pending(), 0, 'kein endloser Neuversuch')
})

test('RelayClient: 403 -> gesperrt, kein Neuversuch', async () => {
  const { client, clock, calls } = setup({ register: () => ({ status: 403, body: { ok: false, error: 'blocked' } }) })
  client.connect(TUNNEL)
  await settle()
  assert.equal(client.getStatus().state, 'blocked')
  assert.match(client.getStatus().text, /gesperrt/)
  assert.equal(clock.pending(), 0)
  await clock.advance(24 * 3_600_000)
  assert.equal(registers(calls).length, 1)
})

test('RelayClient: 422 -> neu nach 3, 5, 10, 15 und 15 s, dann langsamer Takt', async () => {
  assert.deepEqual([...UNREACHABLE_RETRY_MS], [3_000, 5_000, 10_000, 15_000, 15_000])
  assert.equal(UNREACHABLE_MAX_TRIES, 5)
  const { client, clock, calls, states } = setup({ register: () => ({ status: 422, body: null }) })
  client.connect(TUNNEL)
  await settle()
  assert.equal(registers(calls).length, 1)
  let n = 1
  for (const wait of UNREACHABLE_RETRY_MS) {
    assert.equal(client.getStatus().state, 'connecting')
    assert.equal(client.getStatus().retryAt, clock.now() + wait, 'die Oberfläche kennt den nächsten Versuch')
    await clock.advance(wait - 1)
    assert.equal(registers(calls).length, n, `noch nicht nach ${wait - 1} ms`)
    await clock.advance(1)
    assert.equal(registers(calls).length, ++n, `Versuch ${n} nach ${wait} ms`)
  }
  assert.deepEqual(
    registers(calls).map((c) => c.at),
    [0, 3_000, 8_000, 18_000, 33_000, 48_000]
  )
  // Die Staffel ist durch: jetzt Backoff (30 s) statt weiterer schneller Versuche.
  assert.equal(client.getStatus().state, 'offline')
  assert.match(states[states.length - 1].text, /noch nicht erreichbar/)
  await clock.advance(30_000 - 1)
  assert.equal(registers(calls).length, 6)
  await clock.advance(1)
  assert.equal(registers(calls).length, 7)
})

test('RelayClient: dauerhaftes 422 bleibt unter dem Limit des Relays (10 Anmeldungen je 60 s)', async () => {
  const { client, clock, calls } = setup({ register: () => ({ status: 422, body: null }) })
  client.connect(TUNNEL)
  await clock.advance(3_600_000)
  const at = registers(calls).map((c) => c.at)
  assert.ok(at.length > 12, 'über eine Stunde kommen etliche Versuche zusammen')
  let worst = 0
  for (const start of at) worst = Math.max(worst, at.filter((t) => t >= start && t < start + 60_000).length)
  assert.equal(worst, 6, 'höchstens 6 Anmeldungen in jedem 60-s-Fenster')
})

test('RelayClient: 422, dann 200 -> nach 3 s online statt nach 15 s', async () => {
  const { client, clock, stamps } = setup({
    register: (n) => (n === 0 ? { status: 422, body: null } : { status: 200, body: { ok: true } })
  })
  client.connect(TUNNEL)
  await clock.advance(3_000)
  assert.equal(client.getStatus().state, 'online')
  assert.equal(stamps[stamps.length - 1].at, 3_000)
})

// ---- DNS-Startsignal vor dem Selbsttest ------------------------------------------------

const healthOk = (dev: string): { status: number; body: unknown } => ({
  status: 200,
  body: { ok: true, app: 'Foldwing', device: dev }
})

test('RelayClient: fragt erst das DNS, der Abruf beginnt, sobald der Name bekannt ist', async () => {
  const { client, clock, calls, dnsCalls, steps, stamps } = setup({ dns: (n) => (n < 4 ? 'unknown' : 'known') })
  client.connect(TUNNEL)
  await clock.advance(4 * DNS_POLL_INTERVAL_MS - 1)
  assert.equal(dnsCalls.length, 4)
  assert.equal(calls.length, 0, 'vor dem DNS-Eintrag kein Abruf über den Resolver des Systems')
  assert.equal(client.getStatus().state, 'connecting')
  assert.match(client.getStatus().text, /^Verbindet …/)
  await clock.advance(1)
  assert.deepEqual(
    dnsCalls.map((c) => c.at),
    [0, 1, 2, 3, 4].map((k) => k * DNS_POLL_INTERVAL_MS)
  )
  assert.ok(dnsCalls.every((c) => c.hostname === TUNNEL_HOST), 'gefragt wird nur nach dem eigenen Tunnel')
  assert.deepEqual(
    calls.map((c) => [c.url, c.at]),
    [
      [`${TUNNEL}/api/health`, 4 * DNS_POLL_INTERVAL_MS],
      [`${BASE}/_/api/register`, 4 * DNS_POLL_INTERVAL_MS]
    ]
  )
  assert.deepEqual(steps, ['dns-known', 'selftest-ok'])
  assert.equal(client.getStatus().state, 'online')
  assert.equal(stamps[stamps.length - 1].at, 4 * DNS_POLL_INTERVAL_MS)
  assert.ok(DNS_POLL_INTERVAL_MS >= 300 && DNS_POLL_INTERVAL_MS <= 400)
})

test('RelayClient: nach dem DNS-Eintrag läuft der Selbsttest im 1-s-Takt', async () => {
  assert.equal(SELFTEST_INTERVAL_MS, 1_000)
  // Der erste Abruf nach dem Eintrag kann noch ein 530 von Cloudflare sein.
  const { client, clock, calls } = setup({ health: (n, dev) => (n < 2 ? { status: 530, body: null } : healthOk(dev)) })
  client.connect(TUNNEL)
  await clock.advance(5_000)
  assert.deepEqual(
    healths(calls).map((c) => c.at),
    [0, 1_000, 2_000]
  )
  assert.equal(client.getStatus().state, 'online')
})

test('RelayClient: DNS-Abfrage geht nicht -> nach drei Fehlern weiter wie bisher (2-s-Takt)', async () => {
  assert.equal(DNS_MAX_FAILURES, 3)
  assert.equal(SELFTEST_FALLBACK_INTERVAL_MS, 2_000)
  for (const kind of ['unavailable', 'reject', 'throw'] as const) {
    const { client, clock, calls, dnsCalls, steps } = setup({
      dns: () => kind,
      health: (n, dev) => (n < 2 ? 'network' : healthOk(dev))
    })
    client.connect(TUNNEL)
    await clock.advance(2 * DNS_POLL_INTERVAL_MS - 1)
    assert.equal(calls.length, 0, kind)
    await clock.advance(30_000)
    assert.equal(dnsCalls.length, 3, `${kind}: danach keine DNS-Abfrage mehr`)
    const start = 2 * DNS_POLL_INTERVAL_MS
    assert.deepEqual(
      healths(calls).map((c) => c.at),
      [start, start + 2_000, start + 4_000],
      kind
    )
    assert.deepEqual(steps, ['dns-skipped', 'selftest-ok'], kind)
    assert.equal(client.getStatus().state, 'online', kind)
  }
})

test('RelayClient: DNS-Abfrage antwortet nie -> Rückfall nach rund 3 s', async () => {
  const { client, clock, calls, dnsCalls } = setup({ dns: () => 'hang' })
  const fallbackAt = DNS_MAX_FAILURES * DNS_PROBE_TIMEOUT_MS + (DNS_MAX_FAILURES - 1) * DNS_POLL_INTERVAL_MS
  assert.ok(fallbackAt <= 3_500, `Rückfall erst nach ${fallbackAt} ms`)
  client.connect(TUNNEL)
  await clock.advance(fallbackAt - 1)
  assert.equal(calls.length, 0)
  await clock.advance(1)
  assert.equal(dnsCalls.length, 3)
  assert.deepEqual(
    calls.map((c) => c.at),
    [fallbackAt, fallbackAt],
    'Selbsttest und Anmeldung'
  )
  assert.equal(client.getStatus().state, 'online')
  assert.equal(clock.pending(), 1, 'nur noch der Heartbeat, kein vergessenes Zeitlimit')
})

test('RelayClient: einzelne DNS-Fehler zwischen Antworten lösen keinen Rückfall aus', async () => {
  const answers = ['unavailable', 'unavailable', 'unknown', 'reject', 'unavailable', 'unknown', 'known'] as const
  const { client, clock, dnsCalls, steps } = setup({ dns: (n) => answers[n] })
  client.connect(TUNNEL)
  await clock.advance(10_000)
  assert.equal(dnsCalls.length, answers.length)
  assert.deepEqual(steps, ['dns-known', 'selftest-ok'])
  assert.equal(client.getStatus().state, 'online')
})

test('RelayClient: sagt das DNS dauerhaft „gibt es nicht“, beginnt der Abruf trotzdem nach 20 s', async () => {
  assert.equal(DNS_WAIT_MAX_MS, 20_000)
  const { client, clock, calls, dnsCalls, steps } = setup({ dns: () => 'unknown' })
  client.connect(TUNNEL)
  await clock.advance(DNS_WAIT_MAX_MS - DNS_POLL_INTERVAL_MS - 1)
  assert.equal(calls.length, 0)
  await clock.advance(DNS_POLL_INTERVAL_MS + 1)
  assert.equal(healths(calls).length, 1)
  assert.ok(healths(calls)[0].at <= DNS_WAIT_MAX_MS)
  const asked = dnsCalls.length
  await clock.advance(60_000)
  assert.equal(dnsCalls.length, asked, 'danach fragt niemand mehr das DNS')
  assert.deepEqual(steps, ['dns-skipped', 'selftest-ok'])
  assert.equal(client.getStatus().state, 'online')
})

test('RelayClient: ohne eingebaute DNS-Abfrage beginnt der Selbsttest sofort', async () => {
  const { client, clock, calls, dnsCalls, steps } = setup({
    dns: false,
    health: (n, dev) => (n === 0 ? 'network' : healthOk(dev))
  })
  client.connect(TUNNEL)
  await clock.advance(5_000)
  assert.equal(dnsCalls.length, 0)
  assert.deepEqual(
    healths(calls).map((c) => c.at),
    [0, SELFTEST_FALLBACK_INTERVAL_MS]
  )
  assert.deepEqual(steps, ['dns-skipped', 'selftest-ok'])
  assert.equal(client.getStatus().state, 'online')
})

test('RelayClient: Abbruch beim Warten auf das DNS beendet alles sofort', async () => {
  // Zwischen zwei Abfragen.
  const waiting = setup({ dns: () => 'unknown' })
  waiting.client.connect(TUNNEL)
  await waiting.clock.advance(1_000)
  const asked = waiting.dnsCalls.length
  assert.ok(asked >= 3)
  await waiting.client.disconnect()
  assert.equal(waiting.clock.pending(), 0, 'kein Timer bleibt stehen')
  assert.equal(waiting.client.getStatus().state, 'idle')
  await waiting.clock.advance(120_000)
  assert.equal(waiting.dnsCalls.length, asked)
  assert.equal(waiting.calls.length, 0, 'weder Selbsttest noch An- oder Abmeldung')
  assert.deepEqual(waiting.steps, [])

  // Mitten in einer Abfrage, die nie antwortet.
  const hanging = setup({ dns: () => 'hang' })
  hanging.client.connect(TUNNEL)
  await hanging.clock.advance(100)
  assert.equal(hanging.clock.pending(), 1, 'das Zeitlimit der laufenden Abfrage')
  await hanging.client.disconnect()
  assert.equal(hanging.clock.pending(), 0)
  await hanging.clock.advance(120_000)
  assert.equal(hanging.dnsCalls.length, 1)
  assert.equal(hanging.calls.length, 0)
})

test('RelayClient: eine Antwort des DNS nach dem Abbruch startet nichts mehr', async () => {
  let answer: ((r: DnsProbeResult) => void) | null = null
  const clock = fakeClock()
  const calls: string[] = []
  const client = new RelayClient({
    baseUrl: BASE,
    version: '1.4.0',
    identity: () => ({ deviceId: 'Ab3dEf7h', secret: 'S'.repeat(43) }),
    renewIdentity: () => ({ deviceId: 'Neu1xxxx', secret: 'T'.repeat(43) }),
    onStatus: () => {},
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: clock.now,
    dnsProbe: () => new Promise<DnsProbeResult>((r) => (answer = r)),
    fetch: async (url) => {
      calls.push(url)
      return { status: 200, json: async () => ({ ok: true, app: 'Foldwing', device: 'Ab3dEf7h' }) }
    }
  })
  client.connect(TUNNEL)
  await settle()
  await client.disconnect()
  answer!('known')
  await clock.advance(120_000)
  assert.deepEqual(calls, [])
  assert.equal(client.getStatus().state, 'idle')
  assert.equal(clock.pending(), 0)
})

test('RelayClient: neue Tunnel-Adresse während des Wartens -> gefragt wird nur noch nach der neuen', async () => {
  const other = 'https://delta-epsilon.trycloudflare.com'
  const { client, clock, dnsCalls, calls } = setup({ dns: () => 'unknown' })
  client.connect(TUNNEL)
  await clock.advance(1_000)
  const before = dnsCalls.length
  client.connect(other)
  await clock.advance(1_000)
  assert.ok(dnsCalls.length > before)
  assert.ok(dnsCalls.slice(before).every((c) => c.hostname === 'delta-epsilon.trycloudflare.com'))
  assert.equal(calls.length, 0)
})

test('RelayClient: die 90-s-Frist gilt über DNS-Warten und Selbsttest zusammen', async () => {
  assert.equal(SELFTEST_TIMEOUT_MS, 90_000)
  // Der Name wird nach 10 s bekannt, der Tunnel antwortet aber nie.
  const late = setup({ dns: (n) => (n * DNS_POLL_INTERVAL_MS < 10_000 ? 'unknown' : 'known'), health: () => 'network' })
  late.client.connect(TUNNEL)
  await late.clock.advance(SELFTEST_TIMEOUT_MS - 1)
  assert.equal(late.client.getStatus().state, 'connecting')
  assert.equal(registers(late.calls).length, 0)
  await late.clock.advance(SELFTEST_INTERVAL_MS)
  const offline = late.stamps[late.stamps.length - 1]
  assert.equal(offline.state, 'offline')
  assert.ok(
    offline.at >= SELFTEST_TIMEOUT_MS && offline.at < SELFTEST_TIMEOUT_MS + SELFTEST_INTERVAL_MS,
    `offline nach ${offline.at} ms, nicht erst 90 s nach dem DNS-Eintrag`
  )
  assert.equal(late.client.getStatus().retryAt, late.t0 + offline.at + 30_000, 'danach Backoff wie bisher')
  assert.match(late.client.getStatus().text, /noch nicht erreichbar/)

  // Der Name wird nie bekannt: DNS-Warten und Rückfall teilen sich dieselben 90 s.
  const never = setup({ dns: () => 'unknown', health: () => 'network' })
  never.client.connect(TUNNEL)
  await never.clock.advance(SELFTEST_TIMEOUT_MS - 1)
  assert.equal(never.client.getStatus().state, 'connecting')
  await never.clock.advance(SELFTEST_FALLBACK_INTERVAL_MS)
  const off2 = never.stamps[never.stamps.length - 1]
  assert.equal(off2.state, 'offline')
  assert.ok(off2.at >= SELFTEST_TIMEOUT_MS && off2.at < SELFTEST_TIMEOUT_MS + SELFTEST_FALLBACK_INTERVAL_MS, `offline nach ${off2.at} ms`)

  // Nach dem Backoff (30 s) beginnt ein neuer Durchlauf wieder beim DNS.
  const asked = never.dnsCalls.length
  await never.clock.advance(30_000)
  assert.ok(never.dnsCalls.length > asked)
})

test('RelayClient: 5xx, 429 und Netzfehler -> Backoff 30 s, 2 min, 10 min', async () => {
  const answers: (({ status: number; body: unknown }) | 'network')[] = [
    { status: 503, body: null },
    { status: 429, body: null },
    'network',
    { status: 500, body: null },
    { status: 200, body: { ok: true } }
  ]
  const { client, clock, calls } = setup({ register: (n) => answers[n] })
  client.connect(TUNNEL)
  await settle()
  assert.equal(client.getStatus().state, 'offline')
  const expectAfter = async (ms: number, count: number): Promise<void> => {
    await clock.advance(ms - 1)
    assert.equal(registers(calls).length, count - 1, `noch nicht nach ${ms - 1} ms`)
    await clock.advance(1)
    assert.equal(registers(calls).length, count, `nach ${ms} ms`)
  }
  await expectAfter(30_000, 2)
  await expectAfter(120_000, 3)
  await expectAfter(600_000, 4)
  await expectAfter(600_000, 5)
  assert.equal(client.getStatus().state, 'online')
})

test('RelayClient: disconnect meldet ab und hält alle Timer an', async () => {
  const { client, clock, calls } = setup()
  client.connect(TUNNEL)
  await settle()
  await client.disconnect()
  const un = calls.filter((c) => c.url.endsWith('/_/api/unregister'))
  assert.equal(un.length, 1)
  assert.deepEqual(un[0].body, { id: 'Ab3dEf7h', secret: 'S'.repeat(43) })
  assert.equal(client.getStatus().state, 'idle')
  assert.equal(client.isRegistered(), false)
  const before = calls.length
  await clock.advance(HEARTBEAT_MS * 2)
  assert.equal(calls.length, before, 'nach dem Abmelden kein Heartbeat mehr')
})

test('RelayClient: disconnect ohne Anmeldung schickt nichts; mitten im Selbsttest bricht er ab', async () => {
  const { client, clock, calls } = setup({ health: () => 'network' })
  client.connect(TUNNEL)
  await settle()
  await client.disconnect()
  assert.equal(calls.filter((c) => c.url.endsWith('/_/api/unregister')).length, 0)
  const before = calls.length
  await clock.advance(120_000)
  assert.equal(calls.length, before)
})

test('RelayClient: neue Tunnel-Adresse ersetzt die alte, gleiche Adresse tut nichts', async () => {
  const { client, calls } = setup()
  client.connect(TUNNEL)
  await settle()
  client.connect(TUNNEL)
  await settle()
  assert.equal(registers(calls).length, 1)
  const other = 'https://delta-epsilon.trycloudflare.com'
  client.connect(other)
  await settle()
  // Der Mock beantwortet health nur für TUNNEL – für die neue Adresse also erst nach Wechsel nichts.
  assert.equal(client.currentTunnelUrl(), other)
})

test('RelayClient: ungültige Tunnel-Adresse -> Fehler ohne Anfrage', async () => {
  const { client, calls } = setup()
  client.connect('https://example.com')
  await settle()
  assert.equal(client.getStatus().state, 'error')
  assert.equal(calls.length, 0)
})
