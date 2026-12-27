import { describe, it, expect } from 'vitest'
import fs from 'fs'
import { MAX_NOTE_NAME_BYTES, isPortableFolderName, isValidNoteName } from '@/lib/note-name'
import * as relation from '@/lib/property-relation'

describe('isValidNoteName', () => {
  it.each([
    'CON', 'con', 'Nul', 'nul.txt', 'COM1', 'lpt9', 'COM¹', 'AUX .x', 'CONIN$', 'prn.a.b',
    'a.md', 'a.MD', 'a.canvas', 'a.Base', 'a.png', 'a'.repeat(201), 'ç'.repeat(101),
    '', '.a', 'a.', 'a/b', 'a\\b', 'a:b', 'a|b', 'a#b', 'a^b', 'a[b', 'a]b', 'a\nb', ' a', 'a ', '..',
    'a\ud800b',
  ])('recusa %j', name => {
    expect(isValidNoteName(name)).toBe(false)
  })

  it.each([
    'Console', 'Com10', 'a'.repeat(200), 'ç'.repeat(100), 'Ação', 'nula', 'v1.2', 'a.mdx', '__proto__', '😀',
  ])('aceita %j', name => {
    expect(isValidNoteName(name)).toBe(true)
  })

  it('o limite é em bytes UTF-8, com folga para o temporário da escrita', () => {
    expect(MAX_NOTE_NAME_BYTES).toBe(200)
  })

  it('property-relation reexporta a mesma função, e o módulo não puxa Node nem o builder', () => {
    expect(relation.isValidNoteName).toBe(isValidNoteName)
    expect(fs.readFileSync('lib/note-name.ts', 'utf-8')).not.toMatch(/^import/m)
  })
})

describe('isPortableFolderName', () => {
  it.each(['nul', 'Aux.x', 'a.', 'a ', ' a', ''])('recusa %j', n => expect(isPortableFolderName(n)).toBe(false))
  it.each(['C#', 'Notas.md', 'Cidades [antigas]'])('aceita %j', n => expect(isPortableFolderName(n)).toBe(true))
})
