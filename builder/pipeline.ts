import fs from 'fs'
import path from 'path'
import { fromHtml } from 'hast-util-from-html'
import { toHtml } from 'hast-util-to-html'
import type { VaultConfig } from '@/types'
import type { PageMeta, PageComment, CommentThread, PropertyType } from './types'
import { scanVault, scanCanvases, scanBases, scanImages, noteTime } from './scanner'
import { loadVaultIgnore } from './vault-ignore'
import { extractFrontmatter, extractTags } from './frontmatter'
import { LinkResolver } from './link-resolver'
import { ImageHandler } from './image-handler'
import { renderBanner, escapeTitleText } from './plugins/banners'
import { renderCanvas, canvasTextSources } from './plugins/canvas'
import { buildPageProperties, collectPropertyValues, PROPERTIES_MARKER, type PropertyRenderContext } from './plugins/properties'
import { isNestedObject, loadPropertyConfig, resolvePropertyType } from './property-types'
import { findKey } from '@/lib/nfc'
import { collectPropertyRelations } from './property-relations'
import { createBodyRenderer, type BodyRendererContext } from './body-renderer'
import { newSlotNonce } from './dataview-slots'
import { buildGraph } from './graph-builder'
import { writeOutput, writePage, writeSummaries, writeAssets, toSummaries } from './writer'
import { readPrevScanMs, selectFirstPages } from './first-pages'
import { resolveFamilies, noteFamilyFields, isInCommentsFolder } from './note-family'
import { COMMENTS_MARKER, groupComments, sortThreads, toPageComment } from './comments'
import { resolveBases, summarizeBases } from './bases'
import { baseView, orphanEntries, type BaseView } from './vaultwright'
import type { BaseNote } from './base-filter'
import { buildTree, countTreeFolders } from '@/lib/vault-tree'

// Normalize a rendered <h1>'s text (or a plain title) for a tolerant comparison:
// strip tags, decode common entities, unify dash/quote variants, collapse
// whitespace, lowercase. So "NOTA ALFA — Exemplo" matches "Nota Alfa - Exemplo".
// O rehype grava `&` e `<` como `&#x26;` e `&#x3C;`: as numéricas também são decodificadas,
// numa passada só (`&amp;#x26;` vira `&#x26;`, não `&`).
const NAMED_TEXT_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeTextEntity(m: string, hex: string | undefined, dec: string | undefined, name: string | undefined): string {
  if (name !== undefined) return NAMED_TEXT_ENTITIES[name.toLowerCase()] ?? m
  const code = hex !== undefined ? parseInt(hex, 16) : parseInt(dec!, 10)
  return code <= 0x10ffff ? String.fromCodePoint(code) : m
}

function htmlToText(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, decodeTextEntity)
    .replace(/[‐-―−]/g, '-') // hyphen/dash/minus variants → '-'
    .replace(/[‘’]/g, "'") // curly single quotes → '
    .replace(/[“”]/g, '"') // curly double quotes → "
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

// O valor de um atributo `id` como o rehype-stringify o grava entre aspas duplas (as mesmas
// opções padrão do `hast-util-to-html`), para o título herdar o id byte a byte, mais `<` como
// `&#x3C;` e `>` como `&#x3E;`, que o serializador deixa crus em atributo. O cliente corta o
// banner no primeiro `</h1></div>` e o slot de Propriedades no primeiro `</h1>`
// (`parseHtmlSegments`), e um id vindo de valor (`h.id = valor` num <h1> do El) com esses
// caracteres cortava ali e soltava o resto como markup num segmento. O rehype-slug nunca os gera.
function serializedId(id: string): string {
  const html = toHtml({ type: 'element', tagName: 'h1', properties: { id }, children: [] })
  return html.slice('<h1 id="'.length, -'"></h1>'.length).replace(/</g, '&#x3C;').replace(/>/g, '&#x3E;')
}

// Se o corpo começa por um <h1> cujo texto bate com o título, devolve o id dele (já escapado para
// atributo entre aspas duplas) e o corpo sem ele; senão, null. A leitura é estrutural, pela árvore
// com as posições na string, porque o serializador não escapa `<` nem `>` em atributo entre aspas
// duplas: a regex de antes cortava num `</h1>` de dentro de um atributo e soltava o resto como
// markup. O corpo restante é a string original fatiada no fim do <h1> (mais os espaços que a regex
// engolia), sem reserializar, então uma página legítima sai byte a byte igual.
export function splitTitleHeading(bodyHtml: string, title: string): { titleId: string; body: string } | null {
  // Atalho: sem isto no começo, a árvore também não teria o <h1> como primeiro filho.
  if (!/^\s*<h1\b/.test(bodyHtml)) return null
  const tree = fromHtml(bodyHtml, { fragment: true, verbose: true })
  const first = tree.children.find(c => !(c.type === 'text' && /^\s*$/.test(c.value)))
  if (!first || first.type !== 'element' || first.tagName !== 'h1') return null
  const start = first.position?.start.offset
  const end = first.position?.end.offset
  const tags = first.data?.position
  // Só um <h1> no começo da string (nada de nó movido pelo parser) e com `</h1>` explícito.
  if (start === undefined || end === undefined || !tags?.opening || !tags.closing) return null
  if (!/^\s*$/.test(bodyHtml.slice(0, start))) return null
  const contentStart = tags.opening.end.offset
  const contentEnd = tags.closing.start.offset
  if (contentStart === undefined || contentEnd === undefined) return null
  // A mesma comparação de antes, sobre o conteúdo entre as tags de abrir e de fechar.
  if (htmlToText(bodyHtml.slice(contentStart, contentEnd)) !== htmlToText(title)) return null
  const id = first.properties.id
  return {
    titleId: typeof id === 'string' && id !== '' ? serializedId(id) : '',
    body: bodyHtml.slice(end).replace(/^\s*/, ''),
  }
}

// Mora em `body-renderer.ts`; re-exportado para quem já o importava daqui.
export { replaceAsync } from './body-renderer'

// Resolve a page's display title from the configured frontmatter property.
// When `titleProperty` is a non-empty string and the frontmatter has a
// non-empty value for it, use that; otherwise fall back to the filename title.
export function resolveTitle(
  frontmatter: Record<string, unknown>,
  filenameTitle: string,
  titleProperty?: string | null,
): string {
  if (typeof titleProperty === 'string' && titleProperty.trim() !== '') {
    const raw = frontmatter[titleProperty]
    if (raw != null) {
      const value = String(raw).trim()
      if (value !== '') return value
    }
  }
  return filenameTitle
}

function isEnoent(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'ENOENT'
}

export async function buildVault(vault: VaultConfig, opts: { first?: string[]; dataRoot?: string } = {}): Promise<void> {
  console.log(`\n[${vault.slug}] Iniciando build de "${vault.name}"`)
  console.log(`[${vault.slug}] Vault path: ${vault.path}`)

  // ── Passe 1: Scan + frontmatter (sem renderização) ──────────────────────────
  // `.viewerignore` (sintaxe gitignore) na raiz do vault esconde arquivos/pastas.
  const dataDir = path.join(opts.dataRoot ?? path.join(process.cwd(), 'data'), vault.slug)
  // Início da varredura do build anterior: lido antes de gravar qualquer coisa.
  const prevScanMs = readPrevScanMs(path.join(dataDir, 'index.json'))
  const startedAt = new Date().toISOString()
  const ig = loadVaultIgnore(vault.path)
  const files = scanVault(vault.path, ig)
  // Canvas dentro de `_comments/` fica fora de tudo (resolver, listas, grafo, render): o
  // texto dos nós passaria pelo `renderBody`, que roda dataviewjs.
  const canvasFiles = scanCanvases(vault.path, ig).filter(c => !isInCommentsFolder(c.relativePath))
  const imageIndex = scanImages(vault.path, ig)
  // Canvas files entram no resolver para [[Home]] resolver, mas NÃO nos stubs.
  const linkResolver = new LinkResolver([...files, ...canvasFiles])
  const imageHandler = new ImageHandler(vault.path, vault.slug, imageIndex)
  // Tipos (`.obsidian/types.json`) e travas (`.vaultwright/properties.json`), lidos uma
  // vez por build. Arquivo ausente ou ilegível não derruba o build (só avisa).
  const propertyCtx: PropertyRenderContext = {
    renderWikilinks: s => linkResolver.replaceWikilinksEscaped(s, vault.slug),
    resolveImage: p => imageHandler.resolve(p),
    config: loadPropertyConfig(vault.path),
  }

  // Garante que a imagem de capa do vault seja registrada na lista de assets (assets.json).
  if (vault.coverImage) imageHandler.resolve(vault.coverImage)

  console.log(`[${vault.slug}] Encontrados: ${files.length} páginas, ${canvasFiles.length} canvases, ${imageIndex.size} imagens`)

  // Stubs para DataviewJS queries no passe 2
  const stubs: PageMeta[] = files.map(file => {
    const raw = fs.readFileSync(file.absolutePath, 'utf-8').replace(/\r\n/g, '\n')
    const { frontmatter, body } = extractFrontmatter(raw, file.title)
    const tags = extractTags(frontmatter)
    const outlinks = linkResolver.extractOutlinks(body)
    return {
      path: file.relativePath,
      title: resolveTitle(frontmatter, file.title, vault.titleProperty),
      frontmatter,
      allFields: { ...frontmatter },
      html: '',
      outlinks,
      tags,
      css: '',
    }
  })

  // Notas-filhas (`note_type` tab/comment + `parent`): as filhas saem da árvore, da
  // busca e do grafo; comentários nem geram página; mãe e abas ganham a barra de abas.
  // O Dataview continua vendo todas (os stubs não mudam).
  const families = resolveFamilies(stubs)
  // Conversas por mãe (caminhos); o conteúdo é lido do disco só ao renderizar a mãe.
  const threadRefs = groupComments(families)
  const fileIndex = new Map(files.map((f, i) => [f.relativePath, i]))

  // Bases (`.base`): o grupo de cada uma sai das notas que viram página e são listadas (sem
  // abas, comentários nem `_comments/`). Resolvidas antes da frente do `--first`, porque
  // `PageMeta.base` sai do render da página.
  const baseNotes: BaseNote[] = files.flatMap((f, i) => {
    if (families.hidden.has(f.relativePath)) return []
    const slash = f.relativePath.lastIndexOf('/')
    return [{
      path: f.relativePath,
      name: f.title,
      folder: slash === -1 ? '/' : f.relativePath.slice(0, slash),
      ext: 'md',
      frontmatter: stubs[i].frontmatter,
    }]
  })
  const baseFiles = scanBases(vault.path, ig)
    .filter(b => !isInCommentsFolder(b.relativePath))
    .map(b => {
      try {
        return { path: b.relativePath, text: fs.readFileSync(b.absolutePath, 'utf-8') }
      } catch (e) {
        console.warn(`[bases] ${b.relativePath}: não consegui ler: ${(e as Error).message}`)
        return { path: b.relativePath, text: null }
      }
    })
  const bases = resolveBases(baseFiles, baseNotes)
  if (bases.groups.length > 0) {
    const supported = bases.groups.filter(g => g.supported).length
    console.log(`[${vault.slug}] Bases: ${bases.groups.length} (${supported} suportadas), ${bases.conflicts.size} notas em conflito`)
  }
  // A visão de Propriedades de cada nota: a da base dela (`PageMeta.base`) por cima da
  // configuração geral; nota sem base, em conflito ou só em base não suportada fica com a geral.
  // Uma visão por base. Entrada de `bases` que não casa com nenhum `.base` do vault só avisa.
  const allBases = baseFiles.map(f => f.path)
  const views = new Map<string | null, BaseView>()
  const viewOfBase = (basePath: string | null): BaseView => {
    let view = views.get(basePath)
    if (!view) views.set(basePath, (view = baseView(propertyCtx.config, basePath, allBases)))
    return view
  }
  for (const orphan of orphanEntries(propertyCtx.config.bases?.keys() ?? [], allBases)) {
    console.warn(`.vaultwright/properties.json: base ${JSON.stringify(orphan)}: nenhum .base do vault casa com a entrada; órfã`)
  }
  // O tipo de uma chave gerida que a nota não tem, visto no grupo da base: o mais comum entre as
  // notas que têm a chave com valor (não vazio, não aninhado); no empate, o primeiro visto.
  const groupFrontmatter = new Map(baseNotes.map(n => [n.path, n.frontmatter]))
  const groupNotes = new Map(bases.groups.map(g => [g.path, g.notes]))
  const observed = new Map<string, Map<string, PropertyType | undefined>>()
  const observedType = (basePath: string) => (key: string): PropertyType | undefined => {
    let byKey = observed.get(basePath)
    if (!byKey) observed.set(basePath, (byKey = new Map()))
    if (byKey.has(key)) return byKey.get(key)
    const counts = new Map<PropertyType, number>()
    for (const note of groupNotes.get(basePath) ?? []) {
      const fm = groupFrontmatter.get(note)
      const k = fm && findKey(Object.keys(fm), key)
      if (!fm || k === undefined) continue
      const raw = fm[k]
      if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '') || isNestedObject(raw)) continue
      const type = resolvePropertyType(k, raw, propertyCtx.config)
      counts.set(type, (counts.get(type) ?? 0) + 1)
    }
    let best: PropertyType | undefined
    let most = 0
    for (const [type, count] of counts) {
      if (count > most) {
        best = type
        most = count
      }
    }
    byKey.set(key, best)
    return best
  }

  // ── Passe 2: Renderização completa ──────────────────────────────────────────
  const pages: PageMeta[] = []

  // Contexto do renderizador do corpo (`createBodyRenderer`), comum a páginas e canvases. O nonce
  // dos marcadores do Dataview é um por build.
  const nonce = newSlotNonce()
  const rendererCtx = (current: PageMeta, css: string[]): BodyRendererContext => ({
    stubs,
    current,
    vaultSlug: vault.slug,
    vaultRoot: vault.path,
    linkResolver,
    resolveImage: p => imageHandler.resolve(p),
    css,
    nonce,
  })

  // Renderiza a nota `i`. Só lê stubs/imageHandler, então a ordem de chamada não muda o resultado.
  async function renderPage(i: number): Promise<PageMeta> {
    const file = files[i]
    const stub = stubs[i]

    const raw = fs.readFileSync(file.absolutePath, 'utf-8').replace(/\r\n/g, '\n')
    const { body } = extractFrontmatter(raw, file.title)

    // Banner HTML a partir do frontmatter
    const bannerHtml = renderBanner(stub.frontmatter, stub.title, p => imageHandler.resolve(p), vault.coverProperty)

    const pageCss: string[] = []

    // O renderizador recursivo do corpo processa dataview (incl. blocos aninhados
    // em callouts/columns), columns, callouts, compat, captions, wikilinks e md.
    const renderBody = createBodyRenderer(rendererCtx(stub, pageCss))

    // `md` é apenas o corpo sem frontmatter — sem pré-processamento de dataview.
    let bodyHtml = await renderBody(body)

    // If the body starts with an <h1> whose content matches the page title, merge
    // it into the page/banner title: the displayed title inherits the h1's id (so
    // in-page anchors keep working) and the duplicate h1 is removed from the body.
    let titleId = ''
    {
      const merged = splitTitleHeading(bodyHtml, stub.title)
      if (merged) {
        titleId = merged.titleId
        bodyHtml = merged.body
      }
    }

    // With a banner, the title lives in the banner's <h1>; inherit the id there.
    // Without a banner, emit the special vault-page-title h1 (with the id).
    // Só o id vem do <h1> do corpo (escapado de novo por `serializedId`, entre aspas duplas); o texto do
    // título é sempre o `stub.title` escapado. O substituto é função: `$&`/`$'` num id não
    // são padrões do String.replace.
    let banner = bannerHtml
    if (banner && titleId) {
      banner = banner.replace(
        '<h1 class="vault-banner-title">',
        () => `<h1 class="vault-banner-title" id="${titleId}">`,
      )
    }

    const titleHtml = banner
      ? ''
      : `<h1 class="vault-page-title"${titleId ? ` id="${titleId}"` : ''}>${escapeTitleText(stub.title)}</h1>`

    // Linhas do bloco Propriedades, na ordem do frontmatter (vazias incluídas). O viewer
    // monta o bloco no marcador, logo depois do título (ou no começo do artigo, com banner).
    // Numa nota de base, as chaves que a base gere e a nota não tem entram vazias (`missing`), e
    // as linhas seguem a `order` da base.
    const basePath = bases.baseOf.get(stub.path) ?? null
    const view = viewOfBase(basePath)
    const properties = buildPageProperties(stub.frontmatter, { ...propertyCtx, view }, {
      familyNote: noteFamilyFields(stub.frontmatter).noteType !== null,
      observedType: basePath === null ? undefined : observedType(basePath),
    })
    const hasProperties = properties.length > 0

    // Comentável: nota com bloco de Propriedades que não é aba. O marcador de comentários
    // marca onde o viewer encaixa a área de comentários, logo depois do de propriedades.
    const commentable = hasProperties && !families.hidden.has(stub.path)

    const fullHtml =
      banner +
      `<article class="vault-content">${titleHtml}${hasProperties ? PROPERTIES_MARKER : ''}` +
      `${commentable ? COMMENTS_MARKER : ''}${bodyHtml}</article>`

    // `properties`, `tabs`, `commentable` e `comments` só existem quando se aplicam: as
    // outras páginas saem sem essas chaves.
    const tabs = families.tabsOf.get(stub.path)
    const page: PageMeta = { ...stub, html: fullHtml, css: pageCss.join('\n') }
    if (hasProperties) page.properties = properties
    if (tabs) page.tabs = tabs
    if (commentable) {
      page.commentable = true
      const threads = loadThreads(stub.path)
      if (threads.length > 0) page.comments = threads
    }
    // `base` e `baseConflict` só existem em nota de base suportada.
    const base = bases.baseOf.get(stub.path)
    if (base !== undefined) page.base = base
    const conflict = bases.conflicts.get(stub.path)
    if (conflict) page.baseConflict = conflict
    return page
  }

  // Conversas anexadas à nota `motherPath`, lidas do disco e já ordenadas. O corpo só
  // passa pelo render restrito de comentário, nunca pelo `renderBody` (dataviewjs).
  function loadThreads(motherPath: string): CommentThread[] {
    const refs = threadRefs.get(motherPath)
    if (!refs) return []
    const opts = { vaultSlug: vault.slug, resolveLink: (t: string) => linkResolver.resolve(t) }
    // Comentário que não dá para ler é pulado com um aviso: apagado entre a varredura e a
    // leitura (ENOENT) ou qualquer outro erro. Um arquivo de comentário nunca derruba o build.
    const load = (p: string): PageComment | null => {
      const file = files[fileIndex.get(p)!]
      let raw: string
      try {
        raw = fs.readFileSync(file.absolutePath, 'utf-8').replace(/\r\n/g, '\n')
      } catch (e) {
        console.warn(`[comments] ${p}: não consegui ler, fica de fora: ${(e as Error).message}`)
        return null
      }
      const { frontmatter, body } = extractFrontmatter(raw, file.title)
      return toPageComment({ path: p, frontmatter, body }, opts)
    }
    const threads: CommentThread[] = []
    for (const r of refs) {
      // Sem o principal, as respostas não têm onde aparecer: a conversa inteira sai.
      const comment = load(r.principal)
      if (!comment) continue
      const replies = r.replies.map(load).filter((c): c is PageComment => c !== null)
      threads.push({ comment, replies })
    }
    return sortThreads(threads)
  }

  // ── Frente: notas pedidas (--first) e alteradas desde o último build ────────
  // Comentário não gera página: não entra na frente, nem pedido, nem alterado. Mas o
  // tempo da mãe é o maior entre o dela e o dos comentários das conversas dela, para um
  // comentário alterado pôr a mãe na frente.
  // Comentário que sumiu (ENOENT) não conta; outro erro lança.
  const timeOf = (p: string): number => {
    try {
      return noteTime(fs.statSync(files[fileIndex.get(p)!].absolutePath))
    } catch (e) {
      if (isEnoent(e)) return 0
      throw e
    }
  }
  const noteTimes = files
    .filter(f => !families.noPage.has(f.relativePath))
    .map(f => {
      let t = noteTime(fs.statSync(f.absolutePath))
      for (const r of threadRefs.get(f.relativePath) ?? []) {
        for (const c of [r.principal, ...r.replies]) t = Math.max(t, timeOf(c))
      }
      return { path: f.relativePath, t }
    })
  const front = selectFirstPages(opts.first ?? [], noteTimes, prevScanMs)
  const rendered = new Map<number, PageMeta>()
  const alreadyWritten: string[] = []

  if (front.length > 0) {
    console.log(`[${vault.slug}] Na frente: ${front.length} páginas`)
    const summaries = toSummaries([
      ...stubs.filter(s => !families.hidden.has(s.path)),
      ...canvasFiles.map(c => ({ path: c.relativePath, title: c.title, tags: [] as string[] })),
    ])
    let prevAssets: string[] = []
    try {
      const prev: unknown = JSON.parse(fs.readFileSync(path.join(dataDir, 'assets.json'), 'utf-8'))
      if (Array.isArray(prev)) prevAssets = prev.filter((a): a is string => typeof a === 'string')
    } catch { /* sem assets.json anterior */ }

    for (let n = 0; n < front.length; n++) {
      const i = fileIndex.get(front[n])!
      const page = await renderPage(i)
      rendered.set(i, page)
      // assets.json antes da página: as imagens novas dela têm de abrir assim que ela aparecer.
      writeAssets(dataDir, [...new Set([...prevAssets, ...imageHandler.assets()])].sort())
      alreadyWritten.push(writePage(dataDir, page))
      if (n === 0) writeSummaries(dataDir, summaries)
    }
  }

  // Páginas de notas-filhas, pelo objeto: um canvas com o mesmo caminho de uma filha
  // (`X.md` e `X.canvas`) continua listado.
  const hiddenPages = new Set<PageMeta>()
  // Notas `.md` listadas (sem abas, comentários nem o que o .viewerignore esconde): os candidatos das relações.
  const listedNotes: { path: string; title: string }[] = []
  // Páginas das notas listadas, pelo caminho: as linhas de Propriedades do grupo de cada base.
  const listedNotePages = new Map<string, PageMeta>()
  for (let i = 0; i < files.length; i++) {
    if (families.noPage.has(files[i].relativePath)) continue
    process.stdout.write(`\r[${vault.slug}] Processando ${i + 1}/${files.length}: ${files[i].title.slice(0, 40).padEnd(40)}`)
    const page = rendered.get(i) ?? await renderPage(i)
    if (families.hidden.has(page.path)) hiddenPages.add(page)
    else {
      listedNotes.push({ path: page.path, title: files[i].title })
      listedNotePages.set(page.path, page)
    }
    pages.push(page)
  }

  process.stdout.write('\n')

  // ── Render dos canvases ─────────────────────────────────────────────────────
  for (const canvasFile of canvasFiles) {
    const jsonRaw = fs.readFileSync(canvasFile.absolutePath, 'utf-8')

    // Contexto neutro para o canvas: stub sintético + coletor de CSS próprio.
    const canvasCss: string[] = []
    const canvasStub: PageMeta = {
      path: canvasFile.relativePath,
      title: canvasFile.title,
      frontmatter: {},
      allFields: {},
      html: '',
      outlinks: [],
      tags: [],
      css: '',
    }
    // Um renderizador por canvas; cada nó de texto é uma chamada do render de fora.
    const canvasRenderBody = createBodyRenderer(rendererCtx(canvasStub, canvasCss))

    const canvasHtml = await renderCanvas(
      jsonRaw,
      canvasRenderBody,
      p => imageHandler.resolve(p),
      linkResolver,
      vault.slug,
    )

    // Outlinks: texto dos nós + arquivos .md referenciados
    const { texts, mdFiles } = canvasTextSources(jsonRaw)
    const outlinkSet = new Set<string>()
    for (const t of texts) {
      for (const o of linkResolver.extractOutlinks(t)) outlinkSet.add(o)
    }
    for (const mdFile of mdFiles) {
      const title = mdFile.replace(/\.md$/i, '').split('/').pop() ?? mdFile
      const resolved = linkResolver.resolve(title)
      if (resolved) outlinkSet.add(resolved)
    }

    pages.push({
      path: canvasFile.relativePath,
      title: canvasFile.title,
      frontmatter: { cssclasses: 'wide-page' },
      allFields: {},
      html: '<article class="vault-content">' + canvasHtml + '</article>',
      outlinks: [...outlinkSet],
      tags: [],
      css: canvasCss.join('\n'),
    })
  }

  // ── Graph + Write ─────────────────────────────────────────────────────────
  // Árvore, busca e grafo só com as páginas listadas (sem as notas-filhas).
  const listed = pages.filter(p => !hiddenPages.has(p))
  const listedSummaries = toSummaries(listed)
  // Pastas da mesma árvore que vai para o tree.json: o card do vault mostra o que a barra lateral mostra.
  const folderCount = countTreeFolders(buildTree(listedSummaries))
  const graph = buildGraph(listed)
  // Índice dos valores das propriedades de lista, das páginas gravadas: abas entram;
  // comentários e o resto de `_comments/` não, porque não viram página.
  const propertyValues = collectPropertyValues(pages, propertyCtx.config)
  const propertyRelations = collectPropertyRelations(pages, listedNotes, propertyCtx.config, linkResolver)
  const baseSummaries = summarizeBases(bases, p => listedNotePages.get(p)?.properties)
  // Valores usados por base suportada (`base-values.json`): as opções da base primeiro (as
  // chaves com `options` declarada entram mesmo sem uso), depois os valores das notas do grupo.
  const baseValues = Object.fromEntries(bases.groups.filter(g => g.supported).map(g => {
    const view = viewOfBase(g.path)
    const groupPages = g.notes.flatMap(n => listedNotePages.get(n) ?? [])
    return [g.path, collectPropertyValues(groupPages, propertyCtx.config, {
      optionsOf: k => view.options(k)?.map(o => o.name),
      keys: view.managedKeys().filter(k => view.declared(k)?.options !== undefined),
    })]
  }))
  const builtAt = new Date().toISOString()
  writeOutput(
    vault.slug, pages, graph,
    { pageCount: pages.length, folderCount, builtAt, startedAt },
    opts.dataRoot,
    {
      assets: imageHandler.assets(), alreadyWritten, summaries: listedSummaries, propertyValues, propertyRelations,
      bases: baseSummaries, baseValues,
    },
  )

  console.log(`[${vault.slug}] Build concluído: ${pages.length} páginas, ${folderCount} pastas, ${graph.edges.length} edges`)
}
