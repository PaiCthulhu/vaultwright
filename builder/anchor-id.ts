import type { Element, Nodes, Root } from 'hast'

const PREFIXO = 'user-content-'

// O navegador expõe todo elemento com `id` (ou `name`) como global da janela. Um cabeçalho
// `## __next_f` virava `<h2 id="__next_f">` e escondia `self.__next_f`, que o Next usa na
// hidratação (`self.__next_f.forEach is not a function`). Ids que começam com `__` ganham o
// prefixo que o remark-rehype já usa nos footnotes; o resto volta igual (inclusive quem já
// tem o prefixo, que não ganha de novo porque não começa com `__`).
export function safeAnchorId(id: string): string {
  return /^__/.test(id) ? `${PREFIXO}${id}` : id
}

// Plugin rehype: aplica `safeAnchorId` a `id` e `name` (só se forem texto) de todo elemento, e ao
// fragmento de um `href` que é só fragmento (`#__x` vira `#user-content-__x`), para um link
// markdown (`[x](#__init__)`) ou um `href` cru no corpo acompanharem o id novo. Um `href` para
// outra página (`/vault/v/N#__x`) fica como está.
// Percorre a árvore à mão, com pilha explícita (sem recursão e sem unist-util-visit).
export function rehypeSafeIds() {
  return (tree: Root): void => {
    const pilha: Nodes[] = [tree]
    while (pilha.length > 0) {
      const no = pilha.pop() as Nodes
      if (no.type === 'element') {
        const props = (no as Element).properties
        for (const chave of ['id', 'name'] as const) {
          const valor = props[chave]
          if (typeof valor === 'string') props[chave] = safeAnchorId(valor)
        }
        const href = props.href
        if (typeof href === 'string' && href.startsWith('#__')) props.href = `#${safeAnchorId(href.slice(1))}`
        if (no.content) pilha.push(no.content)
      }
      if ('children' in no) for (const filho of no.children) pilha.push(filho)
    }
  }
}
