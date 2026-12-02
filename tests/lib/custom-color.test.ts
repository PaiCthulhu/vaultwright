import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROPERTY_COLORS, chipColor } from '@/lib/property-color'
import {
  CHIP_PURE, DARK_BG, DEFAULT_CUSTOM_OPACITY, LIGHT_BG, chipLook, customChipStyle, customChipVars, customFor,
  mixColor, nearestChipColor, readableText, validCustom,
} from '@/lib/custom-color'

// Conversões do próprio teste (independentes do módulo): sRGB → linear → XYZ (D65) → Lab.
function rgb(hex: string): [number, number, number] {
  return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number]
}
function lin(c: number): number {
  const s = c / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}
function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map(lin)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
function lab(c: [number, number, number]): [number, number, number] {
  const [r, g, b] = c.map(lin)
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
  const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b
  const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883
  const f = (t: number) => (t > (6 / 29) ** 3 ? Math.cbrt(t) : t / (3 * (6 / 29) ** 2) + 4 / 29)
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))]
}
function deltaE(a: [number, number, number], b: [number, number, number]): number {
  const [l1, a1, b1] = lab(a)
  const [l2, a2, b2] = lab(b)
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2)
}

// Gerador fixo, para as 1.000 cores serem as mesmas em toda rodada.
function lcg(seed: number): () => number {
  let s = seed >>> 0
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0)
}
const hex2 = (n: number) => n.toString(16).padStart(2, '0')

const css = readFileSync(join(process.cwd(), 'app/vault-content.css'), 'utf8')
const globals = readFileSync(join(process.cwd(), 'app/globals.css'), 'utf8')

function body(selector: string, source: string): string {
  const esc = selector.replace(/[.[\]()*+?^$|{}\\]/g, '\\$&')
  return new RegExp('(?:^|\\n)' + esc + '\\s*\\{([^}]*)\\}').exec(source)?.[1] ?? ''
}
function palette(selector: string): Record<string, [number, number, number]> {
  const b = body(selector, css)
  return Object.fromEntries(PROPERTY_COLORS.map(c => {
    const m = new RegExp(`--vault-chip-${c}:\\s*rgb\\((\\d+) (\\d+) (\\d+)\\)`).exec(b)
    if (!m) throw new Error(`sem --vault-chip-${c} em ${selector}`)
    return [c, [Number(m[1]), Number(m[2]), Number(m[3])]]
  }))
}

describe('mixColor', () => {
  it('com 100% dá o próprio hex e com 0% dá o fundo', () => {
    const next = lcg(7)
    for (let i = 0; i < 200; i++) {
      const h = '#' + hex2(next() & 255) + hex2(next() & 255) + hex2(next() & 255)
      for (const bg of [LIGHT_BG, DARK_BG]) {
        expect(mixColor(h, 100, bg)).toBe(h)
        expect(mixColor(h, 0, bg)).toBe(bg)
      }
    }
  })

  it('mistura cada canal em sRGB e devolve #rrggbb minúsculo', () => {
    expect(mixColor('#FF0000', 50, '#000000')).toBe('#800000')
    expect(mixColor('#ffffff', 25, '#000000')).toBe('#404040')
  })
})

describe('readableText', () => {
  it('cumpre 4,5:1 em 1.000 cores × {0, 25, 50, 100} × os dois fundos', () => {
    const next = lcg(20261202)
    let worst = Infinity
    for (let i = 0; i < 1000; i++) {
      const h = '#' + hex2(next() & 255) + hex2(next() & 255) + hex2(next() & 255)
      for (const o of [0, 25, 50, 100]) {
        for (const bg of [LIGHT_BG, DARK_BG]) {
          const fill = mixColor(h, o, bg)
          worst = Math.min(worst, contrast(readableText(fill), fill))
        }
      }
    }
    expect(worst).toBeGreaterThanOrEqual(4.5)
  })

  it('cumpre 4,5:1 no pior fundo possível (o cinza do meio)', () => {
    for (let v = 0; v < 256; v++) {
      const g = '#' + hex2(v).repeat(3)
      expect(contrast(readableText(g), g)).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('só devolve preto ou branco puros', () => {
    expect(readableText('#ffffff')).toBe('#000000')
    expect(readableText('#000000')).toBe('#ffffff')
  })
})

describe('as cores puras e a opacidade inicial', () => {
  it('os fundos são o --bg de cada tema', () => {
    expect(body(':root', globals)).toContain(`--bg: ${LIGHT_BG};`)
    expect(body('.dark', globals)).toContain(`--bg: ${DARK_BG};`)
  })

  it('a opacidade inicial é um inteiro de 0 a 100', () => {
    expect(Number.isInteger(DEFAULT_CUSTOM_OPACITY)).toBe(true)
    expect(DEFAULT_CUSTOM_OPACITY).toBeGreaterThanOrEqual(0)
    expect(DEFAULT_CUSTOM_OPACITY).toBeLessThanOrEqual(100)
  })

  const light = palette('.vault-properties')
  const dark = palette('.dark .vault-properties')
  for (const c of PROPERTY_COLORS) {
    it(`${c}: na opacidade inicial fica a menos de ΔE 12 da paleta nos dois temas`, () => {
      expect(CHIP_PURE[c]).toMatch(/^#[0-9a-f]{6}$/)
      expect(deltaE(rgb(mixColor(CHIP_PURE[c], DEFAULT_CUSTOM_OPACITY, LIGHT_BG)), light[c])).toBeLessThan(12)
      expect(deltaE(rgb(mixColor(CHIP_PURE[c], DEFAULT_CUSTOM_OPACITY, DARK_BG)), dark[c])).toBeLessThan(12)
    })
  }
})

describe('nearestChipColor', () => {
  it('a cor pura de cada nome devolve o próprio nome', () => {
    for (const c of PROPERTY_COLORS) expect(nearestChipColor(CHIP_PURE[c])).toBe(c)
  })

  it('aceita maiúsculas e nunca devolve default', () => {
    expect(nearestChipColor(CHIP_PURE.green.toUpperCase())).toBe('green')
    const next = lcg(3)
    for (let i = 0; i < 300; i++) {
      const h = '#' + hex2(next() & 255) + hex2(next() & 255) + hex2(next() & 255)
      expect(PROPERTY_COLORS).toContain(nearestChipColor(h))
    }
  })
})

describe('validCustom', () => {
  it('aceita #rrggbb e opacidade inteira de 0 a 100, com o hex minúsculo', () => {
    expect(validCustom({ hex: '#22AA55', opacity: 60 })).toEqual({ hex: '#22aa55', opacity: 60 })
    expect(validCustom({ hex: '#000000', opacity: 0 })).toEqual({ hex: '#000000', opacity: 0 })
    expect(validCustom({ hex: '#ffffff', opacity: 100 })).toEqual({ hex: '#ffffff', opacity: 100 })
  })

  it('recusa o resto', () => {
    const bad: unknown[] = [
      null, undefined, 'x', [], {},
      { hex: '22aa55', opacity: 60 }, { hex: '#2a5', opacity: 60 }, { hex: '#22aa5g', opacity: 60 },
      { hex: '#22aa55;color:red', opacity: 60 }, { hex: 'red', opacity: 60 }, { hex: ' #22aa55', opacity: 60 },
      { hex: '#22aa55', opacity: 60.5 }, { hex: '#22aa55', opacity: -1 }, { hex: '#22aa55', opacity: 101 },
      { hex: '#22aa55', opacity: '60' }, { hex: '#22aa55', opacity: NaN }, { hex: '#22aa55' },
    ]
    for (const v of bad) expect(validCustom(v)).toBeNull()
  })
})

describe('customChipVars e customChipStyle', () => {
  it('dão as quatro variáveis dos dois temas, calculadas', () => {
    const vars = customChipVars('#22AA55', 60)!
    const lightBg = mixColor('#22aa55', 60, LIGHT_BG)
    const darkBg = mixColor('#22aa55', 60, DARK_BG)
    expect(vars).toEqual({
      '--chip-bg-light': lightBg,
      '--chip-text-light': readableText(lightBg),
      '--chip-bg-dark': darkBg,
      '--chip-text-dark': readableText(darkBg),
    })
    expect(customChipStyle('#22AA55', 60)).toBe(
      `--chip-bg-light:${lightBg};--chip-text-light:${readableText(lightBg)};` +
      `--chip-bg-dark:${darkBg};--chip-text-dark:${readableText(darkBg)}`,
    )
  })

  it('hex ou opacidade inválidos não dão style nenhum', () => {
    for (const [h, o] of [['#22aa55"><script>', 50], ['url(x)', 50], ['#22aa55', 150], ['#22aa55', 1.5]] as const) {
      expect(customChipVars(h, o)).toBeNull()
      expect(customChipStyle(h, o)).toBe('')
    }
  })

  it('o style só tem #, dígitos hex, letras dos nomes, : ; e -', () => {
    const next = lcg(11)
    for (let i = 0; i < 200; i++) {
      const h = '#' + hex2(next() & 255) + hex2(next() & 255) + hex2(next() & 255)
      expect(customChipStyle(h, next() % 101)).toMatch(/^[-a-z0-9#:;]+$/)
    }
  })
})

describe('customFor', () => {
  const custom = { done: { hex: '#22aa55', opacity: 60 }, 'Ação': { hex: '#AA2255', opacity: 40 }, bad: { hex: 'x', opacity: 1 } }

  it('acha o nome exato, depois em NFC, e valida', () => {
    expect(customFor(custom, 'done')).toEqual({ hex: '#22aa55', opacity: 60 })
    expect(customFor(custom, 'Ação')).toEqual({ hex: '#aa2255', opacity: 40 })
    expect(customFor(custom, 'bad')).toBeNull()
    expect(customFor(custom, 'outro')).toBeNull()
    expect(customFor(undefined, 'done')).toBeNull()
  })

  it('não lê o protótipo', () => {
    expect(customFor(custom, '__proto__')).toBeNull()
    expect(customFor(custom, 'constructor')).toBeNull()
    expect(customFor(Object.fromEntries([['__proto__', { hex: '#123456', opacity: 5 }]]), '__proto__'))
      .toEqual({ hex: '#123456', opacity: 5 })
  })
})

describe('chipLook', () => {
  const custom = { done: { hex: '#22AA55', opacity: 60 }, bad: { hex: 'x', opacity: 1 } }

  it('com cor personalizada válida: data-color custom e as variáveis num objeto', () => {
    expect(chipLook('status', 'done', { done: 'green' }, custom)).toEqual({
      color: 'custom', style: customChipVars('#22aa55', 60),
    })
    // O valor casa aparado, como no build.
    expect(chipLook('status', ' done ', undefined, custom).color).toBe('custom')
  })

  it('sem ela, ou inválida: a cor com nome de antes, sem style', () => {
    expect(chipLook('status', 'bad', { bad: 'red' }, custom)).toEqual({ color: 'red' })
    expect(chipLook('status', 'todo', undefined, custom)).toEqual({ color: chipColor('status', 'todo') })
    expect(chipLook('status', 'todo', { todo: 'blue' })).toEqual({ color: 'blue' })
  })
})
