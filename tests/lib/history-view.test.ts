import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { renderVersion, versionChanges } from '@/lib/history-view'
import { parseHtmlSegments } from '@/lib/parse-html-segments'
import { buildVault } from '@/builder/pipeline'
import { COMMENTS_MARKER } from '@/builder/comments'
import { PROPERTIES_MARKER } from '@/builder/plugins/properties'
import { executeDQL, executeDataviewJS } from '@/builder/plugins/dataview'
import { MAX_FRONTMATTER_CHARS, MAX_FRONTMATTER_ALIASES } from '@/builder/frontmatter'
import type { PageMeta } from '@/builder/types'
import type { VaultConfig } from '@/types'

vi.mock('@/builder/plugins/dataview', async importOriginal => {
  const real = await importOriginal<typeof import('@/builder/plugins/dataview')>()
  return { ...real, executeDQL: vi.fn(real.executeDQL), executeDataviewJS: vi.fn(real.executeDataviewJS) }
})

const buf = (s: string) => Buffer.from(s, 'utf8')
const fm = (yaml: string, body = 'corpo\n') => buf(`---\n${yaml}\n---\n${body}`)
const at = (bytes: Buffer | null, p = 'Notas/A') => ({ path: p, bytes })
const changes = (before: Buffer | null, after: Buffer | null) => versionChanges(at(before), at(after))

describe('versionChanges', () => {
  it('criada, recriada depois de apagada, e apagada', () => {
    expect(versionChanges(null, at(buf('x')))).toEqual([{ kind: 'created' }])
    expect(changes(null, buf('x'))).toEqual([{ kind: 'created' }])
    expect(changes(buf('x'), null)).toEqual([{ kind: 'deleted' }])
  })

  it('renomeada, só o caminho ou junto com o corpo', () => {
    expect(versionChanges(at(buf('x'), 'Notas/B'), at(buf('x')))).toEqual([{ kind: 'renamed', from: 'Notas/B' }])
    expect(versionChanges(at(buf('x'), 'notas/a'), at(buf('y')))).toEqual([{ kind: 'renamed', from: 'notas/a' }, { kind: 'body' }])
  })

  it('texto alterado, com ou sem frontmatter', () => {
    expect(changes(buf('a'), buf('b'))).toEqual([{ kind: 'body' }])
    expect(changes(fm('s: 1', 'a'), fm('s: 1', 'b'))).toEqual([{ kind: 'body' }])
  })

  it('propriedade trocada, criada, tirada e esvaziada', () => {
    expect(changes(fm('status: A\nvelha: x\nnota: 5'), fm('status: B\nnova:\nnota:'))).toEqual([
      { kind: 'property', key: 'status', before: 'A', after: 'B' },
      { kind: 'property', key: 'nova', before: null, after: '' },
      { kind: 'property', key: 'nota', before: '5', after: '' },
      { kind: 'property', key: 'velha', before: 'x', after: null },
    ])
  })

  it('os valores como texto: lista, data, checkbox e objeto', () => {
    expect(changes(
      fm('l: [a, b]\nd: 2026-01-02\nh: 2026-01-02T10:30\nc: true\no: {x: 1}'),
      fm('l: [a]\nd: 2026-01-03\nh: 2026-01-02T10:31\nc: false\no: {x: 2}'),
    )).toEqual([
      { kind: 'property', key: 'l', before: 'a, b', after: 'a' },
      { kind: 'property', key: 'd', before: '02/01/2026', after: '03/01/2026' },
      { kind: 'property', key: 'h', before: '02/01/2026 10:30', after: '02/01/2026 10:31' },
      { kind: 'property', key: 'c', before: 'true', after: 'false' },
      { kind: 'property', key: 'o', before: '{"x":1}', after: '{"x":2}' },
    ])
  })

  it('não é mudança: ordem das chaves, estilo do YAML, CRLF, BOM e forma do acento', () => {
    expect(changes(fm('a: 1\nb: {x: 1, y: 2}'), fm('b: {y: 2, x: 1}\na: 1'))).toEqual([])
    expect(changes(fm('a: x\nl: [p, q]\nv:'), fm('a: "x"\nl:\n  - p\n  - q\nv: ""'))).toEqual([])
    expect(changes(fm('a: x', 'um\ndois\n'), buf('\uFEFF---\r\na: x\r\n---\r\num\r\ndois\r\n'))).toEqual([])
    const text = 'situação: ação\nl: [é]'
    expect(changes(fm(text.normalize('NFC'), 'coração'), fm(text.normalize('NFD'), 'coração'.normalize('NFD')))).toEqual([])
    expect(versionChanges(at(buf('x'), 'Ação'.normalize('NFD')), at(buf('x'), 'Ação'.normalize('NFC')))).toEqual([])
  })

  it('data e hora se comparam inteiras, com os segundos no texto só quando são eles que mudam', () => {
    const one = (before: string, after: string) => changes(fm(`d: ${before}`), fm(`d: ${after}`))
    const diff = [{ kind: 'property', key: 'd', before: '02/01/2026 10:30:15', after: '02/01/2026 10:30:45' }]
    const a = '2026-01-02T10:30:15'
    const b = '2026-01-02T10:30:45'
    for (const q of ['', '"']) for (const r of ['', '"']) {
      expect(one(q + a + q, r + b + r)).toEqual(diff)
      expect(one(q + a + q, r + a + r)).toEqual([])
    }
    expect(one(a, `${a}.250`)).toEqual([{ ...diff[0], after: '02/01/2026 10:30:15.250' }])
    expect(one(`[${a}]`, `[${b}]`)).toEqual([{ ...diff[0] }])
    expect(one(`{x: ${a}}`, `{x: ${b}}`)).toHaveLength(1)
    expect(one(a, '2026-01-02T10:31:15')).toEqual([{ kind: 'property', key: 'd', before: '02/01/2026 10:30', after: '02/01/2026 10:31' }])
    // O app lê a primeira como data e a segunda como data e hora.
    expect(one('2026-01-02', '"2026-01-02T00:00"')).toEqual([{ kind: 'property', key: 'd', before: '02/01/2026', after: '02/01/2026 00:00' }])
  })

  it('mudança só de tipo ou de forma sai com textos diferentes', () => {
    const texts = (before: string, after: string) =>
      changes(fm(`d: ${before}`), fm(`d: ${after}`)).map(c => (c.kind === 'property' ? [c.before, c.after] : c))
    expect(texts('5', '"5"')).toEqual([['5', '"5"']])
    expect(texts('"true"', 'true')).toEqual([['"true"', 'true']])
    expect(texts('a', '[a]')).toEqual([['"a"', '["a"]']])
    expect(texts('["a, b"]', '[a, b]')).toEqual([['["a, b"]', '["a", "b"]']])
    expect(texts('[5]', '["5"]')).toEqual([['[5]', '["5"]']])
    expect(texts('', '[null]')).toEqual([['', '[null]']])
  })

  it('espaço e linha em branco nas pontas do corpo contam', () => {
    expect(changes(fm('a: 1', 'x\n'), fm('a: 1', 'x\n\n'))).toEqual([{ kind: 'body' }])
    expect(changes(fm('a: 1', 'x'), fm('a: 1', '    x'))).toEqual([{ kind: 'body' }])
  })

  it('chaves que só diferem na caixa são duas chaves', () => {
    expect(changes(fm('Status: A'), fm('status: A'))).toEqual([
      { kind: 'property', key: 'status', before: null, after: 'A' },
      { kind: 'property', key: 'Status', before: 'A', after: null },
    ])
  })

  it('frontmatter ilegível ou fora de UTF-8: só o texto se compara', () => {
    expect(changes(fm('a: 1'), fm('a: ['))).toEqual([{ kind: 'body' }])
    expect(changes(fm('a: ['), fm('a: ['))).toEqual([])
    expect(changes(Buffer.from([0xe9]), Buffer.from([0xea]))).toEqual([{ kind: 'body' }])
    expect(changes(Buffer.from([0xe9]), Buffer.from([0xe9]))).toEqual([])
  })

  it('a chave __proto__ é uma chave comum', () => {
    expect(changes(fm('__proto__: a'), fm('__proto__: b'))).toEqual([{ kind: 'property', key: '__proto__', before: 'a', after: 'b' }])
    expect(changes(fm('x: 1'), fm('x: 1\n__proto__: b'))).toEqual([{ kind: 'property', key: '__proto__', before: null, after: 'b' }])
    expect(changes(fm('x: 1'), fm('x: 1\nconstructor: b'))).toEqual([{ kind: 'property', key: 'constructor', before: null, after: 'b' }])
  })
})

describe('renderVersion', () => {
  let TMP: string
  let vault: VaultConfig

  const write = (rel: string, content: string | Buffer) => {
    const f = path.join(TMP, 'vault', rel)
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, content)
  }
  const page = (p: string) =>
    JSON.parse(fs.readFileSync(path.join(TMP, 'data', 'v', 'pages', `${p}.json`), 'utf-8')) as PageMeta
  const build = () => buildVault(vault, { dataRoot: path.join(TMP, 'data') })

  beforeEach(() => {
    TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'history-view-'))
    vault = {
      slug: 'v', name: 'V', path: path.join(TMP, 'vault'), description: '', homePage: '', coverImage: null,
    }
    write('Pasta/Alvo.md', 'alvo\n')
    write('Imagens/capa.png', 'x')
    vi.spyOn(process, 'cwd').mockReturnValue(TMP)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    vi.mocked(executeDQL).mockClear()
    vi.mocked(executeDataviewJS).mockClear()
    delete (globalThis as { __ran?: unknown }).__ran
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(TMP, { recursive: true, force: true })
  })

  const NOTE = [
    '---', 'nome: Meu título', 'cover: capa.png', 'cover_y: 20%', 'ref: "[[Alvo]]"', 'tags: [a, b]', '---',
    '# Meu título', '', 'Ver [[Alvo|o alvo]] e [[Nada]].', '', '> [!info] Aviso', '> texto **forte**', '',
    '![[capa.png|legenda]]', '',
  ].join('\n')

  it.each([
    ['com banner', NOTE],
    ['sem banner, em CRLF e com BOM', '\uFEFF' + NOTE.replace(/cover.*\n/g, '').replace(/\n/g, '\r\n')],
    ['sem frontmatter', '# Outro\n\n[[Alvo]]\n'],
  ])('dá o mesmo que o build: %s', async (_, text) => {
    vault.titleProperty = 'nome'
    write('Notas/A.md', text)
    await build()
    const built = page('Notas/A')
    const v = await renderVersion(vault, 'Notas/A', buf(text), null)
    expect(v.html).toBe(built.html.replace(COMMENTS_MARKER, ''))
    expect(v.properties).toEqual(built.properties ?? [])
    expect(v).toMatchObject({ title: built.title, css: '', removed: [], raw: null })
  })

  it('usa a visão da base da nota no último build, e a chave tirada não aparece também como ausente', async () => {
    write('Base.base', 'filters: file.inFolder("Fichas")\nviews: []\n')
    write('.vaultwright/properties.json', JSON.stringify({
      version: 2,
      bases: { 'Base.base': {
        order: ['status', 'site'],
        properties: {
          status: { format: 'select', options: [{ name: 'A', color: 'red' }], visibility: 'hide' },
          site: { format: 'url' },
          nota: {},
        },
      } },
    }))
    write('Fichas/F.md', '---\nx: 1\nstatus: A\nNota: 7\n---\ncorpo\n')
    await build()
    const built = page('Fichas/F')
    expect(built.base).toBe('Base.base')
    const same = await renderVersion(vault, 'Fichas/F', fs.readFileSync(path.join(vault.path, 'Fichas/F.md')), null)
    expect(same.properties).toEqual(built.properties)
    expect(same.properties.map(p => p.key)).toEqual(['status', 'site', 'x', 'Nota'])

    const old = await renderVersion(vault, 'Fichas/F', fm('x: 1'), fm('x: 1\nstatus: A'))
    expect(old.properties.map(p => p.key)).toEqual(['site', 'x', 'nota'])
    expect(old.removed).toEqual([{ key: 'status', html: built.properties!.find(p => p.key === 'status')!.html, visibility: 'hide' }])

    // O tipo da linha ausente vem da linha do build, em qualquer grafia da chave.
    const missing = await renderVersion(vault, 'Fichas/F', fm('x: 1'), null)
    expect(missing.properties.find(p => p.key === 'nota')).toMatchObject({ missing: true, type: 'number' })
  })

  it('marca o que mudou, com o valor de antes', async () => {
    const v = await renderVersion(
      vault, 'Notas/A', fm('igual: x\nstatus: B\nnova: n\ncheia: c'), fm('cheia:\nstatus: A\nigual: x\nfoi: "[[Alvo]]"'),
    )
    const marks = v.properties.map(p => [p.key, p.changed, p.beforeHtml])
    expect(marks).toEqual([
      ['igual', undefined, undefined], ['status', true, 'A'], ['nova', true, null], ['cheia', true, ''],
    ])
    expect(Object.hasOwn(v.properties[0], 'changed')).toBe(false)
    expect(Object.hasOwn(v.properties[0], 'beforeHtml')).toBe(false)
    expect(v.removed).toEqual([{ key: 'foi', html: '<a href="/vault/v/Pasta/Alvo">Alvo</a>' }])
  })

  it('quando a linha mostra o mesmo antes e depois, o valor de antes diz a diferença', async () => {
    const v = await renderVersion(
      vault, 'Notas/A', fm('d: 2026-01-02T10:30:45\nn: 5'), fm('d: 2026-01-02T10:30:15\nn: "5"'),
    )
    expect(v.properties.map(p => [p.html, p.changed, p.beforeHtml])).toEqual([
      ['02/01/2026 10:30', true, '02/01/2026 10:30:15'], ['5', true, '&quot;5&quot;'],
    ])
  })

  // Cada nível cita o anterior 9 vezes: 9^12 itens num frontmatter de poucas centenas de bytes.
  const BOMB = ['a0: &a0 [x]', ...Array.from({ length: 12 }, (_, i) => `a${i + 1}: &a${i + 1} [${Array(9).fill(`*a${i}`).join(', ')}]`)].join('\n')

  it.each([
    ['aliases aninhados', BOMB],
    ['um texto grande citado muitas vezes', `t: &t "${'x'.repeat(20_000)}"\nl: [${Array(500).fill('*t').join(', ')}]`],
  ])('expansão do YAML acima do limite é texto cru: %s', async (_, yaml) => {
    const started = performance.now()
    const bomb = fm(yaml)
    const v = await renderVersion(vault, 'Notas/A', bomb, fm('a: 1'))
    expect(v).toMatchObject({ html: '', properties: [], removed: [], raw: bomb.toString('utf8') })
    const next = await renderVersion(vault, 'Notas/A', fm('a: 1'), bomb)
    expect(next.properties.map(p => p.changed)).toEqual([undefined])
    expect(next.removed).toEqual([])
    expect(changes(bomb, fm('a: 1'))).toEqual([{ kind: 'body' }])
    expect(changes(fm('a: 1'), bomb)).toEqual([{ kind: 'body' }])
    expect(performance.now() - started).toBeLessThan(2000)
  })

  const KINDS = ['merge', 'nested-merge', 'alias-key', 'date-key']
  const heavy = (kind: string, size: number, tokens: number) => {
    // O cwd do processo de teste, não o `process.cwd` trocado pelo teste.
    const root = path.join(import.meta.dirname, '..', '..')
    const out = execFileSync(
      process.execPath,
      ['--max-old-space-size=512', '--import', 'tsx', path.join('tests', 'lib', 'history-view-heavy.ts'),
        vault.path, kind, String(size), String(tokens)],
      { cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: 30_000 },
    )
    return JSON.parse(out) as { ms: number; chars: number; raw: boolean; marks: number; changes: string[] }
  }

  // Sem a recusa antes do parser, estas cargas derrubam o processo ou o prendem por muitos segundos.
  it.each(KINDS)('carga pesada que o parser expandiria sai como texto cru, com 512 MB: %s', kind => {
    // A fusão aninhada com mais níveis só estouraria a pilha, que é um erro comum.
    const r = heavy(kind, 260_000, kind === 'nested-merge' ? 600 : 4_000)
    expect(r).toMatchObject({ raw: true, marks: 0, changes: ['body'] })
    expect(r.chars).toBeGreaterThan(237_000)
    expect(r.ms).toBeLessThan(1_000)
  }, 60_000)

  // Dentro do limite de tamanho: só a contagem dos aliases e a diretiva as pegam.
  it.each([['nbsp-key', 57_000, 12_000], ['tag-directive', 65_000, 1_200]] as const)(
    'carga escrita para escapar da contagem sai como texto cru, com 512 MB: %s', (kind, size, tokens) => {
      const r = heavy(kind, size, tokens)
      expect(r).toMatchObject({ raw: true, marks: 0, changes: ['body'] })
      expect(r.chars).toBeLessThan(MAX_FRONTMATTER_CHARS)
      expect(r.ms).toBeLessThan(1_000)
    }, 60_000)

  // São 3 leituras do frontmatter pesado; a pior levou 0,15 s cada uma ao medir.
  it.each(KINDS)('logo abaixo dos limites, a pior carga continua barata: %s', kind => {
    const r = heavy(kind, MAX_FRONTMATTER_CHARS - 200, MAX_FRONTMATTER_ALIASES)
    expect(r.chars).toBeLessThanOrEqual(MAX_FRONTMATTER_CHARS)
    expect(r.chars).toBeGreaterThan(MAX_FRONTMATTER_CHARS * 0.9)
    expect(r.ms).toBeLessThan(10_000)
  }, 60_000)

  it('alias comum continua lido', async () => {
    const v = await renderVersion(vault, 'Notas/A', fm('a: &x [p, q]\nb: *x'), null)
    expect(v.properties.map(p => p.value)).toEqual([['p', 'q'], ['p', 'q']])
  })

  it('imagem nunca aponta para fora de /vault-assets/<slug>/', async () => {
    const img = (n: number) => `"../../api/x${n}.png"`
    const v = await renderVersion(
      vault, 'Notas/A',
      fm(`cover: ${img(1)}\nt: ${img(2)}\nl: [${img(3)}]`, '![[../../api/x4.png]]\n'),
      fm(`t: ${img(5)}\nl: [${img(6)}]\nr: ${img(7)}`),
    )
    const all = [v.html, ...v.properties.flatMap(p => [p.html, p.beforeHtml]), ...v.removed.map(r => r.html)].join('\n')
    const urls = [...all.matchAll(/(?:src="|url\(')([^"')]*)/g)].map(m => m[1])
    expect(urls.sort()).toEqual([1, 2, 3, 4, 5, 6, 7].map(n => `/vault-assets/v/api/x${n}.png`))
  })

  it('só com propriedade tirada, o lugar do bloco existe; chave escondida não aparece', async () => {
    const v = await renderVersion(vault, 'Notas/A', buf('corpo\n'), fm('a: 1\ncover: capa.png'))
    expect(v.removed).toEqual([{ key: 'a', html: '1' }])
    expect(parseHtmlSegments(v.html, { properties: true }).map(s => s.type)).toContain('properties')
    expect((await renderVersion(vault, 'Notas/A', buf('corpo\n'), fm('cover: capa.png'))).html).not.toContain(PROPERTIES_MARKER)
  })

  it('versão anterior ilegível não marca nada', async () => {
    for (const prev of [fm('a: ['), Buffer.from([0xe9]), null]) {
      const v = await renderVersion(vault, 'Notas/A', fm('a: 1'), prev)
      expect(v.properties.map(p => p.changed)).toEqual([undefined])
      expect(v.removed).toEqual([])
    }
  })

  it('valor com HTML sai escapado em html, beforeHtml e removed', async () => {
    const evil = (n: number) => `"<img src=x onerror=alert(${n})>"`
    const v = await renderVersion(
      vault, 'Notas/A',
      fm(`t: ${evil(1)}\nl: [${evil(2)}]`), fm(`t: ${evil(3)}\nl: [${evil(4)}]\nr: ${evil(5)}`),
    )
    const htmls = [...v.properties.flatMap(p => [p.html, p.beforeHtml]), ...v.removed.map(r => r.html)]
    expect(htmls).toHaveLength(5)
    for (const h of htmls) {
      expect(h).toContain('&lt;img')
      expect(h).not.toContain('<img')
    }
  })

  it('o título sai escapado no HTML', async () => {
    vault.titleProperty = 'nome'
    const v = await renderVersion(vault, 'Notas/A', fm('nome: "<img onerror=x>"'), null)
    expect(v.title).toBe('<img onerror=x>')
    expect(v.html).toContain('&lt;img onerror=x>')
    expect(v.html).not.toContain('<img')
  })

  it.each([
    ['---js', '---js\n{ a: (globalThis.__ran = true) }\n---\ncorpo <b>\n'],
    ['---javascript', '---javascript\nglobalThis.__ran = true\n---\ncorpo\n'],
    ['YAML quebrado', '---\na: [\n---\n# T\n'],
    ['frontmatter que não é mapa', '---\n- a\n---\ncorpo\n'],
    ['alias que aponta para si mesmo', '---\na: &x [*x]\n---\ncorpo\n'],
  ])('texto cru, sem rodar nada: %s', async (_, text) => {
    const v = await renderVersion(vault, 'Notas/A', buf(text), fm('a: 1'))
    expect(v).toEqual({ title: 'A', html: '', css: '', properties: [], removed: [], raw: text })
    expect((globalThis as { __ran?: unknown }).__ran).toBeUndefined()
    expect(() => changes(buf(text), fm('a: 1'))).not.toThrow()
  })

  it('corpo fundo demais para o render: texto cru', async () => {
    const text = `---\ntitle: Funda\n---\n${'<div>'.repeat(20_000)}x\n`
    const v = await renderVersion(vault, 'A', Buffer.from(text), null)
    expect(v).toEqual({ title: 'A', html: '', css: '', properties: [], removed: [], raw: text })
  }, 60_000)

  it('fora de UTF-8: texto cru, com U+FFFD no lugar do que não se lê', async () => {
    const v = await renderVersion(vault, 'Notas/A', Buffer.concat([buf('---\na: 1\n---\ncaf'), Buffer.from([0xe9])]), null)
    expect(v.raw).toBe('---\na: 1\n---\ncaf\uFFFD')
    expect(v.html).toBe('')
  })

  it('o Dataview não roda, nem num callout', async () => {
    const v = await renderVersion(vault, 'Notas/A', buf([
      '```dataviewjs', 'globalThis.__ran = true', '```', '', '> [!info] C', '> ```dataview', '> LIST', '> ```', '',
    ].join('\n')), null)
    expect(v.html.split('vault-history-dataview').length - 1).toBe(2)
    expect(executeDQL).not.toHaveBeenCalled()
    expect(executeDataviewJS).not.toHaveBeenCalled()
  })

  it('a chave __proto__ funciona, com o valor de antes', async () => {
    const v = await renderVersion(vault, 'Notas/A', fm('__proto__: b'), fm('__proto__: a\nconstructor: c'))
    expect(v.properties).toEqual([{ key: '__proto__', type: 'text', value: 'b', html: 'b', changed: true, beforeHtml: 'a' }])
    expect(v.removed).toEqual([{ key: 'constructor', html: 'c' }])
  })

  it('nota apagada do disco e nunca gerada: o caminho é só um nome', async () => {
    const v = await renderVersion(vault, 'Sumiu/Nota: velha', fm('a: 1', '[[Alvo]]\n'), null)
    expect(v.title).toBe('Nota: velha')
    expect(v.html).toContain('href="/vault/v/Pasta/Alvo"')
  })

  it('configuração ilegível não impede ver: valem os padrões gerais', async () => {
    write('.vaultwright/properties.json', '{')
    fs.mkdirSync(path.join(vault.path, '.obsidian', 'types.json'), { recursive: true })
    const v = await renderVersion(vault, 'Notas/A', fm('a: 1'), null)
    expect(v.properties).toEqual([{ key: 'a', type: 'number', value: 1, html: '1' }])
  })

  it('não grava nada no vault', async () => {
    const files = () => fs.readdirSync(vault.path, { recursive: true }).map(String).sort()
    const before = files()
    await renderVersion(vault, 'Notas/A', buf(NOTE), null)
    expect(files()).toEqual(before)
  })
})
