// Texto na cor de destaque passa em 4,5:1 nos dois temas, com e sem hover. O --accent puro não
// passa como texto (4,47:1 sobre o --bg claro, 4,26:1 sobre o escuro): o texto usa --accent-text,
// e o fundo do hover com texto branco usa --accent-strong.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { WHITE, block, blocks, content, contrast, globals, over, paint, prop, surfaces, themes, token, type RGB } from './contrast-helpers'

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

// Usos legítimos, com o motivo. Cada um ainda tem de existir.
const EXCEPTIONS: { file: string; match: string; why: string }[] = [
  {
    file: 'app/globals.css',
    match: '--interactive-accent: var(--accent)',
    why: 'é fundo (o botão de destaque do Obsidian); o texto em cima dele é do CSS do vault',
  },
]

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
    expect(prop(clear, 'color')).toBe('#fff')
  })

  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, passa em 4,5:1 em cada fundo, em repouso e no hover`, () => {
      const text = token(body, 'accent-text').rgb
      const bg = surfaces(body)
      for (const [, selector, on] of ACCENT_TEXT) {
        for (const where of on) expect(contrast(text, bg[where]), `${selector} sobre ${where}`).toBeGreaterThanOrEqual(4.5)
      }
      expect(contrast(WHITE, token(body, 'accent-strong').rgb), 'o hover do "limpar"').toBeGreaterThanOrEqual(4.5)
    })
  }
})

// O marca-texto (==texto==) herda a cor do texto; numa citação, o --text-muted com alpha sobre o
// amarelo dava 3:1 no escuro. Na citação, o texto marcado é --text.
describe('marca-texto numa citação', () => {
  it('a regra pinta o texto marcado de --text', () => {
    expect(prop(block(content, '.vault-article blockquote mark, .vault-blockquote mark'), 'color')).toBe('var(--text)')
  })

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

// O texto colorido do admin e do login: uma classe por cor, com um tom por tema (o `dark:` do
// Tailwind segue a mídia, não a classe `.dark`). No claro, os tons 300 e 400 davam de 1,3 a 2,9:1;
// no escuro, cada classe repete o tom do Tailwind que estava lá.
describe('texto colorido do admin', () => {
  const INDIGO_500 = paint('#615fff')
  const RED_500 = paint('#fb2c36')
  const tint = (p: ReturnType<typeof paint>, alpha: number) => ({ rgb: p.rgb, alpha })
  const SELECTED_ROW = paint('rgba(99, 102, 241, 0.1)')
  const HOVER_ROW = paint('rgba(127, 127, 127, 0.06)')

  // Os fundos em que cada classe aparece, montados como o navegador pinta.
  function grounds(body: string): Record<string, Record<string, RGB>> {
    const bg = token(body, 'bg').rgb
    const bg2 = token(body, 'bg-secondary').rgb
    const rows = { '--bg': bg, 'linha selecionada': over(SELECTED_ROW, bg), 'linha no hover': over(HOVER_ROW, bg) }
    const on = (alpha: number, under: Record<string, RGB>, color = INDIGO_500) =>
      Object.fromEntries(Object.entries(under).map(([k, v]) => [`${color === RED_500 ? 'red' : 'indigo'}-500/${alpha * 100} sobre ${k}`, over(tint(color, alpha), v)]))
    return {
      // O ativo da barra lateral, o selo "Admin" e os chips de vault da tabela.
      '.admin-indigo-text': { ...on(0.18, { '--bg-secondary': bg2 }), ...on(0.2, rows), ...on(0.12, rows) },
      // "Gerar build de todos" (linha sobre --bg) e o rebuild do painel (--bg-secondary).
      '.admin-ok-text': { '--bg': bg, '--bg-secondary': bg2 },
      // Os mesmos, mais o erro do login (red-500/10 sobre --bg-secondary).
      '.admin-error-text': { '--bg': bg, '--bg-secondary': bg2, ...on(0.1, { '--bg-secondary': bg2 }, RED_500) },
      // O Excluir dos painéis, em repouso e no hover.
      '.admin-danger-text': { ...on(0.15, { '--bg-secondary': bg2 }, RED_500), ...on(0.25, { '--bg-secondary': bg2 }, RED_500) },
    }
  }

  const DARK_AS_BEFORE: Record<string, string> = {
    '.admin-indigo-text': '#a3b3ff', // indigo-300
    '.admin-ok-text': '#00d492', // emerald-400
    '.admin-error-text': '#ff6467', // red-400
    '.admin-danger-text': '#ffa2a2', // red-300
  }

  it('no escuro, cada classe tem o tom de antes', () => {
    for (const [cls, hex] of Object.entries(DARK_AS_BEFORE)) expect(color(globals, `.dark ${cls}`), cls).toBe(hex)
  })

  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, cada classe passa em 4,5:1 em cada fundo em que aparece`, () => {
      const prefix = name === 'escuro' ? '.dark ' : ''
      for (const [cls, under] of Object.entries(grounds(body))) {
        const text = paint(color(globals, prefix + cls)).rgb
        for (const [where, rgb] of Object.entries(under)) {
          expect(contrast(text, rgb), `${prefix}${cls} sobre ${where}`).toBeGreaterThanOrEqual(4.5)
        }
      }
    })
  }

  it('a linha da tabela mostra o foco do teclado', () => {
    expect(prop(block(globals, '.admin-row:focus-visible'), 'outline')).toMatch(/^2px solid /)
  })
})

// O "Abrir" do cartão de vault (sobre --accent-bg, no cartão de --bg-secondary): o lilás claro de
// antes dava 1,8:1 no claro. No claro, --accent-text; no escuro, o lilás de antes.
describe('o "Abrir" do cartão de vault', () => {
  it('usa --accent-text no claro e o lilás de antes no escuro', () => {
    expect(color(globals, '.vault-card-open')).toBe('var(--accent-text)')
    expect(color(globals, '.dark .vault-card-open')).toBe('rgb(165, 168, 255)')
  })

  for (const [name, body] of Object.entries(themes)) {
    it(`no tema ${name}, passa em 4,5:1`, () => {
      const raw = name === 'escuro' ? color(globals, '.dark .vault-card-open') : 'var(--accent-text)'
      const text = raw === 'var(--accent-text)' ? token(body, 'accent-text').rgb : paint(raw).rgb
      expect(contrast(text, surfaces(body)['--accent-bg sobre --bg-secondary'])).toBeGreaterThanOrEqual(4.5)
    })
  }
})

// O horário do último build fica sobre a capa. O degradê sozinho (`text-white/35`) dava 3:1 sem
// capa, e numa capa clara nem o branco puro passava no alto das letras: o texto vai numa pílula na
// cor do degradê. O pior caso é a capa branca sem o degradê (ele só escurece).
describe('o horário do cartão de vault', () => {
  it('passa em 4,5:1 na pílula, sobre qualquer capa', () => {
    const body = block(globals, '.vault-card-built')
    const pill = paint(prop(body, 'background'))
    const text = paint(prop(body, 'color'))
    for (const [where, under] of [['capa branca', WHITE], ['capa preta', [0, 0, 0] as RGB]] as const) {
      const ground = over(pill, under)
      expect(contrast(over(text, ground), ground), where).toBeGreaterThanOrEqual(4.5)
    }
  })
})

// A frase sob o título do login fica no painel da constelação, escuro nos dois temas: o
// `text-white/38` de antes dava 3,45:1.
describe('a frase do login', () => {
  it('passa em 4,5:1 sobre o painel escuro', () => {
    const page = readFileSync(join(ROOT, 'app/(auth)/login/page.tsx'), 'utf8')
    const panel = /bg-\[(#[0-9a-f]{6})\][^"]*sm:flex/.exec(page)?.[1]
    const alpha = /text-white\/(\d+)">\s*\{t\('login\.tagline'\)\}/.exec(page)?.[1]
    expect([panel, alpha].every(Boolean), 'o painel e a frase mudaram de forma').toBe(true)
    const bg = paint(panel!).rgb
    expect(contrast(over({ rgb: WHITE, alpha: Number(alpha) / 100 }, bg), bg)).toBeGreaterThanOrEqual(4.5)
  })
})
