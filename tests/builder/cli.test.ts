import { describe, it, expect, vi, afterEach } from 'vitest'
import { format } from 'node:util'
import { parseArgs, buildAll, failureLine, reportFailure } from '../../builder/cli'
import type { VaultConfig } from '../../types'

const v = (slug: string) => ({ slug, path: '/nao/existe/' + slug }) as unknown as VaultConfig

describe('parseArgs', () => {
  it('--first consome o argumento seguinte, mesmo que pareça flag', () => {
    expect(parseArgs(['--first', '--all', '--vault', 'x'])).toEqual({ vault: 'x', first: ['--all'], all: false })
  })

  it('aceita a forma montada por lib/rebuild.ts', () => {
    expect(parseArgs(['--first', 'A/b', '--first', 'C', '--vault', 'v'])).toEqual({
      vault: 'v',
      first: ['A/b', 'C'],
      all: false,
    })
  })

  it('--all e --vault sem valor', () => {
    expect(parseArgs(['--all']).all).toBe(true)
    expect(parseArgs(['--vault']).vault).toBe('')
    expect(parseArgs([]).vault).toBeUndefined()
  })
})

describe('buildAll', () => {
  afterEach(() => vi.restoreAllMocks())

  it('um vault que falha não impede os seguintes e a falha é devolvida', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const built: string[] = []
    const failed = await buildAll([v('a'), v('b')], async vault => {
      if (vault.slug === 'a') throw new Error('sem pasta')
      built.push(vault.slug)
    })
    expect(built).toEqual(['b'])
    expect(failed).toEqual(['a'])
  })

  it('sem falhas devolve lista vazia', async () => {
    expect(await buildAll([v('a')], async () => {})).toEqual([])
  })
})

// O "Build all" do admin mostra a última linha da saída de erro do builder. Sem a linha de resumo,
// a última era o fecho do objeto que o Node imprime ("}").
const NL = '\n'

describe('failureLine', () => {
  it('um erro: a primeira linha da mensagem, com o nome quando não é Error', () => {
    expect(failureLine(new Error('sem pasta'))).toBe('Build falhou: sem pasta')
    expect(failureLine(new TypeError('x is not a function'))).toBe('Build falhou: TypeError: x is not a function')
    const busy = Object.assign(new Error("EBUSY: resource busy or locked, open 'Notes/My Note.md'"), { code: 'EBUSY', errno: -4082 })
    expect(failureLine(busy)).toBe("Build falhou: EBUSY: resource busy or locked, open 'Notes/My Note.md'")
  })

  it('mensagem de várias linhas: a primeira não vazia', () => {
    expect(failureLine(new Error(`${NL}   primeira  ${NL}segunda`))).toBe('Build falhou: primeira')
  })

  it('sem mensagem: o nome', () => {
    expect(failureLine(new Error(''))).toBe('Build falhou: Error')
    expect(failureLine(new RangeError())).toBe('Build falhou: RangeError')
  })

  it('o que não é erro: o texto dele, e nunca lança', () => {
    expect(failureLine(`texto${NL}resto`)).toBe('Build falhou: texto')
    expect(failureLine(42)).toBe('Build falhou: 42')
    expect(failureLine(undefined)).toBe('Build falhou: undefined')
    expect(failureLine(Object.create(null))).toBe('Build falhou: erro sem descrição')
  })

  it('uma linha longa é cortada', () => {
    const line = failureLine(new Error('a'.repeat(1000)))
    expect(line.length).toBeLessThanOrEqual(300)
    expect(line.endsWith('…')).toBe(true)
  })
})

describe('reportFailure', () => {
  it('escreve o erro inteiro e, por último, a linha de resumo', () => {
    const busy = Object.assign(new Error("EBUSY: resource busy or locked, open 'Notes/My Note.md'"), { code: 'EBUSY', errno: -4082 })
    const writes: unknown[][] = []
    reportFailure(busy, (...args) => writes.push(args))
    const text = writes.map(a => format(...a)).join(NL)
    const last = (out: string) => out.trim().split(NL).pop()
    // Antes, a saída terminava no fecho do objeto do erro.
    expect(last(format('Build falhou:', busy))).toBe('}')
    expect(last(text)).toBe(failureLine(busy))
    expect(text).toContain("code: 'EBUSY'")
  })
})
