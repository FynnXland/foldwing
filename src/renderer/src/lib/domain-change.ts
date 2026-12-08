/**
 * Dieselbe Normalisierung wie `normalizeBaseUrl()` im Main-Prozess (src/main/links.ts),
 * damit der Renderer erkennt, ob „Speichern“ die Adresse wirklich ändert.
 * tests/domain-change.test.ts hält beide gleich.
 */
export function normalizeBaseUrl(input: string): string | null {
  const v = String(input ?? '').trim()
  if (!v) return ''
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`
  try {
    const u = new URL(withScheme)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    if (u.username || u.password || u.search || u.hash || !u.hostname.includes('.')) return null
    return (u.origin + u.pathname).replace(/\/+$/, '')
  } catch {
    return null
  }
}

/**
 * Ändert „Speichern“ im Domain-Betrieb die Adresse, auf die verschickte Links zeigen?
 * Nur dann braucht es eine Rückfrage. Eine ungültige Eingabe lehnt der Main-Prozess ab,
 * sie verschiebt also nichts.
 */
export function movesDomainLinks(
  current: { mode: string; publicBaseUrl: string },
  input: string,
  activeShares: number
): boolean {
  if (current.mode !== 'domain' || activeShares <= 0 || !current.publicBaseUrl) return false
  const next = normalizeBaseUrl(input)
  return next !== null && next !== current.publicBaseUrl
}
