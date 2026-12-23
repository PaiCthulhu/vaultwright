import type { OpPlan } from '@/lib/property-ops'

/** O que o desfazer precisa saber da operação: o que ela fez, em qual chave (e em qual opção). */
export type UndoPlan = Pick<OpPlan, 'kind' | 'key' | 'to' | 'copy' | 'option'>
