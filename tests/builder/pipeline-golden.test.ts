import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { buildVault } from '../../builder/pipeline'
import type { VaultConfig } from '../../types'

// A saída inteira do build de um vault pequeno, byte a byte (menos as datas do `index.json`). O
// snapshot foi gravado antes de o título e o banner saírem de `pipeline.ts` para `page-html.ts`:
// uma mudança aqui muda o `pageVersion` das páginas, então só com intenção.

let TMP: string

function write(rel: string, content: string) {
  const f = path.join(TMP, 'vault', rel)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, content)
}

function listFiles(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const abs = path.join(dir, e.name)
    return e.isDirectory() ? listFiles(abs, base) : [path.relative(base, abs).split(path.sep).join('/')]
  }).sort()
}

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-golden-'))
  vi.spyOn(process, 'cwd').mockReturnValue(TMP)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('saída do build', () => {
  it('sai byte a byte igual ao snapshot', async () => {
    write('Imagens/capa (1).png', 'x')
    write('Sem título no corpo.md', 'só texto com [[Banner]] e [[Nada]]\n')
    write('Mesmo título.md', '---\nstatus: ativo\n---\n# Mesmo Título\n\n## Seção\n\n> [!info] Aviso\n> [[Banner|o banner]]\n')
    write('Outro h1.md', '# Diferente\n\ntexto\n')
    write('Banner.md', "---\ncover: capa (1).png\ncover_y: 20%\ncover_height: 300\ntags: [a, b]\n---\n# Banner\n\n![[capa (1).png|legenda]]\n")
    write('Banner sem h1.md', '---\nbanner: "[[Imagens/capa (1).png]]"\n---\ntexto\n')
    write('Nome.md', '---\nnome: "R&D <x> $& $\'"\ndata: 2026-01-02\n---\n# R&D <x> $& $\'\n\ncorpo\n')
    write('Título vazio.md', '---\nnome: "  "\n---\n# Título vazio\n')
    write('Script.md', '---\nx: 1\n---\n```dataviewjs\nconst h = dv.container.createEl("h1", { text: "Script" }); h.id = "a</h1>$&b"\n```\n\nfim\n')
    write('Quebrada.md', '---\na: [\n---\n# Quebrada\n')
    const vault = { slug: 'v', name: 'V', path: path.join(TMP, 'vault'), titleProperty: 'nome' } as VaultConfig
    await buildVault(vault, { dataRoot: path.join(TMP, 'out') })

    const root = path.join(TMP, 'out', 'v')
    const files = listFiles(root).filter(f => f !== 'index.json')
    expect(files.length).toBeGreaterThan(10)
    expect(files.map(f => `=== ${f}\n${fs.readFileSync(path.join(root, f), 'utf-8')}`).join('\n')).toMatchSnapshot()
  })
})
