import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { NextRequest } from 'next/server'
import type { VaultConfig } from '@/types'

let mockToken: string | undefined
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (mockToken !== undefined ? { name, value: mockToken } : undefined),
  }),
}))
vi.mock('@/lib/auth', () => ({
  COOKIE_NAME: 'vault_session',
  verifyToken: async (t: string) => {
    if (t === 'admin') return { userId: 1, username: 'root', isAdmin: true }
    if (t === 'ana') return { userId: 2, username: 'ana', isAdmin: false }
    if (t === 'bia') return { userId: 3, username: 'bia', isAdmin: false }
    if (t === 'apagado') return { userId: 99, username: 'ana', isAdmin: true }
    return null
  },
}))
const USERS: Record<number, { id: number; username: string; is_admin: number }> = {
  1: { id: 1, username: 'root', is_admin: 1 },
  2: { id: 2, username: 'ana', is_admin: 0 },
  3: { id: 3, username: 'bia', is_admin: 0 },
}
vi.mock('@/lib/db', () => ({
  dbGetUserById: (id: number) => USERS[id],
  dbUserHasVaultAccess: (userId: number, slug: string) => slug === 'v' && (userId === 2 || userId === 3),
  dbGetUserVaultLevel: (userId: number, slug: string) =>
    slug !== 'v' ? null : userId === 2 ? 'editor' : userId === 3 ? 'reader' : null,
}))
let vault: VaultConfig
vi.mock('@/lib/vault-config', () => ({
  getVaultBySlug: (slug: string) => (slug === 'v' ? vault : undefined),
}))

import { GET } from '@/app/api/vault/[slug]/property-values/route'
import { buildVault } from '@/builder/pipeline'

let root: string
let vaultDir: string

function write(rel: string, content: string) {
  const f = path.join(vaultDir, rel)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, content)
}
const valuesFile = () => path.join(root, 'data', 'v', 'property-values.json')

async function get(query: string, slug = 'v') {
  const req = new NextRequest(`http://localhost/api/vault/${slug}/property-values${query}`)
  const res = await GET(req, { params: Promise.resolve({ slug }) })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, json: (await res.json()) as any, headers: res.headers }
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'property-values-api-'))
  vaultDir = path.join(root, 'vault')
  vault = { slug: 'v', name: 'v', path: vaultDir, description: '', homePage: '', coverImage: null, comments: true }
  write('Notas/Um.md', '---\ngenres:\n  - a\n  - b\n---\nUm.\n')
  write('Notas/Dois.md', '---\ngenres:\n  - b\n---\nDois.\n')
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  await buildVault(vault, { dataRoot: path.join(root, 'data') })
  mockToken = 'ana'
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('GET /api/vault/[slug]/property-values', () => {
  it('editora recebe os valores distintos, sem cache', async () => {
    const r = await get('?key=genres')
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ values: ['a', 'b'] })
    expect(r.headers.get('cache-control')).toBe('no-store')
  })

  it('admin recebe 200', async () => {
    mockToken = 'admin'
    expect((await get('?key=genres')).status).toBe(200)
  })

  it('leitora recebe 403, sem cookie 401, usuário apagado 401', async () => {
    mockToken = 'bia'
    expect((await get('?key=genres')).status).toBe(403)
    mockToken = undefined
    expect((await get('?key=genres')).status).toBe(401)
    mockToken = 'apagado'
    expect((await get('?key=genres')).status).toBe(401)
  })

  it('admin em vault inexistente recebe 404', async () => {
    mockToken = 'admin'
    expect((await get('?key=genres', 'nada')).status).toBe(404)
  })

  it('chave sem índice e __proto__ dão lista vazia', async () => {
    expect((await get('?key=outra')).json).toEqual({ values: [] })
    expect((await get('?key=__proto__')).json).toEqual({ values: [] })
  })

  it('sem key dá 400', async () => {
    expect((await get('')).status).toBe(400)
    expect((await get('?key=')).status).toBe(400)
  })

  it('índice ausente ou quebrado dá lista vazia', async () => {
    fs.rmSync(valuesFile())
    expect((await get('?key=genres')).json).toEqual({ values: [] })
    fs.writeFileSync(valuesFile(), '{quebrado')
    expect((await get('?key=genres')).json).toEqual({ values: [] })
  })

  describe('relação', () => {
    const relationsFile = () => path.join(root, 'data', 'v', 'property-relations.json')
    beforeEach(async () => {
      write('.vaultwright/properties.json', JSON.stringify({ version: 1, properties: { related: { relation: 'Games' } } }))
      write('Games/Alpha.md', 'alfa\n')
      write('Notas/Tres.md', '---\nrelated: ["[[Alpha]]"]\n---\nTres.\n')
      await buildVault(vault, { dataRoot: path.join(root, 'data') })
    })

    it('chave de relação traz os candidatos e o que foi resolvido', async () => {
      const r = await get('?key=related')
      expect(r.status).toBe(200)
      expect(r.json).toEqual({
        values: ['[[Alpha]]'],
        relation: {
          candidates: [{ link: '[[Alpha]]', label: 'Alpha', path: 'Games/Alpha' }],
          resolved: { '[[Alpha]]': 'Games/Alpha' },
          outside: [],
          places: [{ folder: 'Games', fill: [], ask: [] }],
        },
      })
    })

    it('build antigo, sem relation-targets.json: a relação como era', async () => {
      const old = { candidates: [{ link: '[[Alpha]]', label: 'Alpha', path: 'Games/Alpha' }], resolved: { '[[Alpha]]': 'Games/Alpha' } }
      const targets = path.join(root, 'data', 'v', 'relation-targets.json')
      fs.writeFileSync(targets, '{quebrado')
      expect((await get('?key=related')).json.relation).toEqual(old)
      fs.rmSync(targets)
      expect((await get('?key=related&base=Nada.base')).json.relation).toEqual(old)
    })

    it('com base: a entrada dela, com alvo, limite e o que falta; sem entrada, a geral', async () => {
      const LOG = 'Notas/Log.base'
      write(LOG, 'filters: file.inFolder("Log")\n')
      write('Mundo/Lugares.base', 'filters:\n  and:\n    - file.inFolder("Mundo")\n    - escala\n')
      write('Mundo/Vila.md', '---\nescala: vila\n---\n')
      write('Mundo/Rio.md', '---\nescala: rio\n---\n')
      write('Mundo/Rascunho.md', 'x\n')
      write('Log/Dia.md', '---\nrelated: ["[[Vila]]"]\noutra: ["[[Alpha]]"]\n---\n')
      write('.vaultwright/properties.json', JSON.stringify({
        version: 2,
        properties: { related: { relation: 'Games' }, outra: { relation: 'Games' } },
        bases: { [LOG]: { properties: { Related: { format: 'relation', relation: 'Mundo/Lugares.base', limit: 1 } } } },
      }))
      await buildVault(vault, { dataRoot: path.join(root, 'data') })
      const q = `&base=${encodeURIComponent(LOG)}`
      expect((await get(`?key=related${q}`)).json.relation).toEqual({
        candidates: [
          { link: '[[Rio]]', label: 'Rio', path: 'Mundo/Rio' },
          { link: '[[Vila]]', label: 'Vila', path: 'Mundo/Vila' },
        ],
        resolved: { '[[Vila]]': 'Mundo/Vila' },
        outside: [{ link: '[[Rascunho]]', label: 'Rascunho', path: 'Mundo/Rascunho', ask: ['escala'] }],
        places: [{ folder: 'Mundo', fill: [], ask: ['escala'] }],
        limit: 1,
      })
      const general = (await get('?key=related')).json.relation
      expect(general.places).toEqual([{ folder: 'Games', fill: [], ask: [] }])
      expect('limit' in general).toBe(false)
      expect((await get(`?key=outra${q}`)).json.relation.candidates.map((c: { path: string }) => c.path)).toEqual(['Games/Alpha'])
      expect((await get('?key=related&base=__proto__')).json.relation).toEqual(general)
    })

    it('alvo com problema: sem lugar, com o motivo', async () => {
      write('.vaultwright/properties.json', JSON.stringify({ version: 1, properties: { related: { relation: 'Nada.base' } } }))
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      await buildVault(vault, { dataRoot: path.join(root, 'data') })
      expect((await get('?key=related')).json.relation)
        .toEqual({ candidates: [], resolved: {}, outside: [], places: [], problem: 'missing-target' })
    })

    it('chave comum traz só values', async () => {
      expect(Object.keys((await get('?key=genres')).json)).toEqual(['values'])
    })

    it('índice ausente ou corrompido traz só values', async () => {
      fs.rmSync(relationsFile())
      expect(Object.keys((await get('?key=related')).json)).toEqual(['values'])
      fs.writeFileSync(relationsFile(), '{quebrado')
      expect(Object.keys((await get('?key=related')).json)).toEqual(['values'])
    })
  })

  describe('chave por findKey', () => {
    it('acha a chave em outra forma Unicode e sem caixa; exata ganha', async () => {
      write('Notas/Tres.md', '---\nGêneros:\n  - x\n---\nTres.\n')
      await buildVault(vault, { dataRoot: path.join(root, 'data') })
      expect((await get(`?key=${encodeURIComponent('Ge\u0302neros')}`)).json).toEqual({ values: ['x'] })
      expect((await get(`?key=${encodeURIComponent('gêneros')}`)).json).toEqual({ values: ['x'] })
      expect((await get('?key=GENRES')).json).toEqual({ values: ['a', 'b'] })
    })

    it('relação também casa por findKey', async () => {
      write('.vaultwright/properties.json', JSON.stringify({ version: 1, properties: { related: { relation: 'Games' } } }))
      write('Games/Alpha.md', 'alfa\n')
      write('Notas/Tres.md', '---\nrelated: ["[[Alpha]]"]\n---\nTres.\n')
      await buildVault(vault, { dataRoot: path.join(root, 'data') })
      expect((await get('?key=Related')).json.relation?.resolved).toEqual({ '[[Alpha]]': 'Games/Alpha' })
    })
  })

  describe('base', () => {
    const BASE = 'Notas/Minha Base.base'
    beforeEach(async () => {
      write(BASE, 'filters:\n  and:\n    - file.inFolder("Notas")\n')
      write('Outra/Tres.md', '---\ngenres:\n  - fora\n---\nTres.\n')
      write('.vaultwright/properties.json', JSON.stringify({
        version: 2,
        bases: { [BASE]: { properties: { genres: { options: [{ name: 'z' }, { name: 'b' }] }, prazo: { options: [{ name: 'hoje' }] } } } },
      }))
      await buildVault(vault, { dataRoot: path.join(root, 'data') })
    })

    it('com base: as opções da base, depois os valores usados nela', async () => {
      expect((await get(`?key=genres&base=${encodeURIComponent(BASE)}`)).json).toEqual({ values: ['z', 'b', 'a'] })
      // Chave com options e sem uso também entra.
      expect((await get(`?key=prazo&base=${encodeURIComponent(BASE)}`)).json).toEqual({ values: ['hoje'] })
    })

    it('sem base, o índice geral do vault', async () => {
      expect((await get('?key=genres')).json).toEqual({ values: ['a', 'b', 'fora'] })
    })

    it('base sem índice (desconhecida ou build antigo) cai no índice geral', async () => {
      expect((await get('?key=genres&base=Nada.base')).json).toEqual({ values: ['a', 'b', 'fora'] })
      fs.rmSync(path.join(root, 'data', 'v', 'base-values.json'))
      expect((await get(`?key=genres&base=${encodeURIComponent(BASE)}`)).json).toEqual({ values: ['a', 'b', 'fora'] })
    })

    it('base de nome __proto__ é só uma chave sem índice', async () => {
      expect((await get('?key=genres&base=__proto__')).json).toEqual({ values: ['a', 'b', 'fora'] })
    })
  })
})
