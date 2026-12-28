import { describe, expect, it } from 'vitest'
import { personLabel, personOf } from '@/lib/person-label'

describe('personLabel', () => {
  it('nome de exibição com o usuário ao lado; sem nome, só o usuário', () => {
    expect(personLabel('ana', 'Ana Lima')).toBe('Ana Lima (@ana)')
    for (const none of [null, undefined, '']) expect(personLabel('ana', none)).toBe('ana')
  })
})

describe('personOf', () => {
  const people = new Map([['uid-ana', { username: 'ana.lima', displayName: 'Ana Lima' }]])

  it('os nomes de agora, pelo id; sem id ou sem conta, o que ficou gravado', () => {
    expect(personOf(people, { username: 'ana', userUid: 'uid-ana' })).toEqual({ username: 'ana.lima', displayName: 'Ana Lima' })
    for (const userUid of [null, 'uid-outra']) {
      expect(personOf(people, { username: 'ana', userUid })).toEqual({ username: 'ana', displayName: null })
    }
    expect(personOf(people, { username: null, userUid: null })).toEqual({ username: null, displayName: null })
  })
})
