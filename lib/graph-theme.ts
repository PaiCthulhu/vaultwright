// As cores e o estilo dos dois grafos (o local e o geral). O cytoscape desenha num canvas e não
// entende variável CSS, então as cores são lidas dos tokens do documento e entregues prontas.

export interface GraphColors {
  /** A nota aberta: o centro dourado. */
  accent: string
  /** As outras notas, na cor dos links. */
  node: string
  /** As ligações, na cor das nervuras do símbolo. */
  edge: string
  /** Os rótulos e a borda da nota aberta. */
  text: string
}

export interface GraphSizes {
  node: number
  current: number
  font: number
  currentFont: number
  labelMargin: number
  labelWidth: number
}

/** Os tokens do tema que está no documento agora. O valor de reserva é o do tema escuro. */
export function readGraphColors(): GraphColors {
  const styles = getComputedStyle(document.documentElement)
  const token = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback
  return {
    accent: token('--accent', '#e3b85c'),
    node: token('--link', '#aebbf2'),
    edge: token('--mark-rib', '#5a6496'),
    text: token('--text', '#ece8dd'),
  }
}

/** A folha de estilo do cytoscape para essas cores. Só valores simples: ela também vai por `fromJson`. */
export function graphStylesheet(colors: GraphColors, sizes: GraphSizes) {
  return [
    {
      selector: 'node',
      style: {
        'background-color': colors.node,
        label: 'data(label)',
        // Sem aspas no nome: o cytoscape recusa a declaração inteira quando o valor traz aspas.
        'font-family': 'Alegreya Sans, sans-serif',
        color: colors.text,
        'font-size': `${sizes.font}px`,
        width: sizes.node,
        height: sizes.node,
        'text-valign': 'bottom',
        'text-margin-y': sizes.labelMargin,
        'text-wrap': 'ellipsis',
        'text-max-width': `${sizes.labelWidth}px`,
        opacity: 0.65,
      },
    },
    {
      selector: 'node[current > 0]',
      style: {
        'background-color': colors.accent,
        'border-color': colors.text,
        'border-width': 2,
        width: sizes.current,
        height: sizes.current,
        opacity: 1,
        'font-size': `${sizes.currentFont}px`,
      },
    },
    {
      selector: 'edge',
      style: {
        width: 1,
        'line-color': colors.edge,
        'curve-style': 'bezier',
        opacity: 0.5,
        'arrow-scale': 0.5,
        'target-arrow-shape': 'triangle',
        'target-arrow-color': colors.edge,
      },
    },
  ]
}

/**
 * Avisa quando o tema do documento muda, olhando a classe do `<html>`. Não usa o `resolvedTheme` do
 * next-themes: ele muda antes de a classe ser aplicada (o efeito do provider roda depois do efeito de
 * quem o consome), e quem lesse os tokens nessa hora pegaria as cores do tema anterior.
 */
export function watchGraphTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  return () => observer.disconnect()
}

interface Restylable {
  style(): { fromJson(json: unknown): { update(): void } }
}

/** Troca as cores de um grafo já desenhado, sem refazer o layout nem mexer no enquadramento. */
export function restyleGraph(cy: Restylable | null, sizes: GraphSizes): void {
  if (!cy) return
  cy.style().fromJson(graphStylesheet(readGraphColors(), sizes)).update()
}
