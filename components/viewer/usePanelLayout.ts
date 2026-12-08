'use client'

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import {
  clampWidth,
  defaultLayout,
  parseLayout,
  serializeLayout,
  PANEL_LAYOUT_KEY,
  type PanelLayout,
} from '@/lib/panel-layout'
import { readStorage, subscribeStorage, writeStorage } from '@/lib/storage-store'

// Viewport used only for the deterministic first (SSR + pre-hydration) render.
// The real width and localStorage are read once the page has hydrated; until then the CSS
// percentage fallbacks (`var(--panel-w, 22%)`) keep the layout looking correct.
const SSR_VIEWPORT = 1920

export interface UsePanelLayout {
  layout: PanelLayout
  /** False until localStorage/viewport have been read on the client. */
  hydrated: boolean
  setSidebarWidth: (w: number) => void
  setGraphWidth: (w: number) => void
  toggleSidebarCollapsed: () => void
  toggleGraphCollapsed: () => void
}

// The stored layout is the state: localStorage is read as an external store, so the server's
// HTML and the hydration see "nothing read yet" (`undefined`) and the stored value arrives right
// after, with no effect copying it into React state.
function readStored(): string | null {
  return readStorage('local', PANEL_LAYOUT_KEY)
}

const notRead = () => undefined

function storeLayout(layout: PanelLayout): void {
  writeStorage('local', PANEL_LAYOUT_KEY, serializeLayout(layout))
}

function changeLayout(change: (layout: PanelLayout) => PanelLayout): void {
  storeLayout(change(parseLayout(readStored(), window.innerWidth)))
}

export function usePanelLayout(): UsePanelLayout {
  const stored = useSyncExternalStore<string | null | undefined>(subscribeStorage, readStored, notRead)
  const hydrated = stored !== undefined

  const layout = useMemo(
    () => (stored === undefined ? defaultLayout(SSR_VIEWPORT) : parseLayout(stored, window.innerWidth)),
    [stored],
  )

  // The layout in use is the one stored, whole: with nothing stored, or a stored value that is
  // unreadable or incomplete, the widths come from this viewport and are stored now, so a later
  // resize of the window doesn't move the panels under the user. What is written reads back as
  // the same layout, so this settles after one write.
  useEffect(() => {
    if (stored !== undefined && stored !== serializeLayout(layout)) storeLayout(layout)
  }, [stored, layout])

  const setSidebarWidth = useCallback((w: number) => {
    changeLayout((l) => ({ ...l, sidebarWidth: clampWidth(w) }))
  }, [])

  const setGraphWidth = useCallback((w: number) => {
    changeLayout((l) => ({ ...l, graphWidth: clampWidth(w) }))
  }, [])

  const toggleSidebarCollapsed = useCallback(() => {
    changeLayout((l) => ({ ...l, sidebarCollapsed: !l.sidebarCollapsed }))
  }, [])

  const toggleGraphCollapsed = useCallback(() => {
    changeLayout((l) => ({ ...l, graphCollapsed: !l.graphCollapsed }))
  }, [])

  return { layout, hydrated, setSidebarWidth, setGraphWidth, toggleSidebarCollapsed, toggleGraphCollapsed }
}
