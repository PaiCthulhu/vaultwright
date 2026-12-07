'use client'

import {
  useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type MouseEvent, type ReactNode, type Ref, type RefObject,
} from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { PageProperty, RelationEntry } from '@/builder/types'
import { fetchPropertyOptions, fetchPropertyValues } from '@/lib/property-client'
import type { ChipColor, ChosenColors } from '@/lib/property-color'
import { chipLook, type CustomColor } from '@/lib/custom-color'
import type { OptionItem } from '@/lib/property-config'
import { nfc } from '@/lib/nfc'
import { inOptionOrder } from '@/lib/property-options'
import type { BaseOps } from '@/components/viewer/PropertyOperation'
import { MenuIcon, handleIcon } from '@/components/viewer/MenuIcon'
import { OptionEditor } from '@/components/viewer/OptionEditor'
import { OptionPopover, type OptionPopoverClose } from '@/components/viewer/OptionPopover'
import { useOptionEdits, type OptionEdits } from '@/components/viewer/useOptionEdits'
import { useSuggestionReorder } from '@/components/viewer/useSuggestionReorder'
import {
  candidateOf, relationCreate, relationEnterPick, relationExclude, removeHints,
} from '@/lib/property-relation'
import { isNoteItem, itemLabel } from '@/lib/wikilink-label'
import { truncatedTitle } from '@/lib/truncated-title'
import {
  MAX_PROPERTY_TEXT, enterPick, menuEntries, menuModel, sameValue,
  type MenuEntry, type MenuModel, type ScalarEditorType,
} from '@/lib/property-edit'

// Controles de edição do bloco Propriedades. Eles só coletam o que o usuário escolheu: o
// PropertiesBlock valida, confirma e grava.

const INPUT_TYPES: Record<ScalarEditorType, string> = {
  text: 'text',
  number: 'number',
  date: 'date',
  datetime: 'datetime-local',
}

// Número ou data que o navegador não entende ("1e", "1-2", data pela metade) chega com o
// `value` vazio, e vazio limpa o valor. Vai no lugar um texto que `textDraftValue` recusa
// para número e data, e a linha mostra o erro do tipo em vez de apagar o que havia. O tipo
// texto nunca tem entrada ruim.
const BAD_INPUT = '?'

// Campo de um valor escalar. Não controlado: o texto digitado mora no próprio input, e um
// refresh da página não o toca.
//
// `unchanged`: o campo tem o mesmo texto que mostrou ao abrir. Ele é comparado com o
// `value` lido logo depois de montar, já sanitizado pelo navegador, e não com `initial`: um
// texto com espaços em volta, ou que o input reescreve, não conta como mudança. O blur sem
// mudança cancela; o Enter sem mudança chega ao pai, que só fecha (ou confirma a troca de
// um valor fora do tipo, que é o que o Enter pede ali).
export function ScalarEditor({ type, initial, label, onCommit, onCancel }: {
  type: ScalarEditorType
  initial: string
  label: string
  onCommit(text: string, info: { unchanged: boolean }): void
  onCancel(): void
}) {
  // Fecha uma vez só. O Enter e o Esc tiram o input da tela, e o navegador pode disparar o
  // blur logo em seguida: sem isto, esse blur gravaria de novo, ou gravaria depois do Esc.
  const closed = useRef(false)
  const shown = useRef<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  // O Chrome gira o número com a roda do mouse quando o input está focado, e o blur gravaria
  // o valor girado sem querer. Listener nativo e não passivo: o `onWheel` do React é passivo,
  // e nele o preventDefault é ignorado. Sem foco, a roda segue rolando a página.
  useEffect(() => {
    const input = inputRef.current
    if (type !== 'number' || !input) return
    const onWheel = (e: WheelEvent) => {
      if (document.activeElement === input) e.preventDefault()
    }
    input.addEventListener('wheel', onWheel, { passive: false })
    return () => input.removeEventListener('wheel', onWheel)
  }, [type])

  function finish(input: HTMLInputElement, how: 'enter' | 'blur' | 'escape') {
    if (closed.current) return
    closed.current = true
    if (how === 'escape') return onCancel()
    if (input.validity.badInput) return onCommit(BAD_INPUT, { unchanged: false })
    const unchanged = input.value === shown.current
    if (unchanged && how === 'blur') return onCancel()
    onCommit(input.value, { unchanged })
  }

  return (
    <input
      ref={el => {
        inputRef.current = el
        if (el && shown.current === null) shown.current = el.value
      }}
      className="vault-prop-input"
      type={INPUT_TYPES[type]}
      defaultValue={initial}
      aria-label={label}
      autoFocus
      // Sem maxLength: ele cortaria a colagem em silêncio, e o `textDraftValue` recusa o texto
      // grande demais com o aviso.
      // Sem inputMode: o teclado "decimal" do iOS não tem a tecla de menos.
      step={type === 'number' ? 'any' : undefined}
      onKeyDown={e => {
        // Durante a composição (IME), Enter e Esc são da composição.
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') {
          e.preventDefault()
          finish(e.currentTarget, 'enter')
        } else if (e.key === 'Escape') {
          e.preventDefault()
          finish(e.currentTarget, 'escape')
        }
      }}
      onBlur={e => {
        // Alt-tab ou troca de aba também disparam blur: a janela sem foco não é "terminei", e
        // gravaria o texto pela metade. O editor fica aberto, e o navegador devolve o foco.
        if (!document.hasFocus()) return
        finish(e.currentTarget, 'blur')
      }}
    />
  )
}

// O mousedown num botão ou num item do menu tiraria o foco do campo, e o focusout fecharia
// o editor antes do click.
const keepFocus = (e: MouseEvent) => e.preventDefault()

// O evento veio da edição de uma opção (a camada ao lado da lista), que cuida do próprio foco e das
// próprias teclas.
const inOptionEdit = (target: EventTarget | null) => target instanceof Element && target.closest('.vault-prop-optedit') !== null

// O mousedown que pode levar o foco: o do campo do seletor, e o de um campo da edição de uma opção
// (o nome, os do seletor da cor). Num chip, no espaço entre eles, no menu, num botão ou no vazio da
// edição, o foco fica onde está, e o click vale do mesmo jeito: um foco que fosse para o body (o
// vazio da edição, o botão no Safari) fecharia o editor.
const takesFocus = (target: EventTarget, input: HTMLInputElement | null) =>
  target === input || (target instanceof HTMLInputElement && inOptionEdit(target))

// A seta para a direita abre a edição da opção ativa só sem modificador (Alt+→ é "Avançar", Shift+→
// estende a seleção) e com o cursor no fim do texto, sem seleção: fora disso, ela é de quem edita o
// texto ou do navegador.
const caretAtEnd = (input: HTMLInputElement) =>
  input.selectionStart === input.value.length && input.selectionEnd === input.value.length
const plainKey = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
  !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey

// A posição da opção ativa entre as do menu, ou -1. A ativa é guardada pelo valor, não pela
// posição: uma ordem nova das sugestões (a configuração que chega, um arrasto) muda as posições, e a
// ativa continua a mesma; a que saiu do menu (filtrada, escolhida) deixa de ser a ativa. Comparação
// exata: o valor guardado é o próprio texto de uma das opções, e duas grafias da mesma opção (em NFC
// e em NFD) são duas linhas do menu.
function activeIndex(options: readonly string[], active: string | null): number {
  return active === null ? -1 : options.indexOf(active)
}

// O foco caiu no body, ou ficou num elemento que saiu da tela.
function focusLost(): boolean {
  const now = document.activeElement
  return !now || now === document.body || !now.isConnected
}

/**
 * O que o bloco dá ao seletor de valor (seleção única ou múltipla) de quem gerencia as propriedades
 * da base, numa linha que não é relação: com ele, cada opção ganha o "…", que abre a edição dela.
 */
export interface EditorManage {
  row: PageProperty
  ops: BaseOps
  /** Por que renomear e excluir uma opção não podem agora, ou null. */
  optionReason: string | null
  /** Por que criar, ordenar e trocar a cor das opções não podem agora, ou null. */
  configReason: string | null
  /** Mostra a cor nova de uma opção na página já; devolve como desfazê-la. */
  onColor: (name: string, color: ChipColor, custom?: CustomColor) => () => void
  /** Falha que chega depois de o seletor fechar. */
  onFailure: (errorKey: string) => void
}

/** A edição aberta no seletor: a opção (como a configuração a tem), a linha dela e o seletor. */
export interface OpenOptionEdit {
  item: OptionItem
  /** A linha da opção na lista (onde a edição se ancora). */
  anchor: HTMLElement
  /** O invólucro do seletor, posicionado: a edição é desenhada nele, irmã da lista. */
  container: HTMLElement
}

/** O que o `OptionMenu` recebe para mostrar o "…" e a edição de uma opção. */
export interface OptionMenuManage {
  row: PageProperty
  ops: BaseOps
  edits: OptionEdits
  /** Por que renomear e excluir a opção não podem agora, ou null. */
  opReason: string | null
  /** Por que trocar a cor não pode agora, ou null. */
  configReason: string | null
  /** A edição aberta, ou null. */
  open: OpenOptionEdit | null
  /** O "…" de uma opção (`name` como a configuração a tem; `anchor`, a linha): abre a edição; na aberta, fecha. */
  toggle(name: string, anchor: HTMLElement): void
  /** Fecha a edição (Esc, clique fora, Enter com o mesmo nome); o foco que estava nela volta ao campo. */
  close(reason: OptionPopoverClose): void
  /** Renomear ou excluir a opção começou: o seletor fecha sem gravar mudança de valor. */
  started(): void
  /** Devolve o foco ao campo (a alça que o recebeu num clique). */
  focusField(): void
}

const NO_COLOR = () => () => {}
const NO_FAILURE = () => {}
const NO_OPTIONS: readonly OptionItem[] = []

/** As edições da configuração no seletor de valor, e quem as pede (undefined sem gestão ou numa relação). */
interface SelectorEdits {
  active: EditorManage | undefined
  edits: OptionEdits
}

/**
 * As edições da configuração no seletor de valor, iguais no SelectEditor e no ListEditor
 * (`useOptionEdits`, chamado sempre, inerte sem gestão ou numa relação), e a leitura da configuração
 * ao abrir. Vêm antes do modelo do menu, que ordena as sugestões pela lista de opções
 * (`useOptionOrder`).
 */
function useSelectorEdits(manage: EditorManage | undefined, propKey: string, relation: boolean | undefined): SelectorEdits {
  // Numa relação, as sugestões são notas: sem edição de opção.
  const active = relation ? undefined : manage
  const ops = active?.ops ?? null
  const edits = useOptionEdits(active?.row ?? { key: propKey }, ops, {
    configReason: active?.configReason ?? null,
    onColor: active?.onColor ?? NO_COLOR,
    onFailure: active?.onFailure ?? NO_FAILURE,
  })

  // Sem a configuração (o menu da propriedade ainda não abriu nesta página), ela é lida ao abrir: sem
  // ela não há lista de opções, e o "…" e a alça só aparecem quando chega. Uma leitura que falha não
  // se repete.
  const load = ops?.loadConfig
  const loaded = ops?.config != null
  useEffect(() => {
    if (load && !loaded) void load()
  }, [load, loaded])
  return { active, edits }
}

/**
 * Com gestão, as sugestões que são opção declarada vêm na ordem da configuração (a que vale agora,
 * com a local enquanto uma ordem nova grava), antes das outras: o índice do último build pode estar
 * atrás dela, e a ordem que um arrasto grava aparece na hora. Sem gestão, a ordem do índice.
 */
function useOptionOrder(entries: MenuEntry[], { active, edits }: SelectorEdits): readonly MenuEntry[] {
  const options = active ? edits.shown : NO_OPTIONS
  return useMemo(() => inOptionOrder(entries, e => e.value, options), [entries, options])
}

/** Os nomes (em NFC) das opções declaradas, que o limite de sugestões não corta. Só com gestão. */
function useDeclared({ active, edits }: SelectorEdits): ReadonlySet<string> {
  const options = active ? edits.shown : NO_OPTIONS
  return useMemo(() => new Set(options.filter(o => o.declared).map(o => nfc(o.name))), [options])
}

/**
 * A edição de uma opção pelo seletor de valor, igual no SelectEditor e no ListEditor: a opção aberta
 * e o foco em volta dela, sobre as edições de `useSelectorEdits`. `visible` são as sugestões à
 * mostra: a opção aberta que sai delas (filtrada, ou excluída em outra aba) fecha a edição.
 * `onStarted` fecha o seletor sem gravar.
 */
function useOptionMenuEdit({ source, visible, inputRef, onStarted }: {
  source: SelectorEdits
  visible: readonly string[]
  inputRef: RefObject<HTMLInputElement | null>
  onStarted: () => void
}): { menu: OptionMenuManage | undefined; openActive(value: string, row: HTMLElement | null): boolean } {
  const { active, edits } = source
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const [open, setOpen] = useState<{ name: string; anchor: HTMLElement; container: HTMLElement } | null>(null)
  const itemOf = (name: string) =>
    edits.list.find(o => o.name === name) ?? edits.list.find(o => nfc(o.name) === nfc(name))
  const item = open === null ? undefined : itemOf(open.name)
  const shown = item !== undefined && visible.some(v => nfc(v) === nfc(item.name))
  // A opção aberta saiu da configuração ou da lista: a edição fecha já neste render, e o efeito
  // abaixo devolve ao campo o foco que caiu no body com ela.
  const [lost, setLost] = useState(0)
  if (open !== null && !shown) {
    setOpen(null)
    setLost(n => n + 1)
  }
  useLayoutEffect(() => {
    if (lost !== 0 && focusLost()) inputRef.current?.focus({ preventScroll: true })
  }, [lost, inputRef])

  // Antes de a edição sair da tela com o foco dentro dela (ou com o foco já no body), ele volta ao
  // campo: o controle que some com o foco o deixaria no body, e um valor escolhido em seguida não
  // saberia para qual linha devolvê-lo.
  function park() {
    const layer = open?.container.querySelector('.vault-prop-optedit')
    if (focusLost() || layer?.contains(document.activeElement)) inputRef.current?.focus({ preventScroll: true })
  }

  function close(reason: OptionPopoverClose) {
    if (reason === 'escape') inputRef.current?.focus({ preventScroll: true })
    else park()
    setOpen(null)
  }

  function openAt(name: string, anchor: HTMLElement): boolean {
    const container = anchor.closest<HTMLElement>('.vault-prop-multiselect')
    if (!container) return false
    setOpen({ name, anchor, container })
    return true
  }

  function toggle(name: string, anchor: HTMLElement) {
    if (item !== undefined && nfc(item.name) === nfc(name)) {
      close('escape')
      return
    }
    // A edição de antes sai (com o foco, se estava nela); a nova põe o foco no nome dela.
    park()
    openAt(name, anchor)
  }

  // Começou: o foco que caiu no body vai ao campo, para o cancelar de sempre o levar à linha; um foco
  // que já está noutro lugar fica.
  function started() {
    if (!mounted.current) return
    if (focusLost()) inputRef.current?.focus({ preventScroll: true })
    onStarted()
  }

  // A seta para a direita: a opção ativa (pelo valor sugerido e a linha dela) abre a edição, se tem.
  // Com a edição dela já aberta (o foco voltou ao campo), a seta leva o foco até ela: ao nome ou, na
  // confirmação, ao Cancelar, como a própria edição faz ao mostrá-los.
  function openActive(value: string, row: HTMLElement | null): boolean {
    const o = active ? itemOf(value) : undefined
    if (!o || !row?.querySelector('.vault-prop-option-more')) return false
    if (open !== null && item !== undefined && shown && nfc(item.name) === nfc(o.name)) {
      const layer = open.container.querySelector('.vault-prop-optedit')
      const target = layer?.querySelector<HTMLElement>('input.vault-prop-option-name')
        ?? layer?.querySelector<HTMLElement>('.vault-prop-op-actions .vault-prop-btn:not(.is-primary)')
      target?.focus({ preventScroll: true })
      return true
    }
    return openAt(o.name, row)
  }

  const menu: OptionMenuManage | undefined = active ? {
    row: active.row, ops: active.ops, edits, opReason: active.optionReason, configReason: active.configReason,
    open: open !== null && item !== undefined && shown ? { item, anchor: open.anchor, container: open.container } : null,
    toggle, close, started,
    focusField: () => inputRef.current?.focus({ preventScroll: true }),
  } : undefined
  return { menu, openActive }
}

// Um item como o bloco o mostra. Numa relação, a nota (o item que é, inteiro, um wikilink) é o
// título dela, sem pílula nem cor, como na leitura; o resto é o chip na cor do valor. `children`
// vem depois do nome (o ×). `fitTitle`: o chip corta o nome comprido (o menu de sugestões).
function ItemView({ value, label, note, propKey, colors, custom, fitTitle, children }: {
  value: string
  label: string
  note: boolean
  propKey: string
  colors?: ChosenColors
  custom?: PageProperty['custom']
  fitTitle?: boolean
  children?: ReactNode
}) {
  if (note) {
    return <span className="vault-prop-note"><span className="vault-prop-note-title">{label}</span>{children}</span>
  }
  return <Chip propKey={propKey} value={value} colors={colors} custom={custom} fitTitle={fitTitle}>{label}{children}</Chip>
}

// O chip na cor do valor. Com cor personalizada, as variáveis calculadas vão no objeto de estilo
// do React (nunca concatenadas em HTML), e o CSS de `data-color="custom"` as lê. Com `fitTitle`, o
// CSS corta o nome numa linha só e o nome inteiro vai para o `title` só quando está cortado.
function Chip({ propKey, value, colors, custom, fitTitle, children }: {
  propKey: string
  value: string
  colors?: ChosenColors
  custom?: PageProperty['custom']
  fitTitle?: boolean
  children?: ReactNode
}) {
  const look = chipLook(propKey, value, colors, custom)
  return (
    <span
      className="vault-prop-chip" data-color={look.color} style={look.style as CSSProperties | undefined}
      onMouseEnter={fitTitle ? e => truncatedTitle(e.currentTarget) : undefined}
    >
      {children}
    </span>
  )
}

// Menu de opções (lista e seleção única): "Carregando", as sugestões, a linha "Mais n" e o
// "Criar". Só desenha: o estado (texto, opção ativa, itens) é de quem o usa. `active` é o
// índice em [sugestões..., "Criar"], o mesmo das setas e do Enter; `onPick` recebe o valor.
// Com `manage` (quem gerencia a base) e fora de uma relação, cada sugestão que é opção da base
// ganha o "…", que abre a edição dela ao lado da lista (`OptionPopover`, irmã da lista dentro do
// seletor); o resto da linha continua escolhendo o valor. Com o campo vazio (`typed` falso) e a
// configuração livre, cada sugestão que é opção declarada ganha também a alça, antes do chip, para
// reordenar as opções arrastando (`useSuggestionReorder`); a alça não leva o foco nem escolhe o valor.
export function OptionMenu({ id, label, menuRef, loading, model, active, optionId, onPick, propKey, colors, custom, relation, manage, typed }: {
  id: string
  label: string
  menuRef?: Ref<HTMLUListElement>
  loading: boolean
  model: MenuModel
  active: number
  optionId(i: number): string
  onPick(value: string): void
  propKey: string
  colors?: ChosenColors
  custom?: PageProperty['custom']
  // Relação: as notas aparecem como título, sem chip, e o "Criar" é uma nota nova (`[[nome]]`),
  // mostrada pelo nome, não pelo `[[...]]`.
  relation?: boolean
  manage?: OptionMenuManage
  // O campo tem texto: a lista é a busca, sem ordem para mexer, e não há alça.
  typed?: boolean
}) {
  const { t } = useI18n()
  const editable = manage && !relation ? manage : undefined
  // As opções da base pelo nome em NFC (a primeira de cada), num Map: o nome vem do vault.
  const optionByName = new Map<string, OptionItem>()
  for (const o of editable?.edits.list ?? []) if (!optionByName.has(nfc(o.name))) optionByName.set(nfc(o.name), o)
  const openName = editable?.open ? nfc(editable.open.item.name) : null
  const reorder = useSuggestionReorder(
    editable?.edits, model.suggested, editable !== undefined && !typed && editable.configReason === null,
  )

  // `i` é o índice em [sugestões..., "Criar"].
  function renderOption(value: string, create: boolean, i: number) {
    const shown = (
      <ItemView
        value={value} label={create && !relation ? value : itemLabel(value)} fitTitle
        note={relation === true && isNoteItem(value)} propKey={propKey} colors={colors} custom={custom}
      />
    )
    // O "Criar" mostra o texto digitado cru (o chip é o que ele vai ser; o nome só aparece
    // depois de criado). O modelo da frase vem sem variáveis e é partido em `{value}`.
    // Em relação, o modelo é o de "Criar nota {name}", e o nome aparece como título.
    const [before, after = ''] = create
      ? t(relation ? 'properties.edit.createNote' : 'properties.edit.create').split(relation ? '{name}' : '{value}')
      : []
    // A sugestão que é opção da base (o "Criar" nunca é).
    const option = create ? undefined : optionByName.get(nfc(value))
    // A opção declarada que a sugestão é, com a alça ligada.
    const declared = create ? undefined : reorder.optionOf(value)
    return (
      <li
        key={(create ? '+' : '=') + value}
        id={optionId(i)}
        role="option"
        aria-selected={i === active}
        className={'vault-prop-option' + (i === active ? ' is-active' : '') + (declared === undefined ? '' : reorder.mark(declared))}
        data-reorder-id={declared === undefined ? undefined : reorder.idOf(declared)}
        onMouseDown={keepFocus}
        onClick={() => onPick(value)}
      >
        {declared !== undefined ? (
          <span
            className="vault-prop-option-handle"
            // Só de ponteiro, como o "…": fora da ordem do Tab e da árvore de acessibilidade (o teclado
            // reordena no menu da propriedade).
            tabIndex={-1}
            aria-hidden="true"
            title={t('propertyOps.options.handle', { name: declared })}
            // Enquanto uma gravação corre, montada, mas escondida (CSS) e sem os eventos de ponteiro:
            // o clique que o navegador dispara ao soltar o arrasto ainda cai nela.
            aria-disabled={reorder.off ? 'true' : undefined}
            {...reorder.handleProps(declared)}
            onMouseDown={keepFocus}
            // Um navegador que leva o foco à alça no clique: ele volta ao campo, e o seletor segue aberto.
            onFocus={editable?.focusField}
            // O clique (sem arrasto, ou o que o navegador dispara ao soltar, com a gravação já ligada)
            // não chega à linha, que escolheria o valor.
            onClick={e => e.stopPropagation()}
          >
            {handleIcon}
          </span>
        ) : null}
        {create ? <>{before}{shown}{after}</> : shown}
        {editable && option ? (
          <button
            type="button"
            className="vault-prop-option-more"
            // A camada da edição não fecha no mousedown aqui: o clique decide (troca ou fecha).
            data-option-anchor=""
            tabIndex={-1}
            // Só para o mouse: fora da árvore de acessibilidade, onde ele seria um botão dentro de uma
            // opção. O teclado tem a seta para a direita, que a dica do campo anuncia.
            aria-hidden="true"
            title={t('propertyOps.option.edit', { name: option.name })}
            // O CSS mostra o "…" da opção aberta por ele.
            aria-expanded={openName === nfc(option.name)}
            onMouseDown={keepFocus}
            onClick={e => {
              // Só abre a edição: o clique não chega à linha, que escolheria o valor.
              e.stopPropagation()
              const row = e.currentTarget.closest('li')
              if (row) editable.toggle(option.name, row)
            }}
          >
            <MenuIcon name="more" />
          </button>
        ) : null}
      </li>
    )
  }

  const open = editable?.open ?? null
  return (
    <>
      <ul
        ref={menuRef} id={id} className={'vault-prop-menu is-open' + (reorder.on ? ' has-handles' : '')} role="listbox"
        aria-label={label} data-reorder-list={reorder.on ? '' : undefined}
      >
        {loading ? (
          <li className="vault-prop-option is-loading" role="option" aria-disabled="true" aria-selected="false">
            {t('properties.edit.loading')}
          </li>
        ) : null}
        {model.suggested.map((v, i) => renderOption(v, false, i))}
        {/* Não é opção: sem id, fora do índice das setas, sem clique. */}
        {model.hidden > 0 ? (
          <li className="vault-prop-option is-more" role="option" aria-disabled="true" aria-selected="false">
            {t('properties.edit.more', { n: model.hidden })}
          </li>
        ) : null}
        {model.create !== null ? renderOption(model.create, true, model.suggested.length) : null}
      </ul>
      {/* A falha de uma ordem (ou de uma cor) gravada daqui: com a edição aberta, ela aparece lá. */}
      {editable && !open && editable.edits.error ? (
        <span className="vault-prop-error" role="alert">{editable.edits.error}</span>
      ) : null}
      {editable && open ? (
        <OptionPopover
          anchor={open.anchor} container={open.container} side="right"
          label={t('propertyOps.option.label', { name: open.item.name })} onClose={editable.close}
        >
          <OptionEditor
            key={open.item.name} row={editable.row} ops={editable.ops} item={open.item} edits={editable.edits}
            opReason={editable.opReason} configReason={editable.configReason}
            onDone={() => editable.close('escape')}
            onStarted={editable.started}
            onClose={() => editable.close('escape')}
          />
        </OptionPopover>
      ) : null}
    </>
  )
}

// Seleção múltipla de uma propriedade de lista (multitext, tags, aliases): os itens como
// chips, um campo para buscar ou criar e o menu de sugestões, que são os valores que o vault
// já usa nessa chave (uma busca por abertura). Os itens e o texto moram aqui até fechar: um
// refresh da página não os toca.
//
// Fecha uma vez só, como o ScalarEditor. Sair (o foco vai para fora do editor) sem mudar os
// itens cancela; o Enter com o campo vazio entrega os itens ao pai, que compara com os de
// antes (fecha sem chamada, ou confirma a troca de um valor fora do tipo).
//
// Com `manage` (quem gerencia a base), cada sugestão que é opção da base tem o "…", e a seta para
// a direita abre a edição da ativa (`useOptionMenuEdit`); renomear ou excluir a opção fecha o
// editor sem gravar os itens, porque a operação troca os valores das notas. As sugestões declaradas
// vêm na ordem da configuração (`useOptionOrder`) e, com o campo vazio, têm a alça para reordená-las
// arrastando (no `OptionMenu`).
export function ListEditor({ propKey, slug, base, initial, label, colors, custom, relation, manage, onCommit, onCancel }: {
  propKey: string
  slug: string
  // O `.base` da nota: as sugestões são as opções dela seguidas dos valores usados nela.
  base?: string
  colors?: ChosenColors
  custom?: PageProperty['custom']
  // Linha de relação: as sugestões são as notas da pasta e criar é `[[nome]]`.
  relation?: boolean
  manage?: EditorManage
  initial: string[]
  label: string
  onCommit(items: string[]): void
  onCancel(): void
}) {
  const { t } = useI18n()
  const menuId = useId()
  const hintId = useId()
  const closed = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const menuRef = useRef<HTMLUListElement>(null)
  // Os itens de quando abriu, para saber se mudou: `initial` chega novo a cada render do pai.
  const [start] = useState(initial)
  const [items, setItems] = useState(initial)
  const [text, setText] = useState('')
  // A opção ativa, pelo valor (`activeIndex`).
  const [active, setActive] = useState<string | null>(null)
  // O texto do campo passou do limite ao tentar adicionar: o aviso fica até o texto mudar.
  const [tooLong, setTooLong] = useState(false)
  // `undefined`: carregando; `null`: a busca falhou (sem sugestões, e criar continua).
  const [suggestions, setSuggestions] = useState<string[] | null | undefined>(undefined)
  // O índice de relação (candidatos e o que cada item resolve); `null` sem relação ou sem índice.
  const [rel, setRel] = useState<RelationEntry | null>(null)

  useEffect(() => {
    let alive = true
    const done = (values: string[] | null, relationEntry: RelationEntry | null) => {
      if (!alive) return
      setSuggestions(values)
      setRel(relationEntry)
      // Sugestões novas: nenhuma ativa.
      setActive(null)
    }
    if (relation) {
      void fetchPropertyOptions(slug, propKey, base).then(o =>
        done(o ? (o.relation?.candidates.map(c => c.link) ?? []) : null, o?.relation ?? null))
    } else {
      void fetchPropertyValues(slug, propKey, base).then(values => done(values, null))
    }
    return () => {
      alive = false
    }
  }, [slug, base, propKey, relation])

  // Normalizadas uma vez por carga, não a cada tecla.
  const entries = useMemo(() => menuEntries(suggestions ?? []), [suggestions])
  const source = useSelectorEdits(manage, propKey, relation)
  const ordered = useOptionOrder(entries, source)
  const always = useDeclared(source)

  const query = text.trim()
  const baseModel = menuModel(ordered, text, relation
    ? { exclude: relationExclude(rel, items), taken: items }
    : { exclude: items, taken: items, always })
  // Na relação o "Criar" é a nota nova (`[[nome]]`), nunca o texto cru.
  const model = relation ? { ...baseModel, create: relationCreate(text, rel, items) } : baseModel
  // Na ordem do menu, e o índice das setas: as sugestões, depois o "Criar".
  const options = model.create !== null ? [...model.suggested, model.create] : model.suggested
  const loading = suggestions === undefined
  const open = loading || options.length > 0
  const current = activeIndex(options, active)
  const optionId = (i: number) => `${menuId}-${i}`
  const edit = useOptionMenuEdit({
    source, visible: open ? model.suggested : [], inputRef, onStarted: () => finish('escape'),
  })

  // A opção ativa pelas setas fica à vista no menu, que rola.
  useEffect(() => {
    if (current >= 0) menuRef.current?.querySelector('.is-active')?.scrollIntoView?.({ block: 'nearest' })
  }, [current])

  function finish(how: 'enter' | 'leave' | 'escape') {
    if (closed.current) return
    closed.current = true
    if (how === 'escape') return onCancel()
    if (how === 'leave' && sameValue(items, start)) return onCancel()
    onCommit(items)
  }

  // Item repetido não entra (comparação exata; os itens e as sugestões já vêm aparados).
  // Item grande demais também não: o texto fica no campo, para encurtar, com o aviso. O pai
  // ainda recusa ao gravar (um item assim pode vir do disco).
  function add(value: string) {
    if (value.trim().length > MAX_PROPERTY_TEXT) {
      setTooLong(true)
      return
    }
    setText('')
    setActive(null)
    setTooLong(false)
    if (value !== '' && !items.includes(value)) setItems([...items, value])
  }

  // Pelo índice: um valor do disco pode ter item repetido.
  function remove(index: number) {
    setItems(items.filter((_, i) => i !== index))
    setActive(null)
  }

  // Dois chips de mesmo nome (`[[A]]` e `[[B|A]]`) não se distinguem pelo nome: o × leva uma dica.
  const hints = removeHints(items, item => (relation && rel ? candidateOf(item, rel) : null) ?? item)

  return (
    <div
      className="vault-prop-multiselect"
      onMouseDown={e => {
        // Clique num chip, no espaço entre eles ou no menu: o foco fica no campo.
        if (!takesFocus(e.target, inputRef.current)) e.preventDefault()
      }}
      onKeyDown={e => {
        // Esc vale também com o foco num ×. O da edição de uma opção é dela; com ela aberta e o foco
        // fora dela (no campo), o Esc fecha só a edição, e o seguinte, o editor.
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && !inOptionEdit(e.target)) {
          e.preventDefault()
          if (edit.menu?.open) edit.menu.close('escape')
          else finish('escape')
        }
      }}
      onBlur={e => {
        // focusout: o foco que vai para um × do próprio editor não fecha.
        const next = e.relatedTarget
        if (next instanceof Node && e.currentTarget.contains(next)) return
        // O foco saiu da edição de uma opção para lugar nenhum (o Safari num clique de botão, o
        // Chrome com o controle focado que fica desabilitado ou escondido): não é "terminei".
        if (next === null && inOptionEdit(e.target)) return
        // Alt-tab ou troca de aba também dispara focusout (com relatedTarget nulo): a janela
        // sem foco não é "terminei". O editor fica aberto, e o navegador devolve o foco ao campo.
        if (!document.hasFocus()) return
        finish('leave')
      }}
    >
      {items.map((item, i) => (
        <ItemView
          key={i + '\u0000' + item} value={item} label={itemLabel(item)}
          note={relation === true && isNoteItem(item)} propKey={propKey} colors={colors} custom={custom}
        >
          <button
            type="button"
            className="vault-prop-chip-remove"
            aria-label={hints[i] !== null
              ? t('properties.edit.removeAt', { value: itemLabel(item), path: hints[i] })
              : t('properties.edit.remove', { value: itemLabel(item) })}
            onMouseDown={keepFocus}
            onClick={() => {
              // Pelo teclado o foco estava no ×, que sai da tela: volta ao campo antes.
              inputRef.current?.focus()
              remove(i)
            }}
          >
            ×
          </button>
        </ItemView>
      ))}
      <input
        ref={inputRef}
        className="vault-prop-input vault-prop-list-input"
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        // Fechado, o menu não está no DOM: o aria-controls apontaria para um id ausente.
        aria-controls={open ? menuId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={current >= 0 ? optionId(current) : undefined}
        // Quem gerencia a base: a dica da seta para a direita, que abre a edição da opção ativa.
        aria-describedby={edit.menu ? hintId : undefined}
        placeholder={t('properties.edit.listPlaceholder')}
        autoFocus
        // Sem maxLength: ele cortaria a colagem em silêncio. O `add` recusa o item grande demais
        // com o aviso.
        value={text}
        onChange={e => {
          setText(e.target.value)
          setActive(null)
          setTooLong(false)
        }}
        onKeyDown={e => {
          // Durante a composição (IME), as teclas são da composição.
          if (e.nativeEvent.isComposing) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            const n = options.length
            if (n === 0) return
            if (e.key === 'ArrowDown') setActive(options[(current + 1) % n])
            else setActive(options[current <= 0 ? n - 1 : current - 1])
          } else if (e.key === 'ArrowRight') {
            // Na opção ativa que tem edição, sem modificador e com o cursor no fim do texto: abre a
            // edição dela.
            if (plainKey(e) && current >= 0 && current < model.suggested.length && caretAtEnd(e.currentTarget) &&
              edit.openActive(options[current], document.getElementById(optionId(current)))) e.preventDefault()
          } else if (e.key === 'Enter') {
            e.preventDefault()
            if (current >= 0) add(options[current])
            else if (query !== '') {
              if (relation) {
                // Nota já escolhida: só limpa o campo, como na lista comum. Nome que não serve
                // (ou de uma nota da pasta, que o menu já mostra): nada entra e o texto fica.
                const pick = relationEnterPick(entries, text, items, rel)
                if (pick !== null) add('value' in pick ? pick.value : '')
              } else {
                // Já entre os itens: não entra nada, só limpa o campo.
                const pick = enterPick(entries, text, items)
                add(pick.chosen ? '' : pick.value)
              }
            }
            else finish('enter')
          } else if (e.key === 'Backspace' && text === '' && items.length > 0) {
            e.preventDefault()
            remove(items.length - 1)
          }
        }}
      />
      {edit.menu ? <span id={hintId} className="vault-prop-sr">{t('properties.edit.optionHint')}</span> : null}
      {/* Dentro da caixa, numa linha própria: o menu abre logo abaixo dela e não o cobre. */}
      {tooLong ? <span className="vault-prop-error" role="alert">{t('properties.error.tooLong')}</span> : null}
      {open ? (
        <OptionMenu
          id={menuId} label={label} menuRef={menuRef} loading={loading} model={model}
          active={current} optionId={optionId} onPick={add} propKey={propKey} colors={colors} custom={custom}
          relation={relation} manage={edit.menu} typed={text !== ''}
        />
      ) : null}
    </div>
  )
}

// O encanamento do combobox (busca das sugestões, modelo, opção ativa, scroll, blur/alt-tab e teclado)
// espelha o do ListEditor: uma correção num precisa ser conferida no outro.
// Seleção única de uma propriedade `select` (declarada no .vaultwright): o valor atual como
// um chip com ×, um campo para buscar ou criar e o menu com os valores que o vault já usa
// nessa chave. Escolher (clique ou Enter) entrega o valor ao pai na hora; o × entrega `null`.
//
// Fecha uma vez só, como o ListEditor. O valor atual fica entre as opções (escolhê-lo só
// fecha, o pai compara), mas não pode ser "criado" de novo. Sair sem escolher cancela; o
// Enter com o campo vazio entrega o valor de antes (o pai fecha sem chamada).
//
// Com `manage`, a edição de uma opção, a ordem das sugestões e a alça como no ListEditor; renomear ou
// excluir a opção cancela.
export function SelectEditor({ propKey, slug, base, initial, colors, custom, label, manage, onCommit, onCancel }: {
  propKey: string
  slug: string
  // O `.base` da nota: as opções são as dela seguidas dos valores usados nela.
  base?: string
  initial: string | null
  colors?: ChosenColors
  custom?: PageProperty['custom']
  label: string
  manage?: EditorManage
  onCommit(value: string | null): void
  onCancel(): void
}) {
  const { t } = useI18n()
  const menuId = useId()
  const hintId = useId()
  const closed = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const menuRef = useRef<HTMLUListElement>(null)
  const [text, setText] = useState('')
  // A opção ativa, pelo valor (`activeIndex`).
  const [active, setActive] = useState<string | null>(null)
  // O texto passou do limite ao tentar escolher: o aviso fica até o texto mudar.
  const [tooLong, setTooLong] = useState(false)
  // `undefined`: carregando; `null`: a busca falhou (sem sugestões, e criar continua).
  const [suggestions, setSuggestions] = useState<string[] | null | undefined>(undefined)

  useEffect(() => {
    let alive = true
    void fetchPropertyValues(slug, propKey, base).then(values => {
      if (!alive) return
      setSuggestions(values)
      setActive(null)
    })
    return () => {
      alive = false
    }
  }, [slug, base, propKey])

  const entries = useMemo(() => menuEntries(suggestions ?? []), [suggestions])
  const source = useSelectorEdits(manage, propKey, false)
  const ordered = useOptionOrder(entries, source)
  const always = useDeclared(source)
  const chosen = initial ? [initial] : []

  const query = text.trim()
  const model = menuModel(ordered, text, { exclude: [], taken: chosen, always })
  const options = model.create !== null ? [...model.suggested, model.create] : model.suggested
  const loading = suggestions === undefined
  const open = loading || options.length > 0
  const current = activeIndex(options, active)
  const optionId = (i: number) => `${menuId}-${i}`
  const edit = useOptionMenuEdit({
    source, visible: open ? model.suggested : [], inputRef, onStarted: () => finish('cancel'),
  })

  useEffect(() => {
    if (current >= 0) menuRef.current?.querySelector('.is-active')?.scrollIntoView?.({ block: 'nearest' })
  }, [current])

  function finish(how: 'commit' | 'cancel', value: string | null = null) {
    if (closed.current) return
    closed.current = true
    if (how === 'cancel') return onCancel()
    onCommit(value)
  }

  // Texto grande demais não grava: fica no campo, para encurtar, com o aviso. O pai ainda
  // recusa ao gravar.
  function pick(value: string) {
    if (value.trim().length > MAX_PROPERTY_TEXT) {
      setTooLong(true)
      return
    }
    finish('commit', value)
  }

  return (
    <div
      className="vault-prop-multiselect vault-prop-select"
      onMouseDown={e => {
        if (!takesFocus(e.target, inputRef.current)) e.preventDefault()
      }}
      onKeyDown={e => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && !inOptionEdit(e.target)) {
          e.preventDefault()
          if (edit.menu?.open) edit.menu.close('escape')
          else finish('cancel')
        }
      }}
      onBlur={e => {
        const next = e.relatedTarget
        if (next instanceof Node && e.currentTarget.contains(next)) return
        // O foco saiu da edição de uma opção para lugar nenhum: não é "terminei".
        if (next === null && inOptionEdit(e.target)) return
        // Alt-tab ou troca de aba: a janela sem foco não é "terminei".
        if (!document.hasFocus()) return
        finish('cancel')
      }}
    >
      {initial ? (
        <Chip propKey={propKey} value={initial} colors={colors} custom={custom}>
          {itemLabel(initial)}
          <button
            type="button"
            className="vault-prop-chip-remove"
            aria-label={t('properties.edit.remove', { value: itemLabel(initial) })}
            onMouseDown={keepFocus}
            // Grava na hora, sem devolver o foco ao campo: o editor fecha e o `rememberFocus` do
            // `commitSelect` devolve o foco à linha.
            onClick={() => finish('commit', null)}
          >
            ×
          </button>
        </Chip>
      ) : null}
      <input
        ref={inputRef}
        className="vault-prop-input vault-prop-list-input"
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={current >= 0 ? optionId(current) : undefined}
        // Quem gerencia a base: a dica da seta para a direita, que abre a edição da opção ativa.
        aria-describedby={edit.menu ? hintId : undefined}
        placeholder={t('properties.edit.listPlaceholder')}
        autoFocus
        value={text}
        onChange={e => {
          setText(e.target.value)
          setActive(null)
          setTooLong(false)
        }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            const n = options.length
            if (n === 0) return
            if (e.key === 'ArrowDown') setActive(options[(current + 1) % n])
            else setActive(options[current <= 0 ? n - 1 : current - 1])
          } else if (e.key === 'ArrowRight') {
            if (plainKey(e) && current >= 0 && current < model.suggested.length && caretAtEnd(e.currentTarget) &&
              edit.openActive(options[current], document.getElementById(optionId(current)))) e.preventDefault()
          } else if (e.key === 'Enter') {
            e.preventDefault()
            if (current >= 0) pick(options[current])
            else if (query !== '') pick(enterPick(entries, text, chosen).value)
            else finish('commit', initial)
          }
        }}
      />
      {edit.menu ? <span id={hintId} className="vault-prop-sr">{t('properties.edit.optionHint')}</span> : null}
      {tooLong ? <span className="vault-prop-error" role="alert">{t('properties.error.tooLong')}</span> : null}
      {open ? (
        <OptionMenu
          id={menuId} label={label} menuRef={menuRef} loading={loading} model={model}
          active={current} optionId={optionId} onPick={pick} propKey={propKey} colors={colors} custom={custom}
          manage={edit.menu} typed={text !== ''}
        />
      ) : null}
    </div>
  )
}

// Confirmação de troca de um valor que não é do tipo da propriedade, dentro da própria
// linha (nunca `confirm()`). Quem põe o foco no Cancelar é o PropertiesBlock, e só quando o
// foco já estava na linha: quem saiu do editor clicando em outro lugar não o perde.
export function ConfirmReplace({ typeLabel, onConfirm, onCancel }: {
  typeLabel: string
  onConfirm(): void
  onCancel(): void
}) {
  const { t } = useI18n()
  const textId = useId()
  return (
    <div
      className="vault-prop-confirm"
      role="group"
      aria-labelledby={textId}
      onKeyDown={e => {
        if (e.key === 'Escape') {
          e.preventDefault()
          onCancel()
        }
      }}
    >
      <span id={textId}>{t('properties.edit.mismatch', { type: typeLabel })}</span>
      <button type="button" className="vault-prop-btn is-primary" onClick={onConfirm}>
        {t('properties.edit.replace')}
      </button>
      <button type="button" className="vault-prop-btn" onClick={onCancel}>{t('common.cancel')}</button>
    </div>
  )
}
