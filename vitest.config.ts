import { defineConfig } from 'vitest/config'
import os from 'os'
import path from 'path'

// No Windows, a primeira abertura de um arquivo recém-criado espera o antivírus varrê-lo, e essa
// espera cresce com a fila de arquivos novos da máquina inteira. Com um worker por núcleo, a
// própria suíte enche a fila: testes que leem o que acabaram de gravar chegaram a 8 s e
// estouravam o limite de 5 s. Com no máximo 8 workers a suíte leva o mesmo tempo, e a pior
// abertura cai de centenas para dezenas de ms.
const maxWorkers =
  process.platform === 'win32' ? Math.min(8, Math.max(os.availableParallelism() - 1, 1)) : undefined

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    maxWorkers,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
})
