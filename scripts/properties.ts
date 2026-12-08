// Operações de estrutura nas propriedades de uma base, pela linha de comando, com o mesmo motor
// da interface (`lib/property-ops.ts`). Uso (da raiz do projeto, onde está o vaults.config.json):
//
//   npx tsx scripts/properties.ts bases --vault <slug>
//   npx tsx scripts/properties.ts create    --vault <slug> --base <.base> --key <nome> --format <formato> [--yes]
//   npx tsx scripts/properties.ts rename    --vault <slug> --base <.base> --key <nome> --to <novo> [--yes]
//   npx tsx scripts/properties.ts duplicate --vault <slug> --base <.base> --key <nome> [--yes]
//   npx tsx scripts/properties.ts retype    --vault <slug> --base <.base> --key <nome> --format <formato> [--yes]
//   npx tsx scripts/properties.ts delete    --vault <slug> --base <.base> --key <nome> [--yes]
//   npx tsx scripts/properties.ts rename-option --vault <slug> --base <.base> --key <nome> --option <opção> --to <nova> [--yes]
//   npx tsx scripts/properties.ts delete-option --vault <slug> --base <.base> --key <nome> --option <opção> [--yes]
//   npx tsx scripts/properties.ts relink    --vault <slug> --base <.base> [--entry <entrada>] [--yes]
//   npx tsx scripts/properties.ts continue  --vault <slug> [--yes]
//   npx tsx scripts/properties.ts abandon   --vault <slug> [--yes]
//
// Sem `--yes` (ou com `--dry-run`) só lê: imprime a prévia e sai 0, ou 1 com a prévia com recusa,
// o `abandon` com a operação viva em outro processo ou o `continue` sem pendência legível. Com
// `--yes` grava, espera o fim e roda o build do vault. Sai 1 numa recusa, num erro, com falhas ou
// com a gestão de propriedades desligada no vault. `--user <nome>` é o nome que vai no log (padrão
// `script`).
import { parseArgs } from 'node:util'
import { getVaultBySlug } from '@/lib/vault-config'
import { PropertyError } from '@/lib/property-messages'
import {
  OperationLostChanged,
  OperationRefused,
  abandonOperation,
  continueOperation,
  describeBases,
  failureMessage,
  getOperation,
  isConfigFailure,
  isCreatableFormat,
  operationDone,
  operationRebuild,
  previewContinue,
  previewOperation,
  refusalMessage,
  relinkBase,
  startOperation,
  type OpPreview,
  type OpStatus,
  type PropertyOp,
} from '@/lib/property-ops'
import { runRebuild, type RebuildResult } from '@/lib/rebuild'
import type { VaultConfig } from '@/types'

type Out = (line: string) => void

const OPS = new Set(['create', 'rename', 'duplicate', 'retype', 'delete', 'rename-option', 'delete-option'])
const COMMANDS = new Set([...OPS, 'bases', 'relink', 'continue', 'abandon'])

const USAGE =
  'Uso: npx tsx scripts/properties.ts ' +
  '<bases|create|rename|duplicate|retype|delete|rename-option|delete-option|relink|continue|abandon> ' +
  '--vault <slug> [--base <.base>] [--key <nome>] [--option <opção>] [--to <novo>] [--format <formato>] [--entry <entrada>] ' +
  '[--user <nome>] [--dry-run] [--yes]'

class UsageError extends Error {}

const WARNINGS = {
  formula: 'a propriedade é usada numa fórmula da base',
  'view-filter': 'a propriedade é usada no filtro de uma visão',
  'base-file': 'o .base não pode ser reescrito com segurança e vai ficar como falha',
}
const SKIPPED = {
  conflict: 'em mais de uma base',
  hidden: 'escondidas pelo .viewerignore',
  unreadable: 'não puderam ser lidas',
}

function printPreview(out: Out, p: OpPreview, op?: PropertyOp): void {
  out(`  notas consideradas: ${p.total}`)
  out(`  seriam gravadas: ${p.changed}`)
  out(`  perderiam valor: ${p.lost}`)
  if (p.failing > 0) out(`  falhariam: ${p.failing}`)
  if (p.outside > 0) out(`  notas fora da base com a mesma chave (não mudam): ${p.outside}`)
  for (const s of p.skipped) out(`  de fora, ${SKIPPED[s.reason]}: ${s.count}`)
  for (const w of p.warnings) out(`  aviso: ${WARNINGS[w]}`)
  if (p.refusal) out(`  recusa: ${refusalText(p.refusal.code, p.refusal.detail, op)}`)
}

const refusalText = (code: Parameters<typeof refusalMessage>[0], detail?: string, op?: PropertyOp) =>
  detail ? `${refusalMessage(code, op)} (${detail})` : refusalMessage(code, op)

function printStatus(out: Out, s: OpStatus): void {
  out(`Estado: ${s.state}${s.base ? ` em ${s.base}` : ''}${s.total > 0 ? `, ${s.done}/${s.total} notas` : ''}`)
  for (const f of s.failures) out(`  falha: ${f.path}: ${failureMessage(f)}`)
}

function requireString(v: string | undefined, flag: string): string {
  if (v === undefined || v === '') throw new UsageError(`Falta ${flag}`)
  return v
}

function buildOp(command: string, values: Record<string, string | boolean | undefined>): PropertyOp {
  const key = requireString(values.key as string | undefined, '--key')
  const format = () => {
    const f = requireString(values.format as string | undefined, '--format')
    if (!isCreatableFormat(f)) throw new UsageError(`Formato inválido: ${f}`)
    return f
  }
  const option = () => requireString(values.option as string | undefined, '--option')
  switch (command) {
    case 'create':
      return { kind: 'create', key, format: format() }
    case 'rename':
      return { kind: 'rename', key, to: requireString(values.to as string | undefined, '--to') }
    case 'duplicate':
      return { kind: 'duplicate', key }
    case 'retype':
      return { kind: 'retype', key, format: format() }
    case 'rename-option':
      return { kind: 'rename-option', key, option: option(), to: requireString(values.to as string | undefined, '--to') }
    case 'delete-option':
      return { kind: 'delete-option', key, option: option() }
    default:
      return { kind: 'delete', key }
  }
}

// A chave e, numa operação de opção, a opção (e o nome novo dela).
function opTarget(op: PropertyOp): string {
  if (op.kind === 'rename-option') return `"${op.key}" "${op.option}" → "${op.to}"`
  if (op.kind === 'delete-option') return `"${op.key}" "${op.option}"`
  return `"${op.key}"`
}

async function waitBuild(out: Out, rebuild: Promise<RebuildResult> | null): Promise<boolean> {
  if (!rebuild) return true
  out('Build do vault…')
  const r = await rebuild
  out(r.ok ? 'Build concluído.' : `Build falhou: ${r.output}`)
  return r.ok
}

async function finish(out: Out, slug: string, status: OpStatus): Promise<number> {
  printStatus(out, status)
  if (status.state === 'incomplete') {
    out('A operação ficou pendente. Corrija as notas e rode `continue`, ou desista com `abandon`.')
  }
  const built = await waitBuild(out, operationRebuild(slug))
  return status.failures.length === 0 && built ? 0 : 1
}

async function runCommand(command: string, vault: VaultConfig, values: Record<string, string | boolean | undefined>, out: Out): Promise<number> {
  const write = values.yes === true && values['dry-run'] !== true
  const username = typeof values.user === 'string' && values.user !== '' ? values.user : 'script'

  if (command === 'bases') {
    const { bases, orphans } = await describeBases(vault)
    for (const b of bases) {
      const parts = [`${b.notes} notas`]
      if (b.conflicts > 0) parts.push(`${b.conflicts} em conflito`)
      if (!b.supported) parts.push(`sem suporte: ${b.reason ?? ''}`)
      if (b.entry !== undefined && b.entry !== b.path) parts.push(`entrada em "${b.entry}" (use relink)`)
      out(`${b.path}: ${parts.join(', ')}`)
    }
    if (bases.length === 0) out('Nenhuma base no vault.')
    for (const o of orphans) out(`Entrada órfã no .vaultwright: ${o}`)
    return 0
  }

  if (command === 'continue') {
    const status = getOperation(vault.slug)
    printStatus(out, status)
    const p = await previewContinue(vault)
    if (p) {
      out('Prévia do que falta:')
      printPreview(out, p, status.op)
    } else {
      out('Não há operação pendente legível.')
    }
    if (!write) {
      if (p) out('Nada foi gravado (use --yes para continuar).')
      // Uma recusa na prévia do que falta (`running`, `exists`) sai 1, como a de uma operação nova;
      // sem pendência legível também, como o `continue --yes`.
      return !p || p.refusal ? 1 : 0
    }
    // Confirma a perda que esta mesma rodada mostrou; reconferida maior, recusa com a prévia nova.
    await continueOperation(vault, { confirmedLost: p?.lost ?? 0, username })
    return finish(out, vault.slug, await operationDone(vault.slug))
  }

  if (command === 'abandon') {
    if (!write) {
      const status = getOperation(vault.slug)
      printStatus(out, status)
      // A operação viva em outro processo recusaria o `--yes`: sai 1, como a recusa do `continue`.
      const busy = status.state === 'running'
      if (busy) out(`  recusa: ${refusalText('running')}`)
      out('Nada foi gravado (use --yes para abandonar as notas que faltam).')
      return busy ? 1 : 0
    }
    const s = await abandonOperation(vault, { username })
    if (s.state === 'incomplete') {
      printStatus(out, s)
      out('A configuração não pôde ser gravada agora: a operação continua pendente. Rode `abandon` de novo.')
      await waitBuild(out, operationRebuild(vault.slug))
      return 1
    }
    out('Operação abandonada.')
    const config = s.failures.filter(f => isConfigFailure(s, f))
    for (const f of s.failures) {
      out(`  ${config.includes(f) ? 'configuração não gravada' : 'ficou sem a operação'}: ${f.path}: ${failureMessage(f)}`)
    }
    const built = await waitBuild(out, operationRebuild(vault.slug))
    return config.length === 0 && built ? 0 : 1
  }

  const base = requireString(values.base as string | undefined, '--base')

  if (command === 'relink') {
    const entry = typeof values.entry === 'string' ? values.entry : undefined
    if (!write) {
      const { bases, orphans } = await describeBases(vault)
      const b = bases.find(x => x.path.toLowerCase() === base.toLowerCase())
      out(`Entrada atual: ${b?.entry ?? '(nenhuma)'}`)
      for (const o of orphans) out(`Entrada órfã: ${o}`)
      out('Nada foi gravado (use --yes para religar).')
      return 0
    }
    const changed = await relinkBase(vault, base, entry)
    out(changed ? 'Entrada religada.' : 'Nada a mudar.')
    return changed ? ((await waitBuild(out, runRebuild(vault.slug, { wait: true }))) ? 0 : 1) : 0
  }

  const op = buildOp(command, values)
  const preview = await previewOperation(vault, base, op)
  out(`Prévia: ${command} ${opTarget(op)} em ${base}`)
  printPreview(out, preview, op)
  if (preview.refusal) return 1
  if (!write) {
    out('Nada foi gravado (use --yes para aplicar).')
    return 0
  }
  await startOperation(vault, base, op, { confirmedLost: preview.lost, username })
  return finish(out, vault.slug, await operationDone(vault.slug))
}

/** Roda o script com os argumentos dados; devolve o código de saída. */
export async function main(argv: string[], out: Out = line => console.log(line)): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        vault: { type: 'string' },
        base: { type: 'string' },
        key: { type: 'string' },
        option: { type: 'string' },
        to: { type: 'string' },
        format: { type: 'string' },
        entry: { type: 'string' },
        user: { type: 'string' },
        yes: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
      },
    })
  } catch (e) {
    out(`${(e as Error).message}\n${USAGE}`)
    return 1
  }
  const [command, ...extra] = parsed.positionals
  if (!command || !COMMANDS.has(command) || extra.length > 0) {
    out(USAGE)
    return 1
  }
  try {
    const slug = requireString(parsed.values.vault, '--vault')
    const vault = getVaultBySlug(slug)
    if (!vault) {
      out(`Vault não encontrado: ${slug}`)
      return 1
    }
    return await runCommand(command, vault, parsed.values, out)
  } catch (e) {
    if (e instanceof UsageError) out(`${e.message}\n${USAGE}`)
    else if (e instanceof OperationLostChanged) {
      out(e.message)
      printPreview(out, e.preview)
    } else if (e instanceof OperationRefused) out(`Recusado: ${e.message}`)
    else if (e instanceof PropertyError) out(`Erro: ${e.message}`)
    else out(`Erro: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
}

if (!process.env.VITEST && /properties\.ts$/.test(process.argv[1] ?? '')) {
  main(process.argv.slice(2)).then(
    code => {
      process.exitCode = code
    },
    e => {
      console.error(e)
      process.exitCode = 1
    },
  )
}
