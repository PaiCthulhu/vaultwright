import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { scanImagePaths } from '@/builder/scanner'

// Passa direto para o scanner de verdade; só `mockReturnValueOnce` o substitui, numa chamada.
vi.mock('@/builder/scanner', async importActual => {
  const actual = await importActual<typeof import('@/builder/scanner')>()
  return { ...actual, scanImagePaths: vi.fn(actual.scanImagePaths) }
})
import { listVaultImages, searchVaultImages, vaultImageFile, validateCoverImage, COVER_LIST_LIMIT } from '@/lib/vault-images'

let vault: string

function put(rel: string, data = 'x') {
  const f = path.join(vault, rel)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, data)
}

beforeEach(() => {
  vault = fs.mkdtempSync(path.join(os.tmpdir(), 'vimg-'))
  put('Imagens/a.png')
  put('Outra/a.png')
  put('B.JPG')
  put('x.svg')
  put('nota.md')
  put('.oculta/c.png')
  put('Privado/p.png')
  put('Imagens/capa #1 ação.png')
  put('.viewerignore', 'Privado/\n')
})
afterEach(() => fs.rmSync(vault, { recursive: true, force: true }))

describe('scanImagePaths e listVaultImages', () => {
  it('lista só imagens visíveis', () => {
    const want = ['B.JPG', 'Imagens/a.png', 'Imagens/capa #1 ação.png', 'Outra/a.png', 'x.svg']
    expect(listVaultImages(vault)).toEqual(want)
    expect(scanImagePaths(vault).filter(p => !p.startsWith('Privado')).sort()).toEqual([...want].sort())
  })
  it('não lista nomes que o safePagePath recusa (em qualquer sistema)', () => {
    vi.mocked(scanImagePaths).mockReturnValueOnce(['Imagens/a.png', 'Imagens/a|b.png', 'Imagens/c*d.png', 'x/y:z.png'])
    expect(listVaultImages(vault)).toEqual(['Imagens/a.png'])
  })
  it('lança se a pasta não existe', () => {
    expect(() => listVaultImages(path.join(vault, 'nao-existe'))).toThrow()
  })
})

describe('searchVaultImages', () => {
  const all = ['Imagens/a.png', 'Outra/a.png']
  it('ignora caixa', () => {
    expect(searchVaultImages(all, 'IMAGENS').images).toEqual(['Imagens/a.png'])
  })
  it('compara em NFC', () => {
    const nfd = ['a\u0063\u0327a\u0303o.png']
    expect(searchVaultImages(nfd, 'ação').images).toEqual(nfd)
  })
  it('limita a 50 e conta o resto', () => {
    const many = Array.from({ length: 120 }, (_, i) => `i${i}.png`)
    const r = searchVaultImages(many, '')
    expect(COVER_LIST_LIMIT).toBe(50)
    expect([r.images.length, r.matched, r.total]).toEqual([50, 120, 120])
    expect(searchVaultImages(many, 'nada')).toEqual({ images: [], matched: 0, total: 120 })
  })
})

describe('vaultImageFile', () => {
  it('aceita imagens do vault', () => {
    expect(vaultImageFile(vault, 'Imagens/a.png')?.rel).toBe('Imagens/a.png')
    expect(vaultImageFile(vault, 'Imagens/capa #1 ação.png')).not.toBeNull()
  })
  it.each([
    '../fora.png',
    'Imagens/../Imagens/a.png',
    'imagens/A.png',
    'nota.md',
    '.oculta/c.png',
    'Privado/p.png',
    'Imagens/nao-existe.png',
    'Imagens',
    'Imagens/a.png.',
    'Imagens/a.png ',
    'Imagens/a.png::$DATA',
  ])('recusa %s', rel => {
    expect(vaultImageFile(vault, rel)).toBeNull()
  })
})

describe('validateCoverImage', () => {
  const ERRO = 'A capa precisa ser uma imagem do vault'
  it('null, undefined e texto vazio viram null', () => {
    expect(validateCoverImage(null, vault, 'Imagens/a.png')).toEqual({ value: null })
    expect(validateCoverImage(undefined, vault, null)).toEqual({ value: null })
    expect(validateCoverImage('  ', vault, null)).toEqual({ value: null })
  })
  it('recusa o que não é string', () => {
    expect(validateCoverImage(3, vault, null)).toEqual({ error: 'Imagem de capa deve ser string ou null' })
    expect(validateCoverImage({}, vault, null)).toEqual({ error: 'Imagem de capa deve ser string ou null' })
  })
  it('aceita imagem do vault, no caminho exato', () => {
    expect(validateCoverImage('Imagens/a.png', vault, null)).toEqual({ value: 'Imagens/a.png' })
    expect(validateCoverImage(' Imagens/a.png', vault, null)).toEqual({ error: ERRO })
  })
  it.each(['../x.png', 'Imagens/nao-existe.png', 'imagens/A.png', 'nota.md', '.oculta/c.png'])('recusa %s', rel => {
    expect(validateCoverImage(rel, vault, null)).toEqual({ error: ERRO })
  })
  it('a capa igual à salva passa sem conferir o disco', () => {
    expect(validateCoverImage('sumiu.png', path.join(vault, 'nao-existe'), 'sumiu.png')).toEqual({ value: 'sumiu.png' })
    expect(validateCoverImage('sumiu.png', vault, 'outra.png')).toEqual({ error: ERRO })
  })
})
