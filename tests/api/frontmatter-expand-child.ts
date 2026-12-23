// Processo filho do `frontmatter-expand.test.ts`: chama uma rota de verdade sobre uma nota cujo
// frontmatter cabe na contagem do `frontmatterTooHeavy` e se expande depois de lido. Um estouro do
// heap derruba o processo, então a memória é limitada aqui, e não no próprio Vitest.
// Uso: node --max-old-space-size=512 --import tsx frontmatter-expand-child.ts <pasta> <carga> <rota>
import fs from 'fs'
import * as nodeModule from 'node:module'
import path from 'path'
import { pathToFileURL } from 'url'
import { frontmatterTooHeavy, parseYamlFrontmatter } from '../../builder/frontmatter'

// Existe no Node 22.15 em diante; os tipos instalados ainda não a têm.
type Resolved = { url: string; format?: string; shortCircuit?: boolean }
type Resolve = (spec: string, ctx: unknown, next: (spec: string, ctx: unknown) => Resolved) => Resolved
const { registerHooks } = nodeModule as unknown as { registerHooks(hooks: { resolve: Resolve }): void }

const [root, kind, route] = process.argv.slice(2)

const payloads = new Map<string, () => string>([
  // 19 aliases sobre uma lista de quase 64 KB: 3^6 cópias dela.
  ['nested', () => {
    const levels = ['b', 'c', 'd', 'e', 'f'].map((k, i) => `${k}: &${k} [${Array(3).fill(`*${'abcde'[i]}`).join(', ')}]`)
    return [`a: &a [${'z,'.repeat(32_000)}z]`, ...levels, 'g: [*f, *f, *f, *f]'].join('\n')
  }],
  // Cita a si mesma.
  ['self-list', () => 'g: &g [x, *g]'],
  ['self-map', () => 'g: &g {x: *g}'],
])
const yaml = payloads.get(kind)!()
const light = '---\nstatus: ok\ng: x\n---\nCorpo.\n'
const heavy = `---\nstatus: ok\n${yaml}\n---\nCorpo.\n`
const COMMENT = '_comments/Games/A/c'
const comment = `---\nnote_type: comment\nparent: "[[Games/A]]"\nauthor: ana\n${yaml}\n---\nCorpo.\n`

const vaultDir = path.join(root, 'vault')
const write = (rel: string, text: string) => {
  const file = path.join(vaultDir, ...rel.split('/'))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

async function main() {
  // Cabe na contagem e o parser a lê: quem tem de recusar é a medida do que se leu.
  if (frontmatterTooHeavy(heavy)) throw new Error('a carga não passa da contagem')
  parseYamlFrontmatter(heavy)

  // Só a sessão é de mentira: o cookie sai daqui. O resto da rota é o de verdade.
  process.env.JWT_SECRET = 'segredo de teste'
  const headers = path.join(root, 'next-headers.cjs')
  fs.writeFileSync(headers, 'exports.cookies = async () => ({ get: () => ({ value: globalThis.testToken }) })\n')
  registerHooks({
    resolve: (spec, ctx, next) =>
      spec.startsWith('next/headers') ? { url: pathToFileURL(headers).href, format: 'commonjs', shortCircuit: true } : next(spec, ctx),
  })

  const vault = {
    slug: 'v', name: 'v', path: vaultDir, description: '', homePage: '', coverImage: null, comments: true, manageProperties: true,
  }
  fs.writeFileSync(path.join(root, 'vaults.config.json'), JSON.stringify({ vaults: [vault] }))
  write('Notes/My Base.base', 'filters:\n  and:\n    - file.inFolder("Games")\n')
  write('Games/A.md', light)
  write('Games/B.md', light)
  // O banco e o `data/` são os da pasta do teste: antes de carregar as rotas.
  process.chdir(root)
  const { getDb } = await import('../../lib/db')
  getDb().prepare("INSERT INTO users (username, password_hash, is_admin) VALUES ('ana', 'x', 1)").run()
  const { signToken } = await import('../../lib/auth')
  ;(globalThis as { testToken?: string }).testToken = await signToken({ userId: 1, username: 'ana', isAdmin: true })
  const { buildVault } = await import('../../builder/pipeline')
  await buildVault(vault, { dataRoot: path.join(root, 'data') })

  // A nota muda depois do build.
  write('Games/A.md', heavy)
  write(`${COMMENT}.md`, comment)

  const { NextRequest } = await import('next/server')
  const ctx = { params: Promise.resolve({ slug: 'v' }) }
  const send = async (handler: (r: InstanceType<typeof NextRequest>, c: typeof ctx) => Promise<Response>, method: string, body: unknown) => {
    const started = performance.now()
    const res = await handler(
      new NextRequest('http://localhost/api', { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), ctx,
    )
    return { status: res.status, json: await res.json(), ms: performance.now() - started }
  }
  const routes: Record<string, () => Promise<unknown>> = {
    edit: async () =>
      send((await import('../../app/api/vault/[slug]/properties/route')).PATCH, 'PATCH', { path: 'Games/A', key: 'g', value: 'y', expected: 'x' }),
    'edit-other': async () =>
      send((await import('../../app/api/vault/[slug]/properties/route')).PATCH, 'PATCH', { path: 'Games/A', key: 'status', value: 'y', expected: 'ok' }),
    comment: async () =>
      send((await import('../../app/api/vault/[slug]/comments/route')).PATCH, 'PATCH', { path: COMMENT, body: 'novo', version: (await import('../../lib/comment-version')).commentVersion({ body: 'Corpo.', createdAt: null, updatedAt: null }) }),
    preview: async () => {
      const { previewOperation } = await import('../../lib/property-ops')
      const started = performance.now()
      const json = await previewOperation(vault, 'Notes/My Base.base', { kind: 'retype', key: 'g', format: 'multi-select' })
      return { json, ms: performance.now() - started }
    },
  }
  const result = await routes[route]()
  const same = fs.readFileSync(path.join(vaultDir, 'Games', 'A.md'), 'utf8') === heavy
    && fs.readFileSync(path.join(vaultDir, ...`${COMMENT}.md`.split('/')), 'utf8') === comment
  fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({ ...(result as object), same }))
  // Sai sem esperar o banco nem um build que a rota tenha pedido.
  process.exit(0)
}

main().catch(e => {
  console.error(e)
  process.exit(1)
})
