import { describe, it, expect } from 'vitest'
import { validateDisplayName, DISPLAY_NAME_MAX } from '@/lib/display-name'

describe('validateDisplayName', () => {
  it('null vira null', () => {
    expect(validateDisplayName(null)).toEqual({ value: null })
  })

  it('só espaços vira null', () => {
    expect(validateDisplayName('  ')).toEqual({ value: null })
  })

  it('faz trim', () => {
    expect(validateDisplayName('  Ana  ')).toEqual({ value: 'Ana' })
  })

  it('aceita o limite e recusa acima dele', () => {
    expect(DISPLAY_NAME_MAX).toBe(80)
    expect(validateDisplayName('a'.repeat(80))).toEqual({ value: 'a'.repeat(80) })
    expect(validateDisplayName('a'.repeat(81))).toHaveProperty('error')
  })

  it('recusa caractere de controle', () => {
    expect(validateDisplayName('a\nb')).toHaveProperty('error')
  })

  it('recusa outros tipos', () => {
    expect(validateDisplayName(42)).toHaveProperty('error')
    expect(validateDisplayName({})).toHaveProperty('error')
    expect(validateDisplayName(undefined)).toHaveProperty('error')
  })
})

describe('validateDisplayName: invisíveis', () => {
  it('recusa separadores de linha, surrogate solto e caracteres de formato', () => {
    for (const name of ['a\u2028b', 'a\u2029b', 'a\ud800b', 'a\u200bb', 'a\u202eb', 'a\u2066b']) {
      expect(validateDisplayName(name), JSON.stringify(name)).toHaveProperty('error')
    }
  })

  it('recusa texto só de espaço e invisíveis', () => {
    for (const name of ['\u200d', '\u200c \u200d', '\u3164', '\ufe0f']) {
      expect(validateDisplayName(name), JSON.stringify(name)).toHaveProperty('error')
    }
  })

  it('aceita os juntadores de emoji e de escrita', () => {
    expect(validateDisplayName('👩‍👩‍👧')).toEqual({ value: '👩‍👩‍👧' })
    expect(validateDisplayName('a\u200cb')).toEqual({ value: 'a\u200cb' })
  })
})
