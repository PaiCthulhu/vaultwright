'use client'

import { useState, useMemo, useEffect, useRef, useSyncExternalStore } from 'react'
import { useRouter } from 'next/navigation'
import { useI18n } from '@/components/i18n/I18nProvider'
import { useHydrated } from '@/components/shared/useHydrated'
import { readStorage, subscribeStorage, writeStorage } from '@/lib/storage-store'
import type { TreeNode } from '@/lib/vault-tree'
import type { PageSummary } from '@/builder/types'

interface SidebarPanelProps {
  slug: string
  currentPath: string
  pages: PageSummary[]
  tree: TreeNode[]
  onOpenGlobalGraph: () => void
  /** Ausente = quem vê não edita o vault, e o item não aparece. Recebe o botão que abriu. */
  onOpenDeleted?: (opener: HTMLElement) => void
}

function storageKey(slug: string) {
  return `vault-tree-open:${slug}`
}

const NO_FOLDERS: ReadonlySet<string> = new Set()

// Ancestor folder paths of a page path, e.g. "A/B/Page" -> ["A", "A/B"]
function ancestorFolderPaths(pagePath: string): string[] {
  const segments = pagePath.split('/')
  const out: string[] = []
  for (let i = 0; i < segments.length - 1; i++) {
    out.push(segments.slice(0, i + 1).join('/'))
  }
  return out
}

// Collect all folder paths in the tree.
function allFolderPaths(nodes: TreeNode[], acc: string[] = []): string[] {
  for (const n of nodes) {
    if (n.isFolder && n.folderPath) {
      acc.push(n.folderPath)
      allFolderPaths(n.children, acc)
    }
  }
  return acc
}

// The folders saved for a vault, from the stored JSON. Anything unreadable is no folder.
function parseSaved(raw: string | null): ReadonlySet<string> {
  if (!raw) return NO_FOLDERS
  try {
    const arr: unknown = JSON.parse(raw)
    if (!Array.isArray(arr)) return NO_FOLDERS
    return new Set(arr.filter((f): f is string => typeof f === 'string'))
  } catch {
    return NO_FOLDERS
  }
}

function saveFolders(slug: string, folders: Iterable<string>): void {
  writeStorage('session', storageKey(slug), JSON.stringify([...folders]))
}

// The folders opened to show where a page is, until the user opens or closes something there.
interface Reveal {
  slug: string
  path: string
  folders: ReadonlySet<string>
}

function revealOf(slug: string, path: string): Reveal {
  return { slug, path, folders: new Set(ancestorFolderPaths(path)) }
}

export function SidebarPanel({ slug, currentPath, pages, tree, onOpenGlobalGraph, onOpenDeleted }: SidebarPanelProps) {
  const [search, setSearch] = useState('')
  const router = useRouter()
  const { t } = useI18n()

  // Open folders = the ones saved in sessionStorage + the ancestors of the current page.
  //
  // sessionStorage is read as an external store: the server and the hydration see nothing saved,
  // so the FIRST render has only the current page's ancestors on both sides (no hydration
  // mismatch, no flash), and the saved folders join right after hydration (a union: it never
  // closes the current page's ancestors). The panel is mounted again on every navigation, and
  // the saved folders are what carries the tree from one page to the next.
  const savedRaw = useSyncExternalStore(
    subscribeStorage,
    () => readStorage('session', storageKey(slug)),
    () => null,
  )
  const saved = useMemo(() => parseSaved(savedRaw), [savedRaw])

  // Auto-reveal the ancestors of the current page (without collapsing anything else). The reveal
  // is not saved by itself: folders opened only to show a page close again when the user leaves
  // it. A navigation mounts the panel again, so the reveal comes from the initial state; the
  // adjustment while rendering covers a page or vault that changes without a new mount.
  const [reveal, setReveal] = useState(() => revealOf(slug, currentPath))
  if (reveal.slug !== slug || reveal.path !== currentPath) setReveal(revealOf(slug, currentPath))

  const openFolders = useMemo(() => {
    if (reveal.folders.size === 0) return saved
    const all = new Set(saved)
    for (const f of reveal.folders) all.add(f)
    return all
  }, [saved, reveal])

  // The saved folders join the tree right after hydration and push the current page's row down,
  // after it scrolled itself into view: scroll to it again, now with them open.
  const hydrated = useHydrated()
  const treeRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!hydrated) return
    treeRef.current?.querySelector('.filetree-node.active')?.scrollIntoView({ block: 'nearest' })
  }, [hydrated])

  // The latest open set, for the actions below: two of them in a row before a render both count,
  // because the second starts from what the first left.
  const openRef = useRef(openFolders)
  useEffect(() => {
    openRef.current = openFolders
  })

  // What the user opens or closes is saved whole, the reveal included, and ends the reveal of
  // this page: from then on an ancestor the user closed stays closed, until another page opens.
  function changeOpen(change: (open: Set<string>) => void) {
    const next = new Set(openRef.current)
    change(next)
    openRef.current = next
    saveFolders(slug, next)
    setReveal({ slug, path: currentPath, folders: NO_FOLDERS })
  }

  function toggleFolder(folderPath: string) {
    changeOpen(open => {
      if (!open.delete(folderPath)) open.add(folderPath)
    })
  }

  // Expand only (never collapse) — used when navigating to a folder note.
  function expandFolder(folderPath: string) {
    if (openRef.current.has(folderPath)) return
    changeOpen(open => open.add(folderPath))
  }

  function expandAll() {
    changeOpen(open => {
      for (const f of allFolderPaths(tree)) open.add(f)
    })
  }

  function collapseAll() {
    changeOpen(open => open.clear())
  }

  const filteredPages = useMemo(() => {
    if (!search) return null
    const q = search.toLowerCase()
    const score = (title: string): number => {
      const t = title.toLowerCase()
      if (t === q) return 0
      if (t.startsWith(q)) return 1
      if (t.includes(q)) return 2
      return 3 // only path matches
    }
    return pages
      .filter(p => p.title.toLowerCase().includes(q) || p.path.toLowerCase().includes(q))
      .sort((a, b) => {
        const sa = score(a.title)
        const sb = score(b.title)
        if (sa !== sb) return sa - sb
        return a.title.localeCompare(b.title, 'pt-BR')
      })
  }, [pages, search])

  function hrefFor(path: string) {
    return `/vault/${slug}/${path.split('/').map(encodeURIComponent).join('/')}`
  }

  function navigate(path: string) {
    router.push(hrefFor(path))
  }

  function onNavClick(path: string) {
    return (e: React.MouseEvent) => {
      if (e.defaultPrevented) return
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
      e.preventDefault()
      navigate(path)
    }
  }

  return (
    <div className="flex h-full flex-col" style={{ borderRight: '1px solid var(--border)' }}>
      {/* Search */}
      <div className="p-3 border-b" style={{ borderColor: 'var(--border)' }}>
        <input
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder={t('sidebar.search')}
          className="w-full rounded-md border px-3 py-1.5 text-[0.82rem]"
          style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
        />
      </div>

      {/* Expand / collapse all */}
      <div
        className="flex items-center justify-end gap-3 px-3 py-1.5 border-b"
        style={{ borderColor: 'var(--border)' }}
      >
        <button
          onClick={expandAll}
          className="text-[0.72rem] transition-colors"
          style={{ color: 'var(--text-muted)' }}
          onMouseEnter={e => (e.currentTarget.style.color = 'var(--text)')}
          onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-muted)')}
          title={t('sidebar.expandAllTitle')}
        >
          {t('sidebar.expandAll')}
        </button>
        <button
          onClick={collapseAll}
          className="text-[0.72rem] transition-colors"
          style={{ color: 'var(--text-muted)' }}
          onMouseEnter={e => (e.currentTarget.style.color = 'var(--text)')}
          onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-muted)')}
          title={t('sidebar.collapseAllTitle')}
        >
          {t('sidebar.collapseAll')}
        </button>
      </div>

      {/* Tree or search results */}
      <div ref={treeRef} className="flex-1 min-h-0 overflow-y-auto py-2 px-1">
        {filteredPages ? (
          filteredPages.map(p => (
            <a
              key={p.path}
              href={hrefFor(p.path)}
              onClick={onNavClick(p.path)}
              className={`filetree-node w-full text-left${p.path === currentPath ? ' active' : ''}`}
              aria-current={p.path === currentPath ? 'page' : undefined}
              style={{ textDecoration: 'none', color: p.path === currentPath ? undefined : 'inherit' }}
            >
              📄 {p.title}
            </a>
          ))
        ) : (
          tree.map((node, i) => (
            <TreeNodeItem
              key={i}
              node={node}
              depth={0}
              currentPath={currentPath}
              onNavigate={navigate}
              hrefFor={hrefFor}
              onNavClick={onNavClick}
              openFolders={openFolders}
              onToggleFolder={toggleFolder}
              onExpandFolder={expandFolder}
            />
          ))
        )}
      </div>

      {/* Footer: global graph trigger and, for who edits, the deleted notes */}
      <div className="shrink-0 px-3 py-2" style={{ borderTop: '1px solid var(--border)' }}>
        <button
          onClick={onOpenGlobalGraph}
          className="global-graph-trigger w-full"
          title={t('sidebar.globalGraphTitle')}
        >
          {t('sidebar.globalGraph')}
        </button>
        {onOpenDeleted && (
          <button
            type="button"
            onClick={e => onOpenDeleted(e.currentTarget)}
            className="global-graph-trigger mt-1.5 w-full"
          >
            {t('history.deletedNotes')}
          </button>
        )}
      </div>
    </div>
  )
}

// Indentation step per depth level (px) and fixed chevron-slot width (px).
const INDENT_STEP = 16
const CHEVRON_W = 16

const chevronStyle = (toggle: boolean): React.CSSProperties => ({
  display: 'inline-block',
  width: `${CHEVRON_W}px`,
  flexShrink: 0,
  textAlign: 'center',
  fontSize: '0.7rem',
  opacity: 0.6,
  cursor: toggle ? 'pointer' : undefined,
})
const iconStyle: React.CSSProperties = { flexShrink: 0 }
const labelStyle: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

// Animated expand/collapse wrapper: measures content height with JS and animates
// the `height` inline style (works regardless of external CSS / Tailwind quirks).
function Collapsible({ open, children }: { open: boolean; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const firstRender = useRef(true)
  const [height, setHeight] = useState<string>(open ? 'auto' : '0px')

  useEffect(() => {
    const el = ref.current
    if (!el) return
    // First commit: reflect initial state without animating.
    if (firstRender.current) {
      firstRender.current = false
      setHeight(open ? 'auto' : '0px')
      return
    }
    if (open) {
      setHeight(`${el.scrollHeight}px`)
      const id = window.setTimeout(() => setHeight('auto'), 220)
      return () => window.clearTimeout(id)
    } else {
      // From `auto`: pin the current height, then collapse to 0 next frame.
      setHeight(`${el.scrollHeight}px`)
      const id = window.requestAnimationFrame(() => {
        void el.offsetHeight // force reflow so the transition runs
        window.requestAnimationFrame(() => setHeight('0px'))
      })
      return () => window.cancelAnimationFrame(id)
    }
  }, [open])

  return (
    <div
      ref={ref}
      style={{ height, overflow: 'hidden', transition: 'height 0.2s ease' }}
    >
      {children}
    </div>
  )
}

function TreeNodeItem({
  node,
  depth,
  currentPath,
  onNavigate,
  hrefFor,
  onNavClick,
  openFolders,
  onToggleFolder,
  onExpandFolder,
}: {
  node: TreeNode
  depth: number
  currentPath: string
  onNavigate: (path: string) => void
  hrefFor: (path: string) => string
  onNavClick: (path: string) => (e: React.MouseEvent) => void
  openFolders: ReadonlySet<string>
  onToggleFolder: (folderPath: string) => void
  onExpandFolder: (folderPath: string) => void
}) {
  const indent = depth * INDENT_STEP
  // A folder's index page lives at its folderPath, so highlight the row when
  // either the folder note's page (node.path) or the folder index (folderPath)
  // is the current page.
  const isActive = node.path === currentPath || node.folderPath === currentPath
  const buttonRef = useRef<HTMLAnchorElement>(null)

  const isOpen = node.isFolder && !!node.folderPath && openFolders.has(node.folderPath)
  // Keep a folder's subtree mounted once it has been opened, so collapsing can
  // animate; folders never opened don't mount their subtree (performance).
  const [hasBeenOpen, setHasBeenOpen] = useState(isOpen)
  if (isOpen && !hasBeenOpen) setHasBeenOpen(true)

  // Scroll the active file into view on mount (the panel scrolls to it again after hydration).
  useEffect(() => {
    if (isActive && buttonRef.current) {
      buttonRef.current.scrollIntoView({ block: 'nearest' })
    }
  }, [isActive])

  if (node.isFolder) {
    const open = node.folderPath ? openFolders.has(node.folderPath) : false

    // Folder note: the folder itself is a navigable page. The chevron toggles
    // expansion; clicking the rest of the row navigates AND expands.
    const isFolderNote = !!node.path
    const chevron = open ? '▾' : '▸'

    const row = isFolderNote ? (
      <a
        ref={buttonRef}
        href={hrefFor(node.path as string)}
        onClick={e => {
          if (e.defaultPrevented) return
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
          e.preventDefault()
          onNavigate(node.path as string)
          if (node.folderPath) onExpandFolder(node.folderPath)
        }}
        className={`filetree-node is-folder w-full text-left${isActive ? ' active' : ''}`}
        aria-current={isActive ? 'page' : undefined}
        style={{ paddingLeft: `${8 + indent}px`, textDecoration: 'none', color: isActive ? undefined : 'inherit' }}
      >
        <span
          role="button"
          tabIndex={-1}
          style={chevronStyle(true)}
          onClick={e => {
            e.stopPropagation()
            e.preventDefault()
            if (node.folderPath) onToggleFolder(node.folderPath)
          }}
        >
          {chevron}
        </span>
        <span style={iconStyle}>📄</span>
        <span style={labelStyle}>{node.name}</span>
      </a>
    ) : (
      // Plain folder (no folder note): the row navigates to the folder's
      // auto-generated index page (at folderPath); the chevron toggles
      // expansion. Plain left-click also expands, mirroring folder notes.
      <a
        ref={buttonRef}
        href={node.folderPath ? hrefFor(node.folderPath) : undefined}
        onClick={e => {
          if (e.defaultPrevented) return
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
          e.preventDefault()
          if (node.folderPath) {
            onNavigate(node.folderPath)
            onExpandFolder(node.folderPath)
          }
        }}
        className={`filetree-node is-folder w-full text-left${isActive ? ' active' : ''}`}
        aria-current={isActive ? 'page' : undefined}
        style={{ paddingLeft: `${8 + indent}px`, textDecoration: 'none', color: isActive ? undefined : 'inherit' }}
      >
        <span
          role="button"
          tabIndex={-1}
          style={chevronStyle(true)}
          onClick={e => {
            e.stopPropagation()
            e.preventDefault()
            if (node.folderPath) onToggleFolder(node.folderPath)
          }}
        >
          {chevron}
        </span>
        <span style={iconStyle}>📁</span>
        <span style={labelStyle}>{node.name}</span>
      </a>
    )

    return (
      <div>
        {row}
        {hasBeenOpen && (
          <Collapsible open={open}>
            {node.children.map((child, i) => (
              <TreeNodeItem
                key={i}
                node={child}
                depth={depth + 1}
                currentPath={currentPath}
                onNavigate={onNavigate}
                hrefFor={hrefFor}
                onNavClick={onNavClick}
                openFolders={openFolders}
                onToggleFolder={onToggleFolder}
                onExpandFolder={onExpandFolder}
              />
            ))}
          </Collapsible>
        )}
      </div>
    )
  }

  return (
    <a
      ref={buttonRef}
      href={hrefFor(node.path as string)}
      onClick={onNavClick(node.path as string)}
      className={`filetree-node w-full text-left${isActive ? ' active' : ''}`}
      aria-current={isActive ? 'page' : undefined}
      style={{ paddingLeft: `${8 + indent}px`, textDecoration: 'none', color: isActive ? undefined : 'inherit' }}
    >
      <span style={chevronStyle(false)} />
      <span style={iconStyle}>📄</span>
      <span style={labelStyle}>{node.name}</span>
    </a>
  )
}
