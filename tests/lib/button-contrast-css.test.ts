import { describe, it, expect } from 'vitest'
import {
  block, brightness, content, contrast, over, paint, prop, surfaces, themed, themes, token,
} from './contrast-helpers'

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
    expect(prop(block(content, PRIMARY), 'color')).toBe('var(--on-accent)')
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
      const text = token(body, 'on-accent').rgb
      expect(contrast(text, fill)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(text, brightness(fill, k))).toBeGreaterThanOrEqual(4.5)
    })
  }

  it('o perigo dos comentários passa em 4,5:1 em repouso e no hover, nos dois temas', () => {
    // As duas regras leem os tokens de perigo, com um tom por tema (app/globals.css).
    const restRaw = prop(block(content, '.vault-comment-btn.is-danger'), 'color')
    const hoverBody = block(content, '.vault-comment-btn.is-danger:hover:not(:disabled)')
    const hoverRaw = prop(hoverBody, 'color')
    expect(restRaw).toBe('var(--danger-text)')
    expect(hoverRaw).toBe('var(--danger-text-hover)')
    const tint = paint(prop(hoverBody, 'background'))
    for (const [name, body] of Object.entries(themes)) {
      const bg = token(body, 'bg').rgb
      const bg2 = token(body, 'bg-secondary').rgb
      const restColor = themed(restRaw, body).rgb
      const hoverColor = themed(hoverRaw, body).rgb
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
