// Os motivos de falha de uma operação de estrutura são códigos (`FailureCode`); o texto pt-BR de
// hoje fica em `FAILURE_MESSAGES` e é o que o script imprime.
import { describe, expect, it } from 'vitest'
import { FAILURE_MESSAGES, failureMessage } from '@/lib/property-ops'
import { VALUE_ERRORS } from '@/lib/frontmatter-edit'
import { CONFIG_UNREADABLE } from '@/lib/property-messages'

describe('FAILURE_MESSAGES', () => {
  it('tem textos sem repetição (o mapa reverso texto -> código depende disso)', () => {
    const texts = Object.values(FAILURE_MESSAGES)
    expect(new Set(texts).size).toBe(texts.length)
  })

  it('mantém os textos de hoje', () => {
    expect(FAILURE_MESSAGES['note-changed']).toBe('A nota mudou enquanto era gravada')
    expect(FAILURE_MESSAGES['write-error']).toBe('Erro ao gravar')
    expect(FAILURE_MESSAGES.unchecked).toBe('Não conferida')
    expect(FAILURE_MESSAGES.untreated).toBe('Não tratada')
    expect(FAILURE_MESSAGES['config-unreadable']).toBe(CONFIG_UNREADABLE)
    expect(FAILURE_MESSAGES['verify-failed']).toBe('A gravação foi cancelada: o resultado não conferiu')
    for (const [code, text] of Object.entries(VALUE_ERRORS)) {
      expect(FAILURE_MESSAGES[code as keyof typeof FAILURE_MESSAGES]).toBe(text)
    }
  })
})

describe('failureMessage', () => {
  it('traduz o código e acrescenta o detail entre parênteses', () => {
    expect(failureMessage({ reason: 'note-changed' })).toBe('A nota mudou enquanto era gravada')
    expect(failureMessage({ reason: 'write-error', detail: 'EIO' })).toBe('Erro ao gravar (EIO)')
    expect(failureMessage({ reason: 'note-unreadable', detail: 'EBUSY' })).toBe('A nota não pôde ser lida (EBUSY)')
  })

  it('texto que não é código (pendência antiga) sai como está, inclusive __proto__ e constructor', () => {
    expect(failureMessage({ reason: 'Texto antigo' })).toBe('Texto antigo')
    expect(failureMessage({ reason: '__proto__' })).toBe('__proto__')
    expect(failureMessage({ reason: 'constructor' })).toBe('constructor')
    expect(failureMessage({ reason: 'Texto antigo', detail: 'EIO' })).toBe('Texto antigo (EIO)')
  })
})
