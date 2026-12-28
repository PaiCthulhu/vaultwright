// Processo filho dos testes de concorrência do `history-store`. Avisa que carregou o módulo, sem
// abrir banco nenhum, e espera uma linha do teste para começar.
//   node --import tsx history-store-writer.ts gravar <vault> <nota> <N>
//     grava N versões na mesma nota que o teste está gravando
//   node --import tsx history-store-writer.ts criar <pasta> <N> <intervalo>
//     cria o banco dos vaults <pasta>/0 a <pasta>/N-1, um a cada <intervalo> ms a partir do
//     instante (ms epoch) recebido na linha, para o teste criar ou ler o mesmo na mesma hora
import path from 'path'
import { closeHistory, withHistory } from '../../lib/history-store'
import { patientHistory } from './history-patient'

const [mode, target, ...rest] = process.argv.slice(2)
process.stdout.write('pronto\n')
process.stdin.once('data', data => {
  if (mode === 'gravar') {
    const [note, count] = rest
    for (let i = 0; i < Number(count); i++) {
      patientHistory(target, h => h.record(note, Buffer.from(`filho ${i}`), { source: 'external' }))
    }
  } else {
    const [count, step] = rest.map(Number)
    const start = Number(data.toString())
    let failed = 0
    for (let i = 0; i < count; i++) {
      while (Date.now() < start + i * step);
      try {
        withHistory(path.join(target, String(i)), h => h.live())
      } catch (e) {
        failed++
        console.error((e as Error).message)
      }
    }
    process.exitCode = failed === 0 ? 0 : 1
  }
  closeHistory()
  process.stdin.destroy()
})
