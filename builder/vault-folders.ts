import { isInCommentsFolder } from './note-family'
import type { PlaceFolders } from './relation-places'
import { folderStates, isScannedPath } from './scanner'
import type { VaultIgnore } from './vault-ignore'

/**
 * As pastas do vault como `diskPlaces` as pergunta: o build e o servidor criam o seu aqui, para que
 * os lugares do menu e os da gravação sigam a mesma regra. Guarda o que leu do disco: vale para um
 * build ou um pedido.
 */
export function vaultFolders(vaultPath: string, ig: VaultIgnore): PlaceFolders {
  return {
    folderState: folderStates(vaultPath),
    // Uma nota qualquer, porque o `.viewerignore` pode esconder só os arquivos da pasta.
    isShownFolder: folder => {
      const note = `${folder === '/' ? '' : `${folder}/`}nova nota.md`
      return !isInCommentsFolder(note) && isScannedPath(note, ig)
    },
  }
}
