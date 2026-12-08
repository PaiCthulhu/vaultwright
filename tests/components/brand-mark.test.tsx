// @vitest-environment jsdom
// O símbolo da marca (docs/brand.md). O desenho está no componente e nos arquivos de public/brand,
// que servem fora do app: os dois têm de ser a mesma figura.
import React from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, cleanup } from '@testing-library/react'
import { BrandMark } from '@/components/shared/BrandMark'

afterEach(cleanup)

const svgFile = (name: string) => readFileSync(join(process.cwd(), 'public/brand', name), 'utf8')

// A figura sem as cores: cada forma com a sua geometria, na ordem do desenho.
function shapes(markup: string): string[] {
  const doc = new DOMParser().parseFromString(markup, 'image/svg+xml')
  return [...doc.querySelectorAll('circle, path')].map((el) =>
    el.tagName === 'path'
      ? `path ${el.getAttribute('d')}`
      : `circle ${el.getAttribute('cx')} ${el.getAttribute('cy')} ${el.getAttribute('r')}`,
  )
}

describe('BrandMark', () => {
  it('sem nome é decorativo; com nome é uma imagem com rótulo', () => {
    const { container, rerender } = render(<BrandMark />)
    const svg = () => container.querySelector('svg')!
    expect(svg().getAttribute('aria-hidden')).toBe('true')
    expect(svg().hasAttribute('role')).toBe(false)

    rerender(<BrandMark label="Vaultwright" />)
    expect(svg().getAttribute('role')).toBe('img')
    expect(svg().getAttribute('aria-label')).toBe('Vaultwright')
    expect(svg().hasAttribute('aria-hidden')).toBe(false)
  })

  it('o tamanho é o lado em px, e o desenho não encolhe num flex', () => {
    const { container } = render(<BrandMark size={96} className="mb-7" />)
    const svg = container.querySelector('svg')!
    expect(svg.getAttribute('width')).toBe('96')
    expect(svg.getAttribute('height')).toBe('96')
    expect(svg.getAttribute('viewBox')).toBe('0 0 48 48')
    expect(svg.getAttribute('class')).toBe('mb-7')
    expect(svg.style.flex).toMatch(/^(none|0 0 auto)$/)
  })

  it('o completo é o anel, as nervuras, oito pinos, quatro pedras e o centro, como em public/brand', () => {
    const { container } = render(<BrandMark />)
    const drawn = shapes(container.innerHTML)
    expect(drawn.filter((s) => s.startsWith('circle')).length).toBe(1 + 8 + 4 + 1)
    expect(drawn).toEqual(shapes(svgFile('mark.svg')))
    expect(drawn).toEqual(shapes(svgFile('mark-light.svg')))
    expect(drawn).toEqual(shapes(svgFile('mark-mono.svg')))
  })

  it('o reduzido é o anel, a estrela cheia e o centro, como em public/brand', () => {
    const { container } = render(<BrandMark variant="small" size={24} />)
    const drawn = shapes(container.innerHTML)
    expect(drawn.length).toBe(3)
    expect(drawn).toEqual(shapes(svgFile('mark-small.svg')))
    expect(drawn).toEqual(shapes(svgFile('mark-small-light.svg')))
  })

  it('as cores vêm dos tokens do tema, e o vão do reduzido segue o fundo de onde ele está', () => {
    const full = render(<BrandMark />).container.innerHTML
    for (const name of ['--mark-rib', '--mark-rib-hi', '--mark-boss']) expect(full).toContain(`var(${name})`)
    expect(full).not.toMatch(/#[0-9a-f]{6}/i)
    cleanup()
    const small = render(<BrandMark variant="small" />).container.innerHTML
    expect(small).toContain('var(--mark-gap, var(--bg-secondary))')
    expect(small).not.toMatch(/#[0-9a-f]{6}/i)
  })
})
