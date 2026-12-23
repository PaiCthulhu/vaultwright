// Processo filho dos testes do `property-undo`: começa a desfazer uma operação e morre logo depois de
// gravar uma das notas, sem encerrar nada.
//   node --import tsx property-undo-killed.ts <raiz> <vault> <id da operação> <nota>
import { opHooks } from '../../lib/property-ops'
import { startUndo } from '../../lib/property-undo'
import { makeVault } from './property-ops-fixture'

const [root, slug, id, last] = process.argv.slice(2)
process.cwd = () => root
opHooks.afterNote = p => {
  if (p === last) process.kill(process.pid, 'SIGKILL')
}
startUndo(makeVault(root, slug).vault, id, { username: 'bia' }).catch(e => {
  console.error(e)
  process.exit(3)
})
