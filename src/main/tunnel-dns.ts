/**
 * DNS-Startsignal für den Quick Tunnel – elektronfrei (getestet in
 * tests/tunnel-dns.test.ts).
 *
 * Eine frische Quick-Tunnel-Adresse steht erst nach ein paar Sekunden im DNS. Fragt
 * die App vorher über den Resolver des Systems, merkt sich Windows das „gibt es
 * nicht“ fünf Sekunden lang, und der Selbsttest in relay.ts läuft so lange gegen
 * diesen Eintrag. Deshalb geht die Frage hier direkt an die Nameserver der Zone
 * trycloudflare.com. Deren Adressen kommen einmal über die DNS-Server des Systems
 * und bleiben gemerkt; der Name des Tunnels selbst geht nie an das System.
 *
 * Nach außen geht dabei nur, was der Abruf danach ohnehin verrät: der Name des
 * eigenen Tunnels, an Cloudflares DNS.
 */
import { promises as dns } from 'dns'
import type { DnsProbeResult } from './relay'

/** Zone der Quick Tunnel. Andere Namen fragt die Probe nicht ab. */
export const TUNNEL_ZONE = 'trycloudflare.com'
/** Zeitlimit je Nameserver bei der Frage nach dem Tunnel-Namen. */
export const ZONE_QUERY_TIMEOUT_MS = 400
/** Zeitlimit je DNS-Server des Systems beim Ermitteln der Nameserver. */
export const ZONE_LOOKUP_TIMEOUT_MS = 1_000
/** Von so vielen Nameservern der Zone werden Adressen geholt. */
const MAX_ZONE_SERVERS = 2

/** Die DNS-Zugriffe, in Tests ersetzbar. */
export interface DnsBackend {
  /** Namen der Nameserver einer Zone, über die DNS-Server des Systems. */
  resolveNs(zone: string): Promise<string[]>
  /** IPv4-Adressen eines Nameservers, über die DNS-Server des Systems. */
  resolve4(name: string): Promise<string[]>
  /** IPv6-Adressen eines Nameservers, über die DNS-Server des Systems. */
  resolve6(name: string): Promise<string[]>
  /** A-Abfrage direkt an die genannten Server, am System vorbei. */
  queryA(servers: string[], hostname: string): Promise<string[]>
}

/** Fehlercodes, die „diesen Namen gibt es (noch) nicht“ bedeuten. */
const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA'])

/** Echte Abfragen über Node. Kurze Zeitlimits, ein Versuch je Server. */
export function nodeDnsBackend(): DnsBackend {
  const system = (): dns.Resolver => new dns.Resolver({ timeout: ZONE_LOOKUP_TIMEOUT_MS, tries: 1 })
  let direct: { key: string; resolver: dns.Resolver } | null = null
  return {
    resolveNs: (zone) => system().resolveNs(zone),
    resolve4: (name) => system().resolve4(name),
    resolve6: (name) => system().resolve6(name),
    queryA: (servers, hostname) => {
      const key = servers.join(',')
      if (direct?.key !== key) {
        const resolver = new dns.Resolver({ timeout: ZONE_QUERY_TIMEOUT_MS, tries: 1 })
        resolver.setServers(servers)
        direct = { key, resolver }
      }
      return direct.resolver.resolve4(hostname)
    }
  }
}

/** Adressen der Nameserver einer Zone: je Server die erste IPv4- und IPv6-Adresse. */
async function zoneServerAddresses(backend: DnsBackend, zone: string): Promise<string[]> {
  const names = (await backend.resolveNs(zone)).slice(0, MAX_ZONE_SERVERS)
  const first = async (lookup: Promise<string[]>): Promise<string[]> => {
    try {
      return (await lookup).slice(0, 1)
    } catch {
      return []
    }
  }
  const [v4, v6] = await Promise.all([
    Promise.all(names.map((n) => first(backend.resolve4(n)))),
    Promise.all(names.map((n) => first(backend.resolve6(n))))
  ])
  const addrs = [...v4.flat(), ...v6.flat()]
  if (addrs.length === 0) throw new Error('Keine Adresse für die Nameserver gefunden.')
  return addrs
}

/**
 * Liefert die Funktion für `RelayDeps.dnsProbe`: fragt die Nameserver der Zone, ob
 * der Name des Tunnels schon bekannt ist. Wirft nie.
 */
export function createTunnelDnsProbe(
  backend: DnsBackend = nodeDnsBackend(),
  zone: string = TUNNEL_ZONE
): (hostname: string) => Promise<DnsProbeResult> {
  let servers: Promise<string[]> | null = null

  return async (hostname) => {
    // Nur Namen direkt in der Zone – nichts anderes geht an diese Nameserver.
    const name = hostname.toLowerCase()
    if (!name.endsWith(`.${zone}`) || name.slice(0, -zone.length - 1).includes('.')) return 'unavailable'

    const wanted = (servers ??= zoneServerAddresses(backend, zone))
    let addrs: string[]
    try {
      addrs = await wanted
    } catch {
      // Beim nächsten Mal neu versuchen, das Netz kann inzwischen ein anderes sein.
      if (servers === wanted) servers = null
      return 'unavailable'
    }
    try {
      return (await backend.queryA(addrs, name)).length > 0 ? 'known' : 'unknown'
    } catch (e) {
      if (NO_RECORD.has(String((e as NodeJS.ErrnoException | null)?.code))) return 'unknown'
      // Antwortet keiner der Server, können ihre Adressen veraltet sein: neu ermitteln.
      if (servers === wanted) servers = null
      return 'unavailable'
    }
  }
}
