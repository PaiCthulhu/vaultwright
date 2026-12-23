import { describe, it, expect } from 'vitest'
import { isHistoryNote } from '@/lib/history-capture'

const note = (text: string, path = 'Notes/My Note') => isHistoryNote(path, Buffer.from(text, 'utf8'))

describe('isHistoryNote', () => {
  it('nota comum, aba e nota vazia entram', () => {
    expect(note('texto')).toBe(true)
    expect(note('')).toBe(true)
    expect(note('---\nnote_type: tab\nparent: "[[Mother]]"\n---\ntexto')).toBe(true)
  })

  it('nada dentro de _comments/ da raiz entra; a mesma pasta noutro lugar é comum', () => {
    expect(note('texto', '_comments/a')).toBe(false)
    expect(note('texto', '_Comments/sub/a')).toBe(false)
    expect(note('texto', 'Notes/_comments/a')).toBe(true)
    expect(note('texto', '_comments')).toBe(true)
  })

  it('comentário em qualquer pasta fica fora, com a regra do build', () => {
    expect(note('---\nnote_type: comment\nparent: "[[Mother]]"\n---\noi')).toBe(false)
    expect(note('\uFEFF---\r\nnote_type: comment\r\nparent: Mother\r\n---\r\noi')).toBe(false)
    // `[[X]]` sem aspas é lista em YAML: ainda é comentário no build.
    expect(note('---\nnote_type: comment\nparent: [[Mother]]\n---\noi')).toBe(false)
  })

  it('note_type comment sem parent é nota comum', () => {
    expect(note('---\nnote_type: comment\n---\noi')).toBe(true)
    expect(note('---\nnote_type: comment\nparent: "  "\n---\noi')).toBe(true)
  })

  it('frontmatter ilegível entra, e nada dele roda', () => {
    expect(note('---\nnote_type: comment\nparent: "[[Mother\n---\noi')).toBe(true)
    expect(note('---js\n{ note_type: (globalThis.__ran = "comment"), parent: "x" }\n---\noi')).toBe(true)
    expect(Object.hasOwn(globalThis, '__ran')).toBe(false)
    expect(isHistoryNote('Notes/My Note', Buffer.from([0xff, 0xfe, 0x00]))).toBe(true)
  })
})
