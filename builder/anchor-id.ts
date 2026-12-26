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

// O formulário também expõe os campos dele, pelo `name` e pelo `id`, por cima das próprias propriedades
// (e as imagens dentro dele, pelo `id`). Com `<input name="parentNode">`, quem sobe a árvore vai do
// formulário para o campo e de volta ao formulário, sem fim: o React travava a aba no primeiro clique.
// A regra vale com ou sem formulário em volta, porque o atributo `form` liga um campo de longe.
const CAMPOS = new Set(['button', 'fieldset', 'input', 'object', 'output', 'select', 'textarea'])

// Os membros de EventTarget, Node e Element, e os de HTMLElement que se leem num elemento qualquer. Ficam
// de fora os que só espelham um atributo (`id`, `role`, `title`, `lang`, `aria…`): ninguém depende deles
// ao subir a árvore, e são nomes comuns de campo num formulário que envia para outro site.
const MEMBROS_DO_DOM = new Set(`
  addEventListener dispatchEvent removeEventListener when
  appendChild baseURI childNodes cloneNode compareDocumentPosition contains firstChild getRootNode hasChildNodes
  insertBefore isConnected isDefaultNamespace isEqualNode isSameNode lastChild lookupNamespaceURI lookupPrefix
  nextSibling nodeName nodeType nodeValue normalize ownerDocument parentElement parentNode previousSibling
  removeChild replaceChild textContent
  after animate append assignedSlot attachShadow attributes before checkVisibility childElementCount children
  classList className clientHeight clientLeft clientTop clientWidth closest computedStyleMap currentCSSZoom
  customElementRegistry firstElementChild getAnimations getAttribute getAttributeNS getAttributeNames
  getAttributeNode getAttributeNodeNS getBoundingClientRect getClientRects getElementsByClassName
  getElementsByTagName getElementsByTagNameNS getHTML hasAttribute hasAttributeNS hasAttributes hasPointerCapture
  innerHTML insertAdjacentElement insertAdjacentHTML insertAdjacentText lastElementChild localName matches
  moveBefore namespaceURI nextElementSibling outerHTML prepend previousElementSibling querySelector
  querySelectorAll releasePointerCapture remove removeAttribute removeAttributeNS removeAttributeNode
  replaceChildren replaceWith requestFullscreen requestPointerLock scroll scrollBy scrollHeight scrollIntoView
  scrollIntoViewIfNeeded scrollLeft scrollTo scrollTop scrollWidth setAttribute setAttributeNS setAttributeNode
  setAttributeNodeNS setHTML setHTMLUnsafe setPointerCapture shadowRoot startViewTransition tagName
  toggleAttribute webkitMatchesSelector webkitRequestFullScreen webkitRequestFullscreen
  blur click dataset focus innerText isContentEditable offsetHeight offsetLeft offsetParent offsetTop offsetWidth
  outerText style
`.trim().split(/\s+/))

const nomeDeCampo = (nome: string) => MEMBROS_DO_DOM.has(nome) ? `${PREFIXO}${nome}` : nome

// O `id` que sai do elemento, porque o navegador faria dele uma propriedade do `document` (todo `id` de
// `<object>`) ou do formulário.
function idSai(no: Nodes): boolean {
  if (no.type !== 'element' || no.properties.id === undefined) return false
  return no.tagName === 'object' ||
    ((CAMPOS.has(no.tagName) || no.tagName === 'img') && MEMBROS_DO_DOM.has(String(no.properties.id)))
}

// Tira os `<base>`, que mudariam todas as URLs relativas da página, e passa o `id` que não pode ficar
// (`idSai`) para um `<span>` vazio logo antes: a âncora continua valendo. O campo fica com o `id`
// prefixado, que é o que o `for` do rótulo dele passa a citar.
function trocaFilhos(pai: Root | Element): void {
  const ehBase = (no: Nodes) => no.type === 'element' && no.tagName === 'base'
  if (!pai.children.some(no => ehBase(no) || idSai(no))) return
  const filhos: ElementContent[] = []
  for (const filho of pai.children as ElementContent[]) {
    if (ehBase(filho)) continue
    if (idSai(filho)) {
      const { tagName, properties: props } = filho as Element
      filhos.push({ type: 'element', tagName: 'span', properties: { id: props.id }, children: [] })
      if (tagName === 'object' || tagName === 'img') delete props.id
      else props.id = nomeDeCampo(String(props.id))
    }
    filhos.push(filho)
  }
  pai.children = filhos
}

// Plugin rehype: nada do HTML da nota encobre o que é de `document`, de `window` e do formulário em
// volta, nem troca a base das URLs. Aplica `safeAnchorId` a `id` e `name` (só se forem texto) de todo elemento, e ao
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
        if (CAMPOS.has(no.tagName) && typeof props.name === 'string') props.name = nomeDeCampo(props.name)
        if (Array.isArray(props.htmlFor)) props.htmlFor = props.htmlFor.map(id => nomeDeCampo(String(id)))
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
