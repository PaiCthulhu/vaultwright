// Processo filho do teste das cargas de YAML do `history-view`: monta a carga, vê a versão e resume
// a mudança com pouca memória. Um estouro do heap derruba o processo, então não dá para testar no
// próprio Vitest. Uso: node --max-old-space-size=512 --import tsx history-view-heavy.ts <vault> <tipo> <tamanho> <aliases>
import { renderVersion, versionChanges } from '../../lib/history-view'
import type { VaultConfig } from '../../types'

const [vaultPath, kind, sizeArg, tokensArg] = process.argv.slice(2)
const size = Number(sizeArg)
const tokens = Number(tokensArg)

// Chaves curtas e diferentes, até `chars` caracteres.
function keys(chars: number): string {
  const out: string[] = []
  for (let used = 0, i = 0; used < chars; i++) {
    const k = `k${i.toString(36)}`
    out.push(k)
    used += k.length + 1
  }
  return out.join(',')
}
const times = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i))

// Cada `<<` e cada alias conta como um: `tokens` é o total dos dois.
const payloads = new Map<string, () => string>([
  // Um mapa grande fundido em muitos.
  ['merge', () => `b: &b {${keys(size - tokens * 9)}}\n${times(tokens / 2, i => `m${i}: {<<: *b}`).join('\n')}`],
  // O mesmo sem alias nenhum: cada nível copia as chaves do de dentro.
  ['nested-merge', () => `b: ${'{<<: '.repeat(tokens)}{${keys(size - tokens * 7)}}${'}'.repeat(tokens)}`],
  // A lista de aliases vira o texto da chave.
  ['alias-key', () => [
    `t: &t "${'x'.repeat(size - tokens * 6)}"`,
    `k: &k [${times(tokens / 2, () => '*t').join(',')}]`,
    'l:', ...times(tokens / 2, () => '- ? *k'),
  ].join('\n')],
  // O mesmo com datas, que crescem ao virar texto.
  ['date-key', () => [
    `k: &k [${times(Math.floor((size - tokens * 8) / 11), () => '2001-01-01').join(',')}]`,
    'l:', ...times(tokens, () => '- ? *k'),
  ].join('\n')],
  // Nome de alias que o `\s` do JavaScript tomaria por espaço. `tokens` são os itens da lista.
  ['nbsp-key', () => [
    `t: &\u00A0 "${'x'.repeat(size - tokens * 3 - 200)}"`,
    `k: &k [${times(tokens, () => '*\u00A0').join(',')}]`,
    'l:', ...times(20, () => '- ? *k'),
  ].join('\n')],
  // A tag de fusão com outro nome, dado por uma diretiva.
  ['tag-directive', () =>
    `%TAG !m! tag:yaml.org,2002:mer\r---\rb: ${'{!m!ge : '.repeat(tokens)}{${keys(size - tokens * 10 - 50)}}${'}'.repeat(tokens)}`],
])

const yaml = payloads.get(kind)!()
const text = `---\n${yaml}\n---\ncorpo\n`
const bytes = Buffer.from(text)
const small = Buffer.from('---\na: 1\n---\ncorpo\n')
const vault: VaultConfig = { slug: 'v', name: 'V', path: vaultPath, description: '', homePage: '', coverImage: null }

async function main() {
  const started = performance.now()
  const asCurrent = await renderVersion(vault, 'A', bytes, small)
  const asPrevious = await renderVersion(vault, 'A', small, bytes)
  const changes = versionChanges({ path: 'A', bytes }, { path: 'A', bytes: small })
  process.stdout.write(JSON.stringify({
    ms: performance.now() - started,
    chars: yaml.length,
    raw: asCurrent.raw === text,
    marks: asPrevious.properties.filter(p => p.changed).length + asPrevious.removed.length,
    changes: changes.map(c => c.kind),
  }))
}

void main()
