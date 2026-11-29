/**
 * Directories holding machine-generated content (build output, dependency
 * caches, IDE scratch state).
 *
 * Three subsystems need the same answer: the workspace watcher (chokidar must
 * not crawl them), the in-memory code index (must not read them), and the
 * search fallbacks. They used to keep separate exact-name lists, which missed
 * the very common "output directory with a suffix" shape — Cocos / Unity / UE
 * builds land in `out_749`, `build_target`, `dist_v2`, and a single one of
 * those with tens of thousands of files was enough to freeze the main process
 * while the watcher crawled it.
 *
 * The list must only ever contain rebuildable output — never source.
 */
const GENERATED_DIRS = new Set([
  // VCS / IDE state
  '.git', '.hg', '.svn', '.idea', '.vscode',
  // Dependencies
  'node_modules', 'bower_components', 'jspm_packages', 'vendor',
  // JS/TS build output & caches
  'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.output', '.svelte-kit',
  '.cache', '.turbo', '.parcel-cache', '.nyc_output',
  // Native / backend toolchains
  'target', 'bin', 'obj', 'pods', 'deriveddata',
  '.gradle', '.dart_tool', '.pub-cache',
  // Python
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'venv', '.venv',
  // Release packaging
  'release',
])

/**
 * The same, with an arbitrary suffix: `out_749`, `dist_v2`, `build-1`,
 * `out.debug`, `release_windows`. Matched on the bare directory name.
 */
const GENERATED_DIR_VARIANT_RE = /^(out|dist|build|release|coverage)[-_.][^/\\]*$/i

/** Is this a bare directory NAME that should be skipped? */
export function isGeneratedDir(name: string): boolean {
  if (!name) return false
  const lower = name.toLowerCase()
  return GENERATED_DIRS.has(lower) || GENERATED_DIR_VARIANT_RE.test(lower)
}

/** Is ANY segment of this path a generated directory? */
export function isGeneratedPath(p: string): boolean {
  if (!p) return false
  for (const segment of p.split(/[/\\]/)) {
    if (segment && isGeneratedDir(segment)) return true
  }
  return false
}
