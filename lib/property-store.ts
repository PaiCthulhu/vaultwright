// Edição do valor de uma propriedade que já existe numa nota: lê, confere, grava e relê,
// na mesma fila por vault dos comentários. Ao lado dos comentários, é a outra parte do
// viewer que escreve no vault, e esta escreve no próprio arquivo da nota.
//
// O que este módulo garante:
//   - o caminho que vem de fora passa pelo `safePagePath` e pela checagem canônica
//     (`scannedVaultFile`), então apelido de caminho do Windows, link e junção não levam a
//     escrita para outro arquivo; nada dentro de `_comments/` da raiz se edita;
//   - a nota tem de estar no build com `properties`, e a chave tem de existir no disco;
//   - a configuração de propriedades (tipos e travas) é lida a cada requisição e não falha
//     aberta: se um dos arquivos existe e não pôde ser lido, nada se grava (503);
//   - chave escondida ou travada não se edita, nem pelo admin;
//   - se o disco ou o `types.json` mudou desde a linha que o cliente viu, ele recebe a linha
//     atual (409), não um 400 para um valor pensado para o tipo antigo;
//   - uma edição nunca muda o tipo da propriedade: o tipo que o próximo build daria ao valor
//     gravado tem de ser o da linha;
//   - só as linhas da chave mudam (`editFrontmatterValue`, que recusa quando não consegue
//     garantir isso); a exceção é a nota de uma base com `order`, com `manageProperties`
//     ligado, em que as chaves visíveis trocam de lugar entre si na mesma gravação
//     (`reorderFrontmatterKeys`, que nunca muda um valor; se ela recusa, o valor se grava sem
//     reordenar); e o arquivo só é trocado se ainda tem os bytes lidos no começo da
//     tentativa, relidos antes de cada `rename`: se mudou no meio, a tentativa recomeça do
//     zero (até `MAX_EDIT_ATTEMPTS`); só uma mudança feita entre a última comparação e o
//     `rename` que dá certo é sobrescrita;
//   - a linha devolvida sai do `toPageProperty` com um contexto igual ao do build (a visão da
//     base da nota incluída), então é a mesma que o próximo build grava;
//   - `expected` e o "mesmo valor do disco" comparam textos em NFC: um valor que só muda a
//     forma Unicode não reescreve a nota nem é conflito;
//   - com `manageProperties` ligado, um valor novo de seleção (única ou múltipla) numa base que
//     declara `options` para a chave vira opção no fim, sem cor; uma falha aí só avisa no log;
//   - com `manageProperties` ligado, uma chave que a base da nota gere e que a nota não tem (a
//     linha `missing`) se preenche gravando a chave no lugar da `order` (`insertFrontmatterKey`,
//     que cria o frontmatter numa nota sem ele); se outro já criou a chave, em qualquer grafia,
//     é 409 com a linha atual;
//   - uma relação com limite de uma página não passa a ter mais de um item, nem troca itens enquanto
//     tiver mais de um: só diminui;
//   - com `createNotes` ligado, as notas que uma relação cita podem nascer no mesmo pedido
//     (`lib/note-create.ts`): são conferidas antes de qualquer gravação, gravadas uma vez logo antes do
//     valor e desfeitas, ainda na fila, se o valor não chega ao disco.
import fsp from 'fs/promises'
import path from 'path'
import type { VaultConfig } from '@/types'
import type { PageProperty, PropertyValue } from '@/builder/types'
import type { LinkResolver } from '@/builder/link-resolver'
import { ImageHandler } from '@/builder/image-handler'
import { isInCommentsFolder, noteFamilyFields } from '@/builder/note-family'
import {
  isHiddenProperty,
  missingPageProperty,
  missingPropertyType,
  toPageProperty,
  valueCitesImage,
  type PropertyRenderContext,
} from '@/builder/plugins/properties'
import {
  parseObsidianTypes,
  parseVaultwrightProperties,
  resolvePropertyType,
  type PropertyConfig,
} from '@/builder/property-types'
import { scanImages } from '@/builder/scanner'
import { loadVaultIgnore, type VaultIgnore } from '@/builder/vault-ignore'
import {
  editFrontmatterValue,
  readFrontmatterData,
  readFrontmatterModel,
  validateEditValue,
  yamlString,
  type EditRefusal,
} from '@/lib/frontmatter-edit'
import { insertFrontmatterKey, insertionAfter, reorderFrontmatterKeys } from '@/lib/frontmatter-structure'
import { captured } from '@/lib/history-capture'
import { createRefusals, planNotes, withLeftover, writePlanned, type NoteRequest, type PlannedNote } from '@/lib/note-create'
import { safePagePath, scannedVaultFile } from '@/lib/pending-page'
import { builtPage, getBases } from '@/lib/vault'
import { MALFORMED_REREAD_MS, updateVaultwright } from '@/lib/vaultwright-store'
import { findKey, foldKey, nfc } from '@/lib/nfc'
import { baseView, type BaseView } from '@/builder/vaultwright'
import { CONFIG_UNREADABLE, IMAGE_VALUE_ERROR, PropertyError, TYPE_CHANGE_ERROR } from '@/lib/property-messages'
import { codeOf, markWrote, overLocks, readBytes, replaceFileIfUnchanged, vaultLinkResolver, withVaultLock } from '@/lib/vault-write'
import { wikilinkTarget } from '@/lib/wikilink-label'

// A primeira tentativa mais até 3 refeitas, quando a nota muda entre a leitura e a troca.
export const MAX_EDIT_ATTEMPTS = 4

export { PropertyError }

// Ganchos para os testes: `beforeCommit` roda com o temporário já gravado, logo antes de
// conferir os bytes (simula outro escritor); `afterCommit` roda logo depois da troca (simula
// um erro com o disco já mudado).
type CommitHook = (file: string) => void | Promise<void>

export const propertyHooks: { beforeCommit: CommitHook; afterCommit: CommitHook } = {
  beforeCommit: () => {},
  afterCommit: () => {},
}

// A mensagem de cada recusa do `lib/frontmatter-edit.ts`.
const REFUSAL_MESSAGES: Record<EditRefusal, string> = {
  'no-frontmatter': 'A nota não tem propriedades',
  'too-heavy': 'As propriedades da nota são pesadas demais para o app editar: texto ou referências do YAML demais',
  unreadable: 'As propriedades da nota não puderam ser lidas',
  'duplicate-key': 'A nota tem uma propriedade repetida',
  'not-a-map': 'O bloco de propriedades da nota não é uma lista de nomes e valores',
  'missing-key': 'A propriedade não existe na nota',
  anchor: 'A propriedade usa uma âncora do YAML, ou uma referência a uma, e não pode ser reescrita',
  unsupported: 'As propriedades desta nota estão escritas de uma forma que não dá para reescrever com segurança',
  'verify-failed': 'A gravação foi cancelada: o resultado não conferiu',
}

const notFound = (): PropertyError => new PropertyError(404, 'Nota não encontrada')

// Igualdade de valores JSON: listas na ordem, objetos sem depender da ordem das chaves, textos
// em NFC (acento composto ou decomposto é o mesmo valor).
function sameJson(a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string') return nfc(a) === nfc(b)
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]))
  }
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const ra = a as Record<string, unknown>
    const rb = b as Record<string, unknown>
    const ka = Object.keys(ra)
    return ka.length === Object.keys(rb).length && ka.every(k => Object.hasOwn(rb, k) && sameJson(ra[k], rb[k]))
  }
  return a === b
}

// ─── Configuração de propriedades ─────────────────────────────────────────────

// Cópia das constantes privadas `OBSIDIAN_TYPES_FILE` e `VAULTWRIGHT_FILE` de
// `builder/property-types.ts`: mude lá e aqui juntos.
const OBSIDIAN_TYPES_FILE = '.obsidian/types.json'
const VAULTWRIGHT_FILE = '.vaultwright/properties.json'

// Texto de um arquivo de configuração; `null` = ausente. Insiste sob trava, como na nota.
// Qualquer outro erro é 503: sem o arquivo, uma chave `readonly` ficaria editável naquele
// instante, e o tipo da linha poderia sair outro. O aviso leva o arquivo e o código, sem o
// caminho absoluto.
async function readConfigFile(vaultPath: string, rel: string): Promise<string | null> {
  try {
    return await overLocks(() => fsp.readFile(path.join(vaultPath, rel), 'utf8'))
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return null
    console.warn(`${rel}: não foi possível ler (${codeOf(e) || 'erro sem código'}); edição recusada`)
    throw new PropertyError(503, CONFIG_UNREADABLE)
  }
}

// Espera antes de reler um arquivo de configuração malformado (a mesma do `.vaultwright` gravado
// pelo app): o tempo de uma regravação que não é atômica (esvaziar e escrever de novo) terminar.
export { MALFORMED_REREAD_MS }

// Um arquivo de configuração lido e interpretado; `null` = ausente. Malformado (o parser
// devolve `null`: JSON inválido, versão ou formato inesperado, arquivo vazio) é relido uma vez
// depois de `MALFORMED_REREAD_MS` e, se continuar, é 503: lido no meio de uma regravação, ele
// tiraria por um instante as travas `readonly` e os tipos declarados.
async function readConfig<T>(
  vaultPath: string,
  rel: string,
  parse: (text: string) => T | null,
  reason: string,
): Promise<T | null> {
  for (let attempt = 0; ; attempt++) {
    const text = await readConfigFile(vaultPath, rel)
    if (text === null) return null
    const parsed = parse(text)
    if (parsed !== null) return parsed
    if (attempt === 1) break
    await new Promise(resolve => setTimeout(resolve, MALFORMED_REREAD_MS))
  }
  console.warn(`${rel}: ${reason}; edição recusada`)
  throw new PropertyError(503, CONFIG_UNREADABLE)
}

/**
 * A configuração de propriedades do vault, com os parsers do build (`parseObsidianTypes`,
 * `parseVaultwrightProperties`). Como no build, arquivo ausente conta como vazio. Ao contrário
 * do `loadPropertyConfig` do build, que nunca lança e ignora o arquivo malformado, a API não
 * falha aberta: um erro de leitura, ou um arquivo que continua malformado depois de relido, é
 * `PropertyError` 503.
 */
export async function readPropertyConfig(vaultPath: string): Promise<PropertyConfig> {
  const config: PropertyConfig = {
    types: new Map(), readonly: new Set(), select: new Map(), colors: new Map(), relation: new Map(),
    bases: new Map(), version: 1,
  }

  const types = await readConfig(vaultPath, OBSIDIAN_TYPES_FILE, parseObsidianTypes, 'JSON inválido ou formato inesperado')
  if (types) config.types = types

  const vw = await readConfig(
    vaultPath,
    VAULTWRIGHT_FILE,
    text => parseVaultwrightProperties(text, (msg) => console.warn(msg)),
    'JSON inválido, versão ou formato inesperado',
  )
  if (vw) Object.assign(config, vw)

  return config
}

// O contexto de render do build (`builder/pipeline.ts`): o mesmo `LinkResolver`, o mesmo
// índice de imagens e a mesma configuração de propriedades. O resolver e o índice varrem o
// vault, então cada um só é montado quando um valor precisa dele.
function renderContext(vault: VaultConfig, ig: VaultIgnore, config: PropertyConfig): PropertyRenderContext {
  let resolver: LinkResolver | null = null
  let images: ImageHandler | null = null
  return {
    renderWikilinks: s => (resolver ??= vaultLinkResolver(vault.path, ig)).replaceWikilinksEscaped(s, vault.slug),
    resolveImage: p => (images ??= new ImageHandler(vault.path, vault.slug, scanImages(vault.path, ig))).resolve(p),
    config,
  }
}

// As chaves do frontmatter na ordem do arquivo e na grafia dele (`[]` sem frontmatter): onde a
// chave nova entra depende delas.
function fileKeys(text: string): string[] {
  const model = readFrontmatterModel(text)
  return model.ok ? model.model.keyLines.map(line => line.key) : []
}

// O BOM fica no texto (`ignoreBOM`), para voltar igual na gravação.
const decodeUtf8 = (b: Buffer): string => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b)

// Os itens novos de um valor de seleção (única ou múltipla) numa base que declara `options` para
// a chave viram opções no fim, sem cor (`updateVaultwright`, dentro da mesma fila). "Novo" é o
// que o valor anterior não tinha (em NFC); o que já é opção fica onde está. Uma falha aqui não
// desfaz o valor, que já foi gravado: só avisa no log.
async function appendNewOptions(
  vault: VaultConfig, view: BaseView, key: string, current: PageProperty, value: unknown,
): Promise<void> {
  const format = view.format(key, current.type)
  if (view.path === null || (format !== 'select' && format !== 'multi-select')) return
  if (view.declared(key)?.options === undefined) return
  const before = new Set((Array.isArray(current.value) ? current.value : [current.value]).map(v => typeof v === 'string' ? nfc(v.trim()) : v))
  const items = (Array.isArray(value) ? value : [value])
    .filter((v): v is string => typeof v === 'string' && v.trim() !== '' && !before.has(nfc(v.trim())))
  if (items.length === 0) return
  try {
    await updateVaultwright(vault, view.path, base => {
      for (const item of items) base.appendOption(key, item)
    })
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    console.warn(`[properties] opção não gravada no .vaultwright: ${yamlString(view.path)} ${yamlString(key)}: ${yamlString(reason)}`)
  }
}

// A nota tem no disco os bytes `content`? Uma troca que devolve erro pode ter valido (a rede cai depois
// dela). `unread` é a resposta quando ela não se lê.
async function onDisk(abs: string, content: Buffer, unread: boolean): Promise<boolean> {
  try {
    return (await readBytes(abs))?.equals(content) === true
  } catch {
    return unread
  }
}

export interface EditedProperty {
  property: PageProperty
  // Caminho canônico da nota (a caixa do disco), sem `.md`.
  notePath: string
  // `false` quando o valor já era esse antes da edição, e nenhuma nota foi criada: nada foi gravado.
  wrote: boolean
  // As notas criadas (`create`), sem `.md`, na ordem do pedido.
  created: string[]
}

// O pedido passa do limite de uma página da relação? O que já tem mais de um item pode diminuir.
function exceedsLimit(view: BaseView, key: string, current: PageProperty, value: PropertyValue): boolean {
  if (view.relationLimit(key) !== 1 || view.format(key, current.type) !== 'relation') return false
  const before = Array.isArray(current.value) ? current.value.length : 0
  return Array.isArray(value) && value.length > 1 && value.length >= before
}

// Os planos das notas que o valor pede para criar. Só numa relação, e só de itens do valor. Um link que
// já estava nele e leva a uma nota não se cria: o item passaria a citar outra, sem aviso.
async function planCreate(
  vault: VaultConfig, ig: VaultIgnore, view: BaseView, config: PropertyConfig, key: string, current: PageProperty,
  value: PropertyValue, create: NoteRequest[],
): Promise<PlannedNote[]> {
  const target = view.relationTarget(key)
  if (target === undefined || view.format(key, current.type) !== 'relation') throw createRefusals.notRelation()
  if (!Array.isArray(value)) throw createRefusals.notInValue()
  const astray = create.find(c => !value.includes(c.item))
  if (astray) throw createRefusals.notInValue(astray.item)
  const plans = await planNotes(vault, target, config, create)
  const before = new Set((Array.isArray(current.value) ? current.value : []).map(item => foldKey(String(item).trim())))
  const kept = create.map(c => c.item).filter(item => before.has(foldKey(item)))
  if (kept.length > 0) {
    const resolver = vaultLinkResolver(vault.path, ig)
    const live = kept.find(item => resolver.resolve(wikilinkTarget(item) ?? '') !== undefined)
    if (live !== undefined) throw createRefusals.linked(live)
  }
  return plans
}

/**
 * Troca o valor de `key`, uma propriedade que já existe na nota `path`. `expected` é o valor
 * que o cliente viu (a linha do build); se o disco tem outro, é 409 com a linha atual.
 * `confirm` libera a troca de um valor que não é do tipo da propriedade (mismatch). `username` e
 * `userUid` são de quem editou, para o histórico. `create` são os itens do valor cujas notas devem nascer junto; o link
 * final de cada uma toma o lugar do item.
 */
export function editProperty(
  vault: VaultConfig,
  input: { path: string; key: string; value: unknown; expected: unknown; confirm: boolean; username?: string; userUid?: string; create?: NoteRequest[] },
): Promise<EditedProperty> {
  // A nota de uma troca que lançou com o disco já mudado: nada mais se grava, só se relê a linha, e
  // qualquer erro daí em diante leva a nota, para a rota pedir o build.
  let failed: string | null = null
  const create = input.create ?? []
  let plans: PlannedNote[] = []
  // As notas do plano já no disco, e o valor também: a partir daí elas ficam.
  let written: Awaited<ReturnType<typeof writePlanned>> | null = null
  let landed = false

  const edit = async (): Promise<EditedProperty> => {
    const { key } = input
    if (create.length > 0 && vault.createNotes !== true) throw createRefusals.disabled()
    if (!safePagePath(input.path)) throw new PropertyError(400, 'Caminho inválido')
    if (isInCommentsFolder(input.path)) throw notFound()

    const ig = loadVaultIgnore(vault.path)
    // Uma vez por requisição, antes de tocar a nota: o 503 de configuração ilegível sai aqui.
    const config = await readPropertyConfig(vault.path)
    let general = renderContext(vault, ig, config)
    // Grava as notas do plano, uma vez só, por mais tentativas que a edição faça. Os links passam a se
    // resolver com elas.
    const writeNotes = async (): Promise<void> => {
      if (written || plans.length === 0) return
      written = await writePlanned(vault, plans, { username: input.username, userUid: input.userUid })
      general = renderContext(vault, ig, config)
    }
    const created = () => plans.map(p => p.path)
    // As bases do último build, com que o build casa as entradas de `bases`.
    const allBases = getBases(vault.slug).map(b => b.path)
    // O valor que a tentativa anterior tentou gravar, e a linha de antes dela.
    let tried: { value: PropertyValue; before: PageProperty } | null = null

    // A volta depois da última tentativa só relê a nota: responde com a linha que está no disco.
    for (let attempt = 0; ; attempt++) {
      // O arquivo: visível para o scanner, no caminho canônico, extensão `.md` minúscula.
      const file = scannedVaultFile(vault.path, `${input.path}.md`, ig)
      if (!file || !file.rel.endsWith('.md')) throw notFound()
      const notePath = file.rel.slice(0, -3)
      if (isInCommentsFolder(notePath)) throw notFound()

      // A nota no build. A chave em si é conferida no disco.
      const page = builtPage(vault.slug, notePath)
      if (!page) throw notFound()
      if (!Array.isArray(page.properties)) throw new PropertyError(422, 'A nota não tem propriedades editáveis')
      // A visão da base da nota no build (`PageMeta.base`), como o build monta a linha.
      const view = baseView(general.config, typeof page.base === 'string' ? page.base : null, allBases)
      const ctx: PropertyRenderContext = { ...general, view }

      const original = await readBytes(file.abs)
      if (!original) throw notFound()
      let text: string
      try {
        text = decodeUtf8(original)
      } catch {
        throw new PropertyError(422, 'A nota não está em UTF-8')
      }

      // Uma chave que a base da nota gere e que a nota não tem (a linha `missing` do build) se
      // preenche gravando a chave, só com `manageProperties` ligado. Uma nota sem frontmatter
      // ganha o bloco.
      const managed = vault.manageProperties === true && view.path !== null && view.managedKeys().includes(key)
      const read = readFrontmatterData(text)
      if (!read.ok && !(read.reason === 'no-frontmatter' && managed)) {
        throw new PropertyError(422, REFUSAL_MESSAGES[read.reason])
      }
      const data = read.ok ? read.data : {}
      // Chave escondida é 422 para todos, antes de qualquer 409 (inclusive o de outra grafia).
      if (isHiddenProperty(key, noteFamilyFields(data).noteType !== null)) {
        throw new PropertyError(422, 'Esta propriedade não se edita')
      }
      const missing = !Object.hasOwn(data, key)
      if (missing) {
        if (!managed) throw new PropertyError(422, REFUSAL_MESSAGES['missing-key'])
        // Outro já criou a chave em outra grafia: o cliente recebe a linha que existe.
        const other = findKey(Object.keys(data), key)
        if (other !== undefined) {
          throw new PropertyError(409, 'A propriedade mudou desde que foi aberta', {
            property: toPageProperty(other, data[other], ctx),
          })
        }
      }

      // A linha ausente tem o tipo que o build lhe deu (o `types.json`, o nome e o formato vêm
      // antes, como no build; o tipo visto no grupo vem da linha do build).
      const builtType = page.properties.find(row => row?.key === key)?.type
      const current = missing
        ? missingPageProperty(key, missingPropertyType(key, ctx, builtType), ctx)
        : toPageProperty(key, data[key], ctx)
      if (current.locked) throw new PropertyError(422, 'A propriedade é somente leitura')

      // Numa repetição, o valor já no disco é o da tentativa anterior, que valeu com erro (e outra chave
      // mudou logo depois), ou o mesmo valor posto por outro: conta como gravado.
      if (tried && !current.mismatch && sameJson(tried.value, current.value)) {
        if (vault.manageProperties === true) await appendNewOptions(vault, view, key, tried.before, tried.value)
        return { property: current, notePath, wrote: true, created: created() }
      }
      if (failed !== null || attempt === MAX_EDIT_ATTEMPTS) {
        throw new PropertyError(409, 'A nota mudou enquanto era gravada', { property: current })
      }

      // Os dois 409 vêm antes da validação: se o disco (ou o `types.json`) mudou desde que o
      // cliente abriu a linha, o valor mandado foi pensado para outro tipo, e o que ele precisa
      // é da linha atual, não de um 400.
      if (!sameJson(input.expected, current.value)) {
        throw new PropertyError(409, 'A propriedade mudou desde que foi aberta', { property: current })
      }
      if (current.mismatch && !input.confirm) {
        throw new PropertyError(409, 'O valor atual não é do tipo da propriedade: confirme para substituir', {
          property: current,
        })
      }

      const valid = validateEditValue(current.type, input.value)
      if (!valid.ok) {
        // O `types.json` pode ter mudado o tipo sem mudar o valor normalizado, e aí nenhum dos
        // 409 acima dispara. Se o tipo da linha no build difere do tipo no disco, o valor foi
        // pensado para o tipo antigo: o cliente recebe a linha atual. Só no erro de validação,
        // então um valor válido no tipo novo passa e não há laço até o rebuild.
        const seen = page.properties.find((row) => row?.key === key)
        if (seen && seen.type !== current.type) {
          throw new PropertyError(409, 'A propriedade mudou desde que foi aberta', { property: current })
        }
        throw new PropertyError(400, valid.error)
      }
      let { value } = valid
      // Um valor que cita imagem do vault não se grava, em qualquer tipo e formato: inteiro ele
      // travaria a linha, e um embed no meio do texto vira imagem na saída do DataviewJS
      // (`valueCitesImage`).
      if (valueCitesImage(value)) throw new PropertyError(400, IMAGE_VALUE_ERROR)

      const unchanged = () => !current.mismatch && sameJson(value, current.value)
      if (!unchanged() && exceedsLimit(view, key, current, value)) {
        throw new PropertyError(400, 'Esta relação aceita uma página só', { code: 'relation-limit' })
      }
      if (create.length > 0) {
        if (plans.length === 0) plans = await planCreate(vault, ig, view, config, key, current, value, create)
        const links = new Map(plans.map(p => [p.item, p.link]))
        const linked = validateEditValue(current.type, (value as string[]).map(item => links.get(item) ?? item))
        if (!linked.ok) throw new PropertyError(400, linked.error)
        value = linked.value
        if (valueCitesImage(value)) throw new PropertyError(400, IMAGE_VALUE_ERROR)
      }

      if (unchanged()) {
        // O link já estava no valor, morto: só a nota faltava.
        await writeNotes()
        const property = written ? toPageProperty(key, data[key], { ...general, view }) : current
        return { property, notePath, wrote: written !== null, created: created() }
      }

      const edited = missing
        ? insertFrontmatterKey(text, key, { type: current.type, value }, insertionAfter(view.order, fileKeys(text), key))
        : editFrontmatterValue(text, key, { type: current.type, value })
      if (!edited.ok) throw new PropertyError(422, REFUSAL_MESSAGES[edited.reason])
      // Uma edição nunca muda o tipo da propriedade: o tipo que o próximo build daria ao valor
      // gravado tem de ser o da linha. Limpar um número, um checkbox ou uma data inferidos
      // (`key:` vazio se lê `null`, que se infere texto) ou pôr cara de data num texto mudaria.
      const next = readFrontmatterData(edited.text)
      if (!next.ok || !Object.hasOwn(next.data, key)) {
        throw new PropertyError(422, REFUSAL_MESSAGES['verify-failed'])
      }
      if (resolvePropertyType(key, next.data[key], ctx.config) !== current.type) {
        throw new PropertyError(400, TYPE_CHANGE_ERROR)
      }
      // Com `manageProperties` ligado, a nota de uma base com `order` sai com as chaves visíveis
      // nessa ordem, na mesma gravação. Se a reordenação recusar, o valor se grava sem ela.
      let output = edited.text
      if (vault.manageProperties === true && view.path !== null && view.order.length > 0) {
        const family = noteFamilyFields(next.data).noteType !== null
        const sorted = reorderFrontmatterKeys(edited.text, view.order, k => isHiddenProperty(k, family))
        if (sorted.ok) output = sorted.text
      }

      await writeNotes()
      const abs = file.abs
      const content = Buffer.from(output, 'utf8')
      const meta = { source: 'app', username: input.username, userUid: input.userUid } as const
      let replaced: boolean
      try {
        replaced = await captured(vault.path, notePath, original, content, meta, () =>
          replaceFileIfUnchanged(abs, content, original, () => propertyHooks.beforeCommit(abs)),
        )
      } catch (e) {
        if (await onDisk(abs, original, false)) throw e
        console.warn(`[properties] a gravação devolveu erro com a nota já mudada: ${codeOf(e) || 'erro'}`)
        failed = notePath
        replaced = false
      }
      if (!replaced && !(await onDisk(abs, content, true))) {
        tried = { value, before: current }
        continue
      }
      landed = true

      // O disco já mudou: qualquer erro daqui em diante leva a nota, para a rota pedir o build.
      try {
        await propertyHooks.afterCommit(abs)
        const after = await readBytes(abs)
        if (!after) throw new Error('a nota sumiu logo depois da gravação')
        const reread = readFrontmatterData(decodeUtf8(after))
        if (!reread.ok || !Object.hasOwn(reread.data, key)) {
          throw new Error('a nota mudou logo depois da gravação')
        }
        const property = toPageProperty(key, reread.data[key], { ...general, view })
        if (vault.manageProperties === true) await appendNewOptions(vault, view, key, current, value)
        return { property, notePath, wrote: true, created: created() }
      } catch (e) {
        throw markWrote(typeof e === 'object' && e !== null ? e : new Error(String(e)), notePath, created())
      }
    }
  }

  return withVaultLock(vault.slug, async () => {
    try {
      return await edit()
    } catch (e) {
      throw written && !landed ? withLeftover(e, await written.undo()) : e
    }
  }).catch((e: unknown) => {
    throw failed === null ? e : markWrote(e, failed)
  })
}
