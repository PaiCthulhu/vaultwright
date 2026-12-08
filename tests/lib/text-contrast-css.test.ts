// Texto na cor de destaque passa em 4,5:1 nos dois temas, com e sem hover. O --accent puro não
// passa como texto no claro (3,4:1 sobre o --bg): o texto usa --accent-text, e o fundo de destaque
// é --accent-strong, com o texto em --on-accent por cima.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { WHITE, block, blocks, content, contrast, globals, over, paint, prop, surfaces, themed, themes, token, type Paint, type RGB } from './contrast-helpers'

const ROOT = process.cwd()

function walk(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : walk(p)
    return /\.(css|tsx?)$/.test(e.name) ? [relative(ROOT, join(ROOT, p)).replace(/\\/g, '/')] : []
  })
}

// O que pinta texto em --accent puro: a propriedade `color` no CSS, a classe do Tailwind e o
// `style` inline no TSX, e uma variável do CSS que vale --accent puro (um alias de tema do
// Obsidian é lido pelo CSS do vault como cor de texto, fundo ou borda: cada uma é conferida).
const PATTERNS: Record<'css' | 'ts', RegExp[]> = {
  css: [/(?<![-\w])color:\s*var\(--accent\)\s*(?=[;}!])/g, /--[\w-]+:\s*var\(--accent\)\s*(?=;)/g],
  ts: [/text-\[var\(--accent\)\]/g, /(?<![-\w])color:\s*['"]var\(--accent\)['"]/g],
}

// Usos legítimos, com o motivo. Cada um ainda tem de existir. Hoje não há nenhum: o alias
// --interactive-accent, que era a exceção, passou a valer --content-accent.
const EXCEPTIONS: { file: string; match: string; why: string }[] = []

describe('texto em --accent puro', () => {
  const found: { file: string; match: string }[] = []
  for (const file of ['app', 'components', 'lib'].flatMap(walk)) {
    const raw = readFileSync(join(ROOT, file), 'utf8')
    const isCss = file.endsWith('.css')
    const text = isCss ? raw.replace(/\/\*[\s\S]*?\*\//g, '') : raw
    for (const re of PATTERNS[isCss ? 'css' : 'ts']) {
      for (const m of text.matchAll(re)) found.push({ file, match: m[0].trim() })
    }
  }
  const allowed = (f: { file: string; match: string }) => EXCEPTIONS.some((e) => e.file === f.file && e.match === f.match)

  it('nenhum, fora das exceções', () => {
    expect(found.filter((f) => !allowed(f))).toEqual([])
  })

  it('cada exceção ainda existe', () => {
    for (const e of EXCEPTIONS) expect(found.some((f) => allowed(f) && f.file === e.file), e.match).toBe(true)
  })
})

type Where = '--bg' | '--bg-secondary' | '--accent-bg sobre --bg' | '--accent-bg sobre --bg-secondary'
const ANY_BG: Where[] = ['--bg', '--bg-secondary']
const ANY_TINT: Where[] = ['--accent-bg sobre --bg', '--accent-bg sobre --bg-secondary']

// Cada regra que pinta texto na cor de destaque e os fundos em que ele aparece.
const ACCENT_TEXT: [css: string, selector: string, on: Where[]][] = [
  [globals, '.vault-pill:hover', ['--bg-secondary']],
  [globals, '.vault-panel-rail:hover .vault-pill', ['--bg-secondary']],
  [globals, '.dv-filter-add', ['--bg-secondary', '--accent-bg sobre --bg-secondary']],
  [globals, '.dv-filter-chip-label', ['--accent-bg sobre --bg-secondary']],
  [globals, '.dv-filter-chip-remove:hover', ['--accent-bg sobre --bg-secondary']],
  [globals, '.dv-filter-search-clear:hover', ['--bg']],
  [globals, '.dv-filter-clear', ['--accent-bg sobre --bg-secondary']],
  [globals, '.dv-table th:hover', ['--bg-secondary']],
  [globals, '.global-graph-close:hover', ANY_TINT],
  [globals, '.global-graph-trigger:hover', ANY_TINT],
  [globals, '.filetree-node.active', ANY_TINT],
  [content, '.vault-comment-action:hover:not(:disabled),\n.vault-comments-more:hover', ['--bg-secondary']],
  [content, '.vault-comments-more', ['--bg-secondary']],
]

// A cor que vale: a do último bloco do seletor que a declara (a mesma especificidade, o último vence).
const color = (css: string, selector: string) =>
  blocks(css, selector).map((body) => prop(body, 'color')).filter(Boolean).pop() ?? ''

describe('texto na cor de destaque', () => {
  it('as regras usam --accent-text, e o hover do "limpar" pinta o fundo de --accent-strong', () => {
    for (const [css, selector] of ACCENT_TEXT) expect(color(css, selector), selector).toBe('var(--accent-text)')
    const clear = block(globals, '.dv-filter-clear:hover')
    expect(prop(clear, 'background')).toBe('var(--accent-strong)')
    expect(prop(clear, 'color')).toBe('var(--on-accent)')
  })

  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, passa em 4,5:1 em cada fundo, em repouso e no hover`, () => {
      const text = token(body, 'accent-text').rgb
      const bg = surfaces(body)
      for (const [, selector, on] of ACCENT_TEXT) {
        for (const where of on) expect(contrast(text, bg[where]), `${selector} sobre ${where}`).toBeGreaterThanOrEqual(4.5)
      }
      expect(contrast(token(body, 'on-accent').rgb, token(body, 'accent-strong').rgb), 'o hover do "limpar"').toBeGreaterThanOrEqual(4.5)
    })
  }
})

// A citação tem o texto na cor do corpo (em --text-muted ficava apagada) e a barra na cor dos links.
// O marca-texto (==texto==) herda a cor do texto: com a citação em --text-muted, o cinza com alpha
// sobre o amarelo dava 3:1 no escuro.
describe('citação e marca-texto', () => {
  const quote = block(globals, '.vault-article blockquote,\n.vault-blockquote')

  it('a citação pinta o texto de --text e a barra de --link', () => {
    expect(prop(quote, 'color')).toBe('var(--text)')
    expect(prop(quote, 'border-left')).toBe('3px solid var(--link)')
  })

  it('o marca-texto herda essa cor, sem regra que o repinte na citação', () => {
    expect(prop(block(content, '.vault-article mark, .vault-callout mark, .canvas-text mark'), 'color')).toBe('inherit')
    expect(content).not.toMatch(/blockquote mark/)
  })

  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, a barra da citação passa em 3:1`, () => {
      for (const where of ANY_BG) expect(contrast(token(body, 'link').rgb, surfaces(body)[where]), where).toBeGreaterThanOrEqual(3)
    })
  }

  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, passa em 4,5:1 sobre o amarelo`, () => {
      const yellow = paint(prop(block(content, '.vault-article mark, .vault-callout mark, .canvas-text mark'), 'background'))
      for (const where of ANY_BG) {
        const mark = over(yellow, surfaces(body)[where])
        expect(contrast(token(body, 'text').rgb, mark), where).toBeGreaterThanOrEqual(4.5)
      }
    })
  }
})

// O título do callout é texto na cor do tipo, sobre o fundo do próprio callout. A cor da borda não
// serve ao texto (no claro, de 1,5 a 3,3:1): o título lê --callout-title, com um tom por tipo e por
// tema, e a borda segue em --callout-accent. O padrão lê os tokens do tema (--link no título,
// --content-accent na borda). A conta resolve a cascata das variáveis como o navegador, a partir do
// próprio CSS, então um tom fraco escrito em hex falha aqui. O `userinput` esconde o texto do título
// (só o ícone fica) e não entra.
describe('título dos callouts', () => {
  type Rule = { selectors: string[]; body: string; order: number }
  // As regras do CSS do conteúdo, na ordem do arquivo (a de dentro de um @media sai sem o @media,
  // e nenhuma regra de callout mora num).
  const RULES: Rule[] = [...content.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m, order) => ({
    selectors: m[1].split(',').map((s) => s.trim()),
    body: m[2],
    order,
  }))

  // Os seletores que alcançam um callout do tipo, com a especificidade de cada um (classes e
  // atributos). O padrão não tem regra própria no escuro: lê os tokens do tema.
  function matching(type: string, dark: boolean): [string, number][] {
    const own = `.vault-callout[data-callout="${type}"]`
    const sel: [string, number][] = [['.vault-callout', 1], [own, 2]]
    if (dark) sel.push([`.dark ${own}`, 3])
    return sel
  }

  // O valor de uma variável num callout do tipo: a declaração do seletor mais específico, a última
  // no empate; um `var()` é resolvido no mesmo callout. A que nenhuma regra de callout declara é um
  // token do tema.
  function custom(name: string, type: string, dark: boolean): string {
    let best: { spec: number; order: number; value: string } | null = null
    for (const r of RULES) {
      const value = prop(r.body, name)
      if (!value) continue
      for (const [s, spec] of matching(type, dark)) {
        if (!r.selectors.includes(s)) continue
        if (!best || spec > best.spec || (spec === best.spec && r.order > best.order)) best = { spec, order: r.order, value }
      }
    }
    if (!best) {
      const fromTheme = prop(themes[dark ? 'escuro' : 'claro'], name) || prop(themes.claro, name)
      if (!fromTheme) throw new Error(`${name} sem valor no callout "${type}"`)
      return fromTheme
    }
    const ref = /^var\((--[\w-]+)\)$/.exec(best.value)
    return ref ? custom(ref[1], type, dark) : best.value
  }

  // A cor do título: a da regra do título, com a variável resolvida no callout.
  function titleColor(type: string, dark: boolean): RGB {
    const raw = prop(block(content, '.vault-callout-title'), 'color')
    const ref = /^var\((--[\w-]+)\)$/.exec(raw)
    return paint(ref ? custom(ref[1], type, dark) : raw).rgb
  }

  // Os tipos com regra no CSS, mais um sem regra (o padrão, que vale para um tipo desconhecido).
  const TYPES = [
    ...new Set([...content.matchAll(/data-callout="([\w-]+)"/g)].map((m) => m[1])),
  ].filter((t) => t !== 'userinput')
  const UNKNOWN = 'tipo-sem-regra'

  it('o título lê --callout-title; a borda segue em --callout-accent; nenhuma outra regra pinta o título', () => {
    expect(TYPES.length).toBeGreaterThan(0)
    expect(TYPES).not.toContain(UNKNOWN)
    expect(prop(block(content, '.vault-callout-title'), 'color')).toBe('var(--callout-title)')
    expect(prop(block(content, '.vault-callout'), 'border-left')).toBe('4px solid var(--callout-accent)')
    const painters = RULES.filter((r) => prop(r.body, 'color') && r.selectors.some((s) => /\.vault-callout-title(?![-\w])/.test(s)))
    expect(painters.map((r) => r.selectors.join(', '))).toEqual(['.vault-callout-title'])
  })

  // O callout pinta o próprio fundo, opaco: dentro de uma citação, de uma coluna ou de uma aba o
  // fundo dele é o mesmo. Só o `userinput` troca o fundo, e ele não tem texto no título.
  it('o fundo do callout é o --bg-secondary do tema, em qualquer contexto', () => {
    expect(prop(block(content, '.vault-callout'), 'background')).toBe('var(--bg-secondary)')
    const paintsCallout = (s: string) => /\.vault-callout(?:\[[^\]]*\])*$/.test(s)
    const grounds = [...RULES, ...[...globals.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      selectors: m[1].split(',').map((s) => s.trim()), body: m[2], order: -1,
    }))]
      .filter((r) => /(?:^|[;\s])background(?:-color)?:/.test(r.body) && r.selectors.some(paintsCallout))
      .map((r) => r.selectors.filter(paintsCallout).join(', '))
    expect(grounds).toEqual(['.vault-callout', '.vault-callout[data-callout="userinput"]'])
    expect([...(globals + content).matchAll(/--bg-secondary\s*:/g)]).toHaveLength(2)
  })

  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, o título de cada tipo passa em 4,5:1 sobre o callout`, () => {
      const dark = name === 'escuro'
      const bg = token(body, 'bg-secondary').rgb
      // Todos de uma vez, para a falha listar cada tipo fraco com a medida.
      const weak = [...TYPES, UNKNOWN]
        .map((type) => [type, contrast(titleColor(type, dark), bg)] as const)
        .filter(([, ratio]) => ratio < 4.5)
        .map(([type, ratio]) => `${type}: ${ratio.toFixed(2)}:1`)
      expect(weak).toEqual([])
    })
  }
})

// O texto colorido do admin e do login: uma classe por cor, com um tom por tema (o `dark:` do
// Tailwind segue a mídia, não a classe `.dark`). No claro, os tons 300 e 400 davam de 1,3 a 2,9:1.
// A classe da cor de destaque lê o --accent-text do tema; as outras têm um tom por tema.
describe('texto colorido do admin', () => {
  const RED_500 = paint('#fb2c36')
  const tint = (p: ReturnType<typeof paint>, alpha: number) => ({ rgb: p.rgb, alpha })
  const HOVER_ROW = paint('rgba(127, 127, 127, 0.06)')

  // Os fundos em que cada classe aparece, montados como o navegador pinta.
  function grounds(body: string): Record<string, Record<string, RGB>> {
    const bg = token(body, 'bg').rgb
    const bg2 = token(body, 'bg-secondary').rgb
    const accentBg = token(body, 'accent-bg')
    // A linha da tabela: em repouso, selecionada (uma parte do --accent-bg) e no hover.
    const part = /^color-mix\(in srgb, var\(--accent-bg\) ([\d.]+)%, transparent\)$/.exec(prop(block(globals, '.admin-row-selected'), 'background'))
    if (!part) throw new Error('a linha selecionada mudou de forma')
    const selected: Paint = { rgb: accentBg.rgb, alpha: accentBg.alpha * Number(part[1]) / 100 }
    const rows = { '--bg': bg, 'linha selecionada': over(selected, bg), 'linha no hover': over(HOVER_ROW, bg) }
    const tinted = (under: Record<string, RGB>) =>
      Object.fromEntries(Object.entries(under).map(([k, v]) => [`--accent-bg sobre ${k}`, over(accentBg, v)]))
    const red = (alpha: number, under: Record<string, RGB>) =>
      Object.fromEntries(Object.entries(under).map(([k, v]) => [`red-500/${alpha * 100} sobre ${k}`, over(tint(RED_500, alpha), v)]))
    return {
      // O ativo da barra lateral (sobre --bg-secondary), o selo "Admin" e os chips de vault da
      // tabela (sobre a linha, em qualquer estado dela).
      '.admin-accent-text': { ...tinted({ '--bg-secondary': bg2 }), ...tinted(rows) },
      // "Gerar build de todos" (linha sobre --bg) e o rebuild do painel (--bg-secondary).
      '.admin-ok-text': { '--bg': bg, '--bg-secondary': bg2 },
      // Os mesmos, mais o erro do login (red-500/10 sobre --bg-secondary).
      '.admin-error-text': { '--bg': bg, '--bg-secondary': bg2, ...red(0.1, { '--bg-secondary': bg2 }) },
      // O Excluir dos painéis, em repouso e no hover.
      '.admin-danger-text': { ...red(0.15, { '--bg-secondary': bg2 }), ...red(0.25, { '--bg-secondary': bg2 }) },
    }
  }

  // O tom de cada classe no tema: o do `.dark`, quando há, senão o do claro.
  const shade = (cls: string, dark: boolean) => (dark && color(globals, `.dark ${cls}`)) || color(globals, cls)

  it('a classe da cor de destaque lê o token; no escuro, as outras têm o tom claro do Tailwind', () => {
    expect(color(globals, '.admin-accent-text')).toBe('var(--accent-text)')
    expect(color(globals, '.dark .admin-accent-text')).toBe('')
    const DARK: Record<string, string> = {
      '.admin-ok-text': '#00d492', // emerald-400
      '.admin-error-text': '#ff6467', // red-400
      '.admin-danger-text': '#ffa2a2', // red-300
    }
    for (const [cls, hex] of Object.entries(DARK)) expect(color(globals, `.dark ${cls}`), cls).toBe(hex)
  })

  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, cada classe passa em 4,5:1 em cada fundo em que aparece`, () => {
      const weak: string[] = []
      for (const [cls, under] of Object.entries(grounds(body))) {
        const text = themed(shade(cls, name === 'escuro'), body).rgb
        for (const [where, rgb] of Object.entries(under)) {
          const ratio = contrast(text, rgb)
          if (ratio < 4.5) weak.push(`${cls} sobre ${where}: ${ratio.toFixed(2)}:1`)
        }
      }
      expect(weak).toEqual([])
    })
  }

  it('a linha da tabela mostra o foco do teclado', () => {
    expect(prop(block(globals, '.admin-row:focus-visible'), 'outline')).toMatch(/^2px solid /)
  })
})

// O "Abrir" do cartão de vault (no cartão de --bg-secondary): um lilás claro fixo dava 1,8:1 no
// claro. Lê --accent-text nos dois temas.
describe('o "Abrir" do cartão de vault', () => {
  const REST = block(globals, '.vault-card-open')
  const LIT = block(globals, '.vault-card:focus-visible .vault-card-open')

  // Com tinta dourada translúcida o botão ficava malva sobre o azul do cartão: em repouso é só
  // contorno, e o cartão sob o mouse ou o foco o enche de ouro, como o botão primário.
  it('em repouso é contorno, sem tinta; com o mouse ou o foco no cartão, enche de ouro', () => {
    expect(prop(REST, 'color')).toBe('var(--accent-text)')
    expect(prop(REST, 'background')).toBe('transparent')
    expect(prop(REST, 'border')).toBe('1px solid var(--accent)')
    expect(color(globals, '.dark .vault-card-open')).toBe('')
    expect(globals).toMatch(/\.vault-card:hover \.vault-card-open,\s*\.vault-card:focus-visible \.vault-card-open \{/)
    expect(prop(LIT, 'background')).toBe('var(--accent-strong)')
    expect(prop(LIT, 'color')).toBe('var(--on-accent)')
    const card = readFileSync(join(ROOT, 'components/vault-list/VaultCard.tsx'), 'utf8')
    expect(card).toContain('vault-card group')
    expect(card).not.toContain('accent-bg')
  })

  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, o texto passa em 4,5:1 e o contorno em 3:1, em repouso e aceso`, () => {
      const ground = token(body, 'bg-secondary').rgb
      expect(contrast(token(body, 'accent-text').rgb, ground)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(token(body, 'accent').rgb, ground)).toBeGreaterThanOrEqual(3)
      expect(contrast(token(body, 'on-accent').rgb, token(body, 'accent-strong').rgb)).toBeGreaterThanOrEqual(4.5)
    })
  }
})

// O horário do último build fica sobre a capa. O degradê sozinho (`text-white/35`) dava 3:1 sem
// capa, e numa capa clara nem o branco puro passava no alto das letras: o texto vai numa pílula na
// cor do degradê. O pior caso é a capa branca sem o degradê (ele só escurece).
describe('o horário do cartão de vault', () => {
  it('passa em 4,5:1 na pílula, sobre qualquer capa', () => {
    const body = block(globals, '.vault-card-built')
    // A pílula é a noite da marca (--night-rgb, igual nos dois temas) com alpha.
    const night = /--night-rgb:\s*(\d+) (\d+) (\d+);/.exec(themes.claro)
    const alpha = /^rgb\(var\(--night-rgb\) \/ ([\d.]+)\)$/.exec(prop(body, 'background'))
    expect([night, alpha].every(Boolean), 'a pílula mudou de forma').toBe(true)
    const pill = paint(`rgba(${night![1]}, ${night![2]}, ${night![3]}, ${alpha![1]})`)
    const text = paint(prop(body, 'color'))
    for (const [where, under] of [['capa branca', WHITE], ['capa preta', [0, 0, 0] as RGB]] as const) {
      const ground = over(pill, under)
      expect(contrast(over(text, ground), ground), where).toBeGreaterThanOrEqual(4.5)
    }
  })
})

// A frase sob o título do login fica no painel da constelação, a noite da marca nos dois temas
// (`.brand-night`): um branco a 38% dava 3,45:1. O nome e a frase leem as cores dessa classe.
describe('a frase do login', () => {
  it('passa em 4,5:1 sobre o painel escuro', () => {
    const page = readFileSync(join(ROOT, 'app/(auth)/login/page.tsx'), 'utf8')
    expect(page).toMatch(/className="brand-night [^"]*sm:flex/)
    expect(page).toMatch(/className="brand-night-dim [^"]*">\s*\{t\('login\.tagline'\)\}/)
    const night = block(globals, '.brand-night')
    const bg = paint(prop(night, 'background')).rgb
    expect(contrast(paint(prop(night, 'color')).rgb, bg), 'o nome').toBeGreaterThanOrEqual(4.5)
    const dim = paint(prop(block(globals, '.brand-night-dim'), 'color'))
    expect(contrast(over(dim, bg), bg), 'a frase').toBeGreaterThanOrEqual(4.5)
  })
})
