import path from 'path'
import { IMAGE_EXTS, scanImagePaths } from '@/builder/scanner'
import { loadVaultIgnore } from '@/builder/vault-ignore'
import { safePagePath, scannedVaultFile, type VaultFile } from '@/lib/pending-page'
import { nfc } from '@/lib/nfc'

// No máximo quantas imagens a busca devolve de uma vez.
export const COVER_LIST_LIMIT = 50

// Todas as imagens do vault (caminho relativo com `/`), em ordem alfabética. Lança se a pasta
// não puder ser lida.
export function listVaultImages(vaultPath: string): string[] {
  // Só o que a rota e a validação aceitam (`safePagePath`): um nome com `:`, `?`, `*` ou controle
  // apareceria na busca com a miniatura quebrada e daria 400 ao salvar. Um arquivo-link ainda pode
  // aparecer (o scanner do build o trata como arquivo) e é recusado pela rota.
  return scanImagePaths(vaultPath, loadVaultIgnore(vaultPath))
    .filter(p => safePagePath(p))
    .sort((a, b) => a.localeCompare(b))
}

export interface ImageSearch {
  images: string[]
  matched: number
  total: number
}

// Filtra por trecho do caminho, em NFC e sem diferenciar caixa. `q` vazio casa tudo.
export function searchVaultImages(all: readonly string[], q: string, limit = COVER_LIST_LIMIT): ImageSearch {
  const needle = nfc(q.trim()).toLowerCase()
  const hits = needle === '' ? all : all.filter(p => nfc(p).toLowerCase().includes(needle))
  return { images: hits.slice(0, limit), matched: hits.length, total: all.length }
}

// A imagem do vault que este caminho nomeia, ou null. O caminho tem de ser seguro, ter extensão de
// imagem, ser algo que o scanner visitaria e igualar o caminho canônico do disco (caixa inclusa).
export function vaultImageFile(vaultPath: string, rel: string): VaultFile | null {
  if (!safePagePath(rel)) return null
  if (!IMAGE_EXTS.has(path.extname(rel).toLowerCase())) return null
  const file = scannedVaultFile(vaultPath, rel, loadVaultIgnore(vaultPath))
  return file && file.rel === rel ? file : null
}

// Valida a capa que chega do admin. `current` é a capa já salva: repetir a mesma não é conferida no
// disco (o vault pode ter perdido a imagem, e isso não deve travar outras edições). Uma capa nova
// tem de ser o caminho exato de uma imagem do vault, sem aparar.
export function validateCoverImage(
  input: unknown,
  vaultPath: string,
  current: string | null,
): { value: string | null } | { error: string } {
  if (input === null || input === undefined) return { value: null }
  if (typeof input !== 'string') return { error: 'Imagem de capa deve ser string ou null' }
  if (input.trim() === '') return { value: null }
  if (input === current) return { value: input }
  if (vaultImageFile(vaultPath, input)) return { value: input }
  return { error: 'A capa precisa ser uma imagem do vault' }
}
