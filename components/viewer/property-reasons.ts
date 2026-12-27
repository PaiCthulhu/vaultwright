// Por que cada mudança de uma propriedade não pode agora (texto pronto, ou null): a trava da chave
// na base, a operação do vault rodando ou parada, a entrada órfã. Usado pelo menu da propriedade e
// pelo seletor de valor de quem gerencia a base (a edição de uma opção).

import type { PageProperty } from '@/builder/types'
import { keyEntry, operationBlock, sameBase, type BaseOps } from '@/components/viewer/PropertyOperation'

export interface PropertyReasons {
  /** A trava da chave na base. */
  lockReason: string | null
  /** Uma operação do vault rodando ou parada. */
  opReason: string | null
  /** Renomear e excluir a propriedade. */
  renameReason: string | null
  /** Renomear e excluir uma opção. */
  optionReason: string | null
  /** Trocar o tipo. */
  retypeReason: string | null
  visibilityReason: string | null
  duplicateReason: string | null
  /** Criar, ordenar e a cor das opções (só a configuração da base). */
  optionConfigReason: string | null
  /** O alvo e o limite de uma relação (só a configuração da base). */
  relationReason: string | null
}

export function propertyReasons(
  row: PageProperty, ops: BaseOps, t: (key: string, vars?: Record<string, string>) => string,
): PropertyReasons {
  const config = ops.config
  const lock = config ? keyEntry(config.locks, row.key) ?? null : null
  const blocked = operationBlock(ops.status)
  const lockReason = lock ? t('propertyOps.refusal.' + lock) : null
  const opReason = blocked ? t(blocked) : null
  const renameReason = opReason ?? lockReason
  // Renomear e excluir uma opção têm travas próprias (`optionLocks`: tags, aliases, título e capa
  // aceitam); um servidor de antes não as manda, e valem as da chave.
  const optionLock = config
    ? (config.optionLocks === undefined ? lock : keyEntry(config.optionLocks, row.key) ?? null)
    : null
  const optionReason = opReason ?? (optionLock ? t('propertyOps.refusal.' + optionLock) : null)
  const retypeReason = opReason ?? lockReason ??
    (config && keyEntry(config.otherBase, row.key) !== undefined ? t('propertyOps.refusal.other-base') : null)
  // Reservada que aparece como linha só pode ser `parent` ou `order` numa nota comum (`tags` e
  // `aliases` também dão `reserved`, mas só para as operações): a API recusa a visibilidade delas.
  const reservedRow = lock === 'reserved' && !/^(?:tags|aliases)$/i.test(row.key)
  const visibilityReason = ops.status?.state === 'running' ? t('propertyOps.refusal.running')
    : ops.status?.state === 'incomplete' && sameBase(ops.status.base, ops.base) ? t('propertyOps.error.operation')
      : reservedRow ? lockReason
        : config?.orphan ? t('propertyOps.refusal.orphan')
          : null
  // O motor não duplica chave escondida (`parent`/`order` aparecem como linha só numa nota comum).
  const duplicateReason = opReason ?? (reservedRow ? lockReason : null)
  // Criar, ordenar e a cor das opções só mexem na configuração da base: a regra da visibilidade,
  // sem a da chave reservada (uma chave protegida também pode).
  const optionConfigReason = ops.status?.state === 'running' ? t('propertyOps.refusal.running')
    : ops.status?.state === 'incomplete' && sameBase(ops.status.base, ops.base) ? t('propertyOps.error.operation')
      : config?.orphan ? t('propertyOps.refusal.orphan')
        : null
  // O alvo e o limite também só mexem na configuração, então a chave do filtro pode; protegida ou
  // somente leitura, não. A trava traz um motivo só, e numa chave do filtro é esse: a proteção vem da
  // entrada da base, e a somente leitura, da linha.
  const fixed = lock === 'protected' || lock === 'readonly' ? lock
    : config && keyEntry(config.base.properties, row.key)?.protected ? 'protected'
      : row.locked === 'readonly' ? 'readonly' : null
  const relationReason = optionConfigReason ?? (fixed ? t('propertyOps.refusal.' + fixed) : null)
  return {
    lockReason, opReason, renameReason, optionReason, retypeReason, visibilityReason, duplicateReason, optionConfigReason,
    relationReason,
  }
}
