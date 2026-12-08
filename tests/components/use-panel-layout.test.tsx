// @vitest-environment jsdom
// O layout dos painéis mora no localStorage, lido como store externo: o servidor e a hidratação veem
// "nada lido ainda" (larguras do viewport fixo, `hydrated` falso), e o valor guardado chega em seguida.
import React from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { renderHook, cleanup, act } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { hydrateRoot } from 'react-dom/client'
import { usePanelLayout } from '@/components/viewer/usePanelLayout'
import { defaultLayout, PANEL_LAYOUT_KEY, PANEL_MAX_WIDTH, PANEL_MIN_WIDTH, type PanelLayout } from '@/lib/panel-layout'

const stored = () => JSON.parse(window.localStorage.getItem(PANEL_LAYOUT_KEY) ?? 'null') as PanelLayout | null
const store = (layout: Partial<PanelLayout>) => window.localStorage.setItem(PANEL_LAYOUT_KEY, JSON.stringify(layout))

const CUSTOM: PanelLayout = { sidebarWidth: 300, graphWidth: 410, sidebarCollapsed: true, graphCollapsed: false }

// Um localStorage de memória: do Node 25 em diante o Node tem um `localStorage` global próprio, que
// esconde o do jsdom (e vale `undefined` sem um arquivo configurado).
function memoryStorage(): Storage {
  const items = new Map<string, string>()
  return {
    get length() { return items.size },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (i) => [...items.keys()][i] ?? null,
    removeItem: (key) => { items.delete(key) },
    setItem: (key, value) => { items.set(key, String(value)) },
  }
}

beforeEach(() => vi.stubGlobal('localStorage', memoryStorage()))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('usePanelLayout', () => {
  it('sem nada guardado, deriva do viewport real e guarda', () => {
    const { result } = renderHook(() => usePanelLayout())
    expect(result.current.hydrated).toBe(true)
    expect(result.current.layout).toEqual(defaultLayout(window.innerWidth))
    expect(stored()).toEqual(defaultLayout(window.innerWidth))
  })

  it('lê o layout guardado', () => {
    store(CUSTOM)
    const { result } = renderHook(() => usePanelLayout())
    expect(result.current.hydrated).toBe(true)
    expect(result.current.layout).toEqual(CUSTOM)
  })

  // Regravado inteiro: sem isso as larguras seriam recalculadas do viewport a cada montagem.
  it.each([
    ['ilegível', '{not json', {}],
    ['incompleto', '{"sidebarCollapsed":true}', { sidebarCollapsed: true }],
  ])('valor guardado %s: completa com o layout do viewport e regrava', (_name, raw, kept) => {
    window.localStorage.setItem(PANEL_LAYOUT_KEY, raw)
    const { result } = renderHook(() => usePanelLayout())
    const expected = { ...defaultLayout(window.innerWidth), ...kept }
    expect(result.current.layout).toEqual(expected)
    expect(stored()).toEqual(expected)
  })

  it('valor guardado inteiro não é regravado', () => {
    store(CUSTOM)
    const setItem = vi.spyOn(window.localStorage, 'setItem')
    renderHook(() => usePanelLayout())
    expect(setItem).not.toHaveBeenCalled()
  })

  // O jsdom tem `window`: isto prova que o render do servidor usa o snapshot do servidor, não que
  // ele não toca em `window`.
  it('no servidor: larguras do viewport fixo e `hydrated` falso, mesmo com layout guardado', () => {
    store(CUSTOM)
    function Probe() {
      const { layout, hydrated } = usePanelLayout()
      return <output>{JSON.stringify({ layout, hydrated })}</output>
    }
    const host = document.createElement('div')
    host.innerHTML = renderToString(<Probe />)
    expect(JSON.parse(host.textContent!)).toEqual({ layout: defaultLayout(1920), hydrated: false })
  })

  it('hidratação: começa como no servidor e chega ao layout guardado, sem erro', async () => {
    store(CUSTOM)
    function Probe() {
      const { layout, hydrated } = usePanelLayout()
      return <output>{JSON.stringify({ layout, hydrated })}</output>
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    let root: ReturnType<typeof hydrateRoot> | undefined
    try {
      host.innerHTML = renderToString(<Probe />)
      const onRecoverableError = vi.fn()
      await act(async () => {
        root = hydrateRoot(host, <React.StrictMode><Probe /></React.StrictMode>, { onRecoverableError })
      })
      expect(onRecoverableError).not.toHaveBeenCalled()
      expect(errors).not.toHaveBeenCalled()
      expect(JSON.parse(host.textContent!)).toEqual({ layout: CUSTOM, hydrated: true })
    } finally {
      await act(async () => root?.unmount())
      host.remove()
      errors.mockRestore()
    }
  })

  it('as larguras mudam, ficam dentro dos limites e são guardadas', () => {
    store(CUSTOM)
    const { result } = renderHook(() => usePanelLayout())
    act(() => result.current.setSidebarWidth(250.4))
    expect(result.current.layout).toEqual({ ...CUSTOM, sidebarWidth: 250 })
    expect(stored()).toEqual({ ...CUSTOM, sidebarWidth: 250 })

    act(() => result.current.setGraphWidth(9999))
    expect(result.current.layout.graphWidth).toBe(PANEL_MAX_WIDTH)
    act(() => result.current.setSidebarWidth(1))
    expect(result.current.layout.sidebarWidth).toBe(PANEL_MIN_WIDTH)
    expect(stored()).toEqual({ ...CUSTOM, sidebarWidth: PANEL_MIN_WIDTH, graphWidth: PANEL_MAX_WIDTH })
  })

  it('recolher e expandir cada painel, guardando', () => {
    const { result } = renderHook(() => usePanelLayout())
    act(() => result.current.toggleSidebarCollapsed())
    expect(result.current.layout.sidebarCollapsed).toBe(true)
    act(() => result.current.toggleGraphCollapsed())
    expect(result.current.layout.graphCollapsed).toBe(true)
    expect(stored()).toMatchObject({ sidebarCollapsed: true, graphCollapsed: true })
    act(() => result.current.toggleSidebarCollapsed())
    expect(result.current.layout.sidebarCollapsed).toBe(false)
    expect(stored()).toMatchObject({ sidebarCollapsed: false, graphCollapsed: true })
  })

  it('as funções são estáveis entre renders', () => {
    const { result, rerender } = renderHook(() => usePanelLayout())
    const first = result.current
    act(() => first.setSidebarWidth(260))
    rerender()
    expect(result.current.setSidebarWidth).toBe(first.setSidebarWidth)
    expect(result.current.setGraphWidth).toBe(first.setGraphWidth)
    expect(result.current.toggleSidebarCollapsed).toBe(first.toggleSidebarCollapsed)
    expect(result.current.toggleGraphCollapsed).toBe(first.toggleGraphCollapsed)
  })

  it('duas instâncias veem a mesma mudança', () => {
    const a = renderHook(() => usePanelLayout())
    const b = renderHook(() => usePanelLayout())
    act(() => a.result.current.setGraphWidth(333))
    expect(b.result.current.layout.graphWidth).toBe(333)
  })

  it('mudança feita em outra aba (evento `storage`) chega ao layout', () => {
    const { result } = renderHook(() => usePanelLayout())
    act(() => {
      store(CUSTOM)
      window.dispatchEvent(new StorageEvent('storage', { key: PANEL_LAYOUT_KEY }))
    })
    expect(result.current.layout).toEqual(CUSTOM)
  })
})
