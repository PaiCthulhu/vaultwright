// @vitest-environment jsdom
// As cores dos grafos vêm dos tokens do tema, e uma troca de tema muda só o estilo do grafo já
// desenhado. Antes a troca refazia o grafo lendo os tokens cedo demais, e ele ficava sempre com as
// cores do tema anterior.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { graphStylesheet, readGraphColors, restyleGraph, watchGraphTheme, type GraphSizes } from '@/lib/graph-theme'

const SIZES: GraphSizes = { node: 10, current: 16, font: 7, currentFont: 9, labelMargin: 3, labelWidth: 80 }
const root = document.documentElement

afterEach(() => {
  root.removeAttribute('style')
  root.removeAttribute('class')
})

describe('readGraphColors', () => {
  it('lê os tokens do documento', () => {
    root.style.setProperty('--accent', ' #a97810 ')
    root.style.setProperty('--link', '#495cd5')
    root.style.setProperty('--mark-rib', '#9aa2c2')
    root.style.setProperty('--text', '#161b38')
    expect(readGraphColors()).toEqual({ accent: '#a97810', node: '#495cd5', edge: '#9aa2c2', text: '#161b38' })
  })

  it('sem os tokens, usa as cores do tema escuro', () => {
    expect(readGraphColors()).toEqual({ accent: '#e3b85c', node: '#aebbf2', edge: '#5a6496', text: '#ece8dd' })
  })
})

describe('graphStylesheet', () => {
  const colors = { accent: '#111111', node: '#222222', edge: '#333333', text: '#444444' }
  const sheet = graphStylesheet(colors, SIZES)
  const style = (selector: string) => sheet.find((b) => b.selector === selector)?.style as Record<string, unknown>

  it('as notas na cor dos links, as ligações na das nervuras, a nota aberta em ouro', () => {
    expect(style('node')['background-color']).toBe('#222222')
    expect(style('node').color).toBe('#444444')
    expect(style('node[current > 0]')['background-color']).toBe('#111111')
    expect(style('node[current > 0]')['border-color']).toBe('#444444')
    expect(style('edge')['line-color']).toBe('#333333')
    expect(style('edge')['target-arrow-color']).toBe('#333333')
  })

  it('os tamanhos vêm de quem desenha', () => {
    expect(style('node')).toMatchObject({ width: 10, height: 10, 'font-size': '7px', 'text-margin-y': 3, 'text-max-width': '80px' })
    expect(style('node[current > 0]')).toMatchObject({ width: 16, height: 16, 'font-size': '9px' })
  })

  // O cytoscape descarta a declaração inteira quando o nome da fonte vem entre aspas, e o rótulo
  // sai na fonte padrão dele.
  it('o nome da fonte dos rótulos vai sem aspas', () => {
    expect(style('node')['font-family']).toBe('Alegreya Sans, sans-serif')
  })

  it('só tem valores simples, então serve ao `fromJson`', () => {
    expect(JSON.parse(JSON.stringify(sheet))).toEqual(sheet)
  })
})

describe('watchGraphTheme', () => {
  it('avisa quando a classe do <html> muda, e para quando é desligado', async () => {
    const onChange = vi.fn()
    const stop = watchGraphTheme(onChange)
    root.classList.add('dark')
    await Promise.resolve()
    expect(onChange).toHaveBeenCalledTimes(1)

    // Outro atributo não é troca de tema.
    root.setAttribute('lang', 'en')
    await Promise.resolve()
    expect(onChange).toHaveBeenCalledTimes(1)

    stop()
    root.classList.remove('dark')
    await Promise.resolve()
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})

describe('restyleGraph', () => {
  it('entrega ao grafo a folha com as cores de agora, sem refazer nada', () => {
    const update = vi.fn()
    const fromJson = vi.fn(() => ({ update }))
    root.style.setProperty('--link', '#495cd5')
    restyleGraph({ style: () => ({ fromJson }) }, SIZES)
    expect(fromJson).toHaveBeenCalledWith(graphStylesheet(readGraphColors(), SIZES))
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('sem grafo desenhado, não faz nada', () => {
    expect(() => restyleGraph(null, SIZES)).not.toThrow()
  })
})
