import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (file: string) =>
  readFileSync(join(process.cwd(), file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const globals = read('app/globals.css')
const content = read('app/vault-content.css')

const SPECIAL = new Set('.[]()*+?^$|{}\\'.split(''))

// Corpo do primeiro bloco cujo seletor é exatamente `selector`.
function block(css: string, selector: string): string {
  const esc = [...selector].map((c) => (SPECIAL.has(c) ? '\\' + c : c)).join('')
  const m = new RegExp('(?:^|\\n)' + esc + '\\s*\\{([^}]*)\\}').exec(css)
  return m ? m[1] : ''
}

function token(body: string, name: string): [number, number, number] {
  const raw = new RegExp(`--${name}:\\s*([^;]+);`).exec(body)?.[1].trim() ?? ''
  const hex = /^#([0-9a-f]{6})$/i.exec(raw)
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)) as [number, number, number]
  const rgb = /^rgb\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*\)$/.exec(raw)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  throw new Error(`--${name} não é uma cor opaca legível: "${raw}"`)
}

// Contraste do WCAG 2.x.
function luminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}
function contrast(a: [number, number, number], b: [number, number, number]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

// O link do conteúdo só se sublinha no hover, então a cor é o que o identifica: 4,5:1 contra os
// fundos em que ele aparece (o do artigo e o do bloco Propriedades, de callouts e tabelas) e,
// no claro, 3:1 contra o texto ao redor.
describe('cor dos links do conteúdo', () => {
  const themes = { claro: block(globals, ':root'), escuro: block(globals, '.dark') }

  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, --link passa em 4,5:1 sobre --bg e --bg-secondary`, () => {
      const link = token(body, 'link')
      expect(contrast(link, token(body, 'bg'))).toBeGreaterThanOrEqual(4.5)
      expect(contrast(link, token(body, 'bg-secondary'))).toBeGreaterThanOrEqual(4.5)
    })
  }

  it('no tema claro, --link se distingue do --text em 3:1', () => {
    const body = themes.claro
    expect(contrast(token(body, 'link'), token(body, 'text'))).toBeGreaterThanOrEqual(3)
  })

  it('as regras de link usam o token, não uma cor fixa', () => {
    expect(block(globals, '.vault-article a')).toContain('color: var(--link)')
    expect(block(globals, '.dv-table a')).toContain('color: var(--link)')
    expect(block(content, '.vault-prop-val a')).toContain('color: var(--link)')
    expect(block(content, '.canvas-text a,\n.canvas-card a')).toContain('color: var(--link)')
  })
})
