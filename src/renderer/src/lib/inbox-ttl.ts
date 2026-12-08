const DAY = 24 * 3_600_000

/** Die Laufzeiten, die der Main-Prozess für einen Briefkasten annimmt (inbox-policy, INBOX_TTL_CHOICES_MS). */
const CHOICES = [DAY, 7 * DAY, 30 * DAY]

/**
 * Laufzeit für „Neuer Link“: dieselbe wie bei der Anlage des Briefkastens. `null` heißt
 * „bis du schließt“. Passt der Abstand zu keiner Wahl (alte Daten), bleibt es beim
 * Standard des Main-Prozesses (`undefined`).
 */
export function renewTtl(b: { createdAt: number; expiresAt: number | null }): number | null | undefined {
  if (b.expiresAt === null) return null
  const ttl = b.expiresAt - b.createdAt
  return CHOICES.includes(ttl) ? ttl : undefined
}
