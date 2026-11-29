import type * as MonacoTypes from 'monaco-editor'

/**
 * Registry of the live Monaco models for open files.
 *
 * The Monaco model is the source of truth for a file's text once it is open.
 * Everything that needs the *current* content — saving, the AI prompt builder,
 * plugins — reads through here instead of a per-keystroke copy in the store.
 * The store keeps only the initial content (used to create the model) plus
 * metadata, so typing on a large file never materializes the whole document.
 *
 * Large files are streamed into the model in chunks: `registerLoader` pairs a
 * path with an async loader that the editor runs once it has created the model,
 * and `appendText` appends decoded chunks without touching the undo stack
 * (programmatic `applyEdits` is not undoable — verified empirically).
 *
 * NOTE: this module deliberately has NO runtime import of Monaco. It is part
 * of the startup graph (editorStore imports it for tab/save bookkeeping), and
 * a static Monaco import here used to drag the whole editor into the first
 * paint. Only type imports and model methods are used; everything that needs
 * the editor runtime is awaited through `monacoRuntime`.
 */
const models = new Map<string, MonacoTypes.editor.ITextModel>()

export function registerModel(path: string, model: MonacoTypes.editor.ITextModel): void {
  models.set(path, model)
}

export function unregisterModel(path: string): void {
  models.delete(path)
}

export function getModel(path: string): MonacoTypes.editor.ITextModel | undefined {
  return models.get(path)
}

/** All registered paths (used to dispose models of closed files). */
export function getRegisteredPaths(): string[] {
  return Array.from(models.keys())
}

/**
 * The live text of a file: the model's content when the file is open, otherwise
 * the store's copy (`fallback`). Callers must pass their stored content so a
 * file without an open editor still returns something.
 */
export function getFileContent(path: string, fallback?: string): string {
  return models.get(path)?.getValue() ?? fallback ?? ''
}

// --- Streaming loaders -------------------------------------------------------

type StreamLoader = (model: MonacoTypes.editor.ITextModel) => Promise<void>

const loaders = new Map<string, StreamLoader>()
const loading = new Map<string, Promise<void>>()

/** Register an async loader for a path that is about to be opened. */
export function registerLoader(path: string, loader: StreamLoader): void {
  loaders.set(path, loader)
}

/** Consume (and remove) the pending loader for a path, if any. */
export function takeLoader(path: string): StreamLoader | undefined {
  const loader = loaders.get(path)
  loaders.delete(path)
  return loader
}

/** Track an in-flight load so save/revert can wait for it to finish. */
export function trackLoad(path: string, promise: Promise<void>): void {
  loading.set(path, promise)
  promise.then(
    () => loading.delete(path),
    () => loading.delete(path),
  )
}

/** Resolve when the file at `path` has finished loading (undefined if not loading). */
export function waitForLoad(path: string): Promise<void> | undefined {
  return loading.get(path)
}

/**
 * Append decoded text at the end of a model (streaming load; not undoable).
 * Uses a plain IRange literal instead of `new monaco.Range(...)` so this module
 * stays free of the Monaco runtime.
 */
export function appendText(model: MonacoTypes.editor.ITextModel, text: string): void {
  if (!text) return
  const lastLine = model.getLineCount()
  const lastColumn = model.getLineMaxColumn(lastLine)
  model.applyEdits([
    {
      range: {
        startLineNumber: lastLine,
        startColumn: lastColumn,
        endLineNumber: lastLine,
        endColumn: lastColumn,
      },
      text,
    },
  ])
}

/**
 * Monaco's `EndOfLineSequence` enum values (LF = 0, CRLF = 1). Numeric values
 * are used here for the same reason as the plain range above — importing the
 * enum would pull the Monaco runtime module into the startup graph.
 */
const EOL_LF = 0
const EOL_CRLF = 1

/** Match the model's EOL to the file's so streaming appends round-trip exactly. */
export function setModelEol(model: MonacoTypes.editor.ITextModel, lineEnding: 'lf' | 'crlf'): void {
  model.setEOL(lineEnding === 'crlf' ? EOL_CRLF : EOL_LF)
}

/** Yield to the event loop so the UI can paint between streamed chunks. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}
