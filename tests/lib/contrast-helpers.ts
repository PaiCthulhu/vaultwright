// Helpers dos testes de contraste: leem as regras e os tokens do CSS e fazem a conta do WCAG 2,
// com o alpha composto sobre o fundo real e o pixel arredondado.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const read = (file: string) =>
  readFileSync(join(process.cwd(), file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
export const globals = read('app/globals.css')
export const content = read('app/vault-content.css')

const SPECIAL = new Set('.[]()*+?^$|{}\\'.split(''))

// Os corpos de todos os blocos cujo seletor é exatamente `selector`, na ordem do arquivo. O
// seletor começa uma linha, com ou sem recuo (dentro de um @media a regra vem recuada).
export function blocks(css: string, selector: string): string[] {
  const esc = [...selector].map((c) => (SPECIAL.has(c) ? '\\' + c : c)).join('')
  return [...css.matchAll(new RegExp('(?:^|\\n)[ \\t]*' + esc + '\\s*\\{([^}]*)\\}', 'g'))].map((m) => m[1])
}

// Corpo do primeiro bloco cujo seletor é exatamente `selector`.
export function block(css: string, selector: string): string {
  return blocks(css, selector)[0] ?? ''
}

export type RGB = [number, number, number]
export type Paint = { rgb: RGB; alpha: number }

// Uma cor do CSS: #rrggbb, rgb(r, g, b) ou rgba(r, g, b, a).
export function paint(raw: string): Paint {
  const v = raw.trim()
  const hex = /^#([0-9a-f]{6})$/i.exec(v)
  if (hex) return { rgb: [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)) as RGB, alpha: 1 }
  const fn = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*(?:[,/]\s*([\d.]+)\s*)?\)$/.exec(v)
  if (fn) return { rgb: [Number(fn[1]), Number(fn[2]), Number(fn[3])], alpha: fn[4] === undefined ? 1 : Number(fn[4]) }
  throw new Error(`cor ilegível: "${v}"`)
}

export function token(body: string, name: string): Paint {
  const raw = new RegExp(`--${name}:\\s*([^;]+);`).exec(body)?.[1] ?? ''
  return paint(raw)
}

// Uma cor escrita numa regra: literal, ou `var(--token)` lido do tema.
export function themed(raw: string, body: string): Paint {
  const ref = /^var\(--([\w-]+)\)$/.exec(raw.trim())
  return ref ? token(body, ref[1]) : paint(raw)
}

export function prop(body: string, name: string): string {
  return new RegExp(`(?:^|[;\\s])${name}:\\s*([^;]+);`).exec(body)?.[1].trim() ?? ''
}

// Composição como o navegador pinta: em sRGB, com o pixel arredondado.
export function over({ rgb, alpha }: Paint, bg: RGB): RGB {
  return rgb.map((c, i) => Math.round(alpha * c + (1 - alpha) * bg[i])) as RGB
}

export function brightness(rgb: RGB, k: number): RGB {
  return rgb.map((c) => Math.round(Math.min(255, c * k))) as RGB
}

// Contraste do WCAG 2.x.
export function luminance([r, g, b]: RGB): number {
  const lin = (c: number) => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}
export function contrast(a: RGB, b: RGB): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

export const WHITE: RGB = [255, 255, 255]

export const themes = { claro: block(globals, ':root'), escuro: block(globals, '.dark') }

// Os fundos opacos de cada tema e os com tinta por cima deles: o --accent-bg (hover dos botões
// secundários, item focado do menu, chip de filtro) e o --background-modifier-hover (hover do
// valor editável das propriedades), que é o --text com a porcentagem do color-mix.
export function surfaces(body: string): Record<string, RGB> {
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
