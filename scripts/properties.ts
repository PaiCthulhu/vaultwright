// Operações de estrutura nas propriedades de uma base, pela linha de comando, com o mesmo motor
// da interface (`lib/property-ops.ts`). Uso (da raiz do projeto, onde está o vaults.config.json):
//
//   npx tsx scripts/properties.ts bases --vault <slug>
//   npx tsx scripts/properties.ts create    --vault <slug> --base <.base> --key <nome> --format <formato> [--target <alvo> [--limit 1]] [--yes]
//   npx tsx scripts/properties.ts rename    --vault <slug> --base <.base> --key <nome> --to <novo> [--yes]
//   npx tsx scripts/properties.ts duplicate --vault <slug> --base <.base> --key <nome> [--yes]
//   npx tsx scripts/properties.ts retype    --vault <slug> --base <.base> --key <nome> --format <formato> [--target <alvo> [--limit 1]] [--yes]
//   npx tsx scripts/properties.ts delete    --vault <slug> --base <.base> --key <nome> [--yes]
//   npx tsx scripts/properties.ts rename-option --vault <slug> --base <.base> --key <nome> --option <opção> --to <nova> [--yes]
//   npx tsx scripts/properties.ts delete-option --vault <slug> --base <.base> --key <nome> --option <opção> [--yes]
//   npx tsx scripts/properties.ts relink    --vault <slug> --base <.base> [--entry <entrada>] [--yes]
//   npx tsx scripts/properties.ts continue  --vault <slug> [--yes]
//   npx tsx scripts/properties.ts abandon   --vault <slug> [--yes]
//   npx tsx scripts/properties.ts operations --vault <slug> [--base <.base>]
//   npx tsx scripts/properties.ts undo <id> --vault <slug> [--yes]
//
// `--target` (uma pasta do vault, ou um `.base`) é obrigatório com `--format relation`, e só vale com ele;
// `--limit 1` deixa uma página por relação.
//
// Sem `--yes` (ou com `--dry-run`) só lê: imprime a prévia e sai 0, ou 1 com a prévia com recusa,
// o `abandon` com a operação viva em outro processo ou o `continue` sem pendência legível. Com
// `--yes` grava, espera o fim e roda o build do vault. Sai 1 numa recusa, num erro, com falhas ou
// com a gestão de propriedades desligada no vault. As notas que um desfazer deixa como estão não são
// falha: saem listadas, com o motivo. `--user <nome>` é o nome que vai no log (padrão
// `script`).
import { parseArgs } from 'node:util'
import { reasonOf } from '@/lib/error-reason'
import type { OperationFile } from '@/lib/history-store'
import { nfc } from '@/lib/nfc'
import { CONFIG_FILE, TYPES_FILE } from '@/lib/operation-history'
import { operationRecords, type OperationRecord } from '@/lib/operation-list'
import { getVaultBySlug } from '@/lib/vault-config'
import { PropertyError } from '@/lib/property-messages'
import type { KeptNote, UndoneFile } from '@/lib/property-pending'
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
  type BlockingOperation,
  type CreatableFormat,
  type OpPreview,
  type OpStatus,
  type PropertyOp,
} from '@/lib/property-ops'
import { UndoSettingsChanged, previewUndo, startUndo, type UndoPreview } from '@/lib/property-undo'
import { runRebuild, type RebuildResult } from '@/lib/rebuild'
import { parseRelationSetting, type RelationSetting } from '@/lib/relation-target'
import type { VaultConfig } from '@/types'

type Out = (line: string) => void

const OPS = new Set(['create', 'rename', 'duplicate', 'retype', 'delete', 'rename-option', 'delete-option'])
const COMMANDS = new Set([...OPS, 'bases', 'relink', 'continue', 'abandon', 'operations', 'undo'])

const USAGE =
  'Uso: npx tsx scripts/properties.ts ' +
  '<bases|create|rename|duplicate|retype|delete|rename-option|delete-option|relink|continue|abandon|operations|undo <id>> ' +
  '--vault <slug> [--base <.base>] [--key <nome>] [--option <opção>] [--to <novo>] [--format <formato>] [--target <alvo>] [--limit 1] [--entry <entrada>] ' +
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
  if (p.relation) {
    out(`  itens que já são links: ${p.relation.links}`)
    out(`  itens que viram link: ${p.relation.linked}`)
    out(`  itens que ficam soltos: ${p.relation.loose}`)
  }
  if (p.failing > 0) out(`  falhariam: ${p.failing}`)
  if (p.outside > 0) out(`  notas fora da base com a mesma chave (não mudam): ${p.outside}`)
  for (const s of p.skipped) out(`  de fora, ${SKIPPED[s.reason]}: ${s.count}`)
  for (const w of p.warnings) out(`  aviso: ${WARNINGS[w]}`)
  if (p.refusal) out(`  recusa: ${refusalText(p.refusal.code, p.refusal.detail, op)}`)
}

const refusalText = (code: Parameters<typeof refusalMessage>[0], detail?: string, op?: PropertyOp) =>
  detail ? `${refusalMessage(code, op)} (${detail})` : refusalMessage(code, op)

function printStatus(out: Out, s: OpStatus): void {
  // Num desfazer, `op` é o que a operação desfeita tinha feito.
  const what = s.undoOf !== undefined && s.op ? `, desfazer ${opText(s.op)}` : ''
  out(`Estado: ${s.state}${what}${s.base ? ` em ${s.base}` : ''}${s.total > 0 ? `, ${s.done}/${s.total} notas` : ''}`)
  if (s.undoOf !== undefined) printUndone(out, s)
  for (const f of s.failures) out(`  falha: ${f.path}: ${failureMessage(f)}`)
}

const KEPT: Record<KeptNote['reason'], string> = {
  'key-edited': 'a propriedade foi editada depois',
  unreadable: 'as propriedades não se leem',
  unsafe: 'não dá para voltar com segurança',
  hidden: 'o app não vê mais a nota',
}
const FILE_RESULTS: Record<UndoneFile['result'], string> = {
  back: 'de volta inteiro',
  fields: 'de volta só o que a operação mudou',
  kept: 'fica como está',
  same: 'nada a voltar',
}
const DROPS = 'sai também o que foi configurado depois na propriedade'
const FILE_REASONS: Record<NonNullable<UndoneFile['reason']>, string> = {
  edited: 'foi editado depois',
  unreadable: 'não pôde ser lido',
  unsafe: 'não dá para reescrever com segurança',
  notes: 'há notas que ainda usam a propriedade',
  missing: 'não está mais lá',
}

function printKept(out: Out, label: string, kept: readonly KeptNote[]): void {
  if (kept.length > 0) out(`  ${label}: ${kept.length}`)
  for (const k of kept) out(`    ${k.path}: ${KEPT[k.reason]}`)
}

function printFiles(out: Out, base: string, files: readonly UndoneFile[]): void {
  const names: Record<OperationFile, string> = { base, types: TYPES_FILE, config: CONFIG_FILE }
  for (const f of files) {
    const more = [
      ...(f.reason ? [FILE_REASONS[f.reason]] : []),
      ...(f.partial ? ['uma parte fica, porque foi editada depois'] : []),
      ...(f.dropsSettings ? [DROPS] : []),
    ]
    out(`  ${names[f.file]}: ${[FILE_RESULTS[f.result], ...more].join('; ')}`)
  }
}

function printUndone(out: Out, s: OpStatus): void {
  out(`  estão como antes no que a operação mudou: ${s.back ?? 0}`)
  printKept(out, 'ficaram como estavam', s.keptNotes ?? [])
  if (s.deleted) out(`  apagadas depois da operação: ${s.deleted}`)
  printFiles(out, s.base ?? '', s.files ?? [])
}

function printUndoPreview(out: Out, p: UndoPreview): void {
  out(`Prévia: desfazer ${opText(p.op)} em ${p.base} (${p.username}, ${when(p.at)})`)
  if (p.refusal?.code !== 'not-undoable') {
    out(`  voltam inteiras: ${p.whole}`)
    out(`  voltam só nas propriedades da operação: ${p.keys}`)
    if (p.done > 0) out(`  já estão como antes: ${p.done}`)
    printKept(out, 'ficam como estão', p.keptNotes)
    if (p.deleted > 0) out(`  apagadas depois da operação: ${p.deleted}`)
    if (p.failing > 0) out(`  falhariam: ${p.failing}`)
    printFiles(out, p.base, p.files)
  }
  if (p.refusal) out(`  recusa: ${refusalText(p.refusal.code)}`)
  if (p.refusal?.blockedBy) printBlocker(out, p.refusal.blockedBy)
}

// A operação a desfazer antes, com o id que o `undo` pede.
const printBlocker = (out: Out, b: BlockingOperation): void =>
  out(`  comece por ${b.id}: ${opText(b.op)} em ${b.base} (${b.username}, ${when(b.at)})`)

// A prévia do que falta num desfazer parado: nela não há perda de valor.
function printRemainingUndo(out: Out, p: OpPreview): void {
  out(`  notas consideradas: ${p.total}`)
  out(`  voltariam: ${p.changed}`)
  if (p.kept) out(`  ficariam como estão: ${p.kept}`)
  if (p.failing > 0) out(`  falhariam: ${p.failing}`)
  if (p.dropsSettings) out(`  ${DROPS}`)
  if (p.refusal) out(`  recusa: ${refusalText(p.refusal.code)}`)
}

// `AAAA-MM-DD HH:mm`, na hora local.
const when = (at: number): string => new Date(at).toLocaleString('sv-SE').slice(0, 16)

// `busy`: a operação do vault que ainda não terminou, e que recusaria o `undo`. `endless`: `o` ficou em
// andamento no histórico, e não é a que ainda pode terminar.
function printOperation(out: Out, o: OperationRecord, busy: string | null, endless: boolean): void {
  const can = busy ? `dá para desfazer depois que a operação ${busy} terminar` : 'dá para desfazer'
  const undo = o.state === 'undone' ? 'já desfeita'
    : endless ? 'o fim dela não foi registrado, e não dá para desfazer'
      : o.undoable ? can : 'não dá para desfazer agora'
  out(`${o.id}  ${when(o.startedAt)}  ${o.username}  ${opText(o.op)} em ${o.base}: ${o.notes} notas, ${undo}`)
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
  const typed = (): { format: CreatableFormat; relation?: RelationSetting } => {
    const f = format()
    if (f !== 'relation') {
      if (values.target !== undefined || values.limit !== undefined) throw new UsageError('--target e --limit só valem com --format relation')
      return { format: f }
    }
    const target = requireString(values.target as string | undefined, '--target')
    if (values.limit !== undefined && values.limit !== '1') throw new UsageError(`Limite inválido: ${values.limit}`)
    const relation = parseRelationSetting({ target, ...(values.limit === '1' ? { limit: 1 } : {}) })
    if (!relation) throw new UsageError(`Alvo inválido: ${target}`)
    return { format: f, relation }
  }
  const option = () => requireString(values.option as string | undefined, '--option')
  switch (command) {
    case 'create':
      return { kind: 'create', key, ...typed() }
    case 'rename':
      return { kind: 'rename', key, to: requireString(values.to as string | undefined, '--to') }
    case 'duplicate':
      return { kind: 'duplicate', key }
    case 'retype':
      return { kind: 'retype', key, ...typed() }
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

/** A operação em uma linha. A do histórico vem de um arquivo do vault, e pode não ter a forma. */
function opText(op: PropertyOp | Record<string, unknown>): string {
  if (typeof op.kind !== 'string' || !OPS.has(op.kind)) return '(operação ilegível)'
  const known = op as PropertyOp
  return `${known.kind} ${known.kind === 'rename' ? `"${known.key}" → "${known.to}"` : opTarget(known)}`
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
    const what = status.undoOf === undefined ? 'A operação' : 'O desfazer'
    out(`${what} ficou pendente. Corrija as notas e rode \`continue\`, ou desista com \`abandon\`.`)
  }
  const built = await waitBuild(out, operationRebuild(slug))
  return status.failures.length === 0 && built ? 0 : 1
}

async function runCommand(
  command: string, target: string | undefined, vault: VaultConfig, values: Record<string, string | boolean | undefined>, out: Out,
): Promise<number> {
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

  if (command === 'operations') {
    const fold = (p: string) => nfc(p).toLowerCase()
    const { base } = values
    const list = operationRecords(vault).filter(o => typeof base !== 'string' || fold(o.base) === fold(base))
    const current = getOperation(vault.slug)
    const busy = current.state === 'incomplete' ? 'parada' : current.state === 'running' ? 'em andamento' : null
    // Uma pendência sem identidade pode ser de qualquer uma.
    const endless = (o: OperationRecord) => o.state === 'running' && (!busy || (current.id !== undefined && current.id !== o.id))
    for (const o of list) printOperation(out, o, busy, endless(o))
    if (list.length === 0) out('Nenhuma operação no histórico.')
    else if (!vault.manageProperties) out(`${refusalText('disabled')}: nada se desfaz sem ela.`)
    if (busy) {
      const what = current.op ? ` (${current.undoOf === undefined ? '' : 'desfazer '}${opText(current.op)})` : ''
      out(`Há uma operação ${busy} neste vault${what}: ${busy === 'parada' ? 'termine-a antes, com `continue` ou `abandon`' : 'espere ela terminar'}.`)
    }
    return 0
  }

  if (command === 'undo') {
    const id = target!
    const preview = await previewUndo(vault, id)
    printUndoPreview(out, preview)
    if (preview.refusal) return 1
    if (!write) {
      out('Nada foi gravado (use --yes para desfazer).')
      return 0
    }
    // Confirma o que esta mesma rodada mostrou; se sairiam ajustes que ela não mostrou, recusa.
    await startUndo(vault, id, { username, confirmedDrops: preview.files.some(f => f.dropsSettings) })
    return finish(out, vault.slug, await operationDone(vault.slug))
  }

  if (command === 'continue') {
    const status = getOperation(vault.slug)
    printStatus(out, status)
    const p = await previewContinue(vault)
    if (p) {
      out('Prévia do que falta:')
      if (status.undoOf !== undefined) printRemainingUndo(out, p)
      else printPreview(out, p, status.op)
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
    await continueOperation(vault, { confirmedLost: p?.lost ?? 0, confirmedDrops: p?.dropsSettings === true, username })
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
    if (s.undoOf !== undefined) {
      // Abandonar um desfazer não grava nada: o que não voltou, configuração incluída, não é erro.
      out(s.abandoned
        ? 'Desfazer abandonado: o que já voltou fica, e a operação continua no histórico (veja `operations`).'
        : 'A operação já estava desfeita; só faltava encerrar o desfazer.')
      printUndone(out, s)
      for (const f of s.failures) out(`  não voltou: ${f.path}: ${failureMessage(f)}`)
      return (await waitBuild(out, operationRebuild(vault.slug))) ? 0 : 1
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
        target: { type: 'string' },
        limit: { type: 'string' },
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
  // Só o `undo` leva um segundo nome, o id da operação.
  if (!command || !COMMANDS.has(command) || extra.length !== (command === 'undo' ? 1 : 0)) {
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
    return await runCommand(command, extra[0], vault, parsed.values, out)
  } catch (e) {
    if (e instanceof UsageError) out(`${e.message}\n${USAGE}`)
    else if (e instanceof OperationLostChanged) {
      out(e.message)
      printPreview(out, e.preview)
    } else if (e instanceof UndoSettingsChanged) {
      out(e.message)
      if ('files' in e.preview) printUndoPreview(out, e.preview)
      else printRemainingUndo(out, e.preview)
    } else if (e instanceof OperationRefused) {
      out(`Recusado: ${e.message}`)
      if (e.blockedBy) printBlocker(out, e.blockedBy)
    } else if (e instanceof PropertyError) out(`Erro: ${e.message}`)
    else out(`Erro ao rodar o comando: ${reasonOf(e)}`)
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
