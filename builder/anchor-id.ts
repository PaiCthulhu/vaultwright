import type { Element, ElementContent, Nodes, Root } from 'hast'

const PREFIXO = 'user-content-'

// O navegador expõe todo elemento com `id` como global da janela, se o nome ainda está livre. Um
// cabeçalho `## __next_f` virava `<h2 id="__next_f">` e escondia `self.__next_f`, que o Next usa na
// hidratação (`self.__next_f.forEach is not a function`); `TURBOPACK` é a fila dos chunks do
// Turbopack, que quebra igual. Esses ids ganham o prefixo que o remark-rehype já usa nos
// footnotes; o resto volta igual (inclusive quem já tem o prefixo, que não ganha de novo).
export function safeAnchorId(id: string): string {
  return /^(?:__|TURBOPACK)/.test(id) ? `${PREFIXO}${id}` : id
}

// Os elementos cujo `name` vira propriedade do `document` e encobre até as de verdade
// (`<img name="createElement">`): os da regra de acesso por nome da especificação do HTML. Nenhum
// deles é âncora (só o `<a name>` é), então o `name` sai.
const NOME_NO_DOCUMENTO = new Set(['embed', 'form', 'iframe', 'img', 'object'])

// Tira os `<base>`, que mudariam todas as URLs relativas da página. O `id` de um `<object>` também
// vira propriedade do `document`: passa para um `<span>` vazio logo antes, e a âncora continua valendo.
function trocaFilhos(pai: Root | Element): void {
  const ehBase = (no: Nodes) => no.type === 'element' && no.tagName === 'base'
  const comId = (no: Nodes) => no.type === 'element' && no.tagName === 'object' && no.properties.id !== undefined
  if (!pai.children.some(no => ehBase(no) || comId(no))) return
  const filhos: ElementContent[] = []
  for (const filho of pai.children as ElementContent[]) {
    if (ehBase(filho)) continue
    if (comId(filho)) {
      const props = (filho as Element).properties
      filhos.push({ type: 'element', tagName: 'span', properties: { id: props.id }, children: [] })
      delete props.id
    }
    filhos.push(filho)
  }
  pai.children = filhos
}

// Plugin rehype: nada do HTML da nota encobre o que é de `document` e `window`, nem troca a base
// das URLs. Aplica `safeAnchorId` a `id` e `name` (só se forem texto) de todo elemento, e ao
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
        if (NOME_NO_DOCUMENTO.has(no.tagName)) delete props.name
        for (const chave of ['id', 'name'] as const) {
          const valor = props[chave]
          if (typeof valor === 'string') props[chave] = safeAnchorId(valor)
        }
        const href = props.href
        if (typeof href === 'string' && href.startsWith('#')) props.href = `#${safeAnchorId(href.slice(1))}`
        if (no.content) pilha.push(no.content)
      }
      if (no.type === 'element' || no.type === 'root') trocaFilhos(no)
      if ('children' in no) for (const filho of no.children) pilha.push(filho)
    }
  }
}
