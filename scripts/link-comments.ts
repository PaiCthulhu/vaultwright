// Liga a uma conta os comentários de um vault que têm só o nome de quem os escreveu (sem `author_id`,
// ou com o de uma conta que não existe). Uso (da raiz do projeto, onde estão o vaults.config.json e o
// users.db):
//
//   npx tsx scripts/link-comments.ts --vault <slug> --author <nome no arquivo> --user <username da conta> [--yes]
//
// Sem `--yes` só conta. Com `--yes` grava o `author_id`, espera o build do vault e lista o que não
// pôde ser regravado. Sai 1 num erro, com arquivo não regravado ou com o build que falhou.
import { parseArgs } from 'node:util'
import { linkComments } from '@/lib/comment-link'
import { dbGetUserByUid, dbGetUserByUsername } from '@/lib/db'
import { reasonOf } from '@/lib/error-reason'
import { runRebuild } from '@/lib/rebuild'
import { getVaultBySlug } from '@/lib/vault-config'

type Out = (line: string) => void

const USAGE =
  'Uso: npx tsx scripts/link-comments.ts --vault <slug> --author <nome no arquivo> --user <username da conta> [--yes]'

class UsageError extends Error {}

function requireString(v: string | undefined, flag: string): string {
  if (v === undefined || v === '') throw new UsageError(`Falta ${flag}`)
  return v
}

async function run(values: { vault?: string; author?: string; user?: string; yes?: boolean }, out: Out): Promise<number> {
  const slug = requireString(values.vault, '--vault')
  const author = requireString(values.author, '--author')
  const username = requireString(values.user, '--user')
  const vault = getVaultBySlug(slug)
  if (!vault) {
    out(`Vault não encontrado: ${slug}`)
    return 1
  }
  const user = dbGetUserByUsername(username)
  if (!user) {
    out(`Conta não encontrada: ${username}`)
    return 1
  }

  const write = values.yes === true
  const { found, linked, failed } = await linkComments(vault, {
    author, user, accountExists: uid => dbGetUserByUid(uid) !== undefined, write,
  })
  out(`Comentários de "${author}" sem conta: ${found}`)
  if (!write) {
    if (found > 0) out(`Nada foi gravado (use --yes para ligá-los à conta "${username}").`)
    return 0
  }
  out(`Ligados à conta "${username}": ${linked}`)
  for (const path of failed) out(`  não pôde ser regravado: ${path}`)
  if (linked === 0) return failed.length === 0 ? 0 : 1

  out('Build do vault…')
  const built = await runRebuild(slug, { wait: true })
  out(built.ok
    ? 'Build concluído.'
    : `Build falhou: ${built.output}\nOs comentários já foram gravados; refaça o build com: npx tsx builder/index.ts --vault ${slug}`)
  return failed.length === 0 && built.ok ? 0 : 1
}

/** Roda o script com os argumentos dados; devolve o código de saída. */
export async function main(argv: string[], out: Out = line => console.log(line)): Promise<number> {
  let values
  try {
    values = parseArgs({
      args: argv,
      options: {
        vault: { type: 'string' },
        author: { type: 'string' },
        user: { type: 'string' },
        yes: { type: 'boolean' },
      },
    }).values
  } catch (e) {
    out(`${(e as Error).message}\n${USAGE}`)
    return 1
  }
  try {
    return await run(values, out)
  } catch (e) {
    out(e instanceof UsageError ? `${e.message}\n${USAGE}` : `Erro ao rodar o comando: ${reasonOf(e)}`)
    return 1
  }
}

if (!process.env.VITEST && /link-comments\.ts$/.test(process.argv[1] ?? '')) {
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
