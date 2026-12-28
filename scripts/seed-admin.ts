import { dbGetUserByUsername, dbCreateUser, dbFindUsernameConflict } from '@/lib/db'
import { hashPassword } from '@/lib/auth'
import { validateUsername } from '@/lib/username'

async function seed() {
  const input = process.argv[2] ?? 'admin'
  const password = process.argv[3] ?? 'admin123'

  // O nome exato que já existe sai antes da regra: rodar de novo com uma conta antiga não falha
  const existing = dbGetUserByUsername(input)
  if (existing) {
    console.log(`Usuário "${input}" já existe (id=${existing.id})`)
    process.exit(0)
  }

  const checked = validateUsername(input)
  if ('error' in checked) {
    console.error(checked.error)
    process.exit(1)
  }
  const username = checked.value

  const conflict = dbFindUsernameConflict(username)
  if (conflict) {
    console.error(`Username já existe como "${conflict.username}" (id=${conflict.id})`)
    process.exit(1)
  }

  const hash = await hashPassword(password)
  const user = dbCreateUser(username, hash, true)
  console.log(`Admin criado: id=${user.id} username=${user.username}`)
  console.log(`Senha: ${password}  ← troque após o primeiro login`)
}

seed().catch((err) => {
  console.error(err)
  process.exit(1)
})
