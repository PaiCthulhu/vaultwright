import { describe, it, expect } from 'vitest'
import { cleanUrl, hasDotSegment, isSafeUrl, isRelativeUrl, isScriptUrl, isVaultAssetSrc } from '../../builder/url-safety'

describe('cleanUrl', () => {
  it('tira tab, LF e CR de qualquer posição e apara controles e espaço das pontas', () => {
    expect(cleanUrl(' \u0001ja\tva\nscr\ript:x \u0002')).toBe('javascript:x')
  })
})

describe('isSafeUrl', () => {
  it.each(['https://e.example', 'http://e.example', 'mailto:a@e.example', '/vault/v/x', '#s', 'a/b:c'])('%j é seguro', u =>
    expect(isSafeUrl(u)).toBe(true))
  it.each(['javascript:x', ' JaVaScRiPt:x', 'data:text/html,x', '//e.example', '/\\e.example', '\\\\e.example', 'obsidian://x'])('%j não é seguro', u =>
    expect(isSafeUrl(u)).toBe(false))
})

describe('isScriptUrl', () => {
  it.each([' JaVaScRiPt:alert(1)', 'java\tscript:x', '\u0001vbscript:x', 'javascript\n:x'])('isScriptUrl(%j) é true', u => expect(isScriptUrl(u)).toBe(true))
  it.each(['https://e.example', 'obsidian://open?vault=x', '/vault/v/x', 'mailto:a@e.example'])('isScriptUrl(%j) é false', u => expect(isScriptUrl(u)).toBe(false))
})

describe('isRelativeUrl', () => {
  it.each(['x.png', '/vault-assets/v/a.png', '../a.png', '#s', '?q=1', 'a/b:c'])('isRelativeUrl(%j) é true', u => expect(isRelativeUrl(u)).toBe(true))
  it.each(['https://e.example/x.png', '//e.example/x.png', '/\\e.example', 'data:image/png;base64,AA', ' http://e.example'])('isRelativeUrl(%j) é false', u => expect(isRelativeUrl(u)).toBe(false))
})

// O juiz é o `URL` do Node, que segue a norma do navegador.
describe('hasDotSegment', () => {
  const BASE = 'https://host/vault-assets/v/b/'
  const stays = (p: string) => new URL(p, BASE).pathname.startsWith('/vault-assets/v/b/')
  it.each(['..', '../x', '%2e%2e/x', '.%2E/x', '%2E./x', '.\t./x', '..\\x', 'a/../../x', '..#x', '..?x', '.. ', '..\u0001', '.%2e#'])(
    '%j tem, e o navegador sai da pasta', p => {
      expect(hasDotSegment(p)).toBe(true)
      expect(stays(p)).toBe(false)
    })
  it.each(['.', 'a/./b', '%2e/x', '.\n/x'])('%j tem (só repete a pasta)', p => expect(hasDotSegment(p)).toBe(true))
  it.each(['a.png', '...', '.oculta/x', '..a', 'a..', 'x%2ey', '%2e%2e%2e/x', 'a/b?../..', 'a#/../..', 'a/b.png '])(
    '%j não tem, e o navegador fica na pasta', p => {
      expect(hasDotSegment(p)).toBe(false)
      expect(stays(p)).toBe(true)
    })
})

describe('isVaultAssetSrc', () => {
  it.each(['/vault-assets/v/a.png', '/vault-assets/v/Pasta/a b.png', ' /vault-assets/v/a.png ', '/vault-assets/v/a.png?x=../y'])('%j é', s =>
    expect(isVaultAssetSrc(s)).toBe(true))
  it.each([
    'a.png', '/api/x', '../vault-assets/v/a.png', '/vault-assets/v/../../api/x', '/vault-assets/v/..#', '//vault-assets/v/a.png',
    'https://host/vault-assets/v/a.png', '/VAULT-ASSETS/v/a.png', '/vault-assets', 'javascript:x',
  ])('%j não é', s => expect(isVaultAssetSrc(s)).toBe(false))
})
