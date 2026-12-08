// A cor personalizada de uma opção (`custom` do `.vaultwright`, `{ hex, opacity }`): a mistura do
// hex com o fundo de cada tema, o texto legível sobre ela e a cor com nome mais próxima, que o
// arquivo grava junto em `color`. Funções puras, sem DOM: o build e o cliente as importam.
//
// Nada do arquivo chega cru a um `style`: só um hex `#rrggbb` e uma opacidade inteira de 0 a 100
// passam por `validCustom`, e o style leva só as cores calculadas deles. Inválido não dá style, e o
// chip fica na cor com nome.
import { PROPERTY_COLORS, chipColor, type ChipColor, type ChosenColors, type PropertyColor } from '@/lib/property-color'
import { nfc } from '@/lib/nfc'

/** O `--bg` de cada tema (app/globals.css), com que a cor escolhida é misturada. A paleta com nome
 *  (app/vault-content.css) é calibrada contra o mesmo fundo. */
export const LIGHT_BG = '#eef0f6'
export const DARK_BG = '#0e1433'

/**
 * A opacidade inicial do seletor. Calibrada com as cores puras abaixo: a 41%, cada uma fica a
 * menos de ΔE76 12 da paleta atual nos dois temas (a pior, laranja, a ~11,7).
 */
export const DEFAULT_CUSTOM_OPACITY = 41

/** A cor pura de cada nome: o ponto de partida do seletor e a referência de `nearestChipColor`. */
export const CHIP_PURE: Readonly<Record<PropertyColor, string>> = {
  gray: '#bebbaf',
  brown: '#c58765',
  orange: '#fd9736',
  yellow: '#fdbe42',
  green: '#79c384',
  blue: '#6e9dd1',
  purple: '#9e78c4',
  pink: '#d97fa7',
  red: '#ef896e',
}

export interface CustomColor {
  hex: string
  opacity: number
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/

type Rgb = [number, number, number]

function toRgb(hex: string): Rgb {
  return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)) as Rgb
}

function toHex(c: Rgb): string {
  return '#' + c.map(v => v.toString(16).padStart(2, '0')).join('')
}

function isOpacity(x: unknown): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 100
}

/** `{ hex, opacity }` válido, com o hex minúsculo, ou null. */
export function validCustom(x: unknown): CustomColor | null {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return null
  const { hex, opacity } = x as { hex?: unknown; opacity?: unknown }
  if (typeof hex !== 'string' || !HEX_RE.test(hex) || !isOpacity(opacity)) return null
  return { hex: hex.toLowerCase(), opacity }
}

/** O hex sobre o fundo com a opacidade dada (0 a 100), canal a canal em sRGB. `#rrggbb` minúsculo. */
export function mixColor(hex: string, opacity: number, background: string): string {
  const a = opacity / 100
  const fg = toRgb(hex)
  const bg = toRgb(background)
  return toHex(fg.map((c, i) => Math.round(a * c + (1 - a) * bg[i])) as Rgb)
}

function linear(c: number): number {
  const s = c / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function luminance(hex: string): number {
  const [r, g, b] = toRgb(hex).map(linear)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/**
 * O texto legível sobre o fundo: preto ou branco puros, o de maior contraste. Um dos dois sempre
 * passa de 4,5:1 (o pior fundo dá ~4,58:1); cinzas mais suaves falham nos fundos médios.
 */
export function readableText(background: string): '#000000' | '#ffffff' {
  const l = luminance(background)
  return (l + 0.05) / 0.05 >= 1.05 / (l + 0.05) ? '#000000' : '#ffffff'
}

function lab(c: Rgb): Rgb {
  const [r, g, b] = c.map(linear)
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
  const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b
  const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883
  const f = (t: number) => (t > (6 / 29) ** 3 ? Math.cbrt(t) : t / (3 * (6 / 29) ** 2) + 4 / 29)
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))]
}

const PURE_LAB = PROPERTY_COLORS.map(c => [c, lab(toRgb(CHIP_PURE[c]))] as const)

/** A cor com nome mais próxima do hex (ΔE76 até as cores puras); nunca `default`. */
export function nearestChipColor(hex: string): PropertyColor {
  const target = lab(toRgb(hex))
  let best: PropertyColor = 'gray'
  let bestDist = Infinity
  for (const [name, l] of PURE_LAB) {
    const d = Math.hypot(target[0] - l[0], target[1] - l[1], target[2] - l[2])
    if (d < bestDist) {
      best = name
      bestDist = d
    }
  }
  return best
}

export type CustomChipVars = Readonly<Record<'--chip-bg-light' | '--chip-text-light' | '--chip-bg-dark' | '--chip-text-dark', string>>

/** As variáveis CSS do chip nos dois temas, calculadas do hex e da opacidade; inválidos dão null. */
export function customChipVars(hex: string, opacity: number): CustomChipVars | null {
  const v = validCustom({ hex, opacity })
  if (!v) return null
  const light = mixColor(v.hex, v.opacity, LIGHT_BG)
  const dark = mixColor(v.hex, v.opacity, DARK_BG)
  return {
    '--chip-bg-light': light,
    '--chip-text-light': readableText(light),
    '--chip-bg-dark': dark,
    '--chip-text-dark': readableText(dark),
  }
}

/** O texto do atributo `style` do chip, como o build o escreve; `''` quando inválido. */
export function customChipStyle(hex: string, opacity: number): string {
  const vars = customChipVars(hex, opacity)
  return vars ? Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(';') : ''
}

/** A cor personalizada do nome (exato, depois em NFC), validada, ou null. */
export function customFor(
  custom: Readonly<Record<string, unknown>> | undefined, name: string,
): CustomColor | null {
  if (!custom) return null
  if (Object.hasOwn(custom, name)) return validCustom(custom[name])
  const n = nfc(name)
  const found = Object.keys(custom).find(k => nfc(k) === n)
  return found === undefined ? null : validCustom(custom[found])
}

/**
 * A aparência de um chip de texto no cliente: `custom` com as variáveis num objeto, para o `style`
 * do React (nunca concatenadas em HTML), quando o valor (aparado) tem uma cor personalizada
 * válida; senão a cor com nome de sempre, sem style.
 */
export function chipLook(
  key: string, value: string, colors?: ChosenColors, custom?: Readonly<Record<string, unknown>>,
): { color: ChipColor | 'custom'; style?: CustomChipVars } {
  const c = customFor(custom, value.trim())
  const style = c ? customChipVars(c.hex, c.opacity) : null
  return style ? { color: 'custom', style } : { color: chipColor(key, value, colors) }
}
