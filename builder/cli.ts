import type { VaultConfig } from '@/types'

export interface CliArgs {
  vault?: string
  all: boolean
  first: string[]
}

// Parse sequencial: --first e --vault consomem o argumento seguinte, então uma nota
// chamada "--all" (ou "--vault") passada via --first não vira flag.
export function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { all: false, first: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--first') {
      if (i + 1 < argv.length) out.first.push(argv[++i])
    } else if (a === '--vault') {
      if (i + 1 < argv.length) out.vault = argv[++i]
      else out.vault = ''
    } else if (a === '--all') {
      out.all = true
    }
  }
  return out
}

const MAX_FAILURE_LINE = 300

// O começo da linha de resumo. O admin a reconhece por ele e mostra o motivo com um rótulo traduzido
// (`lib/build-failure.ts`); por isso o cliente importa este módulo, que não pode importar nada do Node.
export const FAILURE_PREFIX = 'Build falhou:'

// Uma linha que diga o erro, para o fim da saída de um build que falhou: quem lê só a última
// linha (o "Build all" do admin) veria o fecho do objeto que o Node imprime. A primeira linha
// não vazia da mensagem, com o nome antes quando não é `Error`; sem mensagem, o nome. Nunca lança.
export function failureLine(err: unknown): string {
  let text: string
  try {
    if (err instanceof Error) {
      const first = err.message.split('\n').map(l => l.trim()).find(l => l !== '')
      text = first === undefined ? err.name : err.name === 'Error' ? first : `${err.name}: ${first}`
    } else {
      text = String(err).split('\n').map(l => l.trim()).find(l => l !== '') ?? ''
    }
  } catch {
    text = 'erro sem descrição'
  }
  const line = `${FAILURE_PREFIX} ${text}`
  return line.length > MAX_FAILURE_LINE ? line.slice(0, MAX_FAILURE_LINE - 1) + '…' : line
}

// O fim do caminho de erro do CLI: o erro inteiro (com a pilha, para o log) e, por último, a linha
// de resumo.
export function reportFailure(err: unknown, log: (...args: unknown[]) => void = console.error): void {
  log(FAILURE_PREFIX, err)
  log(failureLine(err))
}

// Constrói todos os vaults; uma falha num vault é logada e não impede os seguintes.
// Devolve os slugs que falharam.
export async function buildAll(
  vaults: VaultConfig[],
  build: (vault: VaultConfig) => Promise<unknown>,
): Promise<string[]> {
  const failed: string[] = []
  for (const vault of vaults) {
    try {
      await build(vault)
    } catch (err) {
      console.error(`[${vault.slug}] Build falhou:`, err)
      failed.push(vault.slug)
    }
  }
  return failed
}
