import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { PageMeta } from '@/builder/types'

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => ({ name, value: 'tok' }) }),
}))
vi.mock('@/lib/auth', () => ({
  COOKIE_NAME: 'vault_session',
  verifyToken: async () => ({ userId: 1, username: 'bia', isAdmin: true }),
}))

let mockComments: boolean | undefined = true
let mockManage: boolean | undefined
let mockCreate: boolean | undefined
vi.mock('@/lib/vault-config', () => ({
  getVaultBySlug: (slug: string) =>
    slug === 'v'
      ? { slug: 'v', path: path.join(tmp, 'vault'), homePage: 'Notas/Minha Nota', comments: mockComments, manageProperties: mockManage, createNotes: mockCreate }
      : undefined,
}))

const ANA = '11111111-1111-4111-8111-111111111111'
const BIA = '22222222-2222-4222-8222-222222222222'
const PEOPLE = { [ANA]: { username: 'ana', displayName: 'Ana Souza' }, [BIA]: { username: 'bia', displayName: null } }
const dbGetPeople = vi.fn()
let mockUser: { id: number; is_admin: number; uid?: string } | undefined = { id: 1, is_admin: 1, uid: BIA }
let mockLevel: 'reader' | 'editor' | null = null
vi.mock('@/lib/db', () => ({
  dbUserHasVaultAccess: () => true,
  dbGetUserById: () => mockUser,
  dbGetUserVaultLevel: () => mockLevel,
  dbGetPeople: (...a: unknown[]) => dbGetPeople(...a),
}))
vi.mock('@/lib/pending-page', async importActual => ({
  ...(await importActual<typeof import('@/lib/pending-page')>()),
  isPending: () => false,
}))
// A última operação deste processo, e o que o histórico diz dela.
const DONE = { state: 'done', id: 'op-1', base: 'Notas/B.base', done: 1, written: 1, total: 1, failures: [] }
vi.mock('@/lib/property-ops', async importActual => ({
  ...(await importActual<typeof import('@/lib/property-ops')>()),
  getOperation: () => DONE,
}))
const listOperations = vi.fn()
vi.mock('@/lib/property-undo', async importActual => ({
  ...(await importActual<typeof import('@/lib/property-undo')>()),
  listOperations: (...a: unknown[]) => listOperations(...a),
}))
vi.mock('@/components/viewer/VaultViewer', () => ({ VaultViewer: () => null }))

import VaultPage from '@/app/(app)/vault/[slug]/[[...path]]/page'
import { closeHistory, withHistory } from '@/lib/history-store'
import { currentPageVersion } from '@/lib/page-version'

const diskPage: PageMeta = {
  path: 'Notas/Minha Nota',
  title: 'Minha Nota',
  html: '<p>oi</p>',
  commentable: true,
  comments: [
    {
      comment: { path: 'c1', author: 'ana', authorId: ANA, createdAt: null, updatedAt: null, body: 'oi', html: '<p>oi</p>' },
      replies: [],
    },
  ],
} as unknown as PageMeta

let tmp: string
let cwdSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-page-'))
  const base = path.join(tmp, 'data', 'v')
  fs.mkdirSync(path.join(base, 'pages', 'Notas'), { recursive: true })
  fs.writeFileSync(path.join(base, 'pages', 'Notas', 'Minha Nota.json'), JSON.stringify(diskPage))
  fs.writeFileSync(
    path.join(base, 'pages-index.json'),
    JSON.stringify([{ path: 'Notas/Minha Nota', title: 'Minha Nota', file: 'Minha Nota', tags: [] }]),
  )
  fs.writeFileSync(path.join(base, 'graph.json'), JSON.stringify({ nodes: [], edges: [] }))
  fs.writeFileSync(path.join(base, 'tree.json'), JSON.stringify([]))
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmp)
  mockComments = true
  mockUser = { id: 1, is_admin: 1, uid: BIA }
  mockLevel = null
  mockManage = undefined
  listOperations.mockReset()
  listOperations.mockReturnValue([{ id: 'op-1', undoable: true }])
  dbGetPeople.mockReset()
  dbGetPeople.mockImplementation((uids: string[]) => new Map(Object.entries(PEOPLE).filter(([uid]) => uids.includes(uid))))
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeHistory()
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function render() {
  const el = (await VaultPage({
    params: Promise.resolve({ slug: 'v', path: ['Notas', 'Minha Nota'] }),
  })) as unknown as { props: Record<string, unknown> }
  return el.props
}

describe('o botão do histórico', () => {
  it('só para quem edita, como as propriedades, e fora do PageMeta', async () => {
    mockUser = { id: 1, is_admin: 0 }
    mockLevel = 'reader'
    const reader = await render()
    expect(reader).toMatchObject({ canEditProperties: false })
    expect(Object.keys(reader)).not.toContain('noteHistory')
    mockLevel = 'editor'
    const props = await render()
    expect(props).toMatchObject({ noteHistory: true, canEditProperties: true })
    expect(Object.keys(props.page as object)).not.toContain('noteHistory')
  })

  it('a página de um canvas não tem histórico; a de uma nota apagada tem', async () => {
    const dir = path.join(tmp, 'vault', 'Notas')
    fs.mkdirSync(dir, { recursive: true })
    expect((await render()).noteHistory).toBe(true)
    fs.writeFileSync(path.join(dir, 'Minha Nota.canvas'), '{}')
    expect(await render()).not.toHaveProperty('noteHistory')
    fs.writeFileSync(path.join(dir, 'Minha Nota.md'), '')
    expect((await render()).noteHistory).toBe(true)
  })
})

describe('página do vault com comentários', () => {
  it('a versão renderizada é a do disco e os nomes vão à parte', async () => {
    const props = await render()
    expect(props.pageVersion).toBe(currentPageVersion('v', 'Notas/Minha Nota'))
    expect(props.pageVersion).not.toBeNull()
    expect(props).toMatchObject({ people: PEOPLE, userUid: BIA })
    expect(props.page).toEqual(diskPage)
    expect(Object.keys(props.page as object)).not.toContain('people')
    expect(JSON.stringify(props.page)).not.toContain('Ana Souza')
  })

  it('a conta de quem lê foi apagada: a página abre, sem dono de comentário nenhum', async () => {
    mockUser = undefined
    const props = await render()
    expect(props).toMatchObject({ userUid: '', people: { [ANA]: PEOPLE[ANA] } })
    expect(props.page).toEqual(diskPage)
  })

  it('flag desligada: sem consulta de nomes e o page vai ao cliente com comments vazio', async () => {
    mockComments = false
    const props = await render()
    expect(props.people).toEqual({})
    expect(dbGetPeople).not.toHaveBeenCalled()
    expect(props.page).toEqual({ ...diskPage, comments: [] })
    expect(props.pageVersion).toBe(currentPageVersion('v', 'Notas/Minha Nota'))
  })

  it('a versão é a mesma com a flag ligada e desligada, e é o hash do JSON do disco', async () => {
    const on = await render()
    mockComments = false
    const off = await render()
    expect((on.page as PageMeta).comments).toEqual(diskPage.comments)
    expect((off.page as PageMeta).comments).toEqual([])
    expect(off.pageVersion).toBe(on.pageVersion)
    expect(on.pageVersion).toBe(currentPageVersion('v', 'Notas/Minha Nota'))
  })

  it('flag desligada numa página sem comments: o page vai como está, sem a chave', async () => {
    const plain: Partial<PageMeta> = { ...diskPage }
    delete plain.comments
    fs.writeFileSync(path.join(tmp, 'data', 'v', 'pages', 'Notas', 'Minha Nota.json'), JSON.stringify(plain))
    mockComments = false
    const props = await render()
    expect(props.page).toEqual(plain)
    expect(Object.keys(props.page as object)).not.toContain('comments')
  })
})

describe('página do vault: quem edita propriedades', () => {
  it('admin e editor recebem canEditProperties, fora do page e sem mexer na versão', async () => {
    const admin = await render()
    expect(admin.canEditProperties).toBe(true)
    expect(Object.keys(admin.page as object)).not.toContain('canEditProperties')
    expect(admin.pageVersion).toBe(currentPageVersion('v', 'Notas/Minha Nota'))

    mockUser = { id: 2, is_admin: 0 }
    mockLevel = 'editor'
    expect((await render()).canEditProperties).toBe(true)
  })

  it('leitor não recebe', async () => {
    mockUser = { id: 2, is_admin: 0 }
    mockLevel = 'reader'
    expect((await render()).canEditProperties).toBe(false)
  })
})

describe('página do vault: quem cria notas pela relação', () => {
  afterEach(() => {
    mockCreate = undefined
  })

  it('editor e admin num vault com createNotes recebem canCreateNotes, fora do page e sem mexer na versão', async () => {
    mockCreate = true
    for (const [admin, level] of [[1, null], [0, 'editor']] as const) {
      mockUser = { id: 2, is_admin: admin }
      mockLevel = level
      const props = await render()
      expect(props.canCreateNotes).toBe(true)
      expect(Object.keys(props.page as object)).not.toContain('canCreateNotes')
      expect(props.pageVersion).toBe(currentPageVersion('v', 'Notas/Minha Nota'))
    }
  })

  it('leitor, e editor num vault sem createNotes, não recebem', async () => {
    mockCreate = true
    mockUser = { id: 2, is_admin: 0 }
    mockLevel = 'reader'
    expect((await render()).canCreateNotes).toBe(false)
    mockCreate = undefined
    mockLevel = 'editor'
    expect((await render()).canCreateNotes).toBe(false)
  })
})

describe('página do vault: a operação que terminou', () => {
  const withBase = () => fs.writeFileSync(
    path.join(tmp, 'data', 'v', 'pages', 'Notas', 'Minha Nota.json'), JSON.stringify({ ...diskPage, base: 'Notas/B.base' }),
  )

  it('quem gerencia recebe o estado com `undoable`, fora do page e sem mexer na versão', async () => {
    withBase()
    fs.mkdirSync(path.join(tmp, 'vault'))
    withHistory(path.join(tmp, 'vault'), h => h.live())
    mockManage = true
    const props = await render()
    expect(props.propertyOperation).toEqual({ ...DONE, undoable: true })
    expect(JSON.stringify(props.page)).not.toContain('undoable')
    expect(props.pageVersion).toBe(currentPageVersion('v', 'Notas/Minha Nota'))
  })

  it('leitor, ou a flag desligada: nada, e o histórico nem se lê', async () => {
    withBase()
    expect((await render()).propertyOperation).toBeUndefined()
    mockManage = true
    mockUser = { id: 2, is_admin: 0 }
    mockLevel = 'reader'
    expect((await render()).propertyOperation).toBeUndefined()
    expect(listOperations).not.toHaveBeenCalled()
  })
})
