import { describe, it, expect } from 'vitest'
import { cleanUrl, isSafeUrl, isRelativeUrl, isScriptUrl } from '../../builder/url-safety'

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
