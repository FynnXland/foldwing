import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTunnelDnsProbe, TUNNEL_ZONE, type DnsBackend } from '../src/main/tunnel-dns'

const HOST = 'alpha-beta-gamma.trycloudflare.com'

function dnsError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

interface Fake {
  backend: DnsBackend
  /** Alles, was über die DNS-Server des Systems lief. */
  system: string[]
  /** Alles, was direkt an die Nameserver der Zone ging. */
  direct: { servers: string[]; hostname: string }[]
}

/** DNS-Attrappe: zwei Nameserver mit je einer IPv4- und IPv6-Adresse. */
function fake(over: Partial<DnsBackend> = {}): Fake {
  const system: string[] = []
  const direct: { servers: string[]; hostname: string }[] = []
  const v4: Record<string, string[]> = { 'ns1.example.net': ['192.0.2.1', '192.0.2.9'], 'ns2.example.net': ['192.0.2.2'] }
  const v6: Record<string, string[]> = { 'ns1.example.net': ['2001:db8::1'], 'ns2.example.net': ['2001:db8::2'] }
  const backend: DnsBackend = {
    resolveNs: async (zone) => {
      system.push(`NS ${zone}`)
      return ['ns1.example.net', 'ns2.example.net', 'ns3.example.net']
    },
    resolve4: async (name) => {
      system.push(`A ${name}`)
      return v4[name] ?? []
    },
    resolve6: async (name) => {
      system.push(`AAAA ${name}`)
      return v6[name] ?? []
    },
    queryA: async (servers, hostname) => {
      direct.push({ servers, hostname })
      return ['198.51.100.7']
    },
    ...over
  }
  // Auch überschriebene Zugriffe mitzählen.
  const wrapped: DnsBackend = {
    ...backend,
    queryA: async (servers, hostname) => {
      if (over.queryA) direct.push({ servers, hostname })
      return backend.queryA(servers, hostname)
    }
  }
  return { backend: wrapped, system, direct }
}

test('tunnel-dns: fragt die Nameserver der Zone direkt und merkt sich ihre Adressen', async () => {
  const f = fake()
  const probe = createTunnelDnsProbe(f.backend)
  assert.equal(await probe(HOST), 'known')
  assert.equal(await probe(HOST), 'known')
  assert.equal(await probe(HOST), 'known')
  assert.deepEqual(
    f.system.slice().sort(),
    ['A ns1.example.net', 'A ns2.example.net', 'AAAA ns1.example.net', 'AAAA ns2.example.net', `NS ${TUNNEL_ZONE}`],
    'Nameserver nur einmal ermittelt, höchstens zwei davon'
  )
  assert.equal(f.direct.length, 3)
  for (const q of f.direct) {
    assert.equal(q.hostname, HOST)
    assert.deepEqual(q.servers, ['192.0.2.1', '192.0.2.2', '2001:db8::1', '2001:db8::2'])
  }
})

test('tunnel-dns: der Name des Tunnels geht nie an die DNS-Server des Systems', async () => {
  const f = fake({
    queryA: async () => {
      throw dnsError('ENOTFOUND')
    }
  })
  const probe = createTunnelDnsProbe(f.backend)
  for (let i = 0; i < 5; i++) assert.equal(await probe(HOST), 'unknown')
  assert.ok(!f.system.some((q) => q.includes('alpha-beta-gamma')), f.system.join(', '))
  assert.equal(f.direct.length, 5)
})

test('tunnel-dns: „gibt es nicht“ heißt unknown, alles andere unavailable', async () => {
  const answer = async (queryA: DnsBackend['queryA']): Promise<string> => createTunnelDnsProbe(fake({ queryA }).backend)(HOST)
  for (const code of ['ENOTFOUND', 'ENODATA']) {
    assert.equal(await answer(async () => { throw dnsError(code) }), 'unknown', code)
  }
  for (const code of ['ETIMEOUT', 'EREFUSED', 'ESERVFAIL', 'ECONNREFUSED', 'ECANCELLED']) {
    assert.equal(await answer(async () => { throw dnsError(code) }), 'unavailable', code)
  }
  assert.equal(await answer(async () => { throw new Error('ohne Code') }), 'unavailable')
  assert.equal(await answer(async () => { throw null }), 'unavailable')
  assert.equal(await answer(async () => []), 'unknown', 'leere Antwort')
  assert.equal(await answer(async () => ['198.51.100.7']), 'known')
})

test('tunnel-dns: Nameserver nicht zu ermitteln -> unavailable, beim nächsten Mal neuer Versuch', async () => {
  let fail = true
  const f = fake({
    resolveNs: async () => {
      if (fail) throw dnsError('ETIMEOUT')
      return ['ns1.example.net']
    }
  })
  const probe = createTunnelDnsProbe(f.backend)
  assert.equal(await probe(HOST), 'unavailable')
  assert.equal(f.direct.length, 0)
  fail = false
  assert.equal(await probe(HOST), 'known')
  assert.deepEqual(f.direct[0].servers, ['192.0.2.1', '2001:db8::1'])

  // Nameserver ohne jede Adresse zählen wie ein Fehler.
  const none = createTunnelDnsProbe(fake({ resolve4: async () => [], resolve6: async () => { throw dnsError('ENODATA') } }).backend)
  assert.equal(await none(HOST), 'unavailable')
})

test('tunnel-dns: nur IPv4 oder nur IPv6 reicht', async () => {
  const only4 = fake({ resolve6: async () => { throw dnsError('ENODATA') } })
  assert.equal(await createTunnelDnsProbe(only4.backend)(HOST), 'known')
  assert.deepEqual(only4.direct[0].servers, ['192.0.2.1', '192.0.2.2'])
  const only6 = fake({ resolve4: async () => { throw dnsError('ETIMEOUT') } })
  assert.equal(await createTunnelDnsProbe(only6.backend)(HOST), 'known')
  assert.deepEqual(only6.direct[0].servers, ['2001:db8::1', '2001:db8::2'])
})

test('tunnel-dns: antworten die Nameserver nicht, werden ihre Adressen neu ermittelt', async () => {
  let dead = true
  let lookups = 0
  const f = fake({
    resolveNs: async () => {
      lookups++
      return ['ns1.example.net']
    },
    queryA: async () => {
      if (dead) throw dnsError('ETIMEOUT')
      return ['198.51.100.7']
    }
  })
  const probe = createTunnelDnsProbe(f.backend)
  assert.equal(await probe(HOST), 'unavailable')
  assert.equal(lookups, 1)
  dead = false
  assert.equal(await probe(HOST), 'known')
  assert.equal(lookups, 2)
  assert.equal(await probe(HOST), 'known')
  assert.equal(lookups, 2, 'nach einer Antwort bleiben die Adressen gemerkt')
})

test('tunnel-dns: gleichzeitige Abfragen ermitteln die Nameserver nur einmal', async () => {
  let lookups = 0
  const f = fake({
    resolveNs: async () => {
      lookups++
      await new Promise((r) => setTimeout(r, 5))
      return ['ns1.example.net']
    }
  })
  const probe = createTunnelDnsProbe(f.backend)
  assert.deepEqual(await Promise.all([probe(HOST), probe(HOST), probe(HOST)]), ['known', 'known', 'known'])
  assert.equal(lookups, 1)
})

test('tunnel-dns: fremde Namen gehen nicht an die Nameserver', async () => {
  const f = fake()
  const probe = createTunnelDnsProbe(f.backend)
  for (const name of ['example.com', 'trycloudflare.com', 'a.b.trycloudflare.com', 'trycloudflare.com.example.com', 'xtrycloudflare.com', '']) {
    assert.equal(await probe(name), 'unavailable', name)
  }
  assert.equal(f.system.length, 0)
  assert.equal(f.direct.length, 0)
  assert.equal(await probe('Alpha-Beta-Gamma.TryCloudflare.com'), 'known')
  assert.equal(f.direct[0].hostname, HOST)
})
