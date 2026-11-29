/**
 * Shared drag-and-drop path resolution for the composers.
 *
 * A drop's DataTransfer is the only channel that says WHERE a dragged file
 * lives, and drag sources disagree about which channel they fill: Explorer may
 * deliver `files`, only `items`, or only a `text/uri-list`. Keeping the
 * resolution in one place makes the chat composer and the welcome composer
 * accept exactly the same drags.
 */
import { extractPathsFromUriList } from './fileRefs'

/**
 * Resolve the absolute path of a dropped File. Prefers the preload's
 * webUtils.getPathForFile bridge, then falls back to the legacy File.path
 * that Electron ≤ 31 still exposes. Without the fallback, a stale preload
 * (app started before the bridge was added) makes every OS drop silently
 * no-op. Returns '' when the file has no resolvable path.
 */
export function resolveFilePath(file: File): string {
  const api = (window as any).electronAPI
  if (api?.getPathForFile) {
    try {
      const p: unknown = api.getPathForFile(file)
      if (typeof p === 'string' && p) return p
    } catch {
      /* bridge unavailable/throws — try the legacy path below */
    }
  }
  const legacy = (file as any).path
  return typeof legacy === 'string' ? legacy : ''
}

/**
 * Extract absolute paths from a drop's DataTransfer through every channel that
 * can carry them. Some drag sources / environments don't populate
 * `dataTransfer.files` on drop even though the drag was accepted (dragover
 * showed the hint); the files may still be reachable via `items` or the
 * `text/uri-list` payload (file:// URLs). Returns [] when nothing resolved.
 */
export function extractDroppedPaths(dt: DataTransfer | null): string[] {
  if (!dt) return []
  const paths: string[] = []

  // 1) dataTransfer.files (standard OS file drags)
  for (const file of Array.from(dt.files)) {
    const p = resolveFilePath(file)
    if (p) paths.push(p)
  }

  // 2) dataTransfer.items — file-kind items when .files came up empty. Prefer
  //    webkitGetAsEntry(): it reports the real absolute path (drive + fullPath)
  //    for BOTH files and folders, and works even when the File objects carry
  //    no path (files:0 is common on some drag sources / sandboxed renderers).
  if (paths.length === 0) {
    for (const item of Array.from(dt.items)) {
      if (item.kind !== 'file') continue
      const entry = (item as any).webkitGetAsEntry?.()
      if (entry) {
        const rootName = String(entry.filesystem?.name || '')
        const fullPath = String(entry.fullPath || '')
        if (rootName && fullPath) {
          const drive = rootName.endsWith(':') ? rootName : rootName + ':'
          paths.push(drive + fullPath.replace(/\//g, '\\'))
          continue
        }
      }
      const f = item.getAsFile()
      if (!f) continue
      const p = resolveFilePath(f)
      if (p) paths.push(p)
    }
  }

  // 3) text/uri-list → file:// URLs (last resort; some drag sources send only
  //    URI data and no File objects — e.g. browsers / virtual file items)
  if (paths.length === 0) {
    const uris = dt.getData('text/uri-list') || dt.getData('text/plain') || ''
    for (const p of extractPathsFromUriList(uris)) paths.push(p)
  }
  return paths
}

/** Whether a drag payload carries OS file data at all (used to decide whether
 *  an empty result is an error worth surfacing vs. a plain text drag). */
export function dragHasFiles(dt: DataTransfer | null): boolean {
  if (!dt) return false
  return Array.from(dt.types).includes('Files') || dt.files.length > 0 || Array.from(dt.items).some((i) => i.kind === 'file')
}

/** Whether the drag started on the app's own file tree. The tree always sets
 *  this MIME type (see FileTreeNode.handleDragStart), which survives HMR. */
export function hasTreeFileDrag(dt: DataTransfer | null): boolean {
  if (!dt) return false
  return Array.from(dt.types).includes('application/x-ourcode-path')
}
