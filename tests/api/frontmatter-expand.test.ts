// Um frontmatter que passa na contagem de aliases e se expande depois de lido (aliases aninhados, ou
// um que cita a si mesmo) não derruba nem prende o servidor, pelas rotas de verdade.
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const REPO = path.join(import.meta.dirname, '..', '..')
let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-expand-'))
})
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

// Estourar os 512 MB ou passar de 60 s derruba o filho, e o teste falha aqui.
const call = (kind: string, route: string) => {
  execFileSync(
    process.execPath,
    ['--max-old-space-size=512', '--import', 'tsx', path.join('tests', 'api', 'frontmatter-expand-child.ts'), root, kind, route],
    { cwd: REPO, encoding: 'utf8', stdio: 'pipe', timeout: 60_000 },
  )
  return JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'))
}

describe.each(['nested', 'self-list', 'self-map'])('frontmatter que se expande depois de lido: %s', kind => {
  it.each(['edit', 'edit-other'])('API de propriedade (%s): 422 com o motivo, sem gravar', route => {
    const r = call(kind, route)
    expect(r).toMatchObject({
      status: 422, same: true, json: { error: 'As propriedades da nota são pesadas demais para o app editar: texto ou referências do YAML demais' },
    })
    expect(r.ms).toBeLessThan(3_000)
  }, 90_000)

  it('API de comentário: editar é 422, sem gravar', () => {
    const r = call(kind, 'comment')
    expect(r).toMatchObject({ status: 422, same: true, json: { error: 'O frontmatter do comentário é pesado demais para o app ler' } })
    expect(r.ms).toBeLessThan(3_000)
  }, 90_000)

  it('operação de estrutura: a nota conta como não lida', () => {
    const r = call(kind, 'preview')
    expect(r).toMatchObject({ same: true, json: { total: 1, changed: 1, skipped: [{ reason: 'unreadable', count: 1 }] } })
    expect(r.ms).toBeLessThan(3_000)
  }, 90_000)
})
