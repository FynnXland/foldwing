/**
 * Arbeitsbereiche der App. Die Kopfzeile baut ihren Umschalter aus dieser Liste und
 * zeigt ihn erst ab zwei Einträgen. Strg+1 bis Strg+9 wählen die Bereiche der Reihe nach.
 *
 * Neuer Bereich: hier eintragen und in App.tsx die Ansicht dazu rendern; `inboxCount`
 * (Zähler am Reiter) kommt von dort.
 */
export type AreaId = 'shares' | 'inbox'

/** Alles, was die App anzeigen kann: die Bereiche plus die Einstellungen. */
export type View = AreaId | 'settings'

export interface Area {
  id: AreaId
  label: string
}

export const AREAS: Area[] = [
  { id: 'shares', label: 'Teilen' },
  { id: 'inbox', label: 'Empfangen' }
]

/** Die Bereiche, die gerade zu sehen sind: „Empfangen“ fehlt, wenn der Briefkasten abgeschaltet ist. */
export function visibleAreas(inboxOff: boolean): Area[] {
  return inboxOff ? AREAS.filter((a) => a.id !== 'inbox') : AREAS
}
