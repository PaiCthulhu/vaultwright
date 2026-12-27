import { describe, it, expect } from 'vitest'
import { LinkResolver } from '../../builder/link-resolver'
import { linkOf } from '../../builder/note-link'
import { linkOf as fromLib } from '../../lib/relation-target'

const resolver = new LinkResolver(['A/One', 'B/One', 'Sub/B/One', 'A/x#y', 'A/Capa.png', 'A/Tom & Jerry'].map(p => ({
  absolutePath: `/v/${p}.md`, relativePath: p, title: p.slice(p.lastIndexOf('/') + 1),
})))

describe('linkOf', () => {
  it('nome do arquivo quando leva à nota, senão o caminho', () => {
    expect(linkOf('A/Tom & Jerry', resolver)).toBe('[[Tom & Jerry]]')
    expect(linkOf('Sub/B/One', resolver)).toBe('[[Sub/B/One]]')
  })
  it('null quando nenhum link leva a ela ou quando ele se leria como imagem', () => {
    expect(linkOf('A/x#y', resolver)).toBeNull()
    expect(linkOf('A/Capa.png', resolver)).toBeNull()
  })
  it('é a mesma função nas operações de estrutura', () => {
    expect(fromLib).toBe(linkOf)
  })
})
