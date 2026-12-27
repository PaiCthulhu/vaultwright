import fs from 'fs'
import path from 'path'
import { findKey } from '../lib/nfc'
import type { FolderState } from './relation-places'
import type { VaultIgnore } from './vault-ignore'

export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.avif'])

// Folga para o relógio do disco e a fração de ms do stat: uma nota recém-gravada pode vir 1 ms à frente.
const FUTURE_SLACK_MS = 2000

// Momento da nota para decidir se mudou: o maior entre mtime, ctime e birthtime
// (um arquivo copiado/movido mantém o mtime antigo, mas ganha ctime/birthtime novos).
// Timestamps no futuro (relógio adiantado, cópia que preserva datas) são ignorados: senão a nota
// nunca ficaria "anterior" a um build. Devolve -Infinity se os três estiverem no futuro.
export function noteTime(
  st: { mtimeMs: number; ctimeMs: number; birthtimeMs: number },
  now: number = Date.now(),
): number {
  return Math.max(...[st.mtimeMs, st.ctimeMs, st.birthtimeMs].filter(t => t <= now + FUTURE_SLACK_MS), -Infinity)
}

const NOOP_IGNORE: VaultIgnore = { ignores: () => false, ignoresDir: () => false }

export interface ScannedFile {
  absolutePath: string
  relativePath: string  // relativo ao vault root, sem .md, barras normais
  title: string
}

// Caminho relativo (com barras normais e extensão) de um arquivo ao vault root.
function relOf(vaultPath: string, full: string): string {
  return path.relative(vaultPath, full).replace(/\\/g, '/')
}

// Diz se o walkVault chegaria a visitar este arquivo (caminho relativo com extensão e barras '/').
// É a mesma regra da varredura: segmento vazio ou com ponto, pasta ignorada acima ou arquivo ignorado.
export function isScannedPath(relPath: string, ig: VaultIgnore): boolean {
  const parts = relPath.split('/')
  if (parts.some(seg => seg === '' || seg.startsWith('.'))) return false
  for (let i = 1; i < parts.length; i++) {
    if (ig.ignoresDir(parts.slice(0, i).join('/'))) return false
  }
  return !ig.ignores(relPath)
}

// O estado de uma pasta do vault, segmento a segmento pela listagem do disco, sem diferenciar caixa
// nem forma Unicode. Um link, uma junção, um arquivo ou um apelido do Windows (nome curto) no
// caminho não é pasta comum: a varredura não o visita. Cada pasta é listada uma vez só.
export function folderStates(vaultPath: string): (folder: string) => FolderState {
  const listings = new Map<string, { folders: string[]; others: string[] }>()
  const list = (rel: string) => {
    let l = listings.get(rel)
    if (!l) {
      const entries = fs.readdirSync(path.join(vaultPath, rel), { withFileTypes: true })
      const names = (dirs: boolean) => entries.filter(e => e.isDirectory() === dirs).map(e => e.name)
      listings.set(rel, (l = { folders: names(true), others: names(false) }))
    }
    return l
  }
  return folder => {
    if (folder === '/') return { kind: 'folder', folder }
    const segments = folder.split('/')
    let rel = ''
    try {
      for (const [i, seg] of segments.entries()) {
        const { folders, others } = list(rel)
        const name = findKey(folders, seg)
        if (name === undefined) {
          const taken = findKey(others, seg) !== undefined || fs.existsSync(path.join(vaultPath, rel, seg))
          if (taken) return { kind: 'blocked' }
          return { kind: 'missing', folder: [...(rel === '' ? [] : [rel]), ...segments.slice(i)].join('/') }
        }
        rel = rel === '' ? name : `${rel}/${name}`
      }
      return { kind: 'folder', folder: rel }
    } catch {
      return { kind: 'blocked' }
    }
  }
}

// Varre o vault aplicando `.viewerignore`: pula diretórios e arquivos casados.
function walkVault(
  vaultPath: string,
  ig: VaultIgnore,
  visitFile: (entryName: string, full: string, rel: string) => void,
): void {
  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      const rel = relOf(vaultPath, full)
      if (entry.isDirectory()) {
        if (ig.ignoresDir(rel)) continue
        walk(full)
      } else {
        if (ig.ignores(rel)) continue
        visitFile(entry.name, full, rel)
      }
    }
  }
  walk(vaultPath)
}

export function scanVault(vaultPath: string, ig: VaultIgnore = NOOP_IGNORE): ScannedFile[] {
  const results: ScannedFile[] = []
  walkVault(vaultPath, ig, (name, full, rel) => {
    if (name.endsWith('.md')) {
      results.push({ absolutePath: full, relativePath: rel.replace(/\.md$/, ''), title: name.slice(0, -3) })
    }
  })
  return results
}

export function scanCanvases(vaultPath: string, ig: VaultIgnore = NOOP_IGNORE): ScannedFile[] {
  const results: ScannedFile[] = []
  walkVault(vaultPath, ig, (name, full, rel) => {
    if (name.endsWith('.canvas')) {
      results.push({ absolutePath: full, relativePath: rel.replace(/\.canvas$/, ''), title: name.slice(0, -7) })
    }
  })
  return results
}

// As bases do Obsidian (`.base`), com a mesma regra de varredura. Aqui `relativePath` mantém a
// extensão (`Notes/My Base.base`): é o nome da base em `bases.json` e em `PageMeta.base`.
export function scanBases(vaultPath: string, ig: VaultIgnore = NOOP_IGNORE): ScannedFile[] {
  const results: ScannedFile[] = []
  walkVault(vaultPath, ig, (name, full, rel) => {
    if (name.endsWith('.base')) {
      results.push({ absolutePath: full, relativePath: rel, title: name.slice(0, -5) })
    }
  })
  return results
}

export function scanImages(vaultPath: string, ig: VaultIgnore = NOOP_IGNORE): Map<string, string> {
  const result = new Map<string, string>()
  walkVault(vaultPath, ig, (name, _full, rel) => {
    if (IMAGE_EXTS.has(path.extname(name).toLowerCase())) {
      result.set(name.toLowerCase(), rel)
    }
  })
  return result
}

// Todos os caminhos relativos (com `/`) de imagem do vault, com a mesma regra de varredura.
export function scanImagePaths(vaultPath: string, ig: VaultIgnore = NOOP_IGNORE): string[] {
  const result: string[] = []
  walkVault(vaultPath, ig, (name, _full, rel) => {
    if (IMAGE_EXTS.has(path.extname(name).toLowerCase())) result.push(rel)
  })
  return result
}
