/**
 * Arbeitsbereiche der App. Die Kopfzeile baut ihren Umschalter aus dieser Liste und
 * zeigt ihn erst ab zwei Einträgen. Strg+1 bis Strg+9 wählen die Bereiche der Reihe nach.
 *
 * Neuer Bereich: hier eintragen, in App.tsx die Ansicht dazu rendern und `inboxCount`
 * (Zähler am Reiter) von dort durchreichen. Beispiel:
 *   { id: 'inbox', label: 'Empfangen' }
 */
export type AreaId = 'shares' | 'inbox'

/** Alles, was die App anzeigen kann: die Bereiche plus die Einstellungen. */
export type View = AreaId | 'settings'

export interface Area {
  id: AreaId
  label: string
}

export const AREAS: Area[] = [{ id: 'shares', label: 'Teilen' }]
