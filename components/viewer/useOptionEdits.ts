'use client'

// As edições da configuração das opções de uma propriedade de seleção: criar, a cor (com nome ou
// personalizada) e a ordem. Cada uma grava só na configuração da base, na hora, uma por vez (a
// versão do arquivo muda a cada gravação, e duas ao mesmo tempo dariam conflito). A cor e a ordem
// valem na tela já e voltam se a gravação falha. Quem usa (o painel de opções, o editor por cima da
// lista, o seletor de valor) cuida só da tela dele. Sem `ops` (quem não gerencia a base: o seletor de
// valor chama o hook sempre, que hook não é condicional), o objeto é inerte: sem opções, e as ações
// não fazem nada.

import { useEffect, useRef, useState } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { PageProperty } from '@/builder/types'
import type { ConfigChange, OptionItem } from '@/lib/property-config'
import { chipColor, type ChipColor } from '@/lib/property-color'
import { nearestChipColor, validCustom, type CustomColor } from '@/lib/custom-color'
import { optionColors, optionNameProblem, optionsOf } from '@/lib/property-options'
import { nfc } from '@/lib/nfc'
import { failureText, type BaseOps } from '@/components/viewer/PropertyOperation'

/** A cor de uma opção na tela: a com nome e, quando há, a personalizada (que vale no lugar dela). */
export interface Look {
  color: ChipColor
  custom?: CustomColor
}

/** O resultado de `create`: `started: false` quando não rodou (gravando, ou o painel sumiu). */
export type CreateResult = { started: false } | { started: true; problem: string | null }

export interface OptionEdits {
  /** As opções da propriedade, como a configuração as tem. */
  list: OptionItem[]
  /** A lista com a ordem local enquanto a ordem nova grava. */
  shown: OptionItem[]
  /** A cor que a opção mostra: a que grava agora, senão a do arquivo, senão a do hash. */
  lookOf(o: OptionItem): Look
  /** Uma gravação em andamento. */
  busy: boolean
  /** A falha da última cor ou ordem, já escrita; null sem falha. */
  error: string | null
  /** Por que as edições não valem agora: configuração bloqueada ou gravação em andamento. */
  configOff: boolean
  /** Cria a opção; `problem` é o texto do erro (nome inválido ou falha do servidor) ou null. */
  create(name: string): Promise<CreateResult>
  pickColor(o: OptionItem, color: ChipColor): void
  pickCustom(o: OptionItem, c: CustomColor): void
  /** Grava a ordem completa nova (com desfazer na falha). Devolve false quando não começou. */
  move(names: string[]): boolean
  /** Tira o erro da tela (quem começa um arrasto o limpa). */
  clearError(): void
}

export function useOptionEdits(row: Pick<PageProperty, 'key'>, ops: BaseOps | null, opts: {
  /** Por que criar, reordenar e trocar a cor não podem agora, ou null. */
  configReason: string | null
  /** Mostra a cor nova na página já (com a personalizada, quando há); devolve como desfazê-la. */
  onColor: (name: string, color: ChipColor, custom?: CustomColor) => () => void
  /** O texto de uma falha que chega depois de o painel sumir (o menu fechou). */
  onFailure: (text: string) => void
}): OptionEdits {
  const { t } = useI18n()
  const { configReason, onColor, onFailure } = opts
  // A gravação em andamento: as outras esperam.
  const [busy, setBusyState] = useState(false)
  const busyRef = useRef(false)
  const setBusy = (b: boolean) => {
    busyRef.current = b
    setBusyState(b)
  }
  const [orderLocal, setOrderLocal] = useState<string[] | null>(null)
  const [pending, setPending] = useState<ReadonlyMap<string, Look>>(() => new Map())
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const list = ops ? optionsOf(ops.config, row.key) : []
  const shown = orderLocal
    ? orderLocal.flatMap(n => list.filter(o => o.name === n).slice(0, 1))
    : list
  const colors = optionColors(list)
  const lookOf = (o: OptionItem): Look => {
    const local = pending.get(nfc(o.name))
    if (local) return local
    const custom = validCustom(o.custom)
    const color = chipColor(row.key, o.name, colors)
    return custom ? { color, custom } : { color }
  }

  // A ordem nova vale na tela já e vai inteira para o servidor. Uma falha põe a de antes de volta,
  // diz por quê e relê a configuração (a lista pode ter mudado).
  function move(names: string[]): boolean {
    if (!ops || configReason !== null || busyRef.current) return false
    setOrderLocal(names)
    setError(null)
    setBusy(true)
    void (async () => {
      const fail = await ops.changeConfig({ kind: 'order-options', key: row.key, names })
      if (!mounted.current) {
        if (fail) onFailure(failureText(t, fail, true))
        return
      }
      setBusy(false)
      setOrderLocal(null)
      if (!fail) return
      setError(t('propertyOps.options.orderFailed', { reason: failureText(t, fail, true) }))
      void ops.loadConfig()
    })()
    return true
  }

  async function create(name: string): Promise<CreateResult> {
    if (!ops || configReason !== null || busyRef.current) return { started: false }
    const problem = optionNameProblem(name, list.map(o => o.name))
    if (problem) return { started: true, problem: t('propertyOps.options.problem.' + problem) }
    setError(null)
    setBusy(true)
    const fail = await ops.changeConfig({ kind: 'create-option', key: row.key, name: nfc(name.trim()) })
    if (!mounted.current) {
      if (fail) onFailure(failureText(t, fail, true))
      return { started: false }
    }
    setBusy(false)
    return { started: true, problem: fail ? failureText(t, fail, true) : null }
  }

  // A cor nova vale na página e no painel já. A cor com nome já escolhida não grava nada; a do
  // hash, numa opção sem cor escolhida, grava (passa a ser a escolhida); e numa opção com cor
  // personalizada qualquer cor com nome grava, mesmo a que ela já tinha junto (tira a personalizada).
  function pickColor(o: OptionItem, color: ChipColor) {
    if (!ops || configReason !== null || busyRef.current) return
    const local = pending.get(nfc(o.name))
    const custom = local ? local.custom : validCustom(o.custom)
    if (!custom && color === (local ? local.color : o.color)) return
    void applyColor(o, { color }, { kind: 'color-option', key: row.key, name: o.name, color })
  }

  // A cor personalizada do seletor: o arquivo grava junto a cor com nome mais próxima (o servidor a
  // calcula; a tela, a mesma). A mesma de antes não grava nada.
  function pickCustom(o: OptionItem, c: CustomColor) {
    if (!ops || configReason !== null || busyRef.current) return
    const now = lookOf(o).custom
    if (now && now.hex === c.hex && now.opacity === c.opacity) return
    void applyColor(
      o, { color: nearestChipColor(c.hex), custom: c },
      { kind: 'color-option', key: row.key, name: o.name, custom: c },
    )
  }

  async function applyColor(o: OptionItem, look: Look, change: ConfigChange) {
    if (!ops) return
    const n = nfc(o.name)
    setPending(m => new Map(m).set(n, look))
    setError(null)
    setBusy(true)
    const undo = onColor(o.name, look.color, look.custom)
    const fail = await ops.changeConfig(change)
    if (fail) undo()
    if (!mounted.current) {
      if (fail) onFailure(failureText(t, fail, true))
      return
    }
    setBusy(false)
    setPending(m => {
      if (m.get(n) !== look) return m
      const next = new Map(m)
      next.delete(n)
      return next
    })
    if (fail) setError(t('propertyOps.options.colorFailed', { reason: failureText(t, fail, true) }))
  }

  return {
    list, shown, lookOf, busy, error, configOff: !ops || configReason !== null || busy,
    create, pickColor, pickCustom, move, clearError: () => setError(null),
  }
}
