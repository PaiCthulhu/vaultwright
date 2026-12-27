'use client'

import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import { useBusyOptions } from '@/components/shared/useBusyOptions'
import { useUnmountSignal } from '@/components/shared/useUnmountSignal'
import type { PageProperty, PropertyType, PropertyValue } from '@/builder/types'
import {
  ConfirmReplace, ListEditor, ScalarEditor, SelectEditor, type EditorManage,
} from '@/components/viewer/PropertyEditors'
import { PropertyIcon } from '@/components/viewer/PropertyIcon'
import { PropertyMenu, type Visibility } from '@/components/viewer/PropertyMenu'
import { PropertyOperation, failureText, sameBase, useBaseOps } from '@/components/viewer/PropertyOperation'
import { propertyReasons } from '@/components/viewer/property-reasons'
import { dropMark, useDragReorder } from '@/components/viewer/useDragReorder'
import { handleIcon } from '@/components/viewer/MenuIcon'
import { AddProperty } from '@/components/viewer/AddProperty'
import type { OpStatusReply } from '@/lib/property-ops-api'
import type { OpsFailure } from '@/lib/property-ops-client'
import { patchProperty } from '@/lib/property-client'
import {
  MAX_PROPERTY_TEXT, initialChecked, initialItems, initialText, isEditable, isListType, listDraftValue,
  provisionalRow, sameValue, textDraftValue, visibleText, type ScalarEditorType,
} from '@/lib/property-edit'
import { resumeDraft, type RelationDraft } from '@/lib/property-relation'
import { foldKey, nfc } from '@/lib/nfc'
import { truncatedTitle } from '@/lib/truncated-title'
import {
  NO_LOCAL_PROPERTIES, localWins, mergeProperties, pruneLocalProperties, staleValues, withLocal,
  type LocalProperties, type LocalProperty,
} from '@/lib/property-local'
import {
  customVarsForText, pruneLocalColors, setLocalColor, undoLocalColor, withLocalColors, type LocalColors,
} from '@/lib/property-options'
import type { ChipColor } from '@/lib/property-color'
import type { CustomColor } from '@/lib/custom-color'

// Bloco Propriedades, montado no segmento `properties` (o slot que o builder deixa no HTML).
// Usa a mesma marcação e as mesmas classes do <details> que o builder gravava no HTML, para
// o CSS de antes servir, e acrescenta o rótulo de valor vazio e o cadeado das linhas
// travadas. Com `edit`, quem edita o vault muda os valores ali mesmo; sem `edit`, a saída é
// a de leitura, sem controle nenhum.

// O valor vem escapado pelo builder. Memoizado pelo `html`: um refresh com o mesmo valor
// não reaplica o innerHTML, e o nó fica como estava.
const PropValue = memo(function PropValue({ html, className, custom }: {
  html: string
  className?: string
  custom?: PageProperty['custom']
}) {
  const inner = useMemo(() => ({ __html: html }), [html])
  const ref = useRef<HTMLSpanElement>(null)
  // Link externo abre em nova aba, como os da nota. O efeito do ContentPanel só roda quando
  // o HTML da página muda; um valor novo que chega num refresh com o mesmo corpo cai aqui.
  useEffect(() => {
    ref.current?.querySelectorAll<HTMLAnchorElement>('a[href^="http://"], a[href^="https://"]').forEach(a => {
      a.setAttribute('target', '_blank')
      a.setAttribute('rel', 'noopener noreferrer')
    })
  }, [html])
  // Um chip de cor personalizada que veio sem `style` (cor trocada aqui, linha provisória): as
  // variáveis calculadas de um hex e uma opacidade válidos vão pelo DOM, nunca pelo HTML. O chip
  // que o build já pintou fica como veio: o texto visível não diz de que opção ele é (um wikilink
  // mostra o rótulo). Os que este efeito pintou ficam marcados, para uma cor nova com o mesmo HTML
  // os repintar.
  const painted = useRef(new WeakSet<HTMLElement>())
  useLayoutEffect(() => {
    if (!custom) return
    ref.current?.querySelectorAll<HTMLElement>('.vault-prop-chip[data-color="custom"]').forEach(chip => {
      if (chip.hasAttribute('style') && !painted.current.has(chip)) return
      const vars = customVarsForText(custom, chip.textContent ?? '')
      if (!vars) return
      for (const [k, v] of Object.entries(vars)) chip.style.setProperty(k, v)
      painted.current.add(chip)
    })
  }, [html, custom])
  return <span ref={ref} className={className} dangerouslySetInnerHTML={inner} />
})

// Cadeado de uma linha travada. A dica sai do motivo; um motivo que este código não conhece
// cai na dica genérica, para o cadeado nunca aparecer sem texto.
const LOCK_HINTS: Record<string, string> = {
  readonly: 'properties.locked.readonly',
  object: 'properties.locked.object',
  image: 'properties.locked.image',
}

function LockIcon({ reason }: { reason: string }) {
  const { t } = useI18n()
  const hint = t(Object.hasOwn(LOCK_HINTS, reason) ? LOCK_HINTS[reason] : 'properties.locked')
  return (
    <span className="vault-prop-lock" role="img" data-lock={reason} title={hint} aria-label={hint}>
      <svg
        aria-hidden="true" viewBox="0 0 24 24" width="1em" height="1em" fill="none"
        stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
      >
        <rect x="5" y="11" width="14" height="10" rx="2" />
        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
      </svg>
    </span>
  )
}

// Vazia: sem valor, lista vazia ou HTML vazio.
export const isEmpty = (p: PageProperty) =>
  p.value === null || (Array.isArray(p.value) && p.value.length === 0) || p.html === ''

// Escondida pela base: `hide` sempre, `hide-empty` quando vazia. Vale para todos os leitores.
export const isHidden = (p: PageProperty) => p.visibility === 'hide' || (p.visibility === 'hide-empty' && isEmpty(p))

export interface PropertiesEditContext {
  slug: string
  // Caminho da nota, sem `.md`.
  pagePath: string
  // O `.base` da nota (`PageMeta.base`): as sugestões dos editores de seleção vêm dele.
  base?: string
  // O vault deixa o app mudar as propriedades das bases (`manageProperties`), quem vê edita e a
  // nota é de uma base suportada: só então há o menu do nome, o "+ Adicionar propriedade", a faixa
  // da operação e uma linha `missing` (chave da base que a nota não tem) se preenche. `operation` é
  // a operação do vault quando a página foi montada no servidor. Vem de fora do `PageMeta`.
  manage?: { base: string; operation?: OpStatusReply }
  // Quem vê edita e o vault deixa criar notas (`createNotes`): o seletor de uma relação cria a nota.
  // Também de fora do `PageMeta`.
  canCreateNotes?: boolean
}

// Visibilidade mudada pelo menu e ainda não refletida pelo build: vale enquanto o servidor mostra
// a de antes (`from`); quando ele alcança, ou mostra outra (de outra pessoa), sai.
interface LocalVisibility {
  to: Visibility
  from: Visibility
}

const visibilityOf = (p: PageProperty | undefined): Visibility => p?.visibility ?? 'always'

function withVisibility(p: PageProperty, v: Visibility): PageProperty {
  if (v === visibilityOf(p)) return p
  const { visibility: _old, ...rest } = p
  void _old
  return v === 'always' ? rest : { ...rest, visibility: v }
}

function pruneVisibility(
  properties: PageProperty[], local: ReadonlyMap<string, LocalVisibility>,
): ReadonlyMap<string, LocalVisibility> {
  if (local.size === 0) return local
  const next = new Map<string, LocalVisibility>()
  for (const [key, entry] of local) {
    const row = properties.find(p => p.key === key)
    if (row && visibilityOf(row) === entry.from) next.set(key, entry)
  }
  return next.size === local.size ? local : next
}

// Linha que entra na ordem da base. `parent` e `order` só aparecem como linha numa nota comum, e
// a API os recusa na ordem (são chaves escondidas de uma nota filha); as outras chaves escondidas
// nunca viram linha. O `isHiddenProperty` do builder não serve aqui: o módulo puxa `node:fs`.
const isOrderable = (p: PageProperty) => p.key !== 'parent' && p.key !== 'order'

// As chaves que a ordem leva, na ordem da tela: as ordenáveis, escondidas pela base incluídas, e
// de duas grafias da mesma chave (NFC, sem caixa) só a primeira, já que a API recusa a repetida.
function orderKeysOf(rows: PageProperty[]): string[] {
  const seen = new Set<string>()
  const keys: string[] = []
  for (const p of rows) {
    if (!isOrderable(p) || seen.has(foldKey(p.key))) continue
    seen.add(foldKey(p.key))
    keys.push(p.key)
  }
  return keys
}

// A ordem com `ids[from]` levado para o lugar de `ids[to]`: logo depois dele quando desceu, logo
// antes quando subiu. `ids` são as linhas com alça (as visíveis); as escondidas pela base ficam
// onde estavam em relação às outras.
function movedOrder(keys: string[], ids: string[], from: number, to: number): string[] {
  const moved = ids[from]
  const rest = keys.filter(k => k !== moved)
  const at = rest.indexOf(ids[to])
  rest.splice(to > from ? at + 1 : at, 0, moved)
  return rest
}

// Ordem mudada pela alça e ainda não refletida pelo build: vale enquanto o servidor mostra as
// linhas numa ordem que ela supera (`stale`: a de quando ela foi feita e, depois de outro arrasto
// ainda sem build, a que o build daquele arrasto traz); quando chega outra (o build dela, ou uma
// mudança de outra pessoa), sai.
interface LocalOrder {
  keys: string[]
  stale: string[]
}

const keyOrder = (properties: PageProperty[]) => JSON.stringify(properties.map(p => p.key))

// As linhas na ordem de `keys`, e as de fora dela depois, na ordem em que estavam: como o build
// aplica a `order` da base.
function applyOrder(rows: PageProperty[], keys: string[]): PageProperty[] {
  const at = new Map(keys.map((k, i) => [k, i]))
  const inside = rows.filter(p => at.has(p.key)).sort((a, b) => at.get(a.key)! - at.get(b.key)!)
  return [...inside, ...rows.filter(p => !at.has(p.key))]
}

// O que está aberto. Um por vez: abrir outro troca este, e uma confirmação pendente some
// sem gravar. `base` é a linha mostrada quando o editor abriu: o `expected` da gravação. `draft` é o
// que uma relação com nota a criar volta a mostrar, porque a gravação falhou; com `quiet`, o editor reabriu sozinho e o foco da pessoa está noutro lugar.
type Active =
  | { key: string; mode: 'edit'; base: PageProperty; draft?: Pick<RelationDraft, 'items' | 'creates' | 'text'>; quiet?: boolean }
  | { key: string; mode: 'confirm'; base: PageProperty; value: PropertyValue }

type Notice = {
  key: string
  // As notas que a gravação que falhou deixou no vault.
  leftover?: string[]
  // A nota de que o erro fala.
  name?: string
  // A chave do erro, ou o texto já escrito (a falha tardia de um menu traz o motivo da recusa).
} & ({ errorKey: string; text?: undefined } | { text: string; errorKey?: undefined })

function scalarType(type: PropertyType): ScalarEditorType | null {
  return type === 'text' || type === 'number' || type === 'date' || type === 'datetime' ? type : null
}

// O valor de uma linha `select` aparado, ou null quando vazio, em branco ou não for texto.
function selectInitial(p: PageProperty): string | null {
  return typeof p.value === 'string' && p.value.trim() !== '' ? p.value.trim() : null
}

// Há texto selecionado (não colapsado) que começa ou termina dentro de `el`.
function selectsInside(el: Element): boolean {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed) return false
  return [sel.anchorNode, sel.focusNode].some(n => n !== null && el.contains(n))
}

// Para onde o foco volta quando o editor ou a confirmação fecha pelo teclado: o Cancelar de
// uma confirmação aberta, senão o controle da linha.
const FOCUS_CONFIRM = '.vault-prop-confirm .vault-prop-btn:not(.is-primary)'
const FOCUS_CONTROL = '.vault-prop-editable, input.vault-prop-checkbox'

// Fechado por padrão, sem estado React para `open`: o React não toca no atributo, então
// um <details> aberto continua aberto quando a página recebe propriedades novas.
// `showLocks`: o cadeado só interessa a quem pode editar; o leitor não o vê.
// `baseConflict`: as bases de uma nota que entra em duas ou mais (`PageMeta.baseConflict`); quem
// edita vê um aviso, já que nenhuma configuração de base vale para ela.
export function PropertiesBlock({ properties, showLocks = true, edit, baseConflict }: {
  properties: PageProperty[]
  showLocks?: boolean
  edit?: PropertiesEditContext
  baseConflict?: string[]
}) {
  const { t } = useI18n()
  // As linhas escondidas pela base estão à mostra. Só na tela: um refresh da mesma página
  // mantém o bloco montado, e o estado fica.
  const [showHidden, setShowHidden] = useState(false)

  const [local, setLocal] = useState<LocalProperties>(NO_LOCAL_PROPERTIES)
  // As linhas cuja gravação espera para reenviar (o servidor respondeu 429).
  const [waitingKeys, setWaitingKeys] = useState<ReadonlySet<string>>(() => new Set())
  // As opções do reenvio de uma gravação; e, para a ordem (que não espera aqui, e sim em `ops`), só
  // o sinal de quando o bloco sai da tela.
  const busyOptions = useBusyOptions()
  const unmounted = useUnmountSignal()
  const [active, setActive] = useState<Active | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  // Por linha, a escolha de uma gravação com nota a criar que falhou: sai quando a pessoa salva de novo
  // ou desiste. Se outro editor estava aberto na hora da falha, volta quando a linha for reaberta.
  const drafts = useRef(new Map<string, RelationDraft>())
  const [visLocal, setVisLocal] = useState<ReadonlyMap<string, LocalVisibility>>(() => new Map())
  // A cor trocada de uma opção no menu, enquanto o build não a traz (por linha, por nome em NFC).
  const [colorLocal, setColorLocal] = useState<LocalColors>(() => new Map())
  const ops = useBaseOps(edit?.slug ?? '', edit?.manage)
  const [orderLocal, setOrderLocal] = useState<LocalOrder | null>(null)
  const [orderSaving, setOrderSaving] = useState(false)
  const [orderFail, setOrderFail] = useState<OpsFailure | null>(null)
  // O que a região viva diz do arrasto. `moved`: a última frase é a do movimento feito, que o fim
  // do arrasto não troca pela de cancelado.
  const [live, setLive] = useState({ text: '', moved: false })
  const hintId = useId()

  // Chegou um `properties` novo (refresh depois do build): esquece o local que ele já traz.
  const [seen, setSeen] = useState(properties)
  if (seen !== properties) {
    setSeen(properties)
    setLocal(l => pruneLocalProperties(properties, l))
    setVisLocal(v => pruneVisibility(properties, v))
    setColorLocal(c => pruneLocalColors(c, properties))
    setOrderLocal(o => (o && !o.stale.includes(keyOrder(properties)) ? null : o))
  }

  // O `properties` mais recente, para o que roda depois de um `await` (a resposta da API
  // pode chegar depois de um refresh).
  const serverRef = useRef(properties)
  useEffect(() => {
    serverRef.current = properties
  }, [properties])

  const rows = useMemo(() => {
    const merged = mergeProperties(properties, local)
    const shown = visLocal.size === 0 && colorLocal.size === 0 ? merged : merged.map(p => {
      const v = visLocal.get(p.key)
      return withLocalColors(v ? withVisibility(p, v.to) : p, colorLocal.get(p.key))
    })
    return orderLocal ? applyOrder(shown, orderLocal.keys) : shown
  }, [properties, local, visLocal, colorLocal, orderLocal])
  // As escondidas pela base vão para o fim, atrás do "Mais N propriedades".
  const visibleRows = rows.filter(p => !isHidden(p))
  const hiddenRows = rows.filter(isHidden)

  // Reordenar pela alça: só com `ops` (o menu de propriedades), e só as linhas visíveis que entram
  // na ordem. Bloqueado como a visibilidade: uma operação rodando no vault, ou parada nesta base.
  const orderKeys = orderKeysOf(rows)
  const reorderIds = ops ? visibleRows.filter(p => orderKeys.includes(p.key)).map(p => p.key) : []
  const orderBlock = ops?.status?.state === 'running' ? 'propertyOps.refusal.running'
    : ops?.status?.state === 'incomplete' && sameBase(ops.status.base, ops.base) ? 'propertyOps.error.operation'
      : null
  const handleOff = orderSaving || orderBlock !== null
  const reorder = useDragReorder(reorderIds, onReorder)

  // O que o arrasto anuncia: pegou, mudou de posição, cancelou (o movimento feito é dito pelo
  // `onReorder`). Calculado no render, comparando com o arrasto de antes.
  const [prevDrag, setPrevDrag] = useState<{ id: string | null; over: number | null }>({ id: null, over: null })
  if (prevDrag.id !== reorder.dragging || prevDrag.over !== reorder.over) {
    setPrevDrag({ id: reorder.dragging, over: reorder.over })
    const total = reorderIds.length
    if (reorder.dragging !== null && reorder.over !== null) {
      const phrase = prevDrag.id === reorder.dragging ? 'properties.reorder.position' : 'properties.reorder.grabbed'
      setLive({ text: t(phrase, { key: reorder.dragging, n: reorder.over + 1, total }), moved: false })
      if (prevDrag.id === null) setOrderFail(null)
    } else if (prevDrag.id !== null && !live.moved) {
      const n = reorderIds.indexOf(prevDrag.id) + 1
      if (n > 0) setLive({ text: t('properties.reorder.cancelled', { key: prevDrag.id, n }), moved: false })
    }
  }

  // A linha cujo editor ou confirmação fechou com o foco dentro (Enter, Esc, um botão pelo
  // teclado). O input ou o botão some da tela, e o foco cairia no body. Quando fechou pelo
  // blur (o usuário clicou em outro lugar), o foco já está indo para lá e fica onde está.
  const bodyRef = useRef<HTMLDivElement>(null)
  const focusRow = useRef<HTMLElement | null>(null)
  // Se já havia texto selecionado no valor quando o botão desceu: então o click é sobre uma
  // seleção que já existia (o Chromium só a desfaz depois do click) e abre o editor.
  const selectedAtDown = useRef(false)
  useEffect(() => {
    const row = focusRow.current
    if (!row) return
    focusRow.current = null
    const now = document.activeElement
    if (now && now !== document.body && !row.contains(now)) return
    if (!row.isConnected) {
      // A linha foi para trás do "Mais N" (uma `hide-empty` que ficou vazia): o foco vai para
      // o botão, que é onde ela está agora.
      bodyRef.current?.querySelector<HTMLElement>('.vault-prop-more')?.focus()
      return
    }
    const target = row.querySelector<HTMLElement>(FOCUS_CONFIRM) ?? row.querySelector<HTMLElement>(FOCUS_CONTROL)
    target?.focus()
  })

  // A falha de uma mudança do menu (visibilidade, alvo ou limite da relação, opção) que chegou com ele
  // já fora da tela, fechado ou levado pela linha que foi para trás do "Mais N": se o foco caiu no
  // body, vai para o nome da linha; em qualquer outro lugar, fica.
  const keyFocus = useRef<string | null>(null)
  useEffect(() => {
    const key = keyFocus.current
    if (key === null) return
    keyFocus.current = null
    const now = document.activeElement
    if (now && now !== document.body) return
    const buttons = bodyRef.current?.querySelectorAll<HTMLElement>('.vault-prop-keybtn') ?? []
    Array.from(buttons).find(b => b.textContent === key)?.focus()
  })

  // A linha com o foco que some quando a página traz as propriedades novas (renomeada ou excluída
  // por uma operação, desta aba ou de fora; o menu, ao fechar, devolve o foco ao nome da linha): o
  // foco, que cairia no body, vai para a linha que ficou na posição dela (a anterior, se era a
  // última), senão para o título do bloco. Um blur com o elemento ainda na tela é o foco saindo por
  // vontade do usuário, e não volta; menos quando ele segue no `activeElement`: é a janela que perdeu
  // o foco (outra aba, outra janela), e a página pode atualizar ao fundo.
  const lastFocus = useRef<{ el: HTMLElement; index: number } | null>(null)
  const propRows = () => Array.from(bodyRef.current?.children ?? []).filter(c => c.classList.contains('vault-prop'))
  useEffect(() => {
    const last = lastFocus.current
    if (!last || last.el.isConnected) return
    lastFocus.current = null
    const now = document.activeElement
    if (now && now !== document.body) return
    const rows = propRows()
    const row = rows[Math.min(last.index, rows.length - 1)]
    const target = row?.querySelector<HTMLElement>('.vault-prop-keybtn') ?? row?.querySelector<HTMLElement>(FOCUS_CONTROL) ??
      bodyRef.current?.parentElement?.querySelector<HTMLElement>('summary.vault-properties-summary')
    target?.focus()
  })
  function trackFocus(e: FocusEvent) {
    const row = e.target instanceof HTMLElement ? e.target.closest('.vault-prop') : null
    const index = row ? propRows().indexOf(row) : -1
    lastFocus.current = index >= 0 ? { el: e.target as HTMLElement, index } : null
  }
  function untrackFocus(e: FocusEvent) {
    if (e.target.isConnected && document.activeElement !== e.target) lastFocus.current = null
  }

  function rememberFocus() {
    const el = document.activeElement
    focusRow.current = el instanceof HTMLElement && bodyRef.current?.contains(el) ? el.closest('.vault-prop') : null
  }

  const isSaving = (key: string) => local.get(key)?.saving === true

  // Soltou a linha noutro lugar: a ordem nova vale na tela já e é gravada uma vez, com a versão do
  // `.vaultwright` lida agora (uma visibilidade ou uma opção nova gravadas antes a mudam). Uma falha
  // põe a ordem de antes de volta e diz por quê.
  function onReorder(from: number, to: number) {
    if (!ops || handleOff) return
    const moved = reorderIds[from]
    const keys = movedOrder(orderKeys, reorderIds, from, to)
    setLive({ text: t('properties.reorder.moved', { key: moved, n: to + 1, total: reorderIds.length }), moved: true })
    const prev = orderLocal
    // A ordem que o build deste arrasto traz não é superada por ele (o arrasto que desfaz o
    // anterior volta à de partida).
    const target = keyOrder(applyOrder(properties, keys))
    const stale = [keyOrder(properties), ...(prev ? [...prev.stale, keyOrder(applyOrder(properties, prev.keys))] : [])]
    const mine: LocalOrder = { keys, stale: stale.filter(s => s !== target) }
    setOrderLocal(mine)
    setOrderFail(null)
    setOrderSaving(true)
    const signal = unmounted()
    void (async () => {
      const fail = (await ops.loadConfig()) ?? (await ops.changeConfig({ kind: 'order', order: keys }))
      if (signal.aborted) return
      setOrderSaving(false)
      if (!fail) return
      setOrderLocal(o => (o === mine ? prev : o))
      setOrderFail(fail)
    })()
  }

  // A alça e as marcas do arrasto de uma linha que entra na reordenação.
  function reorderParts(p: PageProperty): { handle: ReactNode; attrs: { 'data-reorder-id'?: string }; className: string } {
    if (!reorderIds.includes(p.key)) return { handle: null, attrs: {}, className: '' }
    const label = t('properties.reorder.handle', { key: p.key })
    const handle = (
      <button
        type="button" className="vault-prop-handle" aria-label={label} aria-describedby={hintId}
        aria-disabled={handleOff || undefined} title={orderBlock ? t(orderBlock) : label}
        {...(handleOff ? {} : reorder.handleProps(p.key))}
      >
        {handleIcon}
      </button>
    )
    return { handle, attrs: { 'data-reorder-id': p.key }, className: dropMark(reorder, reorderIds, p.key) }
  }

  // Visibilidade escolhida no menu: vale na tela já. Se a linha vai para trás do "Mais N" com o
  // foco dentro dela, o foco segue para o botão (o efeito de `focusRow`).
  function applyVisibility(key: string, v: Visibility, rowEl: HTMLElement | null) {
    const from = visibilityOf(serverRef.current.find(p => p.key === key))
    setVisLocal(m => {
      const next = new Map(m)
      if (v === from) next.delete(key)
      else next.set(key, { to: v, from })
      return next
    })
    const row = rows.find(p => p.key === key)
    if (rowEl && row && !showHidden && isHidden(withVisibility(row, v))) focusRow.current = rowEl
  }

  // Cor de uma opção escolhida no menu: vale na página já (as `colors` e o `custom` da linha e os
  // chips de texto com aquele nome). Devolve como desfazê-la, se a gravação falhar.
  function optionColor(key: string, name: string, color: ChipColor, custom?: CustomColor): () => void {
    const prev = colorLocal.get(key)?.get(nfc(name))
    const next = setLocalColor(colorLocal, serverRef.current.find(p => p.key === key), key, name, color, custom)
    const entry = next.get(key)!.get(nfc(name))!
    setColorLocal(next)
    return () => setColorLocal(m => undoLocalColor(m, key, entry, prev))
  }

  // O que o seletor de valor de quem gerencia a base recebe para editar uma opção enquanto escolhe:
  // os motivos do menu da propriedade, a cor que vale na página já e o canal das falhas tardias. Numa
  // relação (as sugestões são notas), nada; sem `ops`, nada muda.
  function editorManage(p: PageProperty): EditorManage | undefined {
    if (!ops || p.relation) return undefined
    const reasons = propertyReasons(p, ops, t)
    return {
      row: p, ops, optionReason: reasons.optionReason, configReason: reasons.optionConfigReason,
      onColor: (name, color, custom) => optionColor(p.key, name, color, custom),
      onFailure: text => {
        keyFocus.current = p.key
        setNotice({ key: p.key, text })
      },
    }
  }

  function openEditor(p: PageProperty) {
    if (isSaving(p.key)) return
    setNotice(null)
    setActive(editing(p))
  }

  // O editor da linha, com o rascunho dela sobre o valor de agora, se ainda há o que gravar.
  function editing(p: PageProperty): Active & { mode: 'edit' } {
    const kept = drafts.current.get(p.key)
    if (kept && p.relation) {
      const now = initialItems(p)
      const draft = resumeDraft(kept, now, p.limit === 1)
      if (draft.creates.length > 0 || !sameValue(draft.items, now)) {
        return { key: p.key, mode: 'edit', base: p, draft: { ...draft, text: kept.text } }
      }
    }
    drafts.current.delete(p.key)
    return { key: p.key, mode: 'edit', base: p }
  }

  function cancel() {
    rememberFocus()
    // Desistir do que voltou com o erro leva o aviso junto.
    if (active && drafts.current.delete(active.key)) setNotice(null)
    setActive(null)
  }

  // Saiu do editor reaberto por um erro sem mudar a escolha: ela se perde, a linha mostra o valor de
  // agora e o aviso fica.
  function abandon(key: string) {
    drafts.current.delete(key)
    setActive(null)
  }

  function commitText(base: PageProperty, type: ScalarEditorType, text: string, unchanged: boolean) {
    rememberFocus()
    // Enter sem mexer no campo: nada a gravar. Numa linha fora do tipo, segue para a
    // confirmação: ali o Enter é o pedido de converter o valor.
    if (unchanged && !base.mismatch) {
      setActive(null)
      return
    }
    const draft = textDraftValue(type, text)
    if (!draft.ok) {
      setActive(null)
      setNotice({ key: base.key, errorKey: draft.errorKey })
      return
    }
    commitValue(base, draft.value)
  }

  // Lista: sem mudança (os mesmos itens, na mesma ordem) é como o Enter sem mudança do
  // texto: fecha, ou segue para a confirmação numa linha fora do tipo.
  // Com nota a criar (`fresh`) há sempre o que gravar (uma relação nunca está fora do tipo).
  function commitList(base: PageProperty, items: string[], fresh?: Pick<RelationDraft, 'creates' | 'text'>) {
    rememberFocus()
    // O aviso da falha anterior era do rascunho que esta gravação substitui.
    if (drafts.current.delete(base.key)) setNotice(null)
    const draft = fresh && { from: initialItems(base), items, ...fresh }
    // O campo não corta a colagem (sem maxLength): o item grande demais é recusado aqui, com o
    // mesmo aviso do texto.
    if (items.some(i => i.trim().length > MAX_PROPERTY_TEXT)) {
      setActive(null)
      setNotice({ key: base.key, errorKey: 'properties.error.tooLong' })
      return
    }
    if (!draft && !base.mismatch && sameValue(items, initialItems(base))) {
      setActive(null)
      return
    }
    if (draft) void save(base, listDraftValue(items), draft)
    else commitValue(base, listDraftValue(items))
  }

  // Seleção única: o mesmo valor de antes (aparado, comparado em NFC) só fecha, sem chamada;
  // o × manda `null`.
  function commitSelect(base: PageProperty, value: string | null) {
    rememberFocus()
    if (value === null) return commitValue(base, null)
    const initial = selectInitial(base)
    if (initial !== null && nfc(value) === nfc(initial)) {
      setActive(null)
      return
    }
    const draft = textDraftValue('text', value)
    if (!draft.ok) {
      setActive(null)
      setNotice({ key: base.key, errorKey: draft.errorKey })
      return
    }
    commitValue(base, draft.value)
  }

  // O valor já pronto para gravar. Um valor fora do tipo pede confirmação antes; o mesmo
  // valor de antes só fecha, sem chamada.
  function commitValue(base: PageProperty, value: PropertyValue) {
    if (base.mismatch) setActive({ key: base.key, mode: 'confirm', base, value })
    else if (sameValue(value, base.value)) setActive(null)
    else void save(base, value)
  }

  function toggle(p: PageProperty) {
    if (isSaving(p.key)) return
    const value = !initialChecked(p)
    if (p.mismatch) {
      rememberFocus()
      setNotice(null)
      setActive({ key: p.key, mode: 'confirm', base: p, value })
    } else {
      void save(p, value)
    }
  }

  // Mostra o valor novo na hora e grava. A linha provisória fica até a resposta; depois, a
  // que a API devolveu, enquanto o servidor ainda mostrar um valor de antes (`stale`). Num 429 o
  // cliente reenvia sozinho, e a linha diz que a edição aguarda; com o bloco fora da tela, a espera
  // acaba e nada vai para o estado. Com `draft` (notas a criar), o pedido leva o `create`, e uma falha
  // reabre o editor com o que a pessoa escolheu.
  async function save(base: PageProperty, value: PropertyValue, draft?: RelationDraft) {
    if (!edit) return
    const rowEl = bodyRef.current?.querySelector('.vault-prop.is-editing')
    const key = base.key
    const serverAtStart = serverRef.current
    const serverRow = serverAtStart.find(p => p.key === key)
    const prev = local.get(key)
    const entry: LocalProperty = {
      row: provisionalRow(base, value),
      stale: staleValues(prev, serverRow, base),
      saving: true,
    }
    setLocal(l => withLocal(l, key, entry))
    setActive(null)
    setNotice(null)

    const busy = busyOptions(w => setWaitingKeys(s => {
      if (s.has(key) === w) return s
      const next = new Set(s)
      if (w) next.add(key)
      else next.delete(key)
      return next
    }))
    const res = await patchProperty(edit.slug, {
      path: edit.pagePath, key, value, expected: base.value, confirm: base.mismatch === true || undefined,
      create: draft?.creates.map(({ item, folder }) => ({ item, folder })),
    }, busy)
    if (busy.signal.aborted) return
    // Comparado com o servidor de agora: se o build já trouxe o valor, o local sai. Sem refresh
    // desde que a gravação começou, a entrada fica mesmo que o servidor (a linha de antes) já
    // seja igual ao valor: o build da gravação anterior ainda pode chegar com um valor
    // intermediário (marcar e desmarcar), e sem a entrada ele apareceria por alguns segundos.
    // Quem a tira é o `pruneLocalProperties`, quando chega um `properties` que já a alcançou.
    const now = serverRef.current.find(p => p.key === key)
    const refreshed = serverRef.current !== serverAtStart
    const keep = (e: LocalProperty) => (!refreshed || (now && localWins(e, now)) ? e : undefined)
    // `row` é a linha de que a próxima gravação parte. Outro editor aberto segue aberto: o rascunho
    // espera a linha ser reaberta. O foco só volta ao campo se estava nesta linha ou em lugar nenhum.
    const reopen = (row: PageProperty) => {
      if (!draft) return
      drafts.current.set(key, draft)
      const next = editing(row)
      if (!next.draft) return
      const el = document.activeElement
      const quiet = el !== null && el !== document.body && !rowEl?.querySelector('.vault-prop-val-wrap')?.contains(el)
      setActive(a => a ?? { ...next, quiet })
    }
    if (res.ok) {
      const saved = res.property
      setLocal(l => withLocal(l, key, keep({ row: saved, stale: entry.stale, saving: false, ...(draft ? { created: true } : {}) })))
    } else if (res.status === 409 && res.property && res.property.key === key) {
      // O valor mudou em outro lugar: a linha mostra o que está no disco, e o próximo editor
      // parte dele (e o manda como `expected`). Uma linha de outra chave (a ausente que alguém
      // criou em outra grafia) não entra no lugar desta: a linha volta ao que era, com o aviso,
      // e o refresh traz a da outra grafia.
      const current = res.property
      setLocal(l => withLocal(l, key, keep({ row: current, stale: entry.stale, saving: false })))
      setNotice({ key, errorKey: res.errorKey, leftover: res.leftover, name: res.name })
      reopen(current)
    } else {
      // Um refresh no meio da gravação que já traz o valor de `prev` o supera: o `prune` pulou a linha,
      // que estava salvando.
      const reached = refreshed && now !== undefined && prev !== undefined && sameValue(now.value, prev.row.value)
      setLocal(l => withLocal(l, key, reached ? undefined : prev))
      setNotice({ key, errorKey: res.errorKey, leftover: res.leftover, name: res.name })
      reopen(base)
    }
  }

  // Abrir o menu é tentar de novo: o aviso que ficou na linha sai, senão sobraria depois de um
  // sucesso e se repetiria ao lado do erro novo. O do editor de valor que ainda guarda um rascunho
  // fica: explica o que aparece ao reabrir o editor.
  function menuOpened(key: string) {
    setNotice(n => (n?.key === key && (n.text !== undefined || !drafts.current.has(key)) ? null : n))
  }

  function renderRow(p: PageProperty) {
    const drag = reorderParts(p)
    const keyCell = (
      <span className="vault-prop-key">
        {drag.handle}
        <PropertyIcon row={p} />
        {ops ? (
          <PropertyMenu
            row={p} ops={ops} onVisibility={applyVisibility} onOptionColor={optionColor}
            onOpen={menuOpened}
            onFailure={(key, text) => {
              keyFocus.current = key
              setNotice({ key, text })
            }}
          />
        ) : (
          <span
            className="vault-prop-keyname"
            onMouseEnter={e => truncatedTitle(e.currentTarget)}
            onFocus={e => truncatedTitle(e.currentTarget)}
          >{p.key}</span>
        )}
        {showLocks && p.locked ? <LockIcon reason={p.locked} /> : null}
      </span>
    )
    const error = edit && notice?.key === p.key
      ? (notice.text ?? t(notice.errorKey, notice.name === undefined ? undefined : { name: notice.name })) + (notice.leftover ? ' ' + t('properties.error.leftover', { notes: notice.leftover.join(', ') }) : '')
      : undefined
    // O editor reaberto com o rascunho mostra o erro dentro dele: abaixo, o menu o cobriria.
    const inEditor = active?.key === p.key && active.mode === 'edit' && active.draft !== undefined
    const message = error !== undefined && !inEditor
      ? <span className="vault-prop-error" role="alert">{error}</span>
      : null

    // A linha `missing` só se preenche com `manageProperties` ligado; sem ele, a API recusa.
    const editable = edit !== undefined && isEditable(p) && (!p.missing || edit.manage !== undefined)
    if (!editable) {
      const value = isEmpty(p)
        ? <span className="vault-prop-val vault-prop-empty">{t('properties.empty')}</span>
        : <PropValue html={p.html} className="vault-prop-val" custom={p.custom} />
      return (
        <div key={'p:' + p.key} className={'vault-prop' + drag.className} {...drag.attrs}>
          {keyCell}
          {message ? <div className="vault-prop-val-wrap">{value}{message}</div> : value}
        </div>
      )
    }

    const saving = isSaving(p.key)
    // A gravação espera para reenviar (429): `.is-waiting` segura o refresh da aba (`isUserBusy`).
    const waiting = saving && waitingKeys.has(p.key)
    const mine = active?.key === p.key ? active : null
    const scalar = scalarType(p.type)
    const shown = isEmpty(p)
      ? <span className="vault-prop-empty">{t('properties.empty')}</span>
      : <PropValue html={p.html} custom={p.custom} />

    let value: ReactNode
    if (p.type === 'checkbox') {
      value = (
        <span className="vault-prop-val">
          {/* aria-disabled, e não disabled, durante o salvamento: um checkbox desabilitado perde
              o foco de quem o marcou pelo teclado. O `toggle` ignora o clique, e o input
              controlado volta sozinho ao valor mostrado. */}
          <input
            type="checkbox" className="vault-prop-checkbox" checked={initialChecked(p)}
            aria-disabled={saving || undefined} aria-label={p.key} onChange={() => toggle(p)}
          />
          {/* Fora do tipo (`done: yes`): o valor de verdade fica ao lado, apagado. */}
          {p.mismatch && !isEmpty(p) ? <span className="vault-prop-current">{shown}</span> : null}
        </span>
      )
    } else if (mine?.mode === 'edit' && p.select) {
      const base = mine.base
      value = (
        <SelectEditor
          propKey={p.key} slug={edit.slug} base={edit.base} initial={selectInitial(base)} colors={p.colors} custom={p.custom}
          label={t('properties.edit.label', { key: p.key })} manage={editorManage(p)}
          onCommit={v => commitSelect(base, v)} onCancel={cancel}
        />
      )
    } else if (mine?.mode === 'edit' && scalar) {
      const base = mine.base
      value = (
        <ScalarEditor
          type={scalar} initial={initialText(base)} label={t('properties.edit.label', { key: p.key })}
          onCommit={(text, { unchanged }) => commitText(base, scalar, text, unchanged)} onCancel={cancel}
        />
      )
    } else if (mine?.mode === 'edit' && isListType(p.type)) {
      const base = mine.base
      value = (
        <ListEditor
          propKey={p.key} slug={edit.slug} base={edit.base} initial={initialItems(base)} colors={p.colors} custom={p.custom} relation={p.relation}
          label={t('properties.edit.label', { key: p.key })} manage={editorManage(p)}
          limited={p.limit === 1} canCreateNotes={edit.canCreateNotes === true}
          draft={mine.draft} error={mine.draft ? error : undefined} takeFocus={!mine.quiet}
          onCommit={(items, fresh) => commitList(base, items, fresh)} onCancel={cancel} onAbandon={() => abandon(p.key)}
        />
      )
    } else if (mine?.mode === 'confirm') {
      value = <span className="vault-prop-val vault-prop-current">{shown}</span>
    } else {
      value = (
        <div
          className="vault-prop-val vault-prop-editable"
          role="button"
          tabIndex={0}
          // O nome leva o valor: sem ele, o leitor de tela anunciaria só "Editar <chave>".
          aria-label={t('properties.edit.open', {
            key: p.key, value: isEmpty(p) ? t('properties.empty') : visibleText(p.html),
          })}
          aria-disabled={saving || undefined}
          onMouseDown={e => { selectedAtDown.current = selectsInside(e.currentTarget) }}
          onClick={e => {
            const hadSelection = selectedAtDown.current
            selectedAtDown.current = false
            // Clique num link do valor é do link: o ContentPanel navega.
            if (e.target instanceof Element && e.target.closest('a')) return
            // Arrastar sobre o texto do valor (para copiar) termina num click: abrir o editor
            // apagaria a seleção. Só a seleção feita neste gesto segura o clique; um clique
            // sobre uma seleção que já existia abre. Enter e Espaço abrem sempre.
            if (!hadSelection && selectsInside(e.currentTarget)) return
            openEditor(p)
          }}
          onKeyDown={e => {
            if (e.target !== e.currentTarget) return
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              openEditor(p)
            }
          }}
        >
          {shown}
        </div>
      )
    }

    return (
      <div
        key={'p:' + p.key}
        className={
          'vault-prop' + (mine ? ' is-editing' : '') + (saving ? ' is-saving' : '') + (waiting ? ' is-waiting' : '') +
          drag.className
        }
        aria-busy={saving ? 'true' : undefined}
        {...drag.attrs}
      >
        {keyCell}
        <div className="vault-prop-val-wrap">
          {value}
          {saving ? (
            <span className="vault-prop-saving">{t(waiting ? 'properties.edit.waiting' : 'properties.edit.saving')}</span>
          ) : null}
          {mine?.mode === 'confirm' ? (
            <ConfirmReplace
              typeLabel={t('properties.type.' + mine.base.type)}
              onConfirm={() => {
                rememberFocus()
                void save(mine.base, mine.value)
              }}
              onCancel={cancel}
            />
          ) : null}
          {message}
        </div>
      </div>
    )
  }

  return (
    <details className="vault-properties" onFocus={trackFocus} onBlur={untrackFocus}>
      <summary className="vault-properties-summary">
        <span className="vault-properties-chevron">▸</span>
        <span>{t('properties.title')}</span>
      </summary>
      <div
        ref={bodyRef} className={'vault-properties-body' + (reorder.dragging !== null ? ' is-reordering' : '')}
        data-reorder-list={ops ? '' : undefined}
      >
        {edit && baseConflict && baseConflict.length > 0 ? (
          <p className="vault-prop-conflict">{t('properties.baseConflict', { bases: baseConflict.join(', ') })}</p>
        ) : null}
        {ops ? <PropertyOperation ops={ops} /> : null}
        {/* Uma mudança da configuração (ordem, visibilidade, opções) ou um pedido de operação (prévia,
            início, retomada) espera para reenviar (429). Um aviso só, aqui, junto da faixa: o menu
            que pediu pode já ter fechado (a linha foi para trás do "Mais N"). Não pega o foco, e
            `.is-waiting` segura o refresh da aba (`isUserBusy`). */}
        {ops?.waiting ? <p className="vault-prop-wait is-waiting" role="status">{t('properties.edit.waiting')}</p> : null}
        {orderFail ? (
          <p className="vault-prop-error vault-prop-order-error" role="alert">
            {t('properties.reorder.failed', { reason: failureText(t, orderFail) })}
          </p>
        ) : null}
        {/* Um array só, com chaves que não colidem (`p:` nas linhas): uma linha que passa de
            escondida a visível (ganhou valor) é movida, não remontada, e o foco volta a ela. */}
        {[
          ...visibleRows.map(renderRow),
          hiddenRows.length > 0 ? (
            <button
              key="more" type="button" className="vault-prop-more" aria-expanded={showHidden}
              onClick={() => setShowHidden(open => !open)}
            >
              {t(
                showHidden
                  ? hiddenRows.length === 1 ? 'properties.hideMoreOne' : 'properties.hideMoreMany'
                  : hiddenRows.length === 1 ? 'properties.moreOne' : 'properties.moreMany',
                { n: hiddenRows.length },
              )}
            </button>
          ) : null,
          ...(showHidden ? hiddenRows.map(renderRow) : []),
        ]}
        {ops ? <AddProperty ops={ops} /> : null}
        {ops ? (
          <>
            <span id={hintId} className="vault-prop-sr">{t('properties.reorder.hint')}</span>
            <div className="vault-prop-sr vault-prop-reorder-live" aria-live="assertive" aria-atomic="true">{live.text}</div>
          </>
        ) : null}
      </div>
    </details>
  )
}
