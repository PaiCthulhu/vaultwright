import { describe, expect, it } from 'vitest'
import { notesInFolder } from '@/lib/relation-target'

describe('notesInFolder', () => {
  it('junta as formas Unicode e a caixa da pasta, e devolve o caminho como está', () => {
    const nfd = 'Estações/A'.normalize('NFD')
    const notes = [nfd, 'estações/Sul/B'.normalize('NFC'), 'Estações Antigas/C', 'Estações']
    for (const form of ['NFC', 'NFD']) {
      expect(notesInFolder(notes, 'Estações'.normalize(form))).toEqual([nfd, notes[1]])
    }
  })
})
