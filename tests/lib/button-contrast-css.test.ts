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

type RGB = [number, number, number]
type Paint = { rgb: RGB; alpha: number }

// Uma cor do CSS: #rrggbb, rgb(r, g, b) ou rgba(r, g, b, a).
function paint(raw: string): Paint {
  const v = raw.trim()
  const hex = /^#([0-9a-f]{6})$/i.exec(v)
  if (hex) return { rgb: [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)) as RGB, alpha: 1 }
  const fn = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*(?:[,/]\s*([\d.]+)\s*)?\)$/.exec(v)
  if (fn) return { rgb: [Number(fn[1]), Number(fn[2]), Number(fn[3])], alpha: fn[4] === undefined ? 1 : Number(fn[4]) }
  throw new Error(`cor ilegível: "${v}"`)
}

function token(body: string, name: string): Paint {
  const raw = new RegExp(`--${name}:\\s*([^;]+);`).exec(body)?.[1] ?? ''
  return paint(raw)
}

function prop(body: string, name: string): string {
  return new RegExp(`(?:^|[;\\s])${name}:\\s*([^;]+);`).exec(body)?.[1].trim() ?? ''
}

// Composição como o navegador pinta: em sRGB, com o pixel arredondado.
function over({ rgb, alpha }: Paint, bg: RGB): RGB {
  return rgb.map((c, i) => Math.round(alpha * c + (1 - alpha) * bg[i])) as RGB
}

function brightness(rgb: RGB, k: number): RGB {
  return rgb.map((c) => Math.round(Math.min(255, c * k))) as RGB
}

// Contraste do WCAG 2.x.
function luminance([r, g, b]: RGB): number {
  const lin = (c: number) => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}
function contrast(a: RGB, b: RGB): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const WHITE: RGB = [255, 255, 255]

const themes = { claro: block(globals, ':root'), escuro: block(globals, '.dark') }

// Os fundos opacos de cada tema e os com tinta por cima deles: o --accent-bg (hover dos botões
// secundários, item focado do menu, chip de filtro) e o --background-modifier-hover (hover do
// valor editável das propriedades), que é o --text com a porcentagem do color-mix.
function surfaces(body: string): Record<string, RGB> {
  const bg = token(body, 'bg').rgb
  const bg2 = token(body, 'bg-secondary').rgb
  const accentBg = token(body, 'accent-bg')
  const pct = /--background-modifier-hover:\s*color-mix\(in srgb, var\(--text\) ([\d.]+)%, transparent\)/.exec(globals)
  if (!pct) throw new Error('--background-modifier-hover mudou de forma')
  const modHover: Paint = { rgb: token(body, 'text').rgb, alpha: Number(pct[1]) / 100 }
  return {
    '--bg': bg,
    '--bg-secondary': bg2,
    '--accent-bg sobre --bg': over(accentBg, bg),
    '--accent-bg sobre --bg-secondary': over(accentBg, bg2),
    'hover do valor editável sobre --bg': over(modHover, bg),
    'hover do valor editável sobre --bg-secondary': over(modHover, bg2),
  }
}

const SEC = '.vault-comment-btn,\n.vault-properties .vault-prop-btn'
const SEC_HOVER = '.vault-comment-btn:hover:not(:disabled),\n.vault-properties .vault-prop-btn:hover:not(:disabled)'
const PRIMARY = '.vault-comment-btn.is-primary,\n.vault-properties .vault-prop-btn.is-primary'
const PRIMARY_HOVER =
  '.vault-comment-btn.is-primary:hover:not(:disabled),\n.vault-properties .vault-prop-btn.is-primary:hover:not(:disabled)'

describe('botões da faixa de operações, das propriedades e dos comentários', () => {
  it('as regras usam os tokens dos botões', () => {
    expect(prop(block(content, SEC), 'color')).toBe('var(--accent-text)')
    expect(prop(block(content, SEC), 'border')).toBe('1px solid var(--accent-text)')
    expect(prop(block(content, SEC_HOVER), 'background')).toBe('var(--accent-bg)')
    expect(prop(block(content, PRIMARY), 'background')).toBe('var(--accent-strong)')
    expect(prop(block(content, PRIMARY), 'border-color')).toBe('var(--accent-strong)')
    expect(prop(block(content, PRIMARY), 'color')).toBe('#fff')
    expect(prop(block(content, PRIMARY_HOVER), 'background')).toBe('var(--accent-strong)')
    // O fator é lido daqui para a conta do hover: em outra forma (110%, var), a conta não o leria.
    expect(prop(block(content, PRIMARY_HOVER), 'filter')).toMatch(/^brightness\([\d.]+\)$/)
  })

  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, o secundário passa em 4,5:1 em repouso e no hover`, () => {
      const text = token(body, 'accent-text').rgb
      const bg = surfaces(body)
      for (const where of ['--bg', '--bg-secondary', '--accent-bg sobre --bg', '--accent-bg sobre --bg-secondary']) {
        expect(contrast(text, bg[where]), where).toBeGreaterThanOrEqual(4.5)
      }
    })

    it(`no tema ${name}, o primário passa em 4,5:1 em repouso e no hover`, () => {
      const fill = token(body, 'accent-strong').rgb
      const factor = /^brightness\(([\d.]+)\)$/.exec(prop(block(content, PRIMARY_HOVER), 'filter'))
      if (!factor) throw new Error('o hover do primário mudou de forma')
      const k = Number(factor[1])
      expect(contrast(WHITE, fill)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(WHITE, brightness(fill, k))).toBeGreaterThanOrEqual(4.5)
    })
  }

  it('o perigo dos comentários passa em 4,5:1 em repouso e no hover, nos dois temas', () => {
    const hoverBody = block(content, '.vault-comment-btn.is-danger:hover:not(:disabled)')
    const tint = paint(prop(hoverBody, 'background'))
    const cases: [string, string, string][] = [
      ['claro', '.vault-comment-btn.is-danger', '.vault-comment-btn.is-danger:hover:not(:disabled)'],
      ['escuro', '.dark .vault-comment-btn.is-danger', '.dark .vault-comment-btn.is-danger:hover:not(:disabled)'],
    ]
    for (const [name, rest, hover] of cases) {
      const body = themes[name as keyof typeof themes]
      const bg = token(body, 'bg').rgb
      const bg2 = token(body, 'bg-secondary').rgb
      const restColor = paint(prop(block(content, rest), 'color')).rgb
      const hoverColor = paint(prop(block(content, hover), 'color')).rgb
      expect(contrast(restColor, bg), `${name} em repouso sobre --bg`).toBeGreaterThanOrEqual(4.5)
      expect(contrast(restColor, bg2), `${name} em repouso sobre --bg-secondary`).toBeGreaterThanOrEqual(4.5)
      expect(contrast(hoverColor, over(tint, bg)), `${name} no hover sobre --bg`).toBeGreaterThanOrEqual(4.5)
      expect(contrast(hoverColor, over(tint, bg2)), `${name} no hover sobre --bg-secondary`).toBeGreaterThanOrEqual(4.5)
    }
  })
})

describe('--text-muted', () => {
  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, passa em 4,5:1 em todo fundo em que aparece`, () => {
      const muted = token(body, 'text-muted')
      for (const [where, bg] of Object.entries(surfaces(body))) {
        expect(contrast(over(muted, bg), bg), where).toBeGreaterThanOrEqual(4.5)
      }
    })
  }
})
