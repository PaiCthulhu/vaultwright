// O HTML de uma versão antiga na janela do histórico (só no navegador: usa o DOM).
//
// A nota de hoje é código de confiança do vault; uma versão antiga aparece só de abrir a janela, com a
// sessão de quem edita. Por isso ela mora num documento à parte, um `<iframe>` com sandbox: o que ela
// trouxer não roda, não leva a aba embora e não alcança a janela nem a outra metade. O que `inertHtml`
// tira é para o quadro não navegar nem buscar coisa de fora à toa, e não a proteção.
import type { TFunc } from '@/lib/i18n'

/**
 * NUNCA acrescente `allow-scripts`: junto de `allow-same-origin` a versão rodaria com a sessão de quem
 * a abre e poderia tirar o próprio sandbox. `allow-same-origin` fica porque a página desenha dentro do
 * quadro, e porque sem ele as imagens do vault iriam sem o cookie.
 */
export const FRAME_SANDBOX = 'allow-same-origin'

// Uma segunda barreira, dentro do documento. As imagens de fora aparecem, como na página.
const FRAME_POLICY = "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; " +
  "img-src * data: blob:; media-src * data: blob:; base-uri 'none'; form-action 'none'"

/**
 * O documento vazio de um quadro, com as folhas de estilo do app e o tema de `page`. Só as do `<head>`:
 * o CSS que a nota aberta embaixo aplica está no `<body>`.
 */
export function frameSource(page: Document, origin: string): string {
  const doc = document.implementation.createHTMLDocument()
  const policy = doc.createElement('meta')
  policy.httpEquiv = 'Content-Security-Policy'
  policy.content = FRAME_POLICY
  const styles = Array.from(page.head.querySelectorAll('link[rel="stylesheet"], style'), el => {
    if (el.localName === 'style') {
      const style = doc.createElement('style')
      style.textContent = el.textContent
      return style
    }
    const link = doc.createElement('link')
    link.rel = 'stylesheet'
    // Pela origem do app, e não pela base da página, que uma nota pode ter trocado.
    link.setAttribute('href', new URL(el.getAttribute('href') ?? '', origin).href)
    return link
  })
  doc.head.replaceChildren(policy, ...styles)
  copyTheme(page.documentElement, doc.documentElement)
  // O corpo é o que rola, e o teclado precisa poder parar nele.
  doc.body.tabIndex = 0
  return `<!doctype html>${doc.documentElement.outerHTML}`
}

/** O tema e o idioma, que o next-themes e o app põem no `<html>`. */
function copyTheme(from: Element, to: Element): void {
  for (const name of ['class', 'style', 'lang']) {
    const value = from.getAttribute(name)
    if (value === null) to.removeAttribute(name)
    else to.setAttribute(name, value)
  }
}

/**
 * Deixa o documento de um quadro como a página está agora. As classes do `body` saem todas daqui: a do
 * quadro, a de metade única e o tema na forma do Obsidian, que a página põe no `body` dela
 * (ContentPanel.tsx) e de que o CSS de um vault depende.
 */
export function syncFrame(page: Document, frame: Document, single: boolean): void {
  copyTheme(page.documentElement, frame.documentElement)
  const onBody = ['theme-dark', 'theme-light'].filter(name => page.body.classList.contains(name))
  // Fora do viewer (o admin) ninguém põe a classe no `body`: vale o tema do `<html>`.
  const theme = onBody.length > 0 ? onBody : [page.documentElement.classList.contains('dark') ? 'theme-dark' : 'theme-light']
  frame.body.setAttribute('class', ['vault-history-frame', ...(single ? ['is-single'] : []), ...theme].join(' '))
}

const REMOVED = 'meta, base, link, script, template'
const EMBEDDED = 'iframe, object, embed'
const CONTROLS = 'video, audio, button, input, select, textarea, [contenteditable]'
// O `name` de uma imagem ou de um formulário vira propriedade do documento e encobre a de verdade
// (`document.createElement`): o React lançaria ao desenhar no quadro. Um `id` só faz isso num
// `<object>`, que sai, ou numa imagem com `name`.
const DROPPED = new Set(['name', 'tabindex', 'autofocus', 'accesskey', 'autoplay', 'target'])
const SVG = 'http://www.w3.org/2000/svg'
const EATS_BREAK = 'pre, textarea, listing'

/** O HTML igual na tela, mas sem nada que aja: links e controles inertes, quadros viram um aviso. */
export function inertHtml(html: string, t: TFunc): string {
  // Há HTML que, escrito e lido de novo, dá outros elementos. Só serve o que uma passada não muda mais.
  let out = html
  for (let i = 0; i < 5; i++) {
    const next = inertPass(out, t)
    if (next === out) return out
    out = next
  }
  // Nunca assentou: fica o texto.
  const text = document.createElement('template')
  text.innerHTML = out
  const plain = document.createElement('div')
  plain.textContent = text.content.textContent
  return plain.innerHTML
}

function inertPass(html: string, t: TFunc): string {
  // Num `template` nada carrega nem roda enquanto se mexe.
  const template = document.createElement('template')
  template.innerHTML = html
  const root = template.content
  for (const el of root.querySelectorAll('*')) {
    if (!root.contains(el)) continue // saiu com o de fora
    const tag = el.localName
    const target = (el.getAttribute('attributeName') ?? '').toLowerCase()
    // A animação de um `href` devolveria o destino ao link.
    if (el.matches(REMOVED) || (el.namespaceURI === SVG && target.endsWith('href'))) {
      el.remove()
      continue
    }
    if (el.matches(EMBEDDED)) {
      const notice = document.createElement('span')
      notice.className = 'vault-history-dataview'
      notice.textContent = t('history.embedOff')
      el.replaceWith(notice)
      continue
    }
    // Só o que é desenho usa um `href` sem ser link (`<use>`, `<image>`, um gradiente).
    const isDrawing = el.namespaceURI === SVG && tag !== 'a'
    for (const { name } of Array.from(el.attributes)) {
      if (DROPPED.has(name) || /^on/i.test(name) || (/^(xlink:)?href$/i.test(name) && !isDrawing)) el.removeAttribute(name)
    }
    if (el.matches(CONTROLS)) el.setAttribute('inert', '')
    const key = el.getAttribute('data-i18n')
    if (key) el.textContent = t(key)
  }
  // Ler o HTML come a quebra de linha que abre estes blocos, e escrevê-lo não a devolve: sem outra no
  // lugar, cada passada tiraria uma linha em branco.
  for (const el of root.querySelectorAll(EATS_BREAK)) {
    const first = el.firstChild
    if (el instanceof HTMLElement && first instanceof Text && first.data.startsWith('\n')) first.data = `\n${first.data}`
  }
  return template.innerHTML
}
