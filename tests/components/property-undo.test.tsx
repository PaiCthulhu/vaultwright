// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, act, fireEvent } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }))

import { I18nProvider } from '@/components/i18n/I18nProvider'
import { PropertiesBlock, type PropertiesEditContext } from '@/components/viewer/PropertiesBlock'
import { MAX_LISTED } from '@/components/viewer/UndoOperation'
import { canOpenUndo, openUndoPreview } from '@/components/viewer/undo-request'
import { isUserBusy } from '@/lib/page-watch'
import type { PageProperty } from '@/builder/types'
import type { OpStatusReply } from '@/lib/property-ops-api'

const BASE = 'Notes/My Base.base'
const ROWS: PageProperty[] = [
  { key: 'score', type: 'number', value: 3, html: '3' },
  { key: 'mood', type: 'text', value: 'ok', html: 'ok' },
]
const OP = { kind: 'rename', key: 'rating', to: 'score' } as const
const RUNNING: OpStatusReply = { state: 'running', id: 'op-1', base: BASE, op: OP, done: 1, written: 1, total: 3, failures: [] }
const DONE: OpStatusReply = { ...RUNNING, state: 'done', done: 3, written: 3, undoable: true }
const FILES = [{ file: 'base', result: 'same' }, { file: 'types', result: 'back' }, { file: 'config', result: 'same' }] as OpStatusReply['files']
const UNDOING: OpStatusReply = {
  ...RUNNING, id: 'undo-1', done: 0, written: 0, undoOf: 'op-1', back: 0, kept: 0, keptNotes: [], deleted: 0, files: [],
}
const UNDONE: OpStatusReply = { ...UNDOING, state: 'done', done: 3, written: 2, back: 3, files: FILES }
const PREVIEW = {
  id: 'op-1', base: BASE, op: OP as unknown, username: 'ana', at: Date.UTC(2026, 11, 20, 15), whole: 3, keys: 0, kept: 0,
  keptNotes: [] as { path: string; reason: string }[], deleted: 0, done: 0, failing: 0, files: FILES as unknown[],
}
const BLOCK = { id: 'op-2', base: 'Other.base', op: { kind: 'create', key: 'mood', format: 'text' }, username: 'leo', at: Date.UTC(2026, 11, 21, 15) }
const NOT_LATEST = { ...PREVIEW, refusal: { code: 'not-latest', blockedBy: BLOCK } }
const IDLE = { state: 'idle', done: 0, written: 0, total: 0, failures: [] }

const edit = (operation?: OpStatusReply): PropertiesEditContext => ({
  slug: 'my-vault', pagePath: 'Games/N1', base: BASE, manage: { base: BASE, ...(operation ? { operation } : {}) },
})
const view = (e?: PropertiesEditContext, locale = 'pt-BR') => (
  <I18nProvider locale={locale}><PropertiesBlock properties={ROWS} edit={e} showLocks={e !== undefined} /></I18nProvider>
)

type Reply = { status: number; body: unknown } | Error
let calls: { url: string; method: string; body: unknown }[] = []
let replies: (Reply | Promise<Reply>)[] = []
const reply = (status: number, body: unknown) => { replies.push({ status, body }) }

beforeEach(() => {
  calls = []
  replies = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined })
    const r = await replies.shift()
    if (!r) throw new Error('sem resposta para ' + url)
    if (r instanceof Error) throw r
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function defer() {
  let resolve!: (r: Reply) => void
  const promise = new Promise<Reply>(r => { resolve = r })
  replies.push(promise)
  return resolve
}
async function flush() {
  await act(async () => { for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0)) })
}
const strip = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-op')
const lines = (el: HTMLElement) => [...el.querySelectorAll('.vault-prop-op-counts > li')].map(li => li.textContent)
const button = (el: HTMLElement, label: string) =>
  [...el.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === label)
const alertText = (el: HTMLElement) => strip(el)?.querySelector('[role="alert"]')?.textContent
const title = (el: HTMLElement) => el.querySelector<HTMLElement>('summary.vault-properties-summary')
async function click(el: HTMLElement, label: string) {
  const b = button(el, label)
  if (!b) throw new Error('sem o botão ' + label)
  fireEvent.click(b)
  await flush()
}
const statusCalls = () => calls.filter(c => c.url === '/api/vault/my-vault/property-ops' && c.method === 'GET').length

/** A faixa depois de uma operação que esta tela viu terminar. */
async function finished(done: OpStatusReply = DONE) {
  vi.useFakeTimers()
  const { container } = render(view(edit(RUNNING)))
  reply(200, done)
  await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
  vi.useRealTimers()
  return container
}
async function previewed(preview: unknown = PREVIEW) {
  const el = await finished()
  reply(200, preview)
  if ((preview as { refusal?: unknown }).refusal) reply(200, DONE)
  await click(el, 'Desfazer')
  return el
}
async function requested(preview: unknown, operation?: OpStatusReply, locale?: string) {
  const { container } = render(view(edit(operation), locale))
  reply(200, preview)
  act(() => { openUndoPreview('op-1') })
  await flush()
  return container
}

describe('o botão Desfazer', () => {
  it('aparece na operação que terminou com undoable, e o estado é consultado uma vez', async () => {
    const el = await finished()
    expect(button(el, 'Desfazer')).toBeTruthy()
    expect(strip(el)?.textContent).toContain('Notas gravadas: 3')
    await flush()
    expect(statusCalls()).toBe(1)
  })

  it('também na abandonada', async () => {
    const el = await finished({ ...DONE, failures: [{ path: 'Games/N2', reason: 'untreated' }] })
    expect(button(el, 'Desfazer')).toBeTruthy()
  })

  for (const undoable of [undefined, false]) {
    it(`undoable ${undoable}: nem botão nem texto`, async () => {
      const { undoable: _old, ...rest } = DONE
      void _old
      const el = await finished({ ...rest, ...(undoable === undefined ? {} : { undoable }) })
      expect(strip(el)?.textContent).toBe('Renomear "rating"Notas gravadas: 3Fechar')
      expect(statusCalls()).toBe(1)
    })
  }

  it('quem não gere propriedades não tem a faixa, nem a entrada da janela', () => {
    const { container } = render(view({ slug: 'my-vault', pagePath: 'Games/N1', base: BASE }))
    expect(strip(container)).toBeNull()
    expect(canOpenUndo()).toBe(false)
    expect(openUndoPreview('op-1')).toBe(false)
    expect(calls).toEqual([])
  })
})

describe('a prévia', () => {
  it('diz o que a operação foi e as contas, e segura a atualização da página', async () => {
    const el = await previewed({
      ...PREVIEW, whole: 1, keys: 2, kept: 1, keptNotes: [{ path: 'Games/N2', reason: 'key-edited' }], deleted: 1, done: 2, failing: 1,
      files: [
        { file: 'base', result: 'fields' }, { file: 'types', result: 'kept', reason: 'notes' },
        { file: 'config', result: 'fields', partial: true, dropsSettings: true },
      ],
    })
    expect(calls.at(-1)).toMatchObject({ url: '/api/vault/my-vault/property-ops/undo?id=op-1', method: 'GET' })
    expect(strip(el)?.querySelector('.vault-prop-op-title')?.textContent).toBe('Desfazer: Renomear "rating" para "score"')
    expect(strip(el)?.querySelector('.vault-prop-op-made')?.textContent).toMatch(/^Feita por ana em 20\/12\/2026.*, na base Notes\/My Base\.base$/)
    expect(lines(el)).toEqual([
      '1 nota volta a ser como antes da operação',
      '2 notas voltam só nesta propriedade; o que mudou depois no resto delas fica',
      '1 nota não muda Ver quais',
      '1 nota foi apagada depois e não volta',
      '2 notas já estão como antes no que a operação mudou',
      '1 nota vai falhar e ficar para o Continuar',
      'Notes/My Base.base: volta só o que a operação mudou',
      '.obsidian/types.json: fica como está; há notas que ainda usam a propriedade',
      '.vaultwright/properties.json: volta só o que a operação mudou; uma parte fica, porque foi editada depois',
      'Saem também os ajustes feitos depois nesta propriedade: opções, cores, visibilidade, alvo e limite da relação',
    ])
    expect(button(el, 'Desfazer a operação')?.disabled).toBe(false)
    expect(document.activeElement).toBe(button(el, 'Cancelar'))
    expect(isUserBusy(document, 0, 1e12)).toBe(true)
  })

  it('sem nada fora do comum: uma linha das notas e uma por arquivo que muda; nenhuma nota que volte também é dito', async () => {
    expect(lines(await previewed({ ...PREVIEW, files: [{ file: 'base', result: 'same' }] }))).toEqual(['3 notas voltam a ser como antes da operação'])
    cleanup()
    expect(lines(await previewed())).toEqual(['3 notas voltam a ser como antes da operação', '.obsidian/types.json: volta inteiro'])
    cleanup()
    // Só a configuração muda (trocar o tipo sem converter nada): é ela que se diz que volta.
    expect(lines(await previewed({ ...PREVIEW, whole: 0 }))).toEqual(['Nenhuma nota volta', '.obsidian/types.json: volta inteiro'])
  })

  it('quem fez a operação aparece pelo nome de exibição, como no histórico; sem ele, pelo usuário', async () => {
    const made = (el: HTMLElement) => [...strip(el)!.querySelectorAll('.vault-prop-op-made')].map(p => p.textContent!.split(' em ')[0])
    expect(made(await previewed({
      ...PREVIEW, displayName: 'Ana Lima', refusal: { code: 'not-latest', blockedBy: { ...BLOCK, displayName: 'Leo Dias' } },
    }))).toEqual(['Feita por Ana Lima (@ana)', 'Feita por Leo Dias (@leo)'])
    cleanup()
    expect(made(await previewed({ ...PREVIEW, displayName: null }))).toEqual(['Feita por ana'])
  })

  it('arquivo que não está mais lá: só isso, sem dizer que não mudou', async () => {
    const el = await finished({ ...UNDONE, files: [{ file: 'config', result: 'kept', reason: 'missing' }] })
    expect(lines(el)).toEqual(['.vaultwright/properties.json: não está mais lá'])
  })

  it('a lista das que ficam vem recolhida, com motivo, limite e "e mais N"', async () => {
    const keptNotes = Array.from({ length: MAX_LISTED + 5 }, (_, i) => ({ path: `Games/N${i}`, reason: i === 1 ? 'novo-motivo' : 'hidden' }))
    const el = await previewed({ ...PREVIEW, kept: keptNotes.length, keptNotes })
    expect(strip(el)?.textContent).not.toContain('Games/N0')
    await click(el, 'Ver quais')
    const listed = [...strip(el)!.querySelectorAll('.vault-prop-op-failures li')].map(li => li.textContent)
    expect(listed).toHaveLength(MAX_LISTED + 1)
    expect(listed.slice(0, 2)).toEqual(['Games/N0: o app não vê mais esta nota', 'Games/N1: fica como está'])
    expect(listed.at(-1)).toBe('e mais 5')
    expect(button(el, 'Ocultar a lista')?.getAttribute('aria-expanded')).toBe('true')
    await click(el, 'Ocultar a lista')
    expect(strip(el)?.textContent).not.toContain('Games/N0')
  })

  it('nomes são texto, e os longos saem cortados', async () => {
    const el = await previewed({
      ...PREVIEW, op: { kind: 'delete-option', key: '<b>x</b>', option: 'y'.repeat(10_000) }, username: '<i>a</i>',
      kept: 1, keptNotes: [{ path: 'P'.repeat(900), reason: '__proto__' }],
    })
    await click(el, 'Ver quais')
    expect(strip(el)?.querySelector('b, i')).toBeNull()
    expect(strip(el)?.textContent).toContain('<b>x</b>')
    expect(strip(el)!.textContent!.length).toBeLessThan(900)
  })

  it('cada tipo de operação tem a sua frase; um pedido ilegível, uma neutra', async () => {
    const cases: [unknown, string][] = [
      [{ kind: 'create', key: 'a', format: 'date' }, 'Desfazer: Adicionar "a" (Data)'],
      [{ kind: 'retype', key: 'a', format: 'text' }, 'Desfazer: Mudar "a" para Texto'],
      [{ kind: 'duplicate', key: 'a' }, 'Desfazer: Duplicar "a"'],
      [{ kind: 'delete', key: 'a' }, 'Desfazer: Excluir "a"'],
      [{ kind: 'rename-option', key: 'a', option: 'x', to: 'y' }, 'Desfazer: Renomear a opção "x" de "a" para "y"'],
      [{ kind: 'delete-option', key: 'a', option: 'x' }, 'Desfazer: Excluir a opção "x" de "a"'],
      [{ kind: 'novo', key: 'a' }, 'Desfazer: Mudar "a"'],
      [{}, 'Desfazer uma operação'], [null, 'Desfazer uma operação'],
    ]
    for (const [op, text] of cases) {
      const el = await requested({ ...PREVIEW, op })
      expect(strip(el)?.querySelector('.vault-prop-op-title')?.textContent).toBe(text)
      cleanup()
    }
  })

  it('Cancelar e Esc fecham, sem pedir nada, e o foco volta ao Desfazer', async () => {
    const el = await previewed()
    const before = calls.length
    await click(el, 'Cancelar')
    expect(document.activeElement).toBe(button(el, 'Desfazer'))
    reply(200, PREVIEW)
    await click(el, 'Desfazer')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await flush()
    expect(document.activeElement).toBe(button(el, 'Desfazer'))
    expect(strip(el)?.classList.contains('is-confirming')).toBe(false)
    expect(calls.length).toBe(before + 1)
  })

  it('a resposta que chega depois de fechar não reabre a prévia', async () => {
    const el = await finished()
    const resolve = defer()
    await click(el, 'Desfazer')
    expect(strip(el)?.textContent).toContain('Conferindo as notas…')
    await click(el, 'Cancelar')
    resolve({ status: 200, body: PREVIEW })
    await flush()
    expect(button(el, 'Desfazer a operação')).toBeUndefined()
    expect(button(el, 'Desfazer')).toBeTruthy()
  })

  it('outra operação que começa com a prévia aberta a fecha, com o foco na faixa', async () => {
    const { container, rerender } = render(view(edit()))
    reply(200, PREVIEW)
    act(() => { openUndoPreview('op-1') })
    await flush()
    rerender(view(edit({ ...RUNNING, id: 'op-9' })))
    await flush()
    expect(button(container, 'Desfazer a operação')).toBeUndefined()
    expect(document.activeElement).toBe(strip(container))
  })
})

describe('recusas e erros', () => {
  it('not-latest: diz qual vem antes e abre a prévia dela ali mesmo', async () => {
    const el = await previewed(NOT_LATEST)
    expect(alertText(el)).toBe('Há uma operação mais nova nesta base ou nas mesmas notas; desfaça-a antes')
    expect(strip(el)?.textContent).toContain('Desfaça antes: Adicionar "mood" (Texto)')
    expect(strip(el)?.textContent).toContain('Feita por leo em 21/12/2026')
    expect(button(el, 'Desfazer a operação')).toBeUndefined()
    expect(lines(el)).toEqual([])
    reply(200, { ...PREVIEW, ...BLOCK })
    await click(el, 'Ver essa operação')
    expect(calls.at(-1)?.url).toBe('/api/vault/my-vault/property-ops/undo?id=op-2')
    expect(strip(el)?.querySelector('.vault-prop-op-title')?.textContent).toBe('Desfazer: Adicionar "mood" (Texto)')
    expect(document.activeElement).toBe(button(el, 'Cancelar'))
    await click(el, 'Cancelar')
    expect(document.activeElement).toBe(button(el, 'Desfazer'))
  })

  it('not-latest com op null: texto neutro', async () => {
    const el = await previewed({ ...PREVIEW, refusal: { code: 'not-latest', blockedBy: { ...BLOCK, op: null } } })
    expect(strip(el)?.textContent).toContain('Desfaça antes: Uma operação que não dá para descrever')
    expect(button(el, 'Ver essa operação')).toBeTruthy()
  })

  it('a operação a desfazer antes, de outra base, aparece rodando na faixa', async () => {
    const el = await previewed(NOT_LATEST)
    reply(200, { ...PREVIEW, ...BLOCK })
    await click(el, 'Ver essa operação')
    reply(202, { ...UNDOING, undoOf: 'op-2', base: 'Other.base', op: BLOCK.op })
    await click(el, 'Desfazer a operação')
    expect(strip(el)?.querySelector('.vault-prop-op-what')?.textContent).toBe('Desfazer: Adicionar "mood" (Texto), na base Other.base')
  })

  for (const [code, text] of [
    ['not-undoable', 'Esta operação não pode ser desfeita'],
    ['running', 'Há uma operação em andamento neste vault'],
    ['pending', 'Há uma operação parada neste vault'],
    ['outra', 'A mudança foi recusada'],
  ]) {
    it(`prévia recusada (${code}): o motivo, sem contas nem Desfazer, e o estado é relido`, async () => {
      const el = await previewed({ ...PREVIEW, refusal: { code } })
      expect(alertText(el)).toBe(text)
      expect(lines(el)).toEqual([])
      expect(button(el, 'Desfazer a operação')).toBeUndefined()
      expect(statusCalls()).toBe(2)
    })
  }

  for (const [status, body, text] of [
    [404, { code: 'no-operation' }, 'Esta operação não está mais no histórico do vault'],
    [403, {}, 'Você não pode mudar as propriedades deste vault'],
    [403, { code: 'disabled' }, 'A gestão de propriedades está desligada neste vault'],
    [503, { code: 'unavailable' }, 'O histórico deste vault não está disponível agora'],
    [401, {}, 'Sua sessão expirou; entre de novo'],
  ] as const) {
    it(`prévia que falha (${status} ${JSON.stringify(body)}): o texto próprio, sem Desfazer`, async () => {
      const el = await finished()
      reply(status, body)
      if (status === 404) reply(200, IDLE)
      await click(el, 'Desfazer')
      expect(alertText(el)).toBe(text)
      expect(button(el, 'Desfazer a operação')).toBeUndefined()
      expect(document.activeElement).toBe(button(el, 'Cancelar'))
    })
  }

  it('o pedido recusado com not-latest vira a recusa, com a operação que vem antes', async () => {
    const el = await previewed()
    reply(409, { code: 'not-latest', blockedBy: BLOCK })
    reply(200, DONE)
    await click(el, 'Desfazer a operação')
    expect(button(el, 'Ver essa operação')).toBeTruthy()
    expect(button(el, 'Desfazer a operação')).toBeUndefined()
  })

  it('429 no pedido: avisa que aguarda e reenvia o mesmo', async () => {
    const el = await previewed()
    reply(429, { retryAfterMs: 500 })
    reply(202, UNDOING)
    await click(el, 'Desfazer a operação')
    expect(el.querySelector('.vault-prop-wait')).not.toBeNull()
    await act(async () => { await new Promise(r => setTimeout(r, 600)) })
    await flush()
    expect(calls.slice(-2).map(c => [c.method, c.body])).toEqual([['POST', { id: 'op-1' }], ['POST', { id: 'op-1' }]])
    expect(strip(el)?.textContent).toContain('Desfazendo: 0 de 3')
  })

  it('pedido sem resposta: relê o estado; o desfazer que começou aparece, e sem ele dá para pedir de novo', async () => {
    const el = await previewed()
    replies.push(new Error('rede'))
    reply(200, DONE)
    await click(el, 'Desfazer a operação')
    expect(alertText(el)).toBe('Não foi possível falar com o servidor')
    replies.push(new Error('rede'))
    reply(200, UNDOING)
    await click(el, 'Desfazer a operação')
    expect(strip(el)?.textContent).toContain('Desfazendo: 0 de 3')
  })
})

describe('ajustes feitos depois', () => {
  const DROPS = { ...PREVIEW, files: [{ file: 'config', result: 'back', dropsSettings: true }] }
  const WARNING = 'Saem também os ajustes feitos depois nesta propriedade: opções, cores, visibilidade, alvo e limite da relação'
  const CHANGED = 'Há ajustes feitos depois nesta propriedade que também sairiam; confira a prévia nova'

  it('com o aviso à mostra, o pedido leva a confirmação', async () => {
    const el = await previewed(DROPS)
    reply(202, UNDOING)
    await click(el, 'Desfazer a operação')
    expect(calls.at(-1)?.body).toEqual({ id: 'op-1', confirmedDrops: true })
  })

  it('409 settings-changed: mostra a prévia nova com o aviso, e confirmar de novo vale por ela', async () => {
    const el = await previewed()
    expect(lines(el)).not.toContain(WARNING)
    reply(409, { code: 'settings-changed', preview: DROPS })
    await click(el, 'Desfazer a operação')
    expect(calls.at(-1)?.body).toEqual({ id: 'op-1' })
    expect(alertText(el)).toBe(CHANGED)
    expect(lines(el)).toContain(WARNING)
    expect(document.activeElement).toBe(button(el, 'Cancelar'))
    reply(202, UNDOING)
    await click(el, 'Desfazer a operação')
    expect(calls.at(-1)?.body).toEqual({ id: 'op-1', confirmedDrops: true })
    expect(strip(el)?.textContent).toContain('Desfazendo')
  })

  // Trocar o tipo não mexe em opções, cores nem visibilidade: só o alvo e o limite da relação saem.
  it('ao desfazer uma troca de tipo, o aviso fala só do alvo e do limite: na prévia, no Continuar e no resultado', async () => {
    const only = 'Saem também o alvo e o limite da relação escolhidos depois nesta propriedade'
    const op = { kind: 'retype', key: 'rating', format: 'text' } as const
    const previewLines = lines(await previewed({ ...DROPS, op }))
    expect(previewLines).toContain(only)
    expect(previewLines).not.toContain(WARNING)
    cleanup()
    const left = { total: 3, changed: 2, lost: 0, failing: 0, kept: 0, left: 2, outside: 0, skipped: [], warnings: [], dropsSettings: true }
    const { container } = render(view(edit({ ...UNDOING, op, state: 'incomplete' })))
    reply(200, left)
    await click(container, 'Continuar')
    expect(lines(container)).toEqual(['2 notas voltam', only])
    cleanup()
    const el = await finished({ ...UNDONE, op, files: [{ file: 'config', result: 'fields', dropsSettings: true }] })
    expect(lines(el)).toContain('Saíram também o alvo e o limite da relação escolhidos depois nesta propriedade')
    expect(lines(el).join()).not.toContain('visibilidade')
  })

  it('Continuar: o mesmo, com a prévia do que falta', async () => {
    const left = { total: 3, changed: 2, lost: 0, failing: 0, kept: 0, left: 2, outside: 0, skipped: [], warnings: [] }
    const { container } = render(view(edit({ ...UNDOING, state: 'incomplete' })))
    reply(200, left)
    await click(container, 'Continuar')
    reply(409, { code: 'settings-changed', preview: { ...left, dropsSettings: true } })
    await click(container, 'Confirmar')
    expect(calls.at(-1)?.body).toEqual({ action: 'continue', confirmedLost: 0, id: 'undo-1' })
    expect(alertText(container)).toBe(CHANGED)
    expect(lines(container)).toEqual(['2 notas voltam', WARNING])
    reply(202, UNDOING)
    await click(container, 'Confirmar')
    expect(calls.at(-1)?.body).toEqual({ action: 'continue', confirmedLost: 0, id: 'undo-1', confirmedDrops: true })
  })
})

describe('a prévia quando a operação da faixa muda embaixo dela', () => {
  it('uma parada que aparece e some não remonta a prévia: o foco e o Esc seguem', async () => {
    const { container, rerender } = render(view(edit()))
    reply(200, { ...PREVIEW, kept: 1, keptNotes: [{ path: 'Games/N2', reason: 'hidden' }] })
    act(() => { openUndoPreview('op-1') })
    await flush()
    const list = button(container, 'Ver quais')!
    act(() => list.focus())
    rerender(view(edit({ ...RUNNING, id: 'op-9', state: 'incomplete' })))
    await flush()
    expect(strip(container)?.textContent).toContain('parou')
    expect(document.activeElement).toBe(list)
    rerender(view(edit()))
    await flush()
    expect(document.activeElement).toBe(list)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await flush()
    expect(strip(container)).toBeNull()
    expect(document.activeElement).toBe(title(container))
  })

  it('a operação que rodava termina com a prévia aberta: o mesmo botão, com o foco', async () => {
    vi.useFakeTimers()
    const { container } = render(view(edit(RUNNING)))
    replies.push({ status: 200, body: PREVIEW }, { status: 200, body: DONE })
    await act(async () => { openUndoPreview('op-1'); await vi.advanceTimersByTimeAsync(10) })
    const cancel = button(container, 'Cancelar')!
    expect(document.activeElement).toBe(cancel)
    await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
    expect(strip(container)?.textContent).not.toContain('Notas gravadas')
    expect(document.activeElement).toBe(cancel)
    expect(button(container, 'Cancelar')).toBe(cancel)
  })

  it('o botão com o foco some sem confirmação aberta: o foco vai para a faixa, e com ela, para o título', async () => {
    const { container, rerender } = render(view(edit({ ...UNDOING, state: 'incomplete' })))
    act(() => button(container, 'Continuar')!.focus())
    rerender(view(edit(UNDOING)))
    await flush()
    expect(document.activeElement).toBe(strip(container))
    cleanup()
    const other = render(view(edit({ ...UNDOING, state: 'incomplete' })))
    act(() => button(other.container, 'Continuar')!.focus())
    other.rerender(view(edit()))
    await flush()
    expect(strip(other.container)).toBeNull()
    expect(document.activeElement).toBe(title(other.container))
  })

  it('o foco que já tinha saído da faixa fica onde está', async () => {
    const { container, rerender } = render(view(edit({ ...UNDOING, state: 'incomplete' })))
    act(() => button(container, 'Continuar')!.focus())
    act(() => title(container)!.focus())
    rerender(view(edit(UNDOING)))
    await flush()
    expect(document.activeElement).toBe(title(container))
  })
})

describe('a prévia recusada porque outra operação roda', () => {
  const REFUSED = { ...PREVIEW, refusal: { code: 'running' } }

  it('é pedida de novo quando ela termina, uma vez', async () => {
    vi.useFakeTimers()
    const { container } = render(view(edit()))
    replies.push({ status: 200, body: REFUSED }, { status: 200, body: { ...RUNNING, id: 'op-9' } })
    await act(async () => { openUndoPreview('op-1'); await vi.advanceTimersByTimeAsync(10) })
    expect(alertText(container)).toBe('Há uma operação em andamento neste vault')
    replies.push({ status: 200, body: { ...DONE, id: 'op-9' } }, { status: 200, body: PREVIEW })
    await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
    expect(button(container, 'Desfazer a operação')).toBeTruthy()
    expect(calls.filter(c => c.url.includes('/undo?id=op-1'))).toHaveLength(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(calls).toHaveLength(4)
  })

  it('por uma parada: é pedida de novo quando outra aba a abandona', async () => {
    vi.useFakeTimers()
    const STOPPED = { ...RUNNING, id: 'op-9', state: 'incomplete' }
    const { container } = render(view(edit()))
    replies.push({ status: 200, body: { ...PREVIEW, refusal: { code: 'pending' } } }, { status: 200, body: STOPPED })
    await act(async () => { openUndoPreview('op-1'); await vi.advanceTimersByTimeAsync(10) })
    expect(alertText(container)).toBe('Há uma operação parada neste vault')
    // Ainda parada: segue conferindo o estado, sem pedir a prévia.
    replies.push({ status: 200, body: STOPPED })
    await act(async () => { await vi.advanceTimersByTimeAsync(5100) })
    expect(calls.filter(c => c.url.includes('/undo?id=op-1'))).toHaveLength(1)
    replies.push({ status: 200, body: { ...STOPPED, state: 'done' } }, { status: 200, body: PREVIEW })
    await act(async () => { await vi.advanceTimersByTimeAsync(5100) })
    expect(button(container, 'Desfazer a operação')).toBeTruthy()
    const n = calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    expect(calls).toHaveLength(n)
  })

  it('por uma parada que alguém continua: a recusa passa a ser a de agora, sem laço', async () => {
    vi.useFakeTimers()
    const STOPPED = { ...RUNNING, id: 'op-9', state: 'incomplete' }
    const { container } = render(view(edit()))
    replies.push({ status: 200, body: { ...PREVIEW, refusal: { code: 'pending' } } }, { status: 200, body: STOPPED })
    await act(async () => { openUndoPreview('op-1'); await vi.advanceTimersByTimeAsync(10) })
    const NOW = { status: 200, body: { ...RUNNING, id: 'op-9' } }
    replies.push(NOW, { status: 200, body: REFUSED }, NOW)
    await act(async () => { await vi.advanceTimersByTimeAsync(5010) })
    expect(alertText(container)).toBe('Há uma operação em andamento neste vault')
    expect(calls.filter(c => c.url.includes('/undo?id=op-1'))).toHaveLength(2)
  })

  it('sem laço quando a recusa muda com o estado ainda por reler', async () => {
    vi.useFakeTimers()
    const { container } = render(view(edit(RUNNING)))
    const resolve = defer()
    replies.unshift({ status: 200, body: { ...PREVIEW, refusal: { code: 'pending' } } })
    await act(async () => { openUndoPreview('op-1'); await vi.advanceTimersByTimeAsync(100) })
    expect(calls.filter(c => c.url.includes('/undo?id=op-1'))).toHaveLength(1)
    await act(async () => { resolve({ status: 200, body: { ...RUNNING, state: 'incomplete' } }); await vi.advanceTimersByTimeAsync(100) })
    expect(alertText(container)).toBe('Há uma operação parada neste vault')
    expect(calls.filter(c => c.url.includes('/undo?id=op-1'))).toHaveLength(1)
  })

  it('já terminada na releitura: pede de novo só uma vez, sem laço', async () => {
    const { container } = render(view(edit()))
    for (let i = 0; i < 6; i++) replies.push({ status: 200, body: REFUSED }, { status: 200, body: { ...DONE, id: 'op-9' } })
    act(() => { openUndoPreview('op-1') })
    await flush()
    await flush()
    expect(calls.filter(c => c.url.includes('/undo?id=op-1'))).toHaveLength(2)
    expect(alertText(container)).toBe('Há uma operação em andamento neste vault')
  })

  it('não tira o foco de quem está noutro lugar da página', async () => {
    vi.useFakeTimers()
    const { container } = render(view(edit()))
    replies.push({ status: 200, body: REFUSED }, { status: 200, body: { ...RUNNING, id: 'op-9' } })
    await act(async () => { openUndoPreview('op-1'); await vi.advanceTimersByTimeAsync(10) })
    act(() => title(container)!.focus())
    replies.push({ status: 200, body: { ...DONE, id: 'op-9' } }, { status: 200, body: PREVIEW })
    await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
    expect(button(container, 'Desfazer a operação')).toBeTruthy()
    expect(document.activeElement).toBe(title(container))
  })
})

describe('a faixa de qualquer operação', () => {
  it('a lista de falhas tem limite, e os caminhos longos saem cortados', async () => {
    const failures = Array.from({ length: MAX_LISTED + 3 }, (_, i) => ({ path: i === 0 ? 'P'.repeat(900) : `Games/N${i}`, reason: 'untreated' }))
    for (const s of [{ ...DONE, failures }, { ...UNDONE, abandoned: true as const, failures }]) {
      const el = await finished(s)
      const items = [...strip(el)!.querySelectorAll('.vault-prop-op-failures li')].map(li => li.textContent!)
      expect(items).toHaveLength(MAX_LISTED + 1)
      expect(items[0].length).toBeLessThan(200)
      expect(items.at(-1)).toBe('e mais 3')
      cleanup()
    }
  })

  for (const [status, text] of [
    [401, 'Sua sessão expirou; entre de novo'], [403, 'Você não pode mudar as propriedades deste vault'],
  ] as const) {
    it(`o acompanhamento que acaba com ${status}: a faixa diz que não sabe mais o andamento`, async () => {
      vi.useFakeTimers()
      const { container } = render(view(edit(RUNNING)))
      reply(status, {})
      await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
      expect(strip(container)?.querySelector('[role="status"]')?.textContent).toBe('O andamento da operação não chega mais a esta página')
      expect(alertText(container)).toBe(text)
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(calls).toHaveLength(1)
    })
  }
})

describe('rodando, terminado e parado', () => {
  it('dois cliques mandam um pedido só; roda com o texto do desfazer e o foco na faixa', async () => {
    const el = await previewed()
    const resolve = defer()
    const b = button(el, 'Desfazer a operação')!
    act(() => { b.click(); b.click() })
    await flush()
    expect(document.activeElement).toBe(button(el, 'Cancelar'))
    resolve({ status: 202, body: UNDOING })
    await flush()
    expect(calls.filter(c => c.method === 'POST')).toEqual([{ url: '/api/vault/my-vault/property-ops/undo', method: 'POST', body: { id: 'op-1' } }])
    expect(strip(el)?.textContent).toBe('Desfazer: Renomear "rating" para "score"Desfazendo: 0 de 3 notas conferidas')
    expect(document.activeElement).toBe(strip(el))
  })

  it('terminado: conta as que voltaram (back, não written), as que ficaram, as apagadas e os arquivos; sem Desfazer', async () => {
    const el = await finished({
      ...UNDONE, written: 1, back: 2, kept: 1, keptNotes: [{ path: 'Games/N2', reason: 'key-edited' }], deleted: 1,
      files: [{ file: 'base', result: 'back' }, { file: 'types', result: 'same' }, { file: 'config', result: 'kept', reason: 'edited', dropsSettings: true }],
    })
    expect(strip(el)?.querySelector('[role="status"]')?.textContent).toBe('Operação desfeita; no que ela mudou, 2 notas estão como antes')
    expect(lines(el)).toEqual([
      '1 nota não mudou Ver quais',
      '1 nota foi apagada depois da operação e não voltou',
      'Notes/My Base.base: voltou inteiro',
      '.vaultwright/properties.json: não mudou; foi editado depois',
      'Saíram também os ajustes feitos depois nesta propriedade: opções, cores, visibilidade, alvo e limite da relação',
    ])
    expect(button(el, 'Desfazer')).toBeUndefined()
    await click(el, 'Ver quais')
    expect(strip(el)?.textContent).toContain('Games/N2: a propriedade foi editada depois')
    fireEvent.click(button(el, 'Fechar')!)
    expect(strip(el)).toBeNull()
    expect(document.activeElement?.textContent).toBe('score')
  })

  it('plurais: nenhuma, uma e várias', async () => {
    for (const [back, text] of [
      [0, 'Desfazer terminado; nenhuma nota voltou'], [1, 'Operação desfeita; no que ela mudou, 1 nota está como antes'], [2, 'Operação desfeita; no que ela mudou, 2 notas estão como antes'],
    ] as const) {
      const el = await finished({ ...UNDONE, back })
      expect(strip(el)?.querySelector('[role="status"]')?.textContent).toBe(text)
      cleanup()
    }
  })

  const STOPPED: OpStatusReply = { ...UNDOING, state: 'incomplete', done: 1, back: 1 }

  it('parado: Continuar diz o que falta e manda o id do desfazer', async () => {
    const { container } = render(view(edit(STOPPED)))
    expect(strip(container)?.textContent).toBe(
      'Desfazer: Renomear "rating" para "score"O desfazer parou no meio; no que a operação mudou, 1 nota está como antesContinuarAbandonar')
    reply(200, { total: 3, changed: 2, lost: 0, failing: 0, kept: 1, left: 3, outside: 0, skipped: [], warnings: [] })
    await click(container, 'Continuar')
    expect(strip(container)?.textContent).toContain('Continuar o desfazer')
    expect(lines(container)).toEqual(['2 notas voltam', '1 nota não muda'])
    reply(202, UNDOING)
    await click(container, 'Confirmar')
    expect(calls.at(-1)?.body).toEqual({ action: 'continue', confirmedLost: 0, id: 'undo-1' })
    expect(strip(container)?.textContent).toContain('Desfazendo')
  })

  it('parado: Abandonar diz que a configuração não muda e que segue desfazível; depois, o que não voltou', async () => {
    const { container } = render(view(edit(STOPPED)))
    reply(200, { total: 2, changed: 2, lost: 0, failing: 0, kept: 0, left: 2, outside: 0, skipped: [], warnings: [] })
    await click(container, 'Abandonar')
    expect(strip(container)?.textContent).toContain('Abandonar o desfazer')
    expect(strip(container)?.textContent).toContain('2 notas ficam como estão agora. A configuração da base também, e a operação ainda pode ser desfeita.')
    reply(200, { ...STOPPED, state: 'done', abandoned: true, undoable: true, failures: [{ path: 'Games/N2', reason: 'untreated' }] })
    await click(container, 'Confirmar')
    expect(calls.at(-1)?.body).toEqual({ action: 'abandon', id: 'undo-1' })
    expect(strip(container)?.querySelector('[role="status"]')?.textContent).toBe('Desfazer abandonado; no que a operação mudou, 1 nota está como antes')
    expect(lines(container)).toEqual(['A operação ainda pode ser desfeita'])
    expect(strip(container)?.querySelector('[aria-label="Não voltaram"]')?.textContent).toBe('Games/N2: Não tratada')
    // O botão abre de novo a prévia da operação, e não a do desfazer abandonado.
    reply(200, PREVIEW)
    await click(container, 'Desfazer')
    expect(calls.at(-1)?.url).toBe('/api/vault/my-vault/property-ops/undo?id=op-1')
    expect(button(container, 'Desfazer a operação')).toBeTruthy()
  })

  it('abandonado sem se saber se dá para desfazer: só diz que ela continua no histórico, sem botão', async () => {
    const el = await finished({ ...UNDONE, abandoned: true, back: 1 })
    expect(lines(el)).toEqual(['.obsidian/types.json: voltou inteiro', 'A operação continua no histórico'])
    expect(button(el, 'Desfazer')).toBeUndefined()
  })

  it('abandonado ou desfeito é o servidor que diz, sem inferir das falhas nem dos arquivos', async () => {
    const text = (el: HTMLElement) => strip(el)?.querySelector('[role="status"]')?.textContent
    expect(text(await finished({ ...UNDONE, abandoned: true }))).toBe('Desfazer abandonado; no que a operação mudou, 3 notas estão como antes')
    cleanup()
    expect(text(await finished({ ...UNDONE, files: [] }))).toBe('Operação desfeita; no que ela mudou, 3 notas estão como antes')
  })

  it('parado antes de começar: diz isso, e oferece só o Abandonar, que funciona', async () => {
    const { container } = render(view(edit({ ...STOPPED, preparing: true, done: 0, total: 0, back: 0 })))
    expect(strip(container)?.querySelector('[role="status"]')?.textContent).toBe('O desfazer parou antes de começar; nenhuma nota voltou')
    expect(button(container, 'Continuar')).toBeUndefined()
    await click(container, 'Abandonar')
    expect(strip(container)?.textContent).toContain('Nada mudou ainda, e a operação ainda pode ser desfeita.')
    expect(calls).toEqual([])
    reply(200, { ...STOPPED, state: 'done', done: 0, total: 0, back: 0, abandoned: true, undoable: true })
    await click(container, 'Confirmar')
    expect(strip(container)?.querySelector('[role="status"]')?.textContent).toBe('Desfazer abandonado; nenhuma nota voltou')
    expect(button(container, 'Desfazer')).toBeTruthy()
  })

  it('de um servidor sem `preparing`: Continuar avisa que nada foi gravado, e o aviso fica', async () => {
    const { container } = render(view(edit({ ...STOPPED, done: 0, total: 0, back: 0 })))
    reply(200, { total: 0, changed: 0, lost: 0, failing: 0, left: 0, outside: 0, skipped: [], warnings: [] })
    await click(container, 'Continuar')
    expect(lines(container)).toEqual(['Não falta voltar nenhuma nota'])
    reply(409, { code: 'not-started', undoOf: 'op-1' })
    reply(200, IDLE)
    await click(container, 'Confirmar')
    expect(alertText(container)).toBe('O desfazer parou antes de começar e nada foi gravado; comece de novo')
    expect(button(container, 'Continuar')).toBeUndefined()
    expect(document.activeElement).toBe(strip(container))
  })

  it('o registro sumiu: Continuar explica que só resta abandonar, e Abandonar não promete desfazer', async () => {
    const { container } = render(view(edit(STOPPED)))
    reply(409, { code: 'not-undoable' })
    reply(200, STOPPED)
    await click(container, 'Continuar')
    expect(alertText(container)).toBe('O registro desta operação não serve mais para desfazê-la; só resta abandonar o desfazer')
    await click(container, 'Cancelar')
    expect(document.activeElement).toBe(button(container, 'Continuar'))
    reply(409, { code: 'not-undoable' })
    reply(200, STOPPED)
    await click(container, 'Abandonar')
    expect(strip(container)?.textContent).toContain('As notas que faltam ficam como estão agora, e a configuração da base também.')
    expect(button(container, 'Confirmar')).toBeTruthy()
  })

  it('estado inicial com op estragado: a faixa funciona, com o texto neutro', () => {
    const { container } = render(view(edit({ ...STOPPED, op: {} as never })))
    expect(strip(container)?.querySelector('.vault-prop-op-what')?.textContent).toBe('Desfazer uma operação')
  })
})

describe('a entrada da janela do histórico', () => {
  it('abre o bloco e a prévia, mesmo sem operação à mostra; Cancelar leva o foco ao título', async () => {
    const { container } = render(view(edit()))
    expect(canOpenUndo()).toBe(true)
    expect(container.querySelector('details')?.open).toBe(false)
    reply(200, PREVIEW)
    act(() => { expect(openUndoPreview('op-1')).toBe(true) })
    expect(container.querySelector('details')?.open).toBe(true)
    expect(document.activeElement).toBe(button(container, 'Cancelar'))
    await flush()
    expect(lines(container)).toEqual(['3 notas voltam a ser como antes da operação', '.obsidian/types.json: volta inteiro'])
    await click(container, 'Cancelar')
    expect(strip(container)).toBeNull()
    expect(document.activeElement).toBe(title(container))
  })

  it('fecha a confirmação de Continuar que estava aberta', async () => {
    const { container } = render(view(edit({ ...UNDOING, state: 'incomplete' })))
    reply(200, { total: 3, changed: 2, lost: 0, failing: 0, left: 2, outside: 0, skipped: [], warnings: [] })
    await click(container, 'Continuar')
    reply(200, { ...PREVIEW, refusal: { code: 'pending' } })
    reply(200, { ...UNDOING, state: 'incomplete' })
    act(() => { openUndoPreview('op-1') })
    await flush()
    expect(button(container, 'Confirmar')).toBeUndefined()
    expect(alertText(container)).toBe('Há uma operação parada neste vault')
  })

  it('em inglês', async () => {
    const el = await requested({ ...PREVIEW, whole: 1 }, undefined, 'en')
    expect(strip(el)?.textContent).toContain('Undo: Rename "rating" to "score"')
    expect(lines(el)).toEqual(['1 note goes back to how it was before the operation', '.obsidian/types.json: goes back whole'])
  })

  it('sai com o bloco', () => {
    const { unmount } = render(view(edit()))
    unmount()
    expect(canOpenUndo()).toBe(false)
  })
})
