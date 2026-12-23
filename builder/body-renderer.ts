import type { PageMeta } from './types'
import type { LinkResolver } from './link-resolver'
import { renderColumns } from './plugins/columns'
import { renderCallouts } from './plugins/callouts'
import { applyObsidianCompat } from './plugins/obsidian-compat'
import { renderCaptions } from './plugins/captions'
import { executeDQL, executeDataviewJS } from './plugins/dataview'
import { renderMarkdown } from './markdown'
import { prepareDvBlock, slotMarker, type DvJsContext, type DvSlots } from './dataview-slots'

export interface BodyRendererContext {
  // Todas as notas, para as consultas do Dataview.
  stubs: PageMeta[]
  // A nota (ou o stub sintético do canvas) que o DataviewJS vê como `dv.current()`.
  current: PageMeta
  vaultSlug: string
  // Habilita `dv.view` e `dv.io.load`.
  vaultRoot?: string
  linkResolver: LinkResolver
  resolveImage: (p: string) => string
  // Coletor do CSS capturado, na ordem dos blocos.
  css: string[]
  // Um por build de vault (`newSlotNonce`).
  nonce: string
  // `off` (uma versão antiga da nota, no servidor): nenhum bloco do Dataview roda, e no lugar de
  // cada um sai `DATAVIEW_OFF_NOTICE`. Ausente = `run`, o build.
  dataview?: 'run' | 'off'
}

// O que aparece no lugar de um bloco com `dataview: 'off'`. O texto é o de `history.dataviewOff`
// no dicionário pt-BR; o cliente o troca pelo do idioma ativo (`data-i18n`).
const DATAVIEW_OFF_NOTICE =
  '<div class="vault-history-dataview" data-i18n="history.dataviewOff">' +
  'Conteúdo gerado pelo Dataview: não aparece em versões antigas</div>'

// String.replace com substituto assíncrono. Os matches rodam em sequência, na
// ordem do texto, para o CSS capturado sair na mesma ordem dos blocos.
export async function replaceAsync(
  s: string,
  re: RegExp,
  fn: (match: string, ...groups: string[]) => Promise<string>,
): Promise<string> {
  let out = ''
  let last = 0
  for (const m of s.matchAll(re)) {
    out += s.slice(last, m.index) + await fn(m[0], ...m.slice(1))
    last = m.index + m[0].length
  }
  return out + s.slice(last)
}

const DATAVIEWJS_FENCE = /^```dataviewjs[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm
const DQL_FENCE = /^```dataview[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm

// Renderizador do corpo de uma página (ou dos nós de texto de um canvas), fechando sobre o
// contexto dela. Devolve o render de fora: cada chamada dele junta os blocos do Dataview que
// achar (inclusive os aninhados em callouts e colunas) e os põe na árvore no fim.
//
// O Dataview roda DENTRO da recursão para alcançar blocos aninhados em callouts/colunas: estes
// só perdem o prefixo `> ` (ou as cercas de coluna) depois do desempacotamento, e só então as
// regexes ancoradas `^```...` casam. Cada bloco vira um marcador no lugar exato da cerca, sem
// linhas em branco a mais: o `<div>` abre um bloco HTML como o HTML antigo abria, então o texto
// colado logo depois da cerca continua cru, dentro dele. O HTML do bloco vai para o mapa e só
// entra na árvore no `renderMarkdown` de fora, sem passar por compat, legendas, wikilinks em
// string nem remark.
export function createBodyRenderer(ctx: BodyRendererContext): (md: string) => Promise<string> {
  const { stubs, current, vaultSlug, vaultRoot, linkResolver, resolveImage, css, nonce } = ctx
  const dataviewOff = ctx.dataview === 'off'
  // Conta por página, a partir de 0, através de todas as chamadas do render de fora.
  let n = 0
  // O que a saída de um bloco DataviewJS usa ao entrar na árvore (ver `prepareDvBlock`).
  const jsOutput: DvJsContext = {
    vaultSlug,
    wikilinks: text => linkResolver.replaceWikilinksEscaped(text, vaultSlug),
    resolveImage,
  }

  // Guarda o bloco e devolve o marcador. Bloco sem saída some, como antes: um marcador vazio
  // abriria um bloco HTML e engoliria a linha seguinte.
  function slot(slots: DvSlots, html: string, js: DvJsContext | null): string {
    if (html === '') return ''
    const id = `${nonce}-${n++}`
    slots.blocks.set(id, prepareDvBlock(html, js))
    return slotMarker(id)
  }

  // O aviso no lugar de um bloco com `dataview: 'off'`, com o código dele guardado para o caso de a
  // cerca estar citada num bloco de código.
  function offSlot(slots: DvSlots, source: string): string {
    ;(slots.sources ??= new Map()).set(`${nonce}-${n}`, source)
    return slot(slots, DATAVIEW_OFF_NOTICE, null)
  }

  // Callouts e colunas podem aninhar entre si. A recursão termina porque callouts removem o
  // prefixo `> ` e colunas removem as cercas.
  async function render(md: string, slots: DvSlots, top: boolean): Promise<string> {
    // 1. DataviewJS
    md = await replaceAsync(md, DATAVIEWJS_FENCE, async (source, code) => {
      if (dataviewOff) return offSlot(slots, source)
      const { html, css: cssText } = await executeDataviewJS(code, stubs, current, vaultSlug, resolveImage, { vaultRoot })
      if (cssText) css.push(cssText)
      return slot(slots, html, jsOutput)
    })

    // 2. DQL. Wikilinks, embeds e o rewrite de link interno nunca valeram aqui (`null`): tabela e
    // lista levam os dados em atributo, e o aviso de consulta não suportada mostra a consulta
    // como texto.
    md = md.replace(DQL_FENCE, (source, query: string) =>
      dataviewOff ? offSlot(slots, source) : slot(slots, executeDQL(query.trim(), stubs, vaultSlug), null))

    // 3-6. Cercas (````col / ```col-md) são limites mais fortes que blockquotes:
    // extrair colunas ANTES dos callouts impede que a continuação lazy do
    // callout engula a cerca de fechamento de uma coluna. As colunas internas a
    // um callout são `> `-prefixadas (a regex de topo `^````col` as ignora);
    // o callout remove o prefixo e a recursão as processa. As chamadas internas
    // deixam o marcador no HTML; só o render de fora o troca.
    const inner = (sub: string) => render(sub, slots, false)
    md = await renderColumns(md, inner)
    md = await renderCallouts(md, inner)
    md = applyObsidianCompat(md)
    md = renderCaptions(md, resolveImage)
    md = linkResolver.replaceWikilinks(md, vaultSlug)
    return renderMarkdown(md, top ? { dvSlots: slots } : {})
  }

  return md => render(md, { nonce, blocks: new Map() }, true)
}
