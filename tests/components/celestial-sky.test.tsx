// @vitest-environment jsdom
// O céu no alto da lista de vaults: enfeite parado, igual em toda visita, fora da árvore de
// acessibilidade. As cores vêm das classes (tokens do tema), nunca de um hex no desenho.
import React from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { CelestialSky } from '@/components/vault-list/CelestialSky'

afterEach(cleanup)

describe('CelestialSky', () => {
  it('é decorativo e não entra na ordem do teclado', () => {
    const { container } = render(<CelestialSky />)
    const sky = container.querySelector('.vault-sky')!
    expect(sky.getAttribute('aria-hidden')).toBe('true')
    expect(sky.querySelector('svg')!.getAttribute('focusable')).toBe('false')
    expect(sky.querySelector('a, button, [tabindex], title')).toBeNull()
  })

  it('sai de uma semente fixa: dois desenhos são iguais', () => {
    const first = render(<CelestialSky />).container.innerHTML
    cleanup()
    expect(render(<CelestialSky />).container.innerHTML).toBe(first)
  })

  it('tem a constelação e o arco da carta celeste: o anel, o círculo tracejado, as nervuras e os pinos', () => {
    const { container } = render(<CelestialSky />)
    const chart = container.querySelector('.vault-sky-chart')!
    const rings = [...chart.querySelectorAll('circle')]
    expect(rings.length).toBe(2)
    expect(rings[1].getAttribute('stroke-dasharray')).toBe('2 7')
    const ribs = chart.querySelectorAll('line').length
    expect(ribs).toBeGreaterThanOrEqual(6)
    expect(container.querySelectorAll('.vault-sky-links line').length).toBeGreaterThan(50)
    // Uma estrela em cada seis é dourada, mais ou menos; os pinos do arco entram na conta.
    const stars = container.querySelectorAll('.vault-sky-star').length
    const gold = container.querySelectorAll('.vault-sky-gold').length
    expect(stars + gold).toBeGreaterThan(200)
    expect(gold / (stars + gold)).toBeGreaterThan(0.08)
    expect(gold / (stars + gold)).toBeLessThan(0.28)
  })

  it('nenhuma cor escrita no desenho', () => {
    const { container } = render(<CelestialSky />)
    expect(container.innerHTML).not.toMatch(/#[0-9a-f]{3,6}\b|rgb\(/i)
    expect(container.innerHTML).not.toMatch(/\sfill="(?!none)/)
  })
})
