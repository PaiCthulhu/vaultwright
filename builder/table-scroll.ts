import type { Element, ElementContent, Root } from 'hast'

const CLASSE = 'vault-table-scroll'

function ehCaixa(no: Root | Element): boolean {
  if (no.type !== 'element' || no.tagName !== 'div') return false
  const classes = no.properties.className
  return Array.isArray(classes) && classes.includes(CLASSE)
}

// Plugin rehype: põe cada `<table>` numa `<div class="vault-table-scroll">`, que rola na
// horizontal (globals.css). Uma tabela mais larga que o artigo rola dentro da própria caixa em vez
// de empurrar o painel para o lado, como as tabelas do Dataview (`.dv-table-scroll`). Uma tabela
// que já chega na caixa não ganha outra: um callout ou uma coluna renderiza o conteúdo com a
// chamada de dentro, e o HTML que ela devolve passa de novo por aqui no render de fora.
// Percorre a árvore à mão, com pilha explícita, como `rehypeSafeIds`.
export function rehypeTableScroll() {
  return (tree: Root): void => {
    const pilha: (Root | Element)[] = [tree]
    while (pilha.length > 0) {
      const pai = pilha.pop() as Root | Element
      const dentroDaCaixa = ehCaixa(pai)
      const filhos = pai.children as ElementContent[]
      for (let i = 0; i < filhos.length; i++) {
        const filho = filhos[i]
        if (filho.type !== 'element') continue
        if (filho.tagName === 'table' && !dentroDaCaixa) {
          filhos[i] = {
            type: 'element',
            tagName: 'div',
            properties: { className: [CLASSE] },
            children: [filho],
          }
        }
        pilha.push(filhos[i] as Element)
        if (filho.content) pilha.push(filho.content)
      }
    }
  }
}
