import { describe, it, expect, beforeEach } from 'vitest'
import matter from 'gray-matter'
import {
  extractFrontmatter, extractTags, frontmatterTooHeavy, MAX_FRONTMATTER_ALIASES, MAX_FRONTMATTER_CHARS, parseYamlFrontmatter,
} from '../../builder/frontmatter'

// O bloco em JavaScript marca este global se o gray-matter o executar.
const ran = globalThis as { __frontmatterJsRan?: boolean }
const JS_BLOCK = '{ title: "Rodou", tags: ["x"], marca: (globalThis.__frontmatterJsRan = true, 1) }'

describe('extractFrontmatter — só YAML', () => {
  beforeEach(() => {
    delete ran.__frontmatterJsRan
  })

  it.each([
    ['js', `---js\n${JS_BLOCK}\n---\ncorpo\n`],
    ['javascript', `---javascript\n${JS_BLOCK}\n---\ncorpo\n`],
    ['JS em maiúsculas', `---JS\n${JS_BLOCK}\n---\ncorpo\n`],
    ['Javascript com espaço depois', `---Javascript  \n${JS_BLOCK}\n---\ncorpo\n`],
    ['js depois de um BOM', `﻿---js\n${JS_BLOCK}\n---\ncorpo\n`],
    ['js sem o --- de fechamento', `---js\n${JS_BLOCK}`],
    ['coffee', '---coffee\ntitle: "Rodou"\n---\ncorpo\n'],
    ['json', '---json\n{"title": "Rodou", "tags": ["x"]}\n---\ncorpo\n'],
    ['motor desconhecido', '---toml\ntitle = "Rodou"\n---\ncorpo\n'],
    ['js com bloco vazio', '---js\n---\ncorpo\n'],
    ['js com o bloco só de comentário', '---js\n# nada aqui\n---\ncorpo\n'],
    ['nome herdado de Object.prototype (valueOf)', '---valueOf\ntitle: Rodou\n---\ncorpo\n'],
    ['nome herdado de Object.prototype (constructor)', '---constructor\ntitle: Rodou\n---\ncorpo\n'],
    ['nome herdado de Object.prototype (isPrototypeOf)', '---isPrototypeOf\ntitle: Rodou\n---\ncorpo\n'],
  ])('outro motor (%s): frontmatter ilegível, arquivo inteiro como corpo, nada roda', (_, content) => {
    expect(extractFrontmatter(content, 'Arquivo')).toEqual({ frontmatter: {}, body: content.trim(), title: 'Arquivo' })
    expect(ran.__frontmatterJsRan).toBeUndefined()
  })

  it('controle: sem a regra, o motor JavaScript do gray-matter roda o bloco destes testes', () => {
    matter(`---js\n${JS_BLOCK}\n---\ncorpo\n`)
    expect(ran.__frontmatterJsRan).toBe(true)
  })

  it.each([
    ['---yaml', '---yaml\ntitle: Nota\n---\ncorpo\n'],
    ['---YML', '---YML\ntitle: Nota\n---\ncorpo\n'],
    ['--- com espaço no fim', '---   \ntitle: Nota\n---\ncorpo\n'],
  ])('motor YAML declarado (%s) continua lido', (_, content) => {
    expect(extractFrontmatter(content, 'Arquivo')).toEqual({ frontmatter: { title: 'Nota' }, body: 'corpo', title: 'Nota' })
  })

  // A implementação de antes desta regra, para provar que YAML comum sai igual.
  function antes(content: string, filenameTitle: string) {
    try {
      const { data, content: body } = matter(content)
      const title = (data.title as string | undefined) ?? filenameTitle
      return { frontmatter: data, body: body.trim(), title }
    } catch {
      return { frontmatter: {}, body: content.trim(), title: filenameTitle }
    }
  }

  it.each([
    ['título, tags e data sem aspas', '---\ntitle: Minha Nota\ntags:\n  - a\n  - b\ncriado: 2026-11-17\n---\n\n# Minha Nota\n\nTexto.\n'],
    ['sem frontmatter', '# Só markdown\n\nSem frontmatter.'],
    ['arquivo vazio', ''],
    ['bloco vazio', '---\n---\ncorpo'],
    ['bloco só de comentário', '---\n# nada\n---\ncorpo'],
    ['YAML quebrado', '---\ntitle: "sem fechar\n---\ncorpo'],
    ['frontmatter sem fechamento', '---\ntitle: x\ncorpo sem fechamento'],
    ['quatro traços no começo', '----\ntitle: x\n----\ncorpo'],
    ['BOM', '\uFEFF---\ntitle: Com BOM\n---\ncorpo'],
    ['escalar', '---\ntexto solto\n---\ncorpo'],
    ['lista', '---\n- a\n- b\n---\ncorpo'],
    ['régua no corpo', '---\na: 1\n---\nantes\n\n---\n\ndepois'],
  ])('YAML comum sai igual a antes (%s)', (_, content) => {
    expect(extractFrontmatter(content, 'Arquivo')).toEqual(antes(content, 'Arquivo'))
  })
})

describe('parseYamlFrontmatter', () => {
  it('separa o frontmatter YAML do corpo', () => {
    const file = parseYamlFrontmatter('---\na: 1\n---\ncorpo')
    expect(file.data).toEqual({ a: 1 })
    expect(file.content).toBe('corpo')
  })

  it('arquivo vazio não lança', () => {
    expect(parseYamlFrontmatter('').data).toEqual({})
  })

  it.each(['---js\n{ a: 1 }\n---\nx', '---json\n{"a": 1}\n---\nx', '---js\n---\nx', '---valueOf\na: 1\n---\nx'])(
    'lança com outro motor: %j',
    content => {
      expect(() => parseYamlFrontmatter(content)).toThrow()
    },
  )

  it('lança com YAML quebrado', () => {
    expect(() => parseYamlFrontmatter('---\na: "sem fechar\n---\nx')).toThrow()
  })
})

describe('extractFrontmatter', () => {
  it('extrai frontmatter YAML e body', () => {
    const md = `---
title: Alfa
Tags:
  - Exemplar
cover: Midia/Alfa.png
---

# Alfa

Conteúdo da nota.`
    const result = extractFrontmatter(md, 'Alfa')
    expect(result.frontmatter).toMatchObject({ title: 'Alfa', cover: 'Midia/Alfa.png' })
    expect(result.frontmatter.Tags).toEqual(['Exemplar'])
    expect(result.body).toContain('# Alfa')
    expect(result.body).not.toContain('---')
    expect(result.title).toBe('Alfa')
  })

  it('usa filenameTitle quando frontmatter não tem title', () => {
    const md = `---
cover: x.png
---
Corpo`
    const result = extractFrontmatter(md, 'MeuArquivo')
    expect(result.title).toBe('MeuArquivo')
  })

  it('funciona com arquivo sem frontmatter', () => {
    const md = `# Apenas markdown\n\nSem frontmatter.`
    const result = extractFrontmatter(md, 'Teste')
    expect(result.frontmatter).toEqual({})
    expect(result.body).toContain('# Apenas markdown')
    expect(result.title).toBe('Teste')
  })
})

describe('extractTags', () => {
  it('extrai array de tags', () => {
    expect(extractTags({ Tags: ['A', 'B'] })).toEqual(['A', 'B'])
    expect(extractTags({ tags: ['X'] })).toEqual(['X'])
  })

  it('converte string única em array', () => {
    expect(extractTags({ Tags: 'Exemplar' })).toEqual(['Exemplar'])
  })

  it('retorna [] quando sem tags', () => {
    expect(extractTags({})).toEqual([])
  })
})

describe('frontmatterTooHeavy', () => {
  it('passa com 20 aliases e recusa com 21', () => {
    const aliases = (n: number) => `---\na: &a x\nl:\n${'  - *a\n'.repeat(n)}---\n`
    expect(frontmatterTooHeavy(aliases(20))).toBe(false)
    expect(frontmatterTooHeavy(aliases(21))).toBe(true)
  })

  const note = (yaml: string, body = 'corpo\n') => `---\n${yaml}\n---\n${body}`
  const many = (token: string, n = MAX_FRONTMATTER_ALIASES + 1) => Array(n).fill(token).join('\n')

  it('conta o tamanho só do bloco, até o limite', () => {
    // O bloco vai da abertura até a quebra de linha antes do fechamento.
    const yaml = (n: number) => 'a: ' + 'x'.repeat(n - 4)
    expect(frontmatterTooHeavy(note(yaml(MAX_FRONTMATTER_CHARS)))).toBe(false)
    expect(frontmatterTooHeavy(note(yaml(MAX_FRONTMATTER_CHARS + 1)))).toBe(true)
    expect(frontmatterTooHeavy(note('a: 1', 'x'.repeat(MAX_FRONTMATTER_CHARS * 2) + many(' *a')))).toBe(false)
  })

  // Uma âncora em qualquer lugar do bloco: sem nenhuma, um alias faz o js-yaml lançar, e nada se expande.
  const anchored = (yaml: string) => note(`${yaml}\nz: &a x`)

  it.each([
    ['numa lista', '- *a'], ['no começo da linha', '*a : 1'], ['em lista de fluxo', '[*a]'], ['depois de vírgula', '[x,*a]'],
    ['em mapa de fluxo', '{*a : 1}'], ['depois de dois-pontos', '{"a":*a}'], ['em chave', '? *a'], ['depois de tab', '-\t*a'],
    ['colado depois de aspas', '"x"*a : 1'], ["colado depois de aspas simples", "'x'*a : 1"], ['colado depois de um fluxo', '[x]*a : 1'],
  ])('conta o alias quando o bloco tem âncora: %s', (_, line) => {
    expect(frontmatterTooHeavy(anchored(many(line)))).toBe(true)
    expect(frontmatterTooHeavy(anchored(many(line, 3)))).toBe(false)
    expect(frontmatterTooHeavy(note(many(line)))).toBe(false)
  })

  it.each([
    ['fusão', 'm: {<<: x}'], ['tag de fusão', '!!merge x: 1'], ['fusão escondida em tag literal', String.raw`{!<?> "\x3c<": x}`], ['tag de fusão por extenso', '!<tag:yaml.org,2002:merge> x: 1'],
  ])('conta sempre, com âncora ou sem: %s', (_, line) => {
    expect(frontmatterTooHeavy(note(many(line)))).toBe(true)
    expect(frontmatterTooHeavy(note(many(line, 3)))).toBe(false)
  })

  // O `\s` do JavaScript inclui estes; para o js-yaml são letras do nome do alias.
  it.each(['\u00A0', '\uFEFF', '\u2028', '\u3000'])('conta o alias cujo nome é %j', name => {
    expect(parseYamlFrontmatter(note(`a: &${name} x\nb: *${name}`)).data).toEqual({ a: 'x', b: 'x' })
    expect(frontmatterTooHeavy(note(`a: &${name} x\n` + many(`- *${name}`)))).toBe(true)
    expect(frontmatterTooHeavy(note(`a: &${name} x\n` + many(`- *${name}`, 3)))).toBe(false)
  })

  // Todo lugar em que o js-yaml aceita uma âncora: cada texto se lê com o alias valendo.
  it.each([
    ['no começo da linha', 'y: 1\n&k x: 1\nb: *k'], ['no valor', 'a: &k x\nb: *k'], ['depois de tab', 'a:\t&k x\nb: *k'],
    ['em linha própria', 'a:\n  &k x\nb: *k'], ['em lista', 'a:\n- &k x\nb: *k'], ['em lista de fluxo', 'a: [&k x]\nb: *k'],
    ['depois de vírgula', 'a: [y,&k x]\nb: *k'], ['em mapa de fluxo', 'a: {&k x: 1}\nb: *k'], ['colada nos dois-pontos', 'a: {"y":&k x}\nb: *k'],
    ['em chave explícita', '? &k x\n: 1\nb: *k'], ['depois de tag', 'a: !!str &k x\nb: *k'], ['colada numa tag literal', 'a: !<tag:yaml.org,2002:str>&k x\nb: *k'],
    ['depois de `\\r` solto', 'a: 1\r&k x: 1\nb: *k'], ['depois de comentário', 'a: # c\n  &k x\nb: *k'],
    ['colada em aspas', '? y\n: "z"&k x: 1\nb: *k'], ['colada em aspas simples', "? y\n: 'z'&k x: 1\nb: *k"],
    ['colada num fluxo', '? y\n: [z]&k x: 1\nb: *k'], ['colada num mapa de fluxo', '? y\n: {z: 1}&k x: 1\nb: *k'],
  ])('acha a âncora %s', (_, yaml) => {
    expect(parseYamlFrontmatter(note(yaml)).data).toMatchObject({ b: 'x' })
    expect(frontmatterTooHeavy(note(`${yaml}\nl:\n${many('- *k')}`))).toBe(true)
  })

  it('ênfase num texto não é alias: sem âncora no bloco, não conta', () => {
    const text = Array.from({ length: 200 }, (_, i) => `um *termo${i}*`).join(', ')
    for (const yaml of [`resumo: "${text}"`, `resumo: ${text}`, `resumo: "${text}, A & B, R&B e x?a=1&b=2"`]) {
      expect(frontmatterTooHeavy(note(yaml))).toBe(false)
      expect(parseYamlFrontmatter(note(yaml)).data.resumo).toContain('*termo199*')
    }
    // Um alias de verdade sem a âncora não chega a expandir nada.
    expect(() => matter(note(many('- *a')), {})).toThrow(/unidentified alias/)
  })

  it('recusa a diretiva %TAG, que dá outro nome à tag de fusão, e o parser continua aceitando', () => {
    // O js-yaml lê o `\r` solto como quebra de linha; o gray-matter não vê ali o fechamento.
    const text = note('%TAG !m! tag:yaml.org,2002:mer\r---\ra: {!m!ge : {x: 1}}')
    expect(parseYamlFrontmatter(text).data).toEqual({ a: { x: 1 } })
    expect(frontmatterTooHeavy(text)).toBe(true)
    expect(frontmatterTooHeavy(note('a: 1', '%TAG'))).toBe(false)
  })

  it('não conta asterisco solto, no meio de palavra, nem no corpo', () => {
    expect(frontmatterTooHeavy(anchored(many('- a*b * c')))).toBe(false)
    expect(frontmatterTooHeavy(note('a: &a 1', many('*x*')))).toBe(false)
    // A âncora no corpo não conta.
    expect(frontmatterTooHeavy(note(many('- *a'), 'z: &a x\n'))).toBe(false)
    expect(frontmatterTooHeavy('z: &a x\n' + many('- *a'))).toBe(false)
    expect(frontmatterTooHeavy('----\nz: &a x\n' + many('- *a') + '\n---\n')).toBe(false)
    expect(frontmatterTooHeavy('')).toBe(false)
  })

  it('acha o bloco como o gray-matter: BOM, CRLF, linguagem declarada e sem fechamento', () => {
    const heavy = anchored(many('- *a'))
    for (const text of ['\uFEFF' + heavy, heavy.replace(/\n/g, '\r\n'), heavy.replace('---', '---yaml'), '---\nz: &a x\n' + many('- *a')]) {
      expect(frontmatterTooHeavy(text)).toBe(true)
    }
  })

  it('é linear', () => {
    const started = performance.now()
    for (const c of ['*', ' *', '&', ' &', ' &a *a', '<', '!', '\n', ' ', ':merge']) frontmatterTooHeavy('---\n' + c.repeat(MAX_FRONTMATTER_CHARS / c.length - 8))
    frontmatterTooHeavy('---\n' + '\n--'.repeat(1_000_000))
    expect(performance.now() - started).toBeLessThan(500)
  })
})
