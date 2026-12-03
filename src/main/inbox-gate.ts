// Wann der Briefkasten läuft und ob der Hinweis dazu bestätigt ist. Rein, getestet in
// tests/inbox-gate.test.ts.

/**
 * Aktuelle Version des Hinweises beim ersten Einschalten der Annahme (Block H2 der
 * Rechtsprüfung). Nur erhöhen, wenn sich die Zusage ändert, nicht für Umformulierungen.
 */
export const INBOX_NOTICE_VERSION = 1

/** Gilt der Hinweis als bestätigt? Nur, wenn die gespeicherte Version aktuell ist. */
export function inboxNoticeAccepted(noticeVersion: number): boolean {
  return Number.isFinite(noticeVersion) && noticeVersion >= INBOX_NOTICE_VERSION
}

/** Notschalter `inbox.enabled`: aus = kein Briefkasten (kein Hook am Server, `inbox:*` antwortet „aus“). */
export function inboxEnabled(i: { configEnabled: boolean }): boolean {
  return i.configEnabled === true
}

/**
 * Muss die Ablage jetzt angelegt werden? Nur wenn der Briefkasten an ist UND es schon
 * Briefkästen auf der Platte gibt oder die Oberfläche ihn braucht. Sonst bleibt der
 * Speicher im Leerlauf frei und der Server hat keinen Hook (alle Briefkasten-Pfade 404).
 */
export function shouldCreateInboxStore(i: {
  enabled: boolean
  hasStoredInboxes: boolean
  requested: boolean
}): boolean {
  return i.enabled && (i.hasStoredInboxes || i.requested)
}
