// A identidade no CSS (docs/brand.md): o que nenhum outro teste de contraste mede, as fontes
// embutidas e as cores do símbolo, que estão escritas em três lugares e têm de ser as mesmas.
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { WHITE, block, content, contrast, globals, over, paint, prop, surfaces, themes, token } from './contrast-helpers'

const ROOT = process.cwd()
const file = (path: string) => readFileSync(join(ROOT, path), 'utf8')

describe('o ouro como traço', () => {
  // O anel de foco, a borda do campo em foco e a linha da aba ativa leem --accent. No claro ele
  // passa perto do limite (3,0:1 sobre a tinta dourada): um tom mais claro quebra aqui. O hover do
  // valor editável só existe dentro do bloco de propriedades, que pinta --bg-secondary: sobre o
  // --bg ele não acontece, e fica fora da conta.
  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, --accent passa em 3:1 em cada fundo`, () => {
      const stroke = token(body, 'accent').rgb
      const weak = Object.entries(surfaces(body))
        .filter(([where]) => where !== 'hover do valor editável sobre --bg')
        .map(([where, bg]) => [where, contrast(stroke, bg)] as const)
        .filter(([, ratio]) => ratio < 3)
        .map(([where, ratio]) => `${where}: ${ratio.toFixed(2)}:1`)
      expect(weak).toEqual([])
    })
  }

  it('todo anel de foco do conteúdo é dourado, nenhum na cor dos links', () => {
    expect(content).not.toMatch(/outline:\s*[^;]*var\(--link\)/)
    expect(globals).not.toMatch(/outline:\s*[^;]*var\(--link\)/)
  })
})

describe('o azul do conteúdo', () => {
  // O CSS de um vault escrito para o Obsidian põe texto branco sobre --interactive-accent: é por
  // isso que o alias vale --content-accent, e não o ouro.
  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, --content-accent segura texto branco em 4,5:1`, () => {
      expect(contrast(WHITE, token(body, 'content-accent').rgb)).toBeGreaterThanOrEqual(4.5)
    })
  }

  it('os aliases de tema do Obsidian leem o azul, não o ouro', () => {
    expect(globals).toMatch(/--text-accent:\s*var\(--link\);/)
    expect(globals).toMatch(/--interactive-accent:\s*var\(--content-accent\);/)
  })

  // O callout `userinput` esconde o texto do título: sobra o ícone, sobre a caixa azulada do tipo.
  const USERINPUT = '.vault-callout[data-callout="userinput"]'
  it('o ícone do callout userinput lê a cor dos links', () => {
    expect(prop(block(content, `${USERINPUT} .vault-callout-icon`), 'color')).toBe('var(--link)')
  })
  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, esse ícone passa em 3:1 sobre a caixa`, () => {
      const box = paint(prop(block(content, USERINPUT), 'background'))
      for (const where of ['--bg', '--bg-secondary']) {
        expect(contrast(token(body, 'link').rgb, over(box, surfaces(body)[where])), where).toBeGreaterThanOrEqual(3)
      }
    })
  }
})

// O título do banner fica sobre o véu do gradiente, que é a cor da página: tinta escura no claro,
// branco no escuro. Branco sobre o véu claro sumia.
describe('o título do banner', () => {
  it('no claro é da cor do texto, com halo da cor da página; no escuro é branco', () => {
    const light = block(globals, '.vault-banner-title')
    expect(prop(light, 'color')).toBe('var(--text)')
    expect(prop(light, 'text-shadow')).toMatch(/rgb\(var\(--bg-rgb\)\)/)
    expect(prop(block(globals, '.dark .vault-banner-title'), 'color')).toBe('#fff')
  })

  it('o véu é a cor da página do tema, e o título passa em 4,5:1 sobre ela', () => {
    expect(block(globals, '.vault-banner-gradient')).toMatch(/rgb\(var\(--bg-rgb\)\) 0%/)
    for (const [name, body] of Object.entries(themes)) {
      const rgb = /--bg-rgb:\s*(\d+) (\d+) (\d+);/.exec(body)!.slice(1).map(Number)
      expect(rgb, name).toEqual(token(body, 'bg').rgb)
      const title = name === 'claro' ? token(body, 'text').rgb : WHITE
      expect(contrast(title, token(body, 'bg').rgb), name).toBeGreaterThanOrEqual(4.5)
    }
  })
})

describe('o Excluir do menu de propriedade', () => {
  const ITEM = '.vault-properties .vault-prop-keymenu-item.is-danger:not([aria-disabled="true"])'

  it('em repouso lê --danger-text; sob o cursor ou o foco, --danger-text-hover', () => {
    expect(prop(block(content, ITEM), 'color')).toBe('var(--danger-text)')
    expect(prop(block(content, `${ITEM}:is(:hover, :focus-visible)`), 'color')).toBe('var(--danger-text-hover)')
  })

  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, passa em 4,5:1 em repouso e sobre a tinta do item focado`, () => {
      const bg = token(body, 'bg').rgb
      expect(contrast(token(body, 'danger-text').rgb, bg)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(token(body, 'danger-text-hover').rgb, over(token(body, 'accent-bg'), bg))).toBeGreaterThanOrEqual(4.5)
    })
  }

  it('o erro do Dataview lê o token do vermelho sobre tinta, e passa em 4,5:1 sobre a própria', () => {
    const rule = block(globals, '.dv-error')
    expect(prop(rule, 'color')).toBe('var(--danger-text-hover)')
    const tint = paint(prop(rule, 'background'))
    for (const [name, body] of Object.entries(themes)) {
      for (const under of ['bg', 'bg-secondary']) {
        expect(contrast(token(body, 'danger-text-hover').rgb, over(tint, token(body, under).rgb)), `${name}, ${under}`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })
})

describe('a linha das tabelas do admin', () => {
  // O hover era um `style.background` posto por um handler de mouse: o inline vencia a classe da
  // seleção, e a linha clicada ficava cinza em vez de selecionada.
  it('o hover é do CSS e não alcança a linha selecionada', () => {
    expect(prop(block(globals, '.admin-row:hover:not(.admin-row-selected)'), 'background')).not.toBe('')
    for (const table of ['components/admin/UsersTable.tsx', 'components/admin/VaultsTable.tsx']) {
      const source = file(table)
      expect(source, table).not.toMatch(/style\.background/)
      expect(source, table).not.toMatch(/onMouse(Enter|Leave)/)
      expect(source, table).toContain('admin-row-selected')
    }
  })
})

describe('as fontes da marca', () => {
  const css = file('app/fonts.css').replace(/\/\*[\s\S]*?\*\//g, '')
  const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => m[1])
  const family = (face: string) => /font-family:\s*'([^']+)'/.exec(face)?.[1] ?? ''

  it('cada arquivo citado existe, é WOFF2 e tem a licença ao lado', () => {
    expect(faces.length).toBeGreaterThan(0)
    for (const face of faces) {
      const url = /url\('([^']+)'\)/.exec(face)?.[1] ?? ''
      const path = join(ROOT, 'app', url)
      expect(existsSync(path), url).toBe(true)
      expect(readFileSync(path).subarray(0, 4).toString('latin1'), url).toBe('wOF2')
      expect(dirname(path)).toBe(join(ROOT, 'app', 'fonts'))
    }
    for (const license of ['OFL-Marcellus.txt', 'OFL-AlegreyaSans.txt']) {
      expect(existsSync(join(ROOT, 'app/fonts', license)), license).toBe(true)
    }
  })

  it('a Marcellus tem um peso só; a Alegreya Sans tem 400, 500 e 700, reta e itálica', () => {
    const of = (name: string) => faces.filter((f) => family(f) === name)
    const kinds = (name: string) => [...new Set(of(name).map((f) => `${prop(f + ';', 'font-weight')} ${prop(f + ';', 'font-style')}`))].sort()
    expect(kinds('Marcellus')).toEqual(['400 normal'])
    expect(kinds('Alegreya Sans')).toEqual(['400 italic', '400 normal', '500 italic', '500 normal', '700 italic', '700 normal'])
    expect(faces.every((f) => ['Marcellus', 'Alegreya Sans'].includes(family(f)))).toBe(true)
  })

  // A altura-x baixa da Alegreya Sans é compensada na própria face, igual em todo navegador. O
  // font-size-adjust no body dependia de qual fonte da pilha o navegador usava na conta.
  it('o ajuste de tamanho é da face da Alegreya Sans e da fonte das estrelas, não do body', () => {
    for (const face of faces) {
      expect(prop(face + ';', 'size-adjust'), family(face)).toBe(family(face) === 'Alegreya Sans' ? '107%' : '')
    }
    const symbols = [...globals.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => m[1]).find((f) => family(f) === 'Vault Symbols') ?? ''
    expect(prop(symbols + ';', 'size-adjust')).toBe('107%')
    expect(globals).not.toMatch(/font-size-adjust/)
  })

  it('toda pilha com a letra da interface ou a dos títulos termina numa fonte de sistema', () => {
    expect(globals).toMatch(/--font-ui: 'Vault Symbols', 'Alegreya Sans', [^;]*sans-serif;/)
    expect(globals).toMatch(/--font-display: 'Marcellus', [^;]*serif;/)
  })
})

describe('as cores do símbolo', () => {
  const hex = (svg: string, attr: string) => [...new Set([...svg.matchAll(new RegExp(`${attr}="(#[0-9A-Fa-f]{6})"`, 'g'))].map((m) => m[1].toLowerCase()))]
  const mark = (body: string) => ({
    rib: prop(body, '--mark-rib').toLowerCase(),
    hi: prop(body, '--mark-rib-hi').toLowerCase(),
    boss: prop(body, '--mark-boss').toLowerCase(),
  })
  const night = mark(block(globals, '.brand-night'))

  it('o painel noturno fixa as cores do tema escuro', () => {
    expect(night).toEqual(mark(themes.escuro))
  })

  it('os arquivos de public/brand têm as cores dos tokens de cada tema', () => {
    for (const [path, colors] of [['public/brand/mark.svg', mark(themes.escuro)], ['public/brand/mark-light.svg', mark(themes.claro)]] as const) {
      const svg = file(path)
      expect(hex(svg, 'stroke').sort(), path).toEqual([colors.rib, colors.hi].sort())
      expect(hex(svg, 'fill').sort(), path).toEqual([colors.hi, colors.boss].sort())
    }
    for (const [path, colors, gap] of [
      ['public/brand/mark-small.svg', mark(themes.escuro), prop(themes.escuro, '--bg')],
      ['public/brand/mark-small-light.svg', mark(themes.claro), prop(themes.claro, '--bg')],
    ] as const) {
      const svg = file(path)
      expect(hex(svg, 'fill').sort(), path).toEqual([colors.hi, colors.boss].sort())
      expect(hex(svg, 'stroke').sort(), path).toEqual([colors.hi, gap.toLowerCase()].sort())
    }
  })

  it('o ícone do app é o símbolo reduzido sobre a noite do login', () => {
    const svg = file('app/icon.svg')
    const ground = prop(block(globals, '.brand-night'), 'background').toLowerCase()
    expect(hex(svg, 'fill').sort()).toEqual([ground, night.hi, night.boss].sort())
    expect(hex(svg, 'stroke').sort()).toEqual([ground, night.hi].sort())
  })
})
describe('a tinta do item ativo', () => {
  // Ouro translúcido sobre o azul da página vira malva. A tinta é azul; o ouro entra cheio, ou como
  // traço e texto.
  it('é azul nos dois temas: o canal azul é o maior, e o vermelho não passa do verde', () => {
    for (const [name, body] of Object.entries(themes)) {
      const { rgb: [r, g, b], alpha } = token(body, 'accent-bg')
      expect(b, name).toBeGreaterThan(r)
      expect(b, name).toBeGreaterThan(g)
      expect(r, name).toBeLessThanOrEqual(g)
      expect(alpha, name).toBeLessThan(0.2)
    }
  })

  it('o item ativo da árvore e do menu do admin leva a estrela dourada, e não um filete na lateral', () => {
    const star = block(globals, '.admin-nav-active::after')
    expect(globals).toMatch(/\.filetree-node\.active::after,\s*\.admin-nav-active::after \{/)
    expect(prop(star, 'background')).toBe('var(--accent)')
    expect(prop(star, 'clip-path')).toMatch(/^polygon\(/)
    expect(prop(star, 'margin-left')).toBe('auto')
    expect(block(globals, '.filetree-node.active')).not.toMatch(/border-left|box-shadow/)
  })

  // O link da árvore tinha `color: inherit` inline em todo item: a cor do item ativo nunca pegava.
  it('o item ativo da árvore não traz cor inline e diz que é a página aberta', () => {
    const tree = file('components/viewer/SidebarPanel.tsx')
    expect(tree).not.toMatch(/color: 'inherit' \}/)
    expect(tree.match(/aria-current=\{/g)?.length).toBe(4)
    expect(file('components/admin/AdminSidebar.tsx')).toMatch(/aria-current=\{pathname === item\.href \? 'page' : undefined\}/)
  })
})

describe('o céu da lista de vaults', () => {
  const sky = block(globals, '.vault-sky')

  it('é enfeite: não recebe o mouse, some para baixo e é mais leve no claro', () => {
    expect(prop(sky, 'pointer-events')).toBe('none')
    expect(prop(sky, 'overflow')).toBe('hidden')
    expect(prop(sky, 'mask-image')).toMatch(/^linear-gradient\(to bottom, .*transparent 100%\), linear-gradient\(to right, /)
    expect(Number(prop(sky, 'opacity'))).toBeLessThan(1)
    expect(prop(block(globals, '.dark .vault-sky'), 'opacity')).toBe('1')
  })

  it('as cores vêm dos tokens do símbolo e do ouro', () => {
    expect(prop(block(globals, '.vault-sky-star'), 'fill')).toBe('var(--mark-rib-hi)')
    expect(prop(block(globals, '.vault-sky-gold'), 'fill')).toBe('var(--accent)')
    expect(prop(block(globals, '.vault-sky-chart'), 'stroke')).toBe('var(--mark-rib)')
  })
})

// O canto dos controles: retângulo de canto arredondado, como os botões do app. Pílula, só o que é
// redondo por natureza (o giro de espera).
describe('o canto dos controles', () => {
  it('nenhum controle é pílula', () => {
    for (const css of [globals, content]) expect(css).not.toMatch(/border-radius:\s*(?:\d{3,}px|\d{2,}rem)/)
  })

  it('o botão dos comentários e das Propriedades, a barra de filtro e o aviso de página têm 6px', () => {
    expect(prop(block(content, '.vault-comment-btn,\n.vault-properties .vault-prop-btn'), 'border-radius')).toBe('6px')
    for (const selector of ['.dv-filter-add', '.dv-filter-chip', '.dv-filter-search', '.dv-filter-clear', '.page-status-pill']) {
      expect(prop(block(globals, selector), 'border-radius'), selector).toBe('6px')
    }
  })
})
