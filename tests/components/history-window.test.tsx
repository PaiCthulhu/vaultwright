// @vitest-environment jsdom
// A janela do histórico: as duas metades, a lista, a restauração e as notas apagadas. As rotas são
// simuladas no `fetch`; o cliente de verdade as lê.
import React, { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'

vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  const dict = getDict('pt-BR')
  const t = (k: string, vars?: Record<string, string | number>) => translate(dict, k, vars)
  return { useI18n: () => ({ locale: 'pt-BR', t }) }
})

import { HistoryWindow } from '@/components/viewer/HistoryWindow'
import { isUserBusy } from '@/lib/page-watch'
import type { DeletedNote, HistoryList, VersionItem, VersionView } from '@/lib/history-api'

const NOTE = 'Notas/Minha Nota'
const DAY = 86_400_000
const NOW = new Date(2026, 11, 23, 12, 0).getTime()

const item = (id: number, over: Partial<VersionItem> = {}): VersionItem => ({
  id, at: NOW - (10 - id) * 60_000, source: 'app', username: 'ana', displayName: 'Ana Lima', operationId: null,
  changes: [{ kind: 'body' }], ...over,
})
type Row = VersionView['rendered']['properties'][number]
const row = (key: string, value: string, over: Partial<Row> = {}): Row => ({ key, type: 'text', value, html: value, ...over })
const view = (id: number | null, body: string, props: Row[] = [], over: Partial<VersionView> = {}): VersionView => ({
  version: id === null ? null : item(id),
  rendered: {
    title: 'Minha Nota', css: '', raw: null, properties: props,
    html: '<article class="vault-content"><h1 class="vault-page-title">Minha Nota</h1>' +
      `${props.length ? '<div class="vault-properties-slot"></div>' : ''}${body}</article>`,
  },
  marks: props.filter(p => !p.missing).map(p => [p.key, String(p.value)]), isCurrent: id === null, ...over,
})

interface Pending { url: URL; init: RequestInit; answer: (status: number, body: unknown) => Promise<void> }
let sent: Pending[]
let auto: (url: URL, init: RequestInit) => [number, unknown] | null

const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
const kind = (p: Pending) => p.url.pathname.split('/history')[1] + (p.url.searchParams.get('id') ? `:${p.url.searchParams.get('id')}` : '')
const waiting = (k: string) => sent.filter(p => kind(p) === k).at(-1)!

const LIST: HistoryList = { current: 'saved', versions: [item(3), item(2), item(1, { changes: [{ kind: 'created' }] })], next: null }
let list: HistoryList
let views: Record<string, [number, unknown]>
let deleted: DeletedNote[]
let restored: [number, unknown]

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  list = LIST
  views = {
    current: [200, view(null, '<p>hoje</p>', [row('Status', 'B'), row('Igual', 'x')])],
    3: [200, view(3, '<p>hoje</p>', [row('Status', 'B'), row('Igual', 'x')], { isCurrent: true })],
    2: [200, view(2, '<p>dois</p>', [row('Status', 'A'), row('Igual', 'x'), row('Velha', 'v')])],
    1: [200, view(1, '<p>um</p>', [])],
  }
  deleted = []
  restored = [200, { path: NOTE }]
  sent = []
  auto = url => {
    const id = url.searchParams.get('id')
    if (url.pathname.endsWith('/restore')) return restored
    if (url.pathname.endsWith('/deleted')) return [200, { notes: deleted }]
    return id ? (views[id] ?? [404, { code: 'version' }]) : [200, list]
  }
  vi.stubGlobal('fetch', vi.fn((u: string, init: RequestInit = {}) => new Promise((resolve, reject) => {
    const url = new URL(u, 'http://localhost')
    const reply = (status: number, body: unknown) => resolve({ status, type: 'basic', json: async () => body })
    init.signal?.addEventListener('abort', () => reject(new Error('abort')))
    const now = auto(url, init)
    sent.push({ url, init, answer: async (s, b) => { reply(s, b); await flush() } })
    if (now) reply(...now)
  })))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const onRestored = vi.fn()
const onClosed = vi.fn()
// Como o VaultViewer a usa: um botão abre, a janela fecha pelo estado dele.
function Host({ mode = 'note', onUndo }: { mode?: 'note' | 'deleted'; onUndo?: (id: string) => void }) {
  const [open, setOpen] = useState<HTMLElement | null>(null)
  return (
    <>
      <button onClick={e => setOpen(e.currentTarget)}>abrir</button>
      {open && (
        <HistoryWindow
          slug="v" opener={open} note={mode === 'note' ? { path: NOTE, title: 'Minha Nota' } : null}
          onClose={() => { onClosed(); setOpen(null) }} onRestored={onRestored} onUndoOperation={onUndo}
        />
      )}
    </>
  )
}
async function open(mode?: 'note' | 'deleted', onUndo?: (id: string) => void) {
  onRestored.mockReset()
  onClosed.mockReset()
  const r = render(<Host mode={mode} onUndo={onUndo} />)
  const opener = r.getByText('abrir') // sem focus(): no Safari o clique num botão não o põe
  fireEvent.click(opener)
  await flush()
  return { ...r, opener }
}
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)
const $$ = (sel: string) => Array.from(document.querySelectorAll<HTMLElement>(sel))
const half = (side: 'version' | 'current') => $(`.vault-history-half[data-side="${side}"]`)!
const frame = (side: 'version' | 'current') => half(side).querySelector('iframe')!
const inside = (side: 'version' | 'current') => frame(side).contentDocument!.body
/** O que se vê na metade: o que está na janela e, se o quadro aparece, o que está nele. */
const seen = (side: 'version' | 'current') => half(side).textContent + (frame(side).hidden ? '' : inside(side).textContent!)
const label = (side: 'version' | 'current') => half(side).querySelector('.vault-history-label')!.textContent
const button = (name: string) => $$('.vault-history button').find(b => b.textContent === name)!
const items = () => $$('.vault-history-item')
const differing = (side: 'version' | 'current') =>
  Array.from(inside(side).querySelectorAll('.vault-prop.is-different .vault-prop-keyname')).map(n => n.textContent)
const key = (k: string, init: object = {}) => act(async () => { fireEvent.keyDown(document.activeElement!, { key: k, ...init }) })
const click = async (el: HTMLElement) => { fireEvent.click(el); await flush() }

describe('abrir', () => {
  it('mostra a versão anterior à esquerda e a atual, do disco, à direita', async () => {
    await open()
    expect(seen('version')).toContain('dois')
    expect(label('version')).toBe('Hoje, 11:52 · Ana Lima')
    expect(seen('current')).toContain('hoje')
    expect(label('current')).toBe('Atual')
    expect(sent.map(kind).sort()).toEqual(['', '/version:2', '/version:current'])
    expect($('.vault-history h2')!.textContent).toBe('Minha Nota')
  })

  it('a lista vem por dia, com a origem e o resumo, e a escolhida marcada', async () => {
    list = { ...LIST, versions: [item(3), item(2, { at: NOW - DAY, source: 'external', username: null, displayName: null }), LIST.versions[2]] }
    list.versions[2] = item(1, { at: NOW - 11 * DAY, source: 'baseline', username: null, displayName: null, changes: [{ kind: 'created' }] })
    await open()
    expect($$('.vault-history-day').map(d => d.textContent)).toEqual(['Hoje', 'Ontem', '12 de dezembro'])
    expect(items().map(i => i.textContent)).toEqual([
      '11:53 · Ana LimaAtualtexto alterado', '12:00 · fora do apptexto alterado',
      '12:00 · início do históricoprimeira versão guardada',
    ])
    expect(items().map(i => i.getAttribute('aria-current'))).toEqual([null, 'true', null])
  })

  it('o que uma operação fez aparece inteiro, com o número de notas; uma mudança fica numa linha', async () => {
    const op = { id: 'x', op: { kind: 'rename', key: 'Status', to: 'Situação' }, notes: 312, undoable: false } as never
    list = { ...LIST, versions: [item(3, { source: 'operation', operation: op }), item(2)] }
    await open()
    const lines = $$('.vault-history-summary')
    expect(lines[0].textContent).toContain('em 312 notas')
    expect(lines.map(l => l.classList.contains('is-whole'))).toEqual([true, false])
  })

  it('estado ainda não guardado: a lista diz, e a anterior é a última versão', async () => {
    list = { ...LIST, current: 'unsaved' }
    await open()
    expect($('.vault-history-list')!.textContent).toContain('Estado atual, ainda não guardado como versão')
    expect(items()[0].getAttribute('aria-current')).toBe('true')
    expect(items()[0].textContent).not.toContain('Atual')
  })

  it('sem versão anterior: só a atual, com um texto curto e sem o seletor', async () => {
    list = { ...LIST, versions: [item(3)] }
    await open()
    expect(half('version')).toBeNull()
    expect(seen('current')).toContain('hoje')
    expect(label('current')).toBe('Atual · Ainda não há versão anterior para comparar.')
    expect(inside('current').className).toContain('is-single')
    expect($('.vault-history-switch')).toBeNull()
  })

  it('lista vazia: diz quando o histórico começa', async () => {
    list = { current: 'unsaved', versions: [], next: null }
    await open()
    expect($('.vault-history-list')!.textContent).toContain('começa na próxima gravação, ou quando o app reler o vault')
  })

  it('a lista falhou: o motivo e tentar de novo', async () => {
    const real = auto
    auto = (u, i) => (u.pathname.endsWith('/history') ? [503, { code: 'unavailable' }] : real(u, i))
    await open()
    expect($('.vault-history-list [role="alert"]')!.textContent).toContain('não está disponível agora')
    auto = real
    await click(button('Tentar de novo'))
    expect(items()).toHaveLength(3)
    expect(document.activeElement!.closest('.vault-history')).not.toBeNull()
  })

  it('com a janela aberta o vigia da página espera', async () => {
    await open()
    expect(isUserBusy(document, -Infinity, NOW)).toBe(true)
    await key('Escape')
    expect(isUserBusy(document, -Infinity, NOW)).toBe(false)
  })
})

describe('o quadro de cada metade', () => {
  it('tem o sandbox sem scripts e o nome da metade; rótulo e botões ficam fora', async () => {
    await open()
    for (const side of ['version', 'current'] as const) {
      expect(frame(side).getAttribute('sandbox')).toBe('allow-same-origin')
      expect(frame(side).title).toBe(half(side).getAttribute('aria-label'))
      expect(inside(side).querySelector('.vault-history-label, button')).toBeNull()
    }
    expect($('.vault-history .vault-history-note')).toBeNull()
  })

  it('o corpo leva o tema do Obsidian, que a página põe no `body`, e o segue', async () => {
    document.body.className = 'theme-dark outra'
    list = { ...LIST, versions: [item(3)] }
    await open()
    expect(inside('current').className).toBe('vault-history-frame is-single theme-dark')
    await act(async () => { document.body.className = 'theme-light'; await Promise.resolve() })
    expect(inside('current').className).toBe('vault-history-frame is-single theme-light')
    document.body.className = ''
  })

  it('trocar o número de metades não tira o tema', async () => {
    document.body.className = 'theme-dark'
    auto = url => (url.pathname.endsWith('/version') ? views[url.searchParams.get('id')!] as [number, unknown] : null)
    await open() // a lista ainda não chegou: a atual está sozinha
    expect(inside('current').className).toBe('vault-history-frame is-single theme-dark')
    await waiting('').answer(200, LIST)
    await flush()
    expect(inside('current').className).toBe('vault-history-frame theme-dark')
    expect(inside('version').className).toBe('vault-history-frame theme-dark')
    document.body.className = ''
  })

  it('segue o tema da página', async () => {
    document.documentElement.className = 'dark'
    await open()
    await act(async () => { document.documentElement.className = 'light'; await Promise.resolve() })
    expect(inside('version').ownerDocument.documentElement.className).toBe('light')
    document.documentElement.className = ''
  })

  it('trocar de versão guarda o quadro e volta ao começo dele', async () => {
    await open()
    const before = frame('version')
    // Como o Chrome: escondido, o quadro ignora a rolagem e, ao voltar, tem a de antes.
    let top = 300
    Object.defineProperty(inside('version'), 'scrollTop', { get: () => top, set: v => { if (!before.hidden) top = v } })
    await click(items()[2])
    expect(frame('version')).toBe(before)
    expect(inside('version').scrollTop).toBe(0)
    expect(seen('version')).toContain('um')
    expect(seen('version')).not.toContain('dois')
  })

  it('o CSS da versão entra no documento dela, e não na página', async () => {
    const v = view(2, '<style>button { display: none }</style>')
    views[2] = [200, { ...v, rendered: { ...v.rendered, css: '.x { color: red }' } }]
    await open()
    expect([...inside('version').querySelectorAll('style')].map(s => s.textContent)).toEqual(['.x { color: red }', 'button { display: none }'])
    expect($('.vault-history style')).toBeNull()
  })
})

describe('desfazer uma operação', () => {
  const operation = (undoable: boolean) => ({ id: 'op-1', op: { kind: 'rename', key: 'a', to: 'b' }, notes: 2, undoable }) as never
  const undo = () => $$('.vault-history-undo')

  it('só com quem a receba, e só na que pode ser desfeita', async () => {
    list = { ...LIST, versions: [item(3, { source: 'operation', operation: operation(true) }), item(2, { source: 'operation', operation: operation(false) }), item(1)] }
    await open()
    expect(undo()).toEqual([])
    cleanup()
    await open('note', vi.fn())
    expect(undo().map(b => b.textContent)).toEqual(['Desfazer a operação…'])
    expect(undo()[0].closest('li')).toBe(items()[0].closest('li'))
  })

  it('fecha a janela e chama, sem tomar o foco de quem recebeu', async () => {
    list = { ...LIST, versions: [item(3, { source: 'operation', operation: operation(true) }), item(2)] }
    const target = document.body.appendChild(document.createElement('button'))
    const onUndo = vi.fn(() => target.focus())
    await open('note', onUndo)
    await click(undo()[0])
    expect(onUndo).toHaveBeenCalledExactlyOnceWith('op-1')
    expect(onClosed).toHaveBeenCalledTimes(1)
    expect($('.vault-history')).toBeNull()
    expect(document.activeElement).toBe(target)
    target.remove()
  })

  it('não age enquanto uma restauração grava', async () => {
    list = { ...LIST, versions: [item(3, { source: 'operation', operation: operation(true) }), item(2)] }
    const onUndo = vi.fn()
    await open('note', onUndo)
    await click(button('Restaurar esta versão'))
    auto = () => null
    await click(button('Restaurar'))
    await click(undo()[0])
    expect(onUndo).not.toHaveBeenCalled()
    expect($('.vault-history')).not.toBeNull()
  })
})

describe('trocar de versão', () => {
  it('resposta fora de ordem não troca a mostrada, e a anterior é cancelada', async () => {
    await open()
    const real = auto
    auto = (u, i) => (u.pathname.endsWith('/version') ? null : real(u, i))
    fireEvent.click(items()[2])
    fireEvent.click(items()[0])
    await flush()
    expect(half('version').getAttribute('aria-busy')).toBe('true')
    expect(seen('version')).not.toContain('dois')
    expect(waiting('/version:1').init.signal!.aborted).toBe(true)
    await waiting('/version:3').answer(...views[3])
    await waiting('/version:1').answer(...views[1])
    expect(seen('version')).toContain('hoje')
    expect(label('version')).toContain('11:53')
  })

  it('fechar cancela o que está em voo', async () => {
    auto = () => null
    await open()
    await key('Escape')
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.every(p => p.init.signal!.aborted)).toBe(true)
  })

  it('a versão igual à atual não se restaura', async () => {
    await open()
    await click(items()[0])
    expect(seen('version')).toContain('Igual à nota atual')
    expect(button('Restaurar esta versão').getAttribute('aria-disabled')).toBe('true')
    await click(button('Restaurar esta versão'))
    expect($('.vault-history-confirm')).toBeNull()
  })

  it.each([
    ['no-content', 'esta versão não tem conteúdo'], ['damaged', 'está danificado'],
  ])('%s: dito na metade, sem restaurar', async (code, text) => {
    views[1] = [422, { code }]
    await open()
    await click(items()[2])
    expect(seen('version')).toContain(text)
    expect(button('Restaurar esta versão').getAttribute('aria-disabled')).toBe('true')
    expect(seen('current')).toContain('hoje')
  })

  it('carregar mais: junta a página seguinte e leva o foco à primeira nova', async () => {
    list = { current: 'saved', versions: [item(5), item(4), item(3)], next: 3 }
    views[4] = views[2]
    await open()
    expect(items()[2].textContent).not.toContain('primeira versão')
    list = { current: 'saved', versions: [item(3), item(2), LIST.versions[2]], next: null }
    await click(button('Carregar mais'))
    expect(sent.at(-1)!.url.searchParams.get('before')).toBe('3')
    expect(items()).toHaveLength(5)
    expect(document.activeElement).toBe(items()[3])
    expect(items()[4].textContent).toContain('primeira versão guardada')
    expect(button('Carregar mais')).toBeUndefined()
  })
})

describe('as metades', () => {
  it('realça nas duas o que difere, e o que só existe num lado', async () => {
    await open()
    expect(differing('version')).toEqual(['Status', 'Velha'])
    expect(differing('current')).toEqual(['Status'])
    expect(inside('version').querySelector('.is-different')!.textContent).toContain('diferente do outro lado')
  })

  it('a escondida pela base só aparece direto quando difere; as iguais ficam recolhidas', async () => {
    const hidden = (key: string, value: string) => row(key, value, { visibility: 'hide' })
    views.current = [200, view(null, '', [hidden('h1', 'x'), hidden('h2', 'x')])]
    views[2] = [200, view(2, '', [hidden('h1', 'y'), hidden('h2', 'x')])]
    await open()
    const more = inside('version').querySelector('details')!
    expect(more.querySelector('summary')!.textContent).toBe('Mais 1 propriedade')
    expect(more.textContent).toContain('h2')
    expect(differing('version')).toEqual(['h1'])
  })

  it('nada interativo', async () => {
    const body = '<h2 id="s">S</h2><p><a href="/vault/v/Outra">link</a></p><pre><code class="language-mermaid">graph</code></pre><img src="/vault-assets/v/a.png">'
    views.current = [200, view(null, body, [row('Link', 'x', { html: '<a href="https://x.test">x</a>' })])]
    views[2] = [200, view(2, body, [row('Link', 'x', { html: '<a href="https://x.test">x</a>' })])]
    await open()
    expect(inside('version').querySelectorAll('.vault-prop').length).toBe(1)
    for (const side of ['version', 'current'] as const) {
      expect(inside(side).querySelector('[href], .vault-prop-editable, .vault-comments, .mermaid-diagram')).toBeNull()
    }
    fireEvent.click(inside('version').querySelector('img')!)
    expect($('.vault-lightbox')).toBeNull()
  })

  it('valor é texto: marcação na lista sai como foi escrita', async () => {
    list = { ...LIST, versions: [item(3, { changes: [{ kind: 'property', key: '<b>k</b>', before: '', after: '<img src=x>' }] }), item(2)] }
    await open()
    expect(items()[0].querySelector('img, b')).toBeNull()
    expect(items()[0].textContent).toContain('<b>k</b>: Vazio → <img src=x>')
  })

  it('nota ilegível: o texto dela, cru, e nada realçado', async () => {
    const v = view(2, '')
    views[2] = [200, { ...v, marks: null, rendered: { ...v.rendered, html: '', raw: '---\n<b>x' } }]
    await open()
    expect(inside('version').querySelector('pre')!.textContent).toBe('---\n<b>x')
    expect(differing('current')).toEqual([])
  })

  it('versão grande demais para o render: o texto dela, com o motivo próprio', async () => {
    const heavy = view(2, '')
    heavy.rendered = { ...heavy.rendered, html: '', raw: '| a |\n| <b> |\n', tooBig: true }
    views[2] = [200, heavy]
    await open()
    expect(seen('version')).toContain('Esta versão é grande demais para aparecer formatada. Este é o texto dela.')
    expect(seen('version')).not.toContain('Não dá para mostrar')
    expect(inside('version').querySelector('pre')!.textContent).toBe('| a |\n| <b> |\n')
    expect(button('Restaurar esta versão').getAttribute('aria-disabled')).toBeNull()
  })

  it.each([['version', '2'], ['current', 'current']] as const)(
    'a metade %s falhou: o motivo e tentar de novo, sem mexer na outra', async (side, id) => {
      const good = views[id]
      views[id] = [503, { code: 'unavailable' }]
      await open()
      const other = side === 'version' ? 'current' : 'version'
      expect(half(side).querySelector('[role="alert"]')!.textContent).toContain('não está disponível agora')
      expect(half(other).querySelector('[role="alert"]')).toBeNull()
      views[id] = good
      sent = []
      const retry = Array.from(half(side).querySelectorAll('button')).find(b => b.textContent === 'Tentar de novo')!
      retry.focus()
      await click(retry)
      expect(sent.map(kind)).toEqual([`/version:${id}`])
      expect(half(side).querySelector('[role="alert"]')).toBeNull()
      expect(seen(side)).toContain(side === 'version' ? 'dois' : 'hoje')
      expect($('.vault-history-window')!.contains(document.activeElement)).toBe(true)
    })

  it.each(['no-content', 'damaged'])('uma versão que não tem o que mostrar (%s) não se tenta de novo', async code => {
    views[2] = [422, { code }]
    await open()
    expect(half('version').querySelector('[role="alert"]')).not.toBeNull()
    expect(half('version').querySelector('button')).toBeNull()
  })

  it('a nota não está mais no disco: a metade atual diz', async () => {
    list = { ...LIST, current: 'deleted' }
    views[3] = [200, view(3, '<p>três</p>')]
    views.current = [404, { code: 'note' }]
    await open()
    expect(seen('current')).toContain('Esta nota não está mais no vault.')
    await click(button('Restaurar esta versão'))
    expect($('.vault-history-confirm')!.textContent).toContain('volta ao vault')
  })

  it('o seletor das telas estreitas troca o lado mostrado', async () => {
    await open()
    const body = $('.vault-history-body')!
    expect(body.dataset.side).toBe('version')
    await click(button('Atual'))
    expect(body.dataset.side).toBe('current')
    expect(button('Atual').getAttribute('aria-pressed')).toBe('true')
    await click(items()[2])
    expect(body.dataset.side).toBe('version')
  })

  it('no celular: a lista primeiro, a versão por cima, e a volta', async () => {
    await open()
    const body = $('.vault-history-body')!
    expect(body.dataset.view).toBe('list')
    await click(items()[2])
    expect(body.dataset.view).toBe('note')
    await click(button('Voltar às versões'))
    expect(body.dataset.view).toBe('list')
  })
})

describe('no celular', () => {
  // O jsdom não tem CSS: a lista e a versão aparecem uma por vez.
  beforeEach(() => {
    Element.prototype.checkVisibility = function () {
      const hidden = $('.vault-history-body')?.dataset.view === 'note' ? '.vault-history-list' : '.vault-history-main, .vault-history-restore'
      return !this.closest(hidden)
    }
  })
  afterEach(() => { delete (Element.prototype as Partial<Element>).checkVisibility })

  it('abrir uma versão leva o foco à volta, e não ao Restaurar; a volta, ao item', async () => {
    await open()
    await click(items()[2])
    expect(document.activeElement).toBe(button('Voltar às versões'))
    await click(button('Voltar às versões'))
    expect(document.activeElement).toBe(items()[2])
  })
})

describe('restaurar', () => {
  const posts = () => sent.filter(p => p.init.method === 'POST')
  const ask = async () => { await click(button('Restaurar esta versão')) }

  it('confirma dentro da janela, grava e devolve o caminho do disco', async () => {
    restored = [200, { path: 'Notas/minha nota' }]
    await open()
    await ask()
    expect(posts()).toHaveLength(0)
    expect($('.vault-history-confirm')!.textContent).toContain('O estado atual fica guardado')
    expect(document.activeElement).toBe(button('Cancelar'))
    expect($$('.vault-history .is-primary')).toEqual([button('Restaurar')]) // um botão dourado só
    await click(button('Restaurar'))
    expect(JSON.parse(posts()[0].init.body as string)).toEqual({ path: NOTE, version: 2 })
    expect(onRestored).toHaveBeenCalledExactlyOnceWith('Notas/minha nota')
  })

  it('um segundo clique enquanto grava não manda outra', async () => {
    await open()
    await ask()
    auto = () => null
    await click(button('Restaurar'))
    await click(button('Restaurando…'))
    await click(items()[2])
    expect(posts()).toHaveLength(1)
    expect(items()[1].getAttribute('aria-current')).toBe('true')
    expect(document.activeElement!.closest('.vault-history')).not.toBeNull()
  })

  it.each([
    [409, { code: 'changed' }, 'não parou de mudar'], [409, { code: 'pending' }, 'operação em massa parada'],
    [422, { code: 'damaged' }, 'está danificado'], [503, { code: 'unavailable' }, 'não está disponível agora'],
    [403, {}, 'não tem permissão'], [500, {}, 'Não deu certo'],
  ])('erro %i %o: dito na janela, que continua aberta', async (status, body, text) => {
    restored = [status, body]
    await open()
    await ask()
    await click(button('Restaurar'))
    expect($('.vault-history-strip[role="alert"]')!.textContent).toContain(text)
    expect(onRestored).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(button('Restaurar esta versão'))
    await click(items()[2])
    expect($('.vault-history-strip[role="alert"]')).toBeNull()
  })

  it('sessão vencida (o redirecionamento para o login)', async () => {
    await open()
    await ask()
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 0, type: 'opaqueredirect', json: async () => null })))
    await click(button('Restaurar'))
    expect($('.vault-history-strip[role="alert"]')!.textContent).toContain('Sua sessão expirou')
  })

  it('429: avisa que espera, reenvia e conclui', async () => {
    vi.useFakeTimers({ now: NOW })
    await open()
    await ask()
    restored = [429, { retryAfterMs: 1000 }]
    await click(button('Restaurar'))
    expect($('.vault-history-confirm')!.textContent).toContain('Tentando de novo')
    restored = [200, { path: NOTE }]
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(posts()).toHaveLength(2)
    expect(onRestored).toHaveBeenCalledTimes(1)
  })

  it('fechada durante o 429, não reenvia', async () => {
    vi.useFakeTimers({ now: NOW })
    await open()
    await ask()
    restored = [429, { retryAfterMs: 1000 }]
    await click(button('Restaurar'))
    await key('Escape')
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(posts()).toHaveLength(1)
    expect(onRestored).not.toHaveBeenCalled()
  })
})

describe('foco e teclado', () => {
  it('entra na janela, na versão escolhida, e volta ao botão que abriu', async () => {
    const { opener } = await open()
    expect($('[role="dialog"]')!.getAttribute('aria-modal')).toBe('true')
    expect(document.activeElement).toBe(items()[1])
    await key('Escape')
    expect($('.vault-history')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('enquanto carrega, o foco já está na janela', async () => {
    auto = () => null
    await open()
    expect(document.activeElement).toBe($('[role="dialog"]'))
  })

  it('Esc na confirmação só fecha a confirmação', async () => {
    await open()
    await click(button('Restaurar esta versão'))
    await key('Escape')
    expect($('.vault-history-confirm')).toBeNull()
    expect($('.vault-history')).not.toBeNull()
    expect(document.activeElement).toBe(button('Restaurar esta versão'))
  })

  it('o Esc não chega aos outros ouvintes da página', async () => {
    const outside = vi.fn()
    window.addEventListener('keydown', outside)
    await open()
    await key('Escape')
    window.removeEventListener('keydown', outside)
    expect(outside).not.toHaveBeenCalled()
  })

  // O Tab anda sozinho, também para dentro e para fora dos quadros; nas pontas há um guarda que passa
  // o foco adiante. O jsdom não anda com o Tab: o teste põe o foco no guarda, como o navegador poria.
  it('Tab dá a volta nas duas pontas', async () => {
    await open()
    const [start, end] = $$('.vault-history-guard')
    const dialog = $('[role="dialog"]')!
    expect([dialog.firstElementChild, dialog.lastElementChild]).toEqual([start, end])
    act(() => end.focus())
    expect(document.activeElement).toBe(button('Restaurar esta versão'))
    act(() => start.focus())
    expect(document.activeElement).toBe(items()[1])
    act(() => { items()[1].blur(); start.focus() }) // de fora da janela: entra pelo começo
    expect(document.activeElement).toBe(button('Restaurar esta versão'))
  })

  it('a última parada pode ser um quadro: o foco entra no documento dele', async () => {
    auto = url => (url.pathname.endsWith('/version') ? views[url.searchParams.get('id')!] as [number, unknown] : [200, { current: 'unsaved', versions: [], next: null }])
    await open()
    button('Fechar').focus()
    act(() => $$('.vault-history-guard')[0].focus())
    expect(document.activeElement).toBe(frame('current'))
    expect(frame('current').contentDocument!.activeElement).toBe(inside('current'))
  })

  it('Esc dentro de um quadro vale como na janela', async () => {
    const { opener } = await open()
    await click(button('Restaurar esta versão'))
    const esc = () => act(async () => { fireEvent.keyDown(inside('version'), { key: 'Escape' }) })
    await esc()
    expect($('.vault-history-confirm')).toBeNull()
    expect($('.vault-history')).not.toBeNull()
    await esc()
    expect($('.vault-history')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('a janela muda de tamanho e esconde o que tinha o foco: ele fica na janela', async () => {
    let resized = () => {}
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { resized = cb } observe() {} disconnect() {} })
    await open()
    button('Carregar mais')?.remove()
    ;(document.activeElement as HTMLElement).blur()
    expect(document.activeElement).toBe(document.body)
    act(() => resized())
    expect(document.activeElement!.closest('.vault-history')).not.toBeNull()
  })

  it('setas, Home e End andam na lista, que é uma parada só do Tab', async () => {
    await open()
    expect(items().map(i => i.tabIndex)).toEqual([-1, 0, -1])
    await key('ArrowDown')
    expect(document.activeElement).toBe(items()[2])
    await key('ArrowDown')
    expect(document.activeElement).toBe(items()[2])
    await key('Home')
    expect(document.activeElement).toBe(items()[0])
    await key('End')
    expect(document.activeElement).toBe(items()[2])
    await key('ArrowUp')
    expect(document.activeElement).toBe(items()[1])
  })

  it('o que tinha o foco some com a troca de versão: ele fica na janela', async () => {
    views[2] = [200, view(2, '<details><summary>s</summary></details>')]
    await open()
    inside('version').querySelector('summary')!.focus()
    await click(items()[2])
    expect(document.activeElement!.closest('.vault-history')).not.toBeNull()
  })
})

describe('notas apagadas', () => {
  const NOTES: DeletedNote[] = [
    { path: 'Gente/Tomas', title: 'Tomas, o Velho', at: NOW, versionId: 9 },
    { path: 'Solta', title: 'Solta', at: NOW - 8 * DAY, versionId: 4 },
  ]

  it('uma metade só, a primeira aberta, por dia em que sumiram', async () => {
    deleted = NOTES
    views[9] = [200, view(9, '<p>nove</p>')]
    await open('deleted')
    expect($('.vault-history h2')!.textContent).toBe('Notas apagadas')
    expect($$('.vault-history-day').map(d => d.textContent)).toEqual(['Hoje', '15 de dezembro'])
    expect(items().map(i => i.textContent)).toEqual(['Tomas, o VelhoGente', 'Solta'])
    expect($$('.vault-history-half')).toHaveLength(1)
    expect(seen('version')).toContain('nove')
    expect(waiting('/version:9').url.searchParams.get('path')).toBe('Gente/Tomas')
    expect(sent.map(kind)).not.toContain('/version:current')
    expect($('.vault-history-switch')).toBeNull()
  })

  it('recuperar grava o caminho e a versão da nota', async () => {
    deleted = NOTES
    views[4] = [200, view(4, '')]
    restored = [200, { path: 'Solta' }]
    await open('deleted')
    await click(items()[1])
    await click(button('Recuperar a nota'))
    expect(JSON.parse(sent.at(-1)!.init.body as string)).toEqual({ path: 'Solta', version: 4 })
    expect(onRestored).toHaveBeenCalledExactlyOnceWith('Solta')
  })

  it('destino ocupado: dito na janela', async () => {
    deleted = NOTES
    views[9] = [200, view(9, '')]
    restored = [409, { code: 'exists' }]
    await open('deleted')
    await click(button('Recuperar a nota'))
    expect($('.vault-history-strip[role="alert"]')!.textContent).toContain('Já há um arquivo')
  })

  it('a versão falhou: tentar de novo a traz', async () => {
    deleted = [{ path: 'A/B', title: 'B', at: NOW, versionId: 2 }]
    const good = views[2]
    views[2] = [503, { code: 'unavailable' }]
    await open('deleted')
    views[2] = good
    await click(button('Tentar de novo'))
    expect(seen('version')).toContain('dois')
  })

  it('danificada: dito na metade, sem recuperar', async () => {
    deleted = NOTES
    views[9] = [422, { code: 'damaged' }]
    await open('deleted')
    expect(seen('version')).toContain('está danificado')
    expect(button('Recuperar a nota').getAttribute('aria-disabled')).toBe('true')
  })

  it('nenhuma', async () => {
    await open('deleted')
    expect($('.vault-history')!.textContent).toContain('Nenhuma nota apagada.')
    expect(button('Recuperar a nota').getAttribute('aria-disabled')).toBe('true')
  })
})
