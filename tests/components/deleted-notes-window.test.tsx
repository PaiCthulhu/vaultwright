// @vitest-environment jsdom
// As notas apagadas, no admin: abrir pelo painel do vault, ver, recuperar e levar os comentários para
// outra nota. As rotas são simuladas no `fetch`; os clientes de verdade as leem.
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'

vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  const dict = getDict('pt-BR')
  const t = (k: string, vars?: Record<string, string | number>) => translate(dict, k, vars)
  return { useI18n: () => ({ locale: 'pt-BR', t }) }
})
vi.mock('next/navigation', () => ({ usePathname: () => '/admin' }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('@/components/shared/Topbar', () => ({ Topbar: () => null }))

import { VaultsPageClient } from '@/components/admin/VaultsPageClient'
import type { DeletedList } from '@/lib/history-api'
import type { VaultRow } from '@/lib/vault-admin'

const DAY = 86_400_000
const NOW = new Date(2026, 11, 23, 12, 0).getTime()
const NOTES: DeletedList['notes'] = [
  { path: 'Gente/Tomas', title: 'Tomas, o Velho', at: NOW, versionId: 9, comments: 3 },
  { path: 'Solta', title: 'Solta', at: NOW - 8 * DAY, versionId: 4 },
]
const LOST = { path: 'Notas/Antiga', title: 'Antiga', comments: 1 }

let list: DeletedList
let answers: Record<string, [number, unknown]>
let sent: { url: string; body: unknown }[]
const view = (id: number) => ({
  version: { id, at: NOW, source: 'app', username: null, displayName: null, operationId: null, changes: [] },
  rendered: { title: 'x', css: '', raw: null, properties: [], html: `<article><p>texto ${id}</p></article>` },
  marks: [], isCurrent: false,
})

const flush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve() })
const $ = (s: string) => document.querySelector<HTMLElement>(s)
const items = () => Array.from(document.querySelectorAll<HTMLElement>('.vault-history-item'))
const button = (text: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent === text)!
const click = async (el: HTMLElement) => { el.focus(); fireEvent.click(el); await flush() }
const status = () => $('.vault-history-strip[role="status"]')!.textContent
const alert = () => $('.vault-history-strip[role="alert"]')?.textContent
const esc = () => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }) }

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  list = { notes: NOTES }
  answers = {}
  sent = []
  vi.stubGlobal('fetch', vi.fn(async (u: string, init: RequestInit = {}) => {
    const url = new URL(u, 'http://localhost')
    const sub = url.pathname.replace('/api/vault/my-vault/', '')
    sent.push({ url: sub + url.search, body: init.body ? JSON.parse(init.body as string) : null })
    const [status, body] = answers[sub] ?? (
      sub === 'history/deleted' ? [200, list]
        : sub === 'history/version' ? [200, view(Number(url.searchParams.get('id')))]
          : sub === 'comments/move' ? [200, { notes: [{ path: 'Gente/Nova', title: 'Nova' }] }]
            : [200, {}])
    return { status, ok: status === 200, type: 'basic', headers: new Headers(), json: async () => body }
  }))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function open() {
  const rows = [{ slug: 'my-vault', name: 'Meu Vault', path: 'a', pageCount: 1, builtAt: null }] as VaultRow[]
  render(<VaultsPageClient initialVaults={rows} currentUsername="root" isAdmin />)
  await click(Array.from(document.querySelectorAll<HTMLElement>('td, button')).find(e => e.textContent?.includes('Meu Vault'))!)
  const opener = button('Notas apagadas')
  await click(opener)
  return opener
}
async function search() {
  await click(button('Mover para outra nota…'))
  await act(() => new Promise(r => setTimeout(r, 0)))
  await flush()
}

describe('abrir e fechar', () => {
  it('pelo painel do vault, com o admin inerte; fechar devolve o foco ao botão', async () => {
    const opener = await open()
    expect($('.vault-history h2')!.textContent).toBe('Notas apagadas de Meu Vault')
    expect(opener.closest('[inert]')).not.toBeNull()
    expect($('.vault-history')!.closest('[inert]')).toBeNull()
    await click(button('Fechar'))
    expect($('.vault-history')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('um vault novo não tem o botão', async () => {
    render(<VaultsPageClient initialVaults={[]} currentUsername="root" isAdmin />)
    await click(Array.from(document.querySelectorAll('button')).at(-1)!)
    expect(button('Notas apagadas')).toBeUndefined()
  })
})

describe('a lista', () => {
  it('por dia em que sumiram, com os comentários, e a primeira aberta', async () => {
    await open()
    expect(Array.from(document.querySelectorAll('.vault-history-day'), d => d.textContent)).toEqual(['Hoje', '15 de dezembro'])
    expect(items().map(i => i.textContent)).toEqual(['Tomas, o VelhoGente · 3 comentários', 'Solta'])
    expect(sent.at(-1)!.url).toBe('history/version?path=Gente%2FTomas&id=9')
  })

  it('a que o histórico não tem fica no fim: sem versão a pedir nem recuperar', async () => {
    list = { notes: [], lost: [LOST] }
    await open()
    expect(items().map(i => i.textContent)).toEqual(['AntigaNotas · 1 comentário'])
    expect($('.vault-history-day')!.textContent).toBe('Sem versão guardada')
    expect($('.vault-history-half')!.textContent).toContain('não dá para vê-la nem recuperá-la')
    expect(sent.some(s => s.url.startsWith('history/version'))).toBe(false)
    expect(button('Recuperar a nota').getAttribute('aria-disabled')).toBe('true')
  })

  it('nenhuma', async () => {
    list = { notes: [] }
    await open()
    expect($('.vault-history')!.textContent).toContain('Nenhuma nota apagada.')
    expect(button('Recuperar a nota').getAttribute('aria-disabled')).toBe('true')
  })

  it('danificada: dito na metade, sem recuperar', async () => {
    answers['history/version'] = [422, { code: 'damaged' }]
    await open()
    expect($('.vault-history')!.textContent).toContain('está danificado')
    expect(button('Recuperar a nota').getAttribute('aria-disabled')).toBe('true')
  })
})

describe('recuperar', () => {
  it('grava, diz que voltou e relê a lista, sem fechar', async () => {
    await open()
    await click(items()[1])
    answers['history/restore'] = [200, { path: 'Solta' }]
    list = { notes: [NOTES[0]] }
    await click(button('Recuperar a nota'))
    expect(sent.find(s => s.url === 'history/restore')!.body).toEqual({ path: 'Solta', version: 4 })
    expect(status()).toContain('Nota recuperada.')
    expect(items()).toHaveLength(1)
    expect(button('Recuperar a nota').getAttribute('aria-disabled')).toBeNull()
    // E não no Recuperar, onde um segundo Enter traria a nota seguinte.
    expect(document.activeElement).toBe(items()[0])
  })

  it('destino ocupado: dito na janela', async () => {
    answers['history/restore'] = [409, { code: 'exists' }]
    await open()
    await click(button('Recuperar a nota'))
    expect(alert()).toContain('Já há um arquivo')
  })
})

describe('mover os comentários', () => {
  it('só na nota que tem algum', async () => {
    await open()
    expect($('.vault-history-comments')!.textContent).toContain('3 comentários ficaram sem esta nota.')
    await click(items()[1])
    expect($('.vault-history-comments')).toBeNull()
  })

  it('busca, pergunta, move e relê a lista', async () => {
    await open()
    await search()
    expect(document.activeElement).toBe($('.vault-history-input'))
    await click($('.vault-history-target')!)
    expect($('.vault-history-comments')!.textContent).toContain('para "Gente/Nova"?')
    expect(document.activeElement!.closest('.vault-history-comments')).not.toBeNull()
    expect(document.activeElement!.textContent).toBe('Cancelar')
    expect(sent.some(s => s.body)).toBe(false)
    answers['comments/move'] = [200, { to: 'Gente/Nova', moved: 2, left: 0 }]
    list = { notes: [{ ...NOTES[0], comments: undefined }] }
    await click(button('Mover'))
    expect(sent.find(s => s.body)!.body).toEqual({ from: 'Gente/Tomas', to: 'Gente/Nova' })
    expect(status()).toBe('Comentários movidos para "Nova".')
    expect($('.vault-history-comments')).toBeNull()
    expect(document.activeElement).toBe(items()[0])
  })

  it.each([
    [[200, { to: 'x', moved: 0, left: 2 }], 'Nenhum comentário pôde ser alterado'],
    [[400, { error: 'x' }], 'Essa nota não aceita comentários.'],
  ] as [[number, unknown], string][])('não moveu: %j', async (answer, text) => {
    await open()
    await search()
    await click($('.vault-history-target')!)
    answers['comments/move'] = answer
    await click(button('Mover'))
    expect(alert()).toContain(text)
    expect(status()).toBe('')
  })

  it('o Esc volta um passo de cada vez, com o foco dentro', async () => {
    await open()
    await search()
    await click($('.vault-history-target')!)
    esc()
    expect(document.activeElement).toBe($('.vault-history-input'))
    esc()
    expect(document.activeElement).toBe(button('Mover para outra nota…'))
    esc()
    expect($('.vault-history')).toBeNull()
  })
})
