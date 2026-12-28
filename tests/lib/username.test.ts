import { describe, it, expect } from 'vitest'
import { validateUsername, usernameKey, isUniqueViolation, USERNAME_MAX } from '@/lib/username'
import { isAccountId } from '@/lib/account-id'

const code = (input: unknown) => {
  const r = validateUsername(input)
  return 'code' in r ? r.code : null
}

describe('validateUsername', () => {
  it('aceita um nome comum, com espaço no meio', () => {
    expect(validateUsername('ana')).toEqual({ value: 'ana' })
    expect(validateUsername('ana maria')).toEqual({ value: 'ana maria' })
  })

  it('recusa espaço nas pontas', () => {
    for (const name of [' ana', 'ana ', 'ana\u00a0', '   ']) {
      expect(code(name), JSON.stringify(name)).toBe('username-edge-space')
    }
  })

  it('recusa invisíveis, antes de olhar as pontas', () => {
    const names = ['a\u0000b', 'a\nb', 'a\u200bb', 'a\u202eb', 'a\u2028b', 'a\u2029b', 'a\ud800b', 'ana\n', '\ufeffana']
    for (const name of names) expect(code(name), JSON.stringify(name)).toBe('username-invisible')
  })

  it('recusa o que não se vê mesmo fora dos caracteres de formato', () => {
    for (const name of ['\u3164', 'a\u3164', 'a\u115fb', 'a\ufe0f', 'a\u034fb']) {
      expect(code(name), JSON.stringify(name)).toBe('username-invisible')
    }
  })

  it('recusa vazio e o que não é texto', () => {
    for (const input of ['', 5, null, undefined, {}]) expect(code(input)).toBe('username-required')
  })

  it('aceita o limite e recusa acima dele', () => {
    expect(USERNAME_MAX).toBe(64)
    expect(validateUsername('a'.repeat(64))).toEqual({ value: 'a'.repeat(64) })
    expect(code('a'.repeat(65))).toBe('username-too-long')
  })

  it('devolve em NFC', () => {
    expect(validateUsername('Jose\u0301')).toEqual({ value: 'Jos\u00e9' })
  })
})

describe('usernameKey', () => {
  it('iguala composição e caixa', () => {
    expect(usernameKey('JOSE\u0301')).toBe(usernameKey('jos\u00e9'))
    expect(usernameKey('ana')).not.toBe(usernameKey('bia'))
  })
})

describe('isUniqueViolation', () => {
  it('só a violação de unicidade', () => {
    expect(isUniqueViolation(Object.assign(new Error(), { code: 'SQLITE_CONSTRAINT_UNIQUE' }))).toBe(true)
    expect(isUniqueViolation(Object.assign(new Error(), { code: 'SQLITE_FULL' }))).toBe(false)
    expect(isUniqueViolation(null)).toBe(false)
  })
})

describe('isAccountId', () => {
  it('só UUID em minúsculas', () => {
    const id = '01234567-89ab-cdef-0123-456789abcdef'
    expect(isAccountId(id)).toBe(true)
    for (const v of [id.toUpperCase(), ` ${id}`, `${id}\n`, 'ana', '', 5, null, [id]]) {
      expect(isAccountId(v), JSON.stringify(v)).toBe(false)
    }
  })
})
