import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { PageMeta, PageComment } from '@/builder/types'

const dbGetPeople = vi.fn()
vi.mock('@/lib/db', () => ({ dbGetPeople: (...a: unknown[]) => dbGetPeople(...a) }))

import { pagePeople } from '@/lib/comment-authors'

const ANA = '11111111-1111-4111-8111-111111111111'
const BIA = '22222222-2222-4222-8222-222222222222'
const CAIO = '33333333-3333-4333-8333-333333333333'
const ALL = new Map([
  [ANA, { username: 'ana', displayName: 'Ana Souza' }],
  [BIA, { username: 'bia', displayName: null }],
])

let n = 0
const c = (authorId?: string): PageComment => ({
  path: `c${n++}`, author: 'x', ...(authorId && { authorId }), createdAt: null, updatedAt: null, body: 'x', html: '<p>x</p>',
})
const page = (extra: Partial<PageMeta> = {}): PageMeta =>
  ({ path: 'Notas/Minha Nota', title: 'Minha Nota', html: '', ...extra }) as PageMeta
const asked = () => [...(dbGetPeople.mock.calls[0][0] as string[])].sort()

beforeEach(() => {
  dbGetPeople.mockReset()
  dbGetPeople.mockImplementation((uids: string[]) => new Map([...ALL].filter(([uid]) => uids.includes(uid))))
})

describe('pagePeople', () => {
  it('os ids de principais e respostas e o de quem lê, sem repetição; sem conta, fora do mapa', () => {
    const p = page({
      commentable: true,
      comments: [{ comment: c(ANA), replies: [c(CAIO), c(), c(ANA)] }, { comment: c(), replies: [] }],
    })
    expect(pagePeople(p, BIA)).toEqual({
      [ANA]: { username: 'ana', displayName: 'Ana Souza' }, [BIA]: { username: 'bia', displayName: null },
    })
    expect(asked()).toEqual([ANA, BIA, CAIO])
  })

  it('sem comentários só quem lê; sem a conta de quem lê, ninguém', () => {
    pagePeople(page({ commentable: true }), BIA)
    expect(asked()).toEqual([BIA])
    expect(pagePeople(page({ commentable: true }), '')).toEqual({})
  })

  it('página não comentável: vazio, sem consultar o banco', () => {
    expect(pagePeople(page({ comments: [{ comment: c(ANA), replies: [] }] }), BIA)).toEqual({})
    expect(dbGetPeople).not.toHaveBeenCalled()
  })
})
