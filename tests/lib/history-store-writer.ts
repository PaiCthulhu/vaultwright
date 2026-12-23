// Processo filho do teste de concorrência do `history-store`: grava N versões na mesma nota que
// o teste está gravando. Uso: node --import tsx history-store-writer.ts <vault> <nota> <N>
import { closeHistory, withHistory } from '../../lib/history-store'

const [vaultPath, note, count] = process.argv.slice(2)
withHistory(vaultPath, h => h.last(note))
process.stdout.write('pronto\n')
process.stdin.once('data', () => {
  for (let i = 0; i < Number(count); i++) {
    withHistory(vaultPath, h => h.record(note, Buffer.from(`filho ${i}`), { source: 'external' }))
  }
  closeHistory()
  process.stdin.destroy()
})
