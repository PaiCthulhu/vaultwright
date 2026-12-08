'use client'

import { useEffect, useMemo, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { BuildGraph } from '@/builder/types'
import { graphStylesheet, readGraphColors, restyleGraph, watchGraphTheme, type GraphSizes } from '@/lib/graph-theme'
import type cytoscape from 'cytoscape'

const SIZES: GraphSizes = { node: 10, current: 16, font: 7, currentFont: 9, labelMargin: 3, labelWidth: 80 }

interface GraphCanvasProps {
  slug: string
  graphData: BuildGraph
  currentPath: string
}

export function GraphCanvas({ slug, graphData, currentPath }: GraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cyRef = useRef<any>(null)
  const router = useRouter()
  const { t } = useI18n()

  // Compute the local neighborhood around the current page.
  const local = useMemo(() => {
    const hasNode = graphData.nodes.some(n => n.id === currentPath)
    if (!hasNode) return null

    // First-degree neighbors (either direction).
    const firstDegree = new Set<string>()
    for (const e of graphData.edges) {
      if (e.source === currentPath) firstDegree.add(e.target)
      if (e.target === currentPath) firstDegree.add(e.source)
    }

    if (firstDegree.size === 0) return null

    // Obsidian-style local graph: just the current node and its direct
    // neighbors (who points to it + who it points to).
    const visible = new Set<string>([currentPath, ...firstDegree])

    const nodes = graphData.nodes.filter(n => visible.has(n.id))
    const edges = graphData.edges.filter(e => visible.has(e.source) && visible.has(e.target))

    return { nodes, edges }
  }, [graphData, currentPath])

  useEffect(() => {
    if (!containerRef.current || !local) return

    // Keep the cytoscape viewport in sync when the panel is resized (the
    // container changes size without a window resize, which cytoscape ignores).
    // resize() re-measures the canvas keeping pan/zoom; center() re-anchors the
    // small local graph so it stays roughly in place instead of drifting/clipping.
    let observer: ResizeObserver | null = null

    const elements = [
      ...local.nodes.map(n => ({
        data: {
          id: n.id,
          label: n.label,
          current: n.id === currentPath ? 1 : 0,
        },
      })),
      ...local.edges.map(e => ({
        data: { id: `${e.source}--${e.target}`, source: e.source, target: e.target },
      })),
    ]

    import('cytoscape').then(({ default: cytoscape }) => {
      if (!containerRef.current) return

      if (cyRef.current) cyRef.current.destroy()

      cyRef.current = cytoscape({
        container: containerRef.current,
        elements,
        // As cores são lidas aqui, e não no começo do efeito: nesta hora a classe do tema já está no
        // documento (ver `watchGraphTheme`).
        style: graphStylesheet(readGraphColors(), SIZES) as unknown as cytoscape.StylesheetJson,
        layout: {
          // Deterministic layout: current node centered, neighbors around it.
          // (cose is force-directed and rearranges differently on each load.)
          name: 'concentric',
          animate: false,
          concentric: (n: { data: (k: string) => unknown }) =>
            (n.data('current') as number) > 0 ? 2 : 1,
          levelWidth: () => 1,
          minNodeSpacing: 28,
          spacingFactor: 1.1,
        } as unknown as cytoscape.LayoutOptions,
      })

      cyRef.current.on('tap', 'node', (event: { target: { id: () => string } }) => {
        const id = event.target.id()
        router.push(`/vault/${slug}/${id.split('/').map(encodeURIComponent).join('/')}`)
      })

      observer = new ResizeObserver(() => {
        const cy = cyRef.current
        if (!cy) return
        cy.resize()
        cy.center()
      })
      observer.observe(containerRef.current)
    })

    return () => {
      observer?.disconnect()
      if (cyRef.current) {
        cyRef.current.destroy()
        cyRef.current = null
      }
    }
  }, [local, currentPath, slug, router])

  // Troca de tema: só o estilo muda. O layout, o zoom e a posição ficam como estão.
  useEffect(() => watchGraphTheme(() => restyleGraph(cyRef.current, SIZES)), [])

  if (!local) {
    return (
      <div className="flex h-full items-center justify-center p-4">
        <p className="text-[0.8rem]" style={{ color: 'var(--text-muted)' }}>
          {t('graph.noConnections')}
        </p>
      </div>
    )
  }

  return <div ref={containerRef} className="graph-canvas" />
}
