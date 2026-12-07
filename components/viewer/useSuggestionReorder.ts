'use client'

// A alça das sugestões no seletor de valor de uma nota (seleção única ou múltipla), para quem
// gerencia as propriedades da base: arrastar uma opção declarada grava a ordem nova das opções, como
// a lista do menu da propriedade, com o mesmo motor (`useDragReorder`). Só de ponteiro: o teclado
// reordena no menu da propriedade. A lista à mostra é parte da ordem completa (as escolhidas saem
// dela, as do "Mais n" ficam de fora, e uma opção que o índice ainda não tem também): soltar põe a
// arrastada logo depois da de cima na ordem completa (`movedAmong`), e as outras mantêm o lugar.
// Quem usa já ordena as sugestões pela configuração (`inOptionOrder`), e é isso que faz da lista à
// mostra uma subsequência da ordem completa.

import type { HTMLAttributes } from 'react'
import { movedAmong } from '@/lib/property-options'
import { nfc } from '@/lib/nfc'
import { OPTION_ID_PREFIX, dropMark, useDragReorder } from '@/components/viewer/useDragReorder'
import type { OptionEdits } from '@/components/viewer/useOptionEdits'

export interface SuggestionReorder {
  /** Há alça em alguma sugestão: a lista leva `data-reorder-list` e a margem das alças. */
  on: boolean
  /**
   * Uma gravação corre (a configuração está ocupada): as alças ficam montadas, mas escondidas e sem
   * eventos. Montadas porque o clique que o navegador dispara ao soltar um arrasto (que liga a
   * gravação) cai na alça arrastada: sem ela, ele iria para a linha, que escolheria o valor.
   */
  off: boolean
  /** A opção declarada (o nome como a configuração o tem) da sugestão `value`, ou undefined. */
  optionOf(value: string): string | undefined
  /** O id da opção na reordenação, para o `data-reorder-id` da linha. */
  idOf(name: string): string
  /** Os eventos de ponteiro da alça; nenhum com `off`. */
  handleProps(name: string): HTMLAttributes<HTMLElement>
  /** A classe da linha durante o arrasto: a arrastada, ou a barra de onde ela entra. */
  mark(name: string): string
}

/**
 * `suggested`: as sugestões à mostra, na ordem mostrada. `enabled`: quem gerencia a base, fora de uma
 * relação, com o campo vazio e a configuração livre; sem a configuração ainda, nenhuma sugestão é
 * declarada, e não há alça.
 */
export function useSuggestionReorder(
  edits: OptionEdits | undefined, suggested: readonly string[], enabled: boolean,
): SuggestionReorder {
  // As declaradas por nome em NFC (a primeira de cada), num Map: o nome vem do vault.
  const declared = new Map<string, string>()
  for (const o of edits?.shown ?? []) {
    if (o.declared && !declared.has(nfc(o.name))) declared.set(nfc(o.name), o.name)
  }
  // A opção de cada sugestão à mostra, e as opções na ordem mostrada. Duas grafias da mesma opção:
  // só a primeira leva a alça.
  const byValue = new Map<string, string>()
  const visible: string[] = []
  if (enabled && edits) {
    const taken = new Set<string>()
    for (const value of suggested) {
      const name = declared.get(nfc(value))
      if (name === undefined || taken.has(name)) continue
      taken.add(name)
      byValue.set(value, name)
      visible.push(name)
    }
  }

  const ids = visible.map(n => OPTION_ID_PREFIX + n)
  // Soltou noutro lugar: a ordem completa nova vai para o hook das edições, que a mostra e grava.
  const reorder = useDragReorder(ids, (from, to) => {
    edits?.move(movedAmong(edits.shown.map(o => o.name), visible, from, to))
  })
  const off = !edits || edits.configOff

  return {
    on: visible.length > 0,
    off,
    optionOf: value => byValue.get(value),
    idOf: name => OPTION_ID_PREFIX + name,
    handleProps(name) {
      if (off) return {}
      // Só os de ponteiro: o teclado e o foco da alça ficam de fora.
      const p = reorder.handleProps(OPTION_ID_PREFIX + name)
      return {
        onPointerDown: p.onPointerDown, onPointerMove: p.onPointerMove, onPointerUp: p.onPointerUp,
        onPointerCancel: p.onPointerCancel, onLostPointerCapture: p.onLostPointerCapture,
      }
    },
    mark: name => dropMark(reorder, ids, OPTION_ID_PREFIX + name),
  }
}
