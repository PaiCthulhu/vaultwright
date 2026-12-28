// A varredura pedida leva os comentários da nota renomeada e pede o build, uma vez só.
import { afterEach, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-comments-'))
vi.mock('@/lib/vault-config', () => ({
  getVaultBySlug: () => ({ slug: 'v', path: root, comments: true }),
  getAllVaultSlugs: () => ['v'],
}))
const runRebuild = vi.hoisted(() => vi.fn(async () => ({ ok: true })))
vi.mock('@/lib/rebuild', async original => ({ ...(await original<typeof import('@/lib/rebuild')>()), runRebuild }))

import { closeHistory, withHistory } from '@/lib/history-store'
import { requestSweep } from '@/lib/history-sweep'

afterEach(() => {
  closeHistory()
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

it('segue a nota renomeada', async () => {
  const real = Date.now
  vi.spyOn(Date, 'now').mockImplementation(() => real() + 10_000)
  const at = (rel: string) => path.join(root, rel)
  fs.mkdirSync(at('_comments'))
  fs.writeFileSync(at('A.md'), 'texto')
  fs.writeFileSync(at('_comments/c.md'), '---\nnote_type: comment\nparent: "[[A]]"\n---\nOi.\n')
  const live = () => withHistory(root, h => h.live().map(n => n.path))
  requestSweep('v')
  await vi.waitFor(() => expect(live()).toEqual(['A']))
  fs.renameSync(at('A.md'), at('B.md'))
  requestSweep('v')
  await vi.waitFor(() => expect(runRebuild).toHaveBeenCalledWith('v', { first: ['B'] }))
  expect(fs.readFileSync(at('_comments/c.md'), 'utf8')).toContain('parent: "[[B]]"')
  requestSweep('v')
  await new Promise(r => setTimeout(r, 100))
  expect(runRebuild).toHaveBeenCalledTimes(1)
})
