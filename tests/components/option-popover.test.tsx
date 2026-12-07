// @vitest-environment jsdom
import React from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, fireEvent } from '@testing-library/react'

import { OptionPopover } from '@/components/viewer/OptionPopover'

// Onde a camada da edição de uma opção fica: dentro da parte visível do painel que rola, com a
// altura limitada quando não cabe inteira, e com a largura dela mesmo num contêiner estreito (o
// seletor de valor). O jsdom não mede: os retângulos vêm daqui.

type Box = { top: number; height: number; left: number; width: number }
const rect = ({ top, height, left, width }: Box) =>
  ({ top, bottom: top + height, left, right: left + width, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect

const sizes = { innerWidth: window.innerWidth, innerHeight: window.innerHeight }
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
  Object.defineProperty(window, 'innerWidth', { value: sizes.innerWidth, configurable: true })
  Object.defineProperty(window, 'innerHeight', { value: sizes.innerHeight, configurable: true })
})

// A janela `vw` x `vh`; o painel que rola (`scroller`, a área de conteúdo dele); o contêiner
// posicionado da camada; a linha da opção (`anchor`); a camada com o tamanho que o CSS daria, inteira.
function setup(opts: {
  side: 'below' | 'right'; vw: number; vh: number
  scroller: Box; container: Box; anchor: Box; layer: { width: number; height: number }
  /** A altura do conteúdo da camada, quando o retângulo dela vem cortado por um limite anterior. */
  scrollHeight?: number
}) {
  Object.defineProperty(window, 'innerWidth', { value: opts.vw, configurable: true })
  Object.defineProperty(window, 'innerHeight', { value: opts.vh, configurable: true })
  const scroller = document.createElement('div')
  // O jsdom não desdobra o atalho `overflow` nos dois eixos, como o navegador faz.
  scroller.style.overflowX = 'auto'
  scroller.style.overflowY = 'auto'
  const box = document.createElement('div')
  box.style.position = 'relative'
  const anchor = document.createElement('button')
  anchor.setAttribute('data-option-anchor', '')
  const host = document.createElement('div')
  box.append(anchor, host)
  scroller.append(box)
  document.body.append(scroller)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this === scroller ? opts.scroller.width : 0
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this === scroller ? opts.scroller.height : 0
  })
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('vault-prop-optedit') ? opts.scrollHeight ?? 0 : 0
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === scroller) return rect(opts.scroller)
    if (this === box) return rect(opts.container)
    if (this === anchor) return rect(opts.anchor)
    if (this.classList.contains('vault-prop-optedit')) return rect({ top: 0, left: 0, ...opts.layer })
    return rect({ top: 0, height: 0, left: 0, width: 0 })
  })
  render(
    <OptionPopover anchor={anchor} container={box} side={opts.side} label="Opção" onClose={() => {}}>
      <input aria-label="Nome" />
    </OptionPopover>,
    { container: host },
  )
  return box.querySelector<HTMLElement>('.vault-prop-optedit')!
}

// Um celular de 360 x 640: o painel que rola começa em 90 (embaixo da barra do app) e tem 345 de
// largura de conteúdo.
const PHONE = { vw: 360, vh: 640, scroller: { top: 90, height: 550, left: 0, width: 345 } }
const ROW = { top: 300, height: 30, left: 10, width: 320 }

describe('a camada embaixo da linha (o menu da propriedade)', () => {
  it('espaço bastante embaixo: abre embaixo, inteira, como antes', () => {
    const layer = setup({ ...PHONE, side: 'below', container: ROW, anchor: { top: 350, height: 28, left: 40, width: 280 }, layer: { width: 230, height: 200 } })
    // 2 px abaixo da linha (378 + 2 - 300) e na borda esquerda dela (40 - 10).
    expect(layer.style.top).toBe('80px')
    expect(layer.style.left).toBe('30px')
    expect(layer.style.maxHeight).toBe('')
    expect(layer.classList.contains('is-up')).toBe(false)
    expect(layer.classList.contains('is-scroll')).toBe(false)
    // A largura nunca passa da largura visível do painel.
    expect(layer.style.maxWidth).toBe('345px')
  })

  it('sem espaço embaixo e sem bastante em cima: começa no topo visível do painel, com a altura limitada', () => {
    const layer = setup({ ...PHONE, side: 'below', container: ROW, anchor: { top: 400, height: 28, left: 40, width: 280 }, layer: { width: 230, height: 460 } })
    // Embaixo cabem 640 - 428 - 2 - 8 = 202; em cima, 400 - 90 - 2 - 8 = 300. Sobe, começando 8 px
    // abaixo do topo do painel (98, ou -202 na linha), com 300 de altura e o resto rolando por dentro.
    expect(layer.classList.contains('is-up')).toBe(true)
    expect(layer.style.top).toBe('-202px')
    expect(layer.style.maxHeight).toBe('300px')
    expect(layer.classList.contains('is-scroll')).toBe(true)
  })

  it('cabe inteira em cima: sobe sem limite', () => {
    const layer = setup({ ...PHONE, side: 'below', container: ROW, anchor: { top: 400, height: 28, left: 40, width: 280 }, layer: { width: 230, height: 250 } })
    expect(layer.classList.contains('is-up')).toBe(true)
    // 2 px acima da linha: 400 - 2 - 250 = 148, ou -152 na linha.
    expect(layer.style.top).toBe('-152px')
    expect(layer.style.maxHeight).toBe('')
    expect(layer.classList.contains('is-scroll')).toBe(false)
  })

  it('mais espaço embaixo, mas não o bastante: fica embaixo, com a altura limitada', () => {
    const layer = setup({ ...PHONE, side: 'below', container: ROW, anchor: { top: 200, height: 28, left: 40, width: 280 }, layer: { width: 230, height: 460 } })
    // Embaixo, 640 - 228 - 2 - 8 = 402; em cima, 200 - 90 - 2 - 8 = 100.
    expect(layer.classList.contains('is-up')).toBe(false)
    expect(layer.style.top).toBe('-70px')
    expect(layer.style.maxHeight).toBe('402px')
    expect(layer.classList.contains('is-scroll')).toBe(true)
  })

  it('a altura já limitada por uma posição anterior não passa por altura inteira', () => {
    // O retângulo mede 300 (o limite de antes), mas o conteúdo tem 460: sem contar o conteúdo, ela
    // "caberia" em cima (300) e perderia o limite, crescendo de novo para além do topo.
    const layer = setup({
      ...PHONE, side: 'below', container: ROW, anchor: { top: 400, height: 28, left: 40, width: 280 },
      layer: { width: 230, height: 300 }, scrollHeight: 460,
    })
    expect(layer.classList.contains('is-up')).toBe(true)
    expect(layer.style.top).toBe('-202px')
    expect(layer.style.maxHeight).toBe('300px')
    expect(layer.classList.contains('is-scroll')).toBe(true)
    // Rolar a página refaz a posição: o mesmo lugar e o mesmo limite.
    fireEvent.scroll(document)
    expect(layer.style.top).toBe('-202px')
    expect(layer.style.maxHeight).toBe('300px')
  })

  it('pouco espaço dos dois lados: abre embaixo, inteira (o painel rola até ela)', () => {
    const layer = setup({
      vw: 360, vh: 400, scroller: { top: 90, height: 310, left: 0, width: 345 }, side: 'below',
      container: { top: 200, height: 30, left: 10, width: 320 }, anchor: { top: 220, height: 28, left: 40, width: 280 },
      layer: { width: 230, height: 460 },
    })
    // Embaixo, 400 - 248 - 10 = 142; em cima, 220 - 90 - 10 = 120: os dois abaixo de 12rem (192).
    expect(layer.classList.contains('is-up')).toBe(false)
    expect(layer.style.top).toBe('50px')
    expect(layer.style.maxHeight).toBe('')
    expect(layer.classList.contains('is-scroll')).toBe(false)
  })
})

describe('a camada ao lado da linha (o seletor de valor)', () => {
  const WIDE = { vw: 1024, vh: 640, scroller: { top: 90, height: 550, left: 0, width: 1000 } }
  const PICKER = { top: 280, height: 30, left: 100, width: 146 }

  it('cabe: à direita da linha, na altura dela, subindo o que passaria do pé', () => {
    const layer = setup({ ...WIDE, side: 'right', container: PICKER, anchor: { top: 500, height: 28, left: 100, width: 146 }, layer: { width: 230, height: 200 } })
    // 2 px à direita da linha (246 + 2 - 100); o pé em 640 - 8: o topo sobe para 432 (152 no contêiner).
    expect(layer.style.left).toBe('148px')
    expect(layer.style.top).toBe('152px')
    expect(layer.style.maxHeight).toBe('')
  })

  it('nunca começa acima do topo visível do painel', () => {
    const layer = setup({ ...WIDE, side: 'right', container: PICKER, anchor: { top: 95, height: 28, left: 100, width: 146 }, layer: { width: 230, height: 200 } })
    // A linha começa em 95, perto do topo do painel (90): a camada, em 98.
    expect(layer.style.top).toBe('-182px')
  })

  it('mais alta que a parte visível: começa no topo dela, com a altura limitada', () => {
    const layer = setup({ ...WIDE, side: 'right', container: PICKER, anchor: { top: 300, height: 28, left: 100, width: 146 }, layer: { width: 230, height: 600 } })
    // A parte visível vai de 90 a 640: 550 - 16 = 534 de altura, a partir de 98.
    expect(layer.style.left).toBe('148px')
    expect(layer.style.top).toBe('-182px')
    expect(layer.style.maxHeight).toBe('534px')
    expect(layer.classList.contains('is-scroll')).toBe(true)
  })

  it('parte visível menor que o mínimo: na altura da linha, inteira, sem começar acima do topo', () => {
    const layer = setup({
      vw: 1024, vh: 250, scroller: { top: 90, height: 160, left: 0, width: 1000 }, side: 'right',
      container: { top: 100, height: 30, left: 100, width: 146 }, anchor: { top: 120, height: 28, left: 100, width: 146 },
      layer: { width: 230, height: 460 },
    })
    // A parte visível tem 160 - 16 = 144, abaixo de 12rem (192): sem limite, a partir da linha (120).
    expect(layer.style.left).toBe('148px')
    expect(layer.style.top).toBe('20px')
    expect(layer.style.maxHeight).toBe('')
    expect(layer.classList.contains('is-scroll')).toBe(false)
  })

  it('no seletor estreito do celular: cai para embaixo com a largura da edição, puxada para a esquerda perto da borda direita', () => {
    const layer = setup({
      ...PHONE, side: 'right', container: { top: 300, height: 30, left: 150, width: 146 },
      anchor: { top: 340, height: 28, left: 150, width: 146 }, layer: { width: 230, height: 200 },
    })
    // À direita não cabe (296 + 2 + 230 passa de 345): embaixo da linha, e a borda direita (345)
    // puxa a camada para 345 - 230 = 115, à esquerda do contêiner (115 - 150).
    expect(layer.style.top).toBe('70px')
    expect(layer.style.left).toBe('-35px')
    expect(layer.style.maxWidth).toBe('345px')
  })

  it('nem puxada para a esquerda passa da borda esquerda visível', () => {
    const layer = setup({
      vw: 360, vh: 640, scroller: { top: 90, height: 550, left: 20, width: 200 }, side: 'right',
      container: { top: 300, height: 30, left: 150, width: 60 }, anchor: { top: 340, height: 28, left: 150, width: 60 },
      layer: { width: 230, height: 200 },
    })
    // A largura fica limitada a 200; a borda esquerda visível, 20, segura a camada (20 - 150).
    expect(layer.style.maxWidth).toBe('200px')
    expect(layer.style.left).toBe('-130px')
  })
})

describe('o CSS da camada', () => {
  const css = readFileSync(join(process.cwd(), 'app/vault-content.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const ruleOf = (selector: string) => {
    const at = css.indexOf(selector + ' {')
    expect(at).toBeGreaterThan(-1)
    return css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at))
  }

  it('a mesma largura no menu e no seletor, sem herdar a da lista', () => {
    const rule = ruleOf('.vault-properties .vault-prop-optedit')
    expect(rule).toMatch(/width: 230px;/)
    expect(rule).not.toMatch(/100%/)
  })

  it('a altura limitada rola por dentro', () => {
    expect(ruleOf('.vault-properties .vault-prop-optedit.is-scroll')).toMatch(/overflow-y: auto/)
  })

  it('cada linha da edição numa linha só', () => {
    const at = css.indexOf('.vault-properties .vault-prop-optedit .vault-prop-keymenu-label,')
    expect(at).toBeGreaterThan(-1)
    const block = css.slice(at, css.indexOf('}', at))
    expect(block).toMatch(/\.vault-prop-optedit \.vault-prop-optcolor-name/)
    expect(block).toMatch(/white-space: nowrap/)
    expect(block).toMatch(/text-overflow: ellipsis/)
    expect(block).toMatch(/overflow: hidden/)
  })
})
