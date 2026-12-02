import { describe, it, expect } from 'vitest'
import { translate } from '@/lib/i18n'

describe('translate', () => {
  it('troca cada variável uma vez, sem reler o valor de outra', () => {
    const dict = { k: 'Renomear {key} para {to}' }
    expect(translate(dict, 'k', { key: 'a{to}b', to: 'c' })).toBe('Renomear a{to}b para c')
    expect(translate(dict, 'k', { key: 'x', to: '{key}' })).toBe('Renomear x para {key}')
  })

  it('variável sem valor fica como está, e repetida troca todas', () => {
    expect(translate({ k: '{a} {b} {a}' }, 'k', { a: 1 })).toBe('1 {b} 1')
  })
})
