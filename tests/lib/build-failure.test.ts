import { describe, it, expect } from 'vitest'
import { format } from 'node:util'
import { FAILURE_PREFIX, failureLine, reportFailure } from '../../builder/cli'
import { lastOutputLine, summaryReason } from '../../lib/build-failure'

const NL = String.fromCharCode(10)

// A saída de erro do builder como a rota de rebuild a devolve: o que o CLI escreveu, em linhas.
function cliOutput(err: unknown): string {
  const writes: unknown[][] = []
  reportFailure(err, (...args) => writes.push(args))
  return writes.map(a => format(...a)).join(NL) + NL
}

describe('FAILURE_PREFIX', () => {
  it('é o começo da linha de resumo do CLI', () => {
    expect(FAILURE_PREFIX).toBe('Build falhou:')
    expect(failureLine(new Error('sem pasta')).startsWith(`${FAILURE_PREFIX} `)).toBe(true)
  })
})

describe('summaryReason', () => {
  it('lê o motivo da linha de resumo, como ele vem', () => {
    const busy = Object.assign(new Error("EBUSY: resource busy or locked, open 'Notes/My Note.md'"), { code: 'EBUSY' })
    expect(summaryReason(cliOutput(busy))).toBe("EBUSY: resource busy or locked, open 'Notes/My Note.md'")
    expect(summaryReason(cliOutput(new TypeError('x is not a function')))).toBe('TypeError: x is not a function')
  })

  it('só olha a última linha não vazia', () => {
    expect(summaryReason(`Build falhou: Error: antes${NL}  at x (a.ts:1:1)${NL}}${NL}`)).toBeNull()
    expect(summaryReason(`outra coisa${NL}Build falhou: motivo${NL}${NL}`)).toBe('motivo')
  })

  it('sem a linha de resumo, null', () => {
    expect(summaryReason('')).toBeNull()
    expect(summaryReason(undefined)).toBeNull()
    expect(summaryReason(`[my-vault] Build falhou: x`)).toBeNull()
    expect(summaryReason(`Error: algo${NL}}`)).toBeNull()
  })

  it('a linha de resumo sem motivo dá texto vazio', () => {
    expect(summaryReason(`${FAILURE_PREFIX} ${NL}`)).toBe('')
  })
})

describe('lastOutputLine', () => {
  it('a última linha não vazia, ou vazio', () => {
    expect(lastOutputLine(`a${NL}b${NL}${NL}`)).toBe('b')
    expect(lastOutputLine('')).toBe('')
    expect(lastOutputLine(null)).toBe('')
  })
})
