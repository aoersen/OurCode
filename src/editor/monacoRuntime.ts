/**
 * Lazily-loaded Monaco runtime.
 *
 * `monacoSetup` statically pulls the editor core, ~45 Monarch tokenizers and
 * three language-service contributions (~9 MB of JS). It used to enter the
 * startup graph through `editorStore` / `problemsStore` / `modelRegistry`, so
 * every window paid to parse it before the chat was usable — even when the
 * user never opened the editor.
 *
 * Code that only needs Monaco once an editor/file exists should await this
 * loader instead of importing `monacoSetup` directly. The loaded module is
 * cached for the lifetime of the renderer; calling `loadMonacoModule()` after
 * the editor chunk has loaded resolves on the next microtask.
 */
type MonacoModule = typeof import('@/editor/monacoSetup')

let loaded: MonacoModule | null = null
let pending: Promise<MonacoModule> | null = null

/** Monaco module if it has already been loaded, otherwise null (never loads). */
export function getLoadedMonacoModule(): MonacoModule | null {
  return loaded
}

/**
 * Load (or return) the Monaco module. The dynamic import keeps Monaco in its
 * own chunk; the editor, LSP and problems panels all share this single load.
 */
export function loadMonacoModule(): Promise<MonacoModule> {
  if (loaded) return Promise.resolve(loaded)
  if (!pending) {
    pending = import('@/editor/monacoSetup').then((mod) => {
      loaded = mod
      return mod
    })
  }
  return pending
}
