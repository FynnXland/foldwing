import { useCallback, useEffect, useRef, useState } from 'react'
import type { InboxList } from '../types'

export type InboxState =
  | { phase: 'loading' }
  /** Der Briefkasten ist abgeschaltet: der Bereich bleibt unsichtbar. */
  | { phase: 'off' }
  | { phase: 'error' }
  | { phase: 'ready'; list: InboxList }

/**
 * Hält die Liste der Briefkästen und holt sie neu, wenn der Main-Prozess etwas meldet.
 * `unseen` zählt Eingänge, die ankamen, während der Bereich nicht offen war.
 */
export function useInbox(areaOpen: boolean): {
  state: InboxState
  unseen: number
  refresh: () => Promise<void>
} {
  const [state, setState] = useState<InboxState>({ phase: 'loading' })
  const [unseen, setUnseen] = useState(0)
  const open = useRef(areaOpen)
  open.current = areaOpen

  const refresh = useCallback(async () => {
    try {
      const r = await window.foldwing.inboxList()
      if (r.ok) setState({ phase: 'ready', list: r })
      else setState(r.error === 'off' ? { phase: 'off' } : { phase: 'error' })
    } catch {
      setState({ phase: 'error' })
    }
  }, [])

  useEffect(() => {
    void refresh()
    const offChanged = window.foldwing.onInboxChanged(() => void refresh())
    const offReceived = window.foldwing.onInboxReceived((r) => {
      if (!open.current) setUnseen((n) => n + r.received + r.infected)
    })
    return () => {
      offChanged()
      offReceived()
    }
  }, [refresh])

  useEffect(() => {
    if (areaOpen) setUnseen(0)
  }, [areaOpen])

  return { state, unseen, refresh }
}
