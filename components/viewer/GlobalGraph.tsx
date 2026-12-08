'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { BuildGraph } from '@/builder/types'
import { graphStylesheet, readGraphColors, restyleGraph, watchGraphTheme, type GraphSizes } from '@/lib/graph-theme'
import type cytoscape from 'cytoscape'

const SIZES: GraphSizes = { node: 8, current: 14, font: 5, currentFont: 8, labelMargin: 2, labelWidth: 60 }

interface GlobalGraphProps {
  slug: string
  graphData: BuildGraph
  currentPath: string
  onClose: () => void
}

export function GlobalGraph({ slug, graphData, currentPath, onClose }: GlobalGraphProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cyRef = useRef<any>(null)
  const router = useRouter()
  const { t } = useI18n()
  const [loading, setLoading] = useState(true)

  // Keep the latest onClose without making it an effect dependency — otherwise
  // every parent re-render (e.g. resizing the sidebar) would pass a new function
  // reference and rebuild the whole graph from scratch (expensive cose relayout).
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  })

  useEffect(() => {
    if (!containerRef.current) return

    setLoading(true)

    const elements = [
      ...graphData.nodes.map(n => ({
        data: {
          id: n.id,
          label: n.label,
          current: n.id === currentPath ? 1 : 0,
        },
      })),
      ...graphData.edges.map(e => ({
        data: { id: `${e.source}--${e.target}`, source: e.source, target: e.target },
      })),
    ]

    let cancelled = false
    let raf1 = 0
    let raf2 = 0
    let observer: ResizeObserver | null = null

    function build() {
      import('cytoscape').then(({ default: cytoscape }) => {
      if (cancelled || !containerRef.current) return

      if (cyRef.current) cyRef.current.destroy()

      cyRef.current = cytoscape({
        container: containerRef.current,
        elements,
        // As cores são lidas aqui, e não no começo do efeito: nesta hora a classe do tema já está no
        // documento (ver `watchGraphTheme`).
        style: graphStylesheet(readGraphColors(), SIZES) as unknown as cytoscape.StylesheetJson,
        layout: {
          // Force-directed layout for the full graph. Non-deterministic per run,
          // but acceptable for an explicit global view (not the local graph).
          name: 'cose',
          animate: false,
          randomize: false,
          nodeRepulsion: 8000,
          idealEdgeLength: 60,
          gravity: 0.4,
          numIter: 1000,
        } as unknown as cytoscape.LayoutOptions,
      })

      // Fit the whole graph into the viewport once laid out.
      cyRef.current.fit(undefined, 30)

      // Layout (cose with animate:false) is synchronous and has completed by now;
      // the fit has been applied — reveal the graph and drop the loading overlay.
      if (!cancelled) setLoading(false)

      cyRef.current.on('tap', 'node', (event: { target: { id: () => string } }) => {
        const id = event.target.id()
        onCloseRef.current()
        router.push(`/vault/${slug}/${id.split('/').map(encodeURIComponent).join('/')}`)
      })

      // Sidebar/panel resizes change the container width without a window
      // resize. Re-measure + re-center the camera (the same trick as the local
      // graph) WITHOUT recomputing the layout.
      observer = new ResizeObserver(() => {
        const cy = cyRef.current
        if (!cy) return
        cy.resize()
        cy.center()
      })
      observer.observe(containerRef.current)
      })
    }

    // cytoscape is likely already cached (from the local graph), so import()
    // resolves in a microtask and the synchronous cose layout would block before
    // the browser paints the loading overlay. Defer the heavy work two frames so
    // the "Carregando N nós…" overlay paints first.
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(build)
    })

    return () => {
      cancelled = true
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      observer?.disconnect()
      if (cyRef.current) {
        cyRef.current.destroy()
        cyRef.current = null
      }
    }
  }, [graphData, currentPath, slug, router])

  // Troca de tema: só o estilo muda, sem pagar outro layout de força.
  useEffect(() => watchGraphTheme(() => restyleGraph(cyRef.current, SIZES)), [])

  return (
    <div className="global-graph" style={{ position: 'relative' }}>
      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
      {loading && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--text-muted)',
            fontSize: '1.1rem',
            pointerEvents: 'none',
          }}
        >
          {t('graph.loading', { count: graphData.nodes.length })}
        </div>
      )}
    </div>
  )
}
