import { useCallback, useEffect, useRef, useState } from 'react'
import { isCancelled, UploadRejected, uploadBundle, uploadShare, type UploadOptions } from './lib/upload'
import { BUNDLE_MIME } from './types'
import type { LinksInfo, LinkStatus, ServerInfo, ShareItem } from './types'
import { Header } from './components/Header'
import { ShareView } from './components/ShareView'
import { ReceiveView } from './components/ReceiveView'
import { useInbox } from './lib/use-inbox'
import { SettingsView } from './components/SettingsView'
import { TunnelBanner } from './components/TunnelBanner'
import { UpdateBanner } from './components/UpdateBanner'
import { RelayNotice } from './components/RelayNotice'
import { Icon } from './components/Icon'
import { visibleAreas, type View } from './areas'
import type { AppInfo, UpdateStatus } from './types'

type Theme = 'dark' | 'light'

const THEME_KEY = 'foldwing.theme'

/** Fensterfarbe je Thema, dieselbe wie --bg-base; die Windows-Knöpfe sitzen auf dieser Farbe. */
const BAR_COLORS = {
  dark: { color: '#0c0f13', symbolColor: '#eef1f5' },
  light: { color: '#f6f8fa', symbolColor: '#151a20' }
}
/** So lange gilt die Überblendung beim Themenwechsel (styles.css, data-theme-switching). */
const THEME_FADE_MS = 300

/**
 * Fehlertext für die Karte. Fehler aus dem Main-Prozess kommen über IPC mit
 * technischem Vorspann („Error invoking remote method …“), der fällt weg.
 */
function uploadError(err: unknown): string {
  const raw = String((err as Error)?.message ?? err ?? '')
  const text = raw.replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '').trim()
  return text || 'Das Teilen hat nicht geklappt. Versuch es noch einmal.'
}

/** Alle blob-URLs eines Eintrags freigeben, auch die der Dateien einer Sammlung. */
function revokePreviews(item: ShareItem): void {
  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
  for (const f of item.files ?? []) if (f.previewUrl) URL.revokeObjectURL(f.previewUrl)
}

export default function App(): JSX.Element {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      const ls = localStorage.getItem(THEME_KEY)
      if (ls === 'dark' || ls === 'light') return ls
    } catch {
      /* localStorage gesperrt */
    }
    // localStorage verloren (z. B. nach Absturz/Kill) -> aus der robusten Config holen.
    try {
      return window.foldwing.getUiPrefs().theme
    } catch {
      return 'light'
    }
  })
  const [view, setView] = useState<View>('shares')
  const [items, setItems] = useState<ShareItem[]>([])
  const [server, setServer] = useState<ServerInfo | null>(null)
  const [links, setLinks] = useState<LinksInfo | null>(null)
  const [linkStatus, setLinkStatus] = useState<LinkStatus | null>(null)
  const [update, setUpdate] = useState<UpdateStatus | null>(null)
  const [about, setAbout] = useState<AppInfo | null>(null)
  // Hinweis zum ersten Internet-Link mit Esc weggeklickt: Leiste erinnert daran.
  const [noticeHidden, setNoticeHidden] = useState(false)
  // Der Hinweis zum Internet-Link auf Wunsch aus dem Bereich „Empfangen“.
  const [relayAsked, setRelayAsked] = useState(false)
  const inbox = useInbox(view === 'inbox')
  const inboxOff = inbox.state.phase === 'off'
  const areas = visibleAreas(inboxOff)
  // Ist der Briefkasten abgeschaltet, während „Empfangen“ offen ist, geht es zurück zu „Teilen“.
  useEffect(() => {
    if (inboxOff && view === 'inbox') setView('shares')
  }, [inboxOff, view])

  useEffect(() => {
    void (async () => setAbout(await window.foldwing.appInfo()))()
  }, [])

  // Update-Status laden + live verfolgen (Hinweis-Leiste „Jetzt installieren").
  useEffect(() => {
    void (async () => setUpdate(await window.foldwing.updateGetStatus()))()
    return window.foldwing.onUpdateStatus(setUpdate)
  }, [])

  // Erstes Bild gezeichnet – nur für die Start-Messung im Main-Prozess.
  useEffect(() => {
    const id = requestAnimationFrame(() => requestAnimationFrame(() => window.foldwing.appReady()))
    return () => cancelAnimationFrame(id)
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem(THEME_KEY, theme)
    } catch {
      /* die Config hält es auch */
    }
    // Zusätzlich robust in der Config sichern (überlebt localStorage-Verlust).
    try {
      window.foldwing.setUiPrefs({ theme })
    } catch {
      /* Bridge (noch) nicht da – localStorage genügt dann */
    }
    // Nativen Fenster-Schaltflächen (Minimieren/Maximieren/Schließen) an die Optik anpassen.
    window.foldwing.setTitleBarOverlay(BAR_COLORS[theme])
  }, [theme])

  // Überblendung nur, solange das Thema wechselt; sonst bliebe jeder Hover 220 ms träge.
  const fadeTimer = useRef<number | undefined>(undefined)
  const changeTheme = useCallback((next: Theme) => {
    const root = document.documentElement
    root.dataset.themeSwitching = ''
    window.clearTimeout(fadeTimer.current)
    fadeTimer.current = window.setTimeout(() => delete root.dataset.themeSwitching, THEME_FADE_MS)
    setTheme(next)
  }, [])

  const refreshServer = useCallback(async () => {
    setServer(await window.foldwing.serverInfo())
  }, [])

  // Der Server ruht, solange nichts geteilt ist, und startet bei Bedarf von selbst –
  // Status live übernehmen.
  useEffect(() => window.foldwing.onServerChanged(setServer), [])

  // Beim Start: Serverinfo laden und vorhandene Freigaben als Verlauf einlesen.
  useEffect(() => {
    void refreshServer()
    void (async () => {
      const shares = await window.foldwing.listShares()
      setItems(
        // Älteste zuerst, wie neue Uploads angehängt werden – die Liste zeigt sie
        // umgekehrt, also die neueste oben (sonst stand nach einem Neustart die älteste oben).
        [...shares].sort((a, b) => a.createdAt - b.createdAt).map((s) => ({
          ...s,
          status: 'done' as const,
          progress: 1
        }))
      )
    })()
  }, [refreshServer])

  // Betriebsart der Links + Zustand laden und live verfolgen.
  const refreshLinks = useCallback(async () => {
    const info = await window.foldwing.linksGet()
    setLinks(info)
    setLinkStatus(info.status)
  }, [])
  useEffect(() => {
    void refreshLinks()
    return window.foldwing.onLinkStatus((s) => {
      setLinkStatus(s)
      // Bestätigung oder Moduswechsel kann auch aus einem anderen Weg kommen.
      setLinks((prev) => (prev ? { ...prev, status: s } : prev))
    })
  }, [refreshLinks])

  const handleLinksChanged = useCallback((info: LinksInfo) => {
    setLinks(info)
    setLinkStatus(info.status)
  }, [])

  // Neue Links für alle Freigaben (Betriebsart gewechselt, neue Geräte-ID).
  useEffect(
    () =>
      window.foldwing.onShareUrls((urls) => {
        const byId = new Map(urls.map((u) => [u.id, u.url]))
        setItems((prev) =>
          prev.map((it) => (byId.has(it.id) ? { ...it, url: byId.get(it.id) } : it))
        )
      }),
    []
  )

  const acceptRelay = useCallback(async () => {
    handleLinksChanged(await window.foldwing.linksAcceptRelay())
    setRelayAsked(false)
    void inbox.refresh()
  }, [handleLinksChanged, inbox])

  // Laufende Uploads, je lokaler Karten-ID; „Abbrechen“ in der Karte löst das Signal aus.
  const uploads = useRef(new Map<string, AbortController>())
  const track = (localId: string): AbortSignal => {
    const ctrl = new AbortController()
    uploads.current.set(localId, ctrl)
    return ctrl.signal
  }
  const untrack = (localId: string) => (): void => {
    uploads.current.delete(localId)
  }
  // Dateien fehlgeschlagener Uploads, damit „Noch einmal“ sie ohne neues Ablegen schickt.
  const retryFiles = useRef(new Map<string, File[]>())
  const uploadOptions = (localId: string): UploadOptions => ({
    signal: track(localId),
    // Ab hier arbeitet der Main-Prozess. Nur ein Virenscan dauert spürbar; ohne ihn bleibt
    // die Anzeige bei 100 %, statt für ein paar Millisekunden umzuspringen.
    onFinishing: () =>
      void window.foldwing
        .settingsGet()
        .then((s) => {
          if (s.scanUploads) patch(localId, { finishing: 'scan' })
        })
        .catch(() => undefined)
  })

  const patch = useCallback((id: string, p: Partial<ShareItem>) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...p } : it)))
  }, [])

  const handleUpload = useCallback(
    (input: FileList | File[]) => {
      const files = Array.from(input)
      if (files.length === 0) return

      const onFail =
        (localId: string) =>
        (err: unknown): void => {
          // Abgebrochen: Die Karte ist schon weg, es gibt nichts zu melden.
          if (isCancelled(err)) return
          const retryable = !(err instanceof UploadRejected)
          if (retryable) retryFiles.current.set(localId, files)
          patch(localId, {
            status: 'failed',
            error: uploadError(err),
            retryable,
            finishing: undefined
          })
        }

      // Eine Datei: klassische Einzelfreigabe – die Empfänger-Seite zeigt die volle Vorschau.
      if (files.length === 1) {
        const file = files[0]
        const localId = crypto.randomUUID()
        const isMedia = file.type.startsWith('image/') || file.type.startsWith('video/')
        const item: ShareItem = {
          id: localId,
          name: file.name,
          mime: file.type || 'application/octet-stream',
          size: file.size,
          createdAt: Date.now(),
          status: 'uploading',
          progress: 0,
          previewUrl: isMedia ? URL.createObjectURL(file) : undefined
        }
        setItems((prev) => [...prev, item])

        // Lokal in den eingebetteten Server streamen.
        uploadShare(file, (progress) => patch(localId, { progress }), uploadOptions(localId))
          .then((share) =>
            setItems((prev) =>
              prev.map((it) =>
                it.id === localId
                  ? {
                      ...it,
                      id: share.id,
                      url: share.url,
                      expiresAt: share.expiresAt,
                      status: 'done',
                      progress: 1
                    }
                  : it
              )
            )
          )
          .catch(onFail(localId))
          .finally(untrack(localId))
        return
      }

      // Mehrere Dateien: eine Sammlung, ein Link.
      const localId = crypto.randomUUID()
      const previews = files.map((f) =>
        f.type.startsWith('image/') || f.type.startsWith('video/')
          ? URL.createObjectURL(f)
          : undefined
      )
      const item: ShareItem = {
        id: localId,
        name: `${files.length} Dateien`,
        mime: BUNDLE_MIME,
        size: files.reduce((sum, f) => sum + f.size, 0),
        createdAt: Date.now(),
        status: 'uploading',
        progress: 0,
        files: files.map((f, i) => ({
          name: f.name,
          mime: f.type || 'application/octet-stream',
          size: f.size,
          previewUrl: previews[i]
        }))
      }
      setItems((prev) => [...prev, item])

      uploadBundle(files, (progress) => patch(localId, { progress }), uploadOptions(localId))
        .then((share) =>
          setItems((prev) =>
            prev.map((it) =>
              it.id === localId
                ? {
                    ...it,
                    id: share.id,
                    url: share.url,
                    expiresAt: share.expiresAt,
                    size: share.size,
                    status: 'done',
                    progress: 1,
                    // Die blob-URLs der Anzeige behalten, den Rest vom Server übernehmen.
                    files: (share.files ?? []).map((f, i) => ({
                      ...f,
                      previewUrl: previews[i]
                    }))
                  }
                : it
            )
          )
        )
        .catch(onFail(localId))
        .finally(untrack(localId))
    },
    [patch]
  )

  const handleDelete = useCallback(
    async (item: ShareItem) => {
      if (item.status === 'done') {
        try {
          const r = await window.foldwing.deleteShare(item.id)
          if (!r.ok) throw new Error()
        } catch {
          patch(item.id, { error: 'Löschen hat nicht geklappt. Versuch es noch einmal.' })
          return
        }
      }
      retryFiles.current.delete(item.id)
      revokePreviews(item) // Speicher freigeben
      setItems((prev) => prev.filter((it) => it.id !== item.id))
    },
    [patch]
  )

  // „Noch einmal“ nach einem Fehler: dieselben Dateien als neue Karte, oben in der Liste.
  const handleRetry = useCallback(
    (item: ShareItem) => {
      const files = retryFiles.current.get(item.id)
      if (!files) return
      retryFiles.current.delete(item.id)
      revokePreviews(item)
      setItems((prev) => prev.filter((it) => it.id !== item.id))
      handleUpload(files)
    },
    [handleUpload]
  )

  // Hochladen abbrechen: Signal setzen, Karte sofort entfernen. Aufräumen im Main-Prozess
  // (Teildatei verwerfen bzw. fertige Freigabe wieder löschen) erledigt upload.ts.
  const handleCancel = useCallback((item: ShareItem) => {
    uploads.current.get(item.id)?.abort()
    revokePreviews(item)
    setItems((prev) => prev.filter((it) => it.id !== item.id))
  }, [])

  const handleSetExpiry = useCallback(
    async (item: ShareItem, expiresAt: number | null) => {
      try {
        const r = await window.foldwing.setShareExpiry(item.id, expiresAt)
        if (!r.ok) throw new Error()
        patch(item.id, { expiresAt: r.share.expiresAt, error: undefined })
      } catch {
        patch(item.id, { error: 'Der Ablauf ließ sich nicht ändern. Versuch es noch einmal.' })
      }
    },
    [patch]
  )

  // Von außen ergänzte Freigaben (z. B. hochgeladener Screenshot) live aufnehmen.
  useEffect(() => {
    const unsub = window.foldwing.onShareAdded((share) =>
      setItems((prev) =>
        prev.some((it) => it.id === share.id)
          ? prev
          : [
              ...prev,
              {
                id: share.id,
                name: share.name,
                mime: share.mime,
                size: share.size,
                createdAt: share.createdAt,
                expiresAt: share.expiresAt,
                status: 'done',
                progress: 1,
                url: share.url,
                files: share.files
              }
            ]
      )
    )
    return unsub
  }, [])

  // Vom Server automatisch entfernte (abgelaufene) Freigaben aus der Liste nehmen.
  useEffect(() => {
    const unsub = window.foldwing.onSharesExpired((ids) =>
      setItems((prev) =>
        prev.filter((it) => {
          const gone = ids.includes(it.id)
          if (gone) revokePreviews(it)
          return !gone
        })
      )
    )
    return unsub
  }, [])

  // Ganzes Fenster als Ablageziel: beim Ziehen von Dateien zeigt eine Fläche, wo es hingeht.
  const [dragging, setDragging] = useState(false)
  useEffect(() => {
    let depth = 0
    const hasFiles = (e: DragEvent): boolean => !!e.dataTransfer?.types.includes('Files')
    const onEnter = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      depth++
      setDragging(true)
    }
    const onOver = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      e.preventDefault()
    }
    const onLeave = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (depth === 0) setDragging(false)
    }
    const onDrop = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth = 0
      setDragging(false)
      const files = e.dataTransfer?.files
      if (files?.length) {
        setView('shares')
        handleUpload(files)
      }
    }
    window.addEventListener('dragenter', onEnter)
    window.addEventListener('dragover', onOver)
    window.addEventListener('dragleave', onLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onEnter)
      window.removeEventListener('dragover', onOver)
      window.removeEventListener('dragleave', onLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [handleUpload])

  // Strg+1 … Strg+9 wählen die Bereiche, Strg+Komma die Einstellungen.
  const areasRef = useRef(areas)
  areasRef.current = areas
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
      if (e.key === ',') {
        e.preventDefault()
        setView('settings')
        return
      }
      const area = /^[1-9]$/.test(e.key) ? areasRef.current[Number(e.key) - 1] : undefined
      if (area) {
        e.preventDefault()
        setView(area.id)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Einstellungen, Abschnitt „Links“ (der Zustand in der Kopfzeile führt hierher).
  const openLinkSettings = useCallback(() => {
    setView('settings')
    requestAnimationFrame(() => document.getElementById('set-links')?.scrollIntoView({ block: 'start' }))
  }, [])

  return (
    <div className="app">
      <Header
        view={view}
        onNavigate={setView}
        linkStatus={linkStatus}
        onOpenLinkSettings={openLinkSettings}
        inboxCount={inbox.unseen}
        areas={areas}
      />
      <div className="app__scroll">
        <main className="app__main">
          <UpdateBanner
            status={update}
            releasesUrl={about?.releasesUrl ?? ''}
            onInstall={() => window.foldwing.updateInstall()}
          />
          {/* Im Ruhezustand (nichts geteilt, Server aus) gibt es nichts zu melden. */}
          {linkStatus && server?.running && (
            <TunnelBanner
              status={linkStatus}
              onOpenSettings={() => setView('settings')}
              noticeHidden={noticeHidden}
              onShowNotice={() => setNoticeHidden(false)}
            />
          )}
          {view === 'settings' ? (
            <SettingsView
              server={server}
              theme={theme}
              onSetTheme={changeTheme}
              links={links}
              linkStatus={linkStatus}
              onLinksChanged={handleLinksChanged}
              activeShares={items.filter((it) => it.status === 'done').length}
            />
          ) : view === 'inbox' ? (
            inbox.state.phase === 'ready' ? (
              <ReceiveView
                list={inbox.state.list}
                links={links}
                onRefresh={inbox.refresh}
                onShowRelayNotice={() => {
                  setNoticeHidden(false)
                  setRelayAsked(true)
                }}
              />
            ) : inbox.state.phase === 'error' ? (
              <p className="no-match">
                Der Briefkasten ließ sich nicht laden.{' '}
                <button className="textlink" onClick={() => void inbox.refresh()}>
                  Noch einmal versuchen
                </button>
              </p>
            ) : null
          ) : (
            <ShareView
              items={items}
              server={server}
              links={links}
              linkStatus={linkStatus}
              onOpenSettings={() => setView('settings')}
              onUpload={handleUpload}
              onDelete={handleDelete}
              onCancel={handleCancel}
              onRetry={handleRetry}
              onSetExpiry={handleSetExpiry}
            />
          )}
        </main>
      </div>
      {dragging && (
        <div className="dropveil" aria-hidden>
          <div className="dropveil__box">
            <Icon name="upload" size={28} />
            <span className="dropveil__title">Loslassen zum Teilen</span>
            <span className="dropveil__hint">Mehrere Dateien bekommen einen gemeinsamen Link.</span>
          </div>
        </div>
      )}
      {/* Vor der ersten Anmeldung beim Relay: kurzer Hinweis, erst „Okay“ meldet an. */}
      {links && ((linkStatus?.state === 'waiting' && !noticeHidden) || (relayAsked && !links.relayAccepted)) && (
        <RelayNotice
          rulesUrl={links.relayRulesUrl}
          privacyUrl={links.relayPrivacyUrl}
          onAccept={acceptRelay}
          onLater={() => {
            setNoticeHidden(true)
            setRelayAsked(false)
          }}
        />
      )}
    </div>
  )
}
