import { create } from 'zustand'
import type * as MonacoTypes from 'monaco-editor'
import { useEditorStore } from '@/stores/editorStore'
import { loadMonacoModule } from '@/editor/monacoRuntime'

export type ProblemSeverity = 'error' | 'warning' | 'info' | 'hint'

export interface Problem {
  filePath: string
  fileName: string
  line: number
  column: number
  endLine: number
  endColumn: number
  message: string
  severity: ProblemSeverity
  source?: string
}

interface ProblemsState {
  problems: Problem[]
  isOpen: boolean
  setOpen: (open: boolean) => void
  toggle: () => void
  refresh: () => void
  openProblem: (problem: Problem) => Promise<void>
}

const SEVERITY_RANK: Record<ProblemSeverity, number> = { error: 0, warning: 1, info: 2, hint: 3 }

/**
 * Monaco's MarkerSeverity enum values (Hint = 1, Info = 2, Warning = 4,
 * Error = 8). Numeric values keep this module free of the Monaco runtime at
 * import time — it is part of the startup graph via the StatusBar, and a static
 * `monacoSetup` import here used to pull the whole editor into the first paint.
 */
const MARKER_SEVERITY = { Hint: 1, Info: 2, Warning: 4, Error: 8 } as const

function markerToProblem(
  marker: MonacoTypes.editor.IMarker,
  filePath: string,
  fileName: string,
): Problem {
  const severityMap: Record<number, ProblemSeverity> = {
    [MARKER_SEVERITY.Error]: 'error',
    [MARKER_SEVERITY.Warning]: 'warning',
    [MARKER_SEVERITY.Info]: 'info',
    [MARKER_SEVERITY.Hint]: 'hint',
  }
  return {
    filePath,
    fileName,
    line: marker.startLineNumber,
    column: marker.startColumn,
    endLine: marker.endLineNumber,
    endColumn: marker.endColumn,
    message: marker.message,
    severity: severityMap[marker.severity] ?? 'info',
    source: marker.source,
  }
}

/** Reveal a position in the editor once its model matches the target file. */
async function revealInEditor(filePath: string, line: number, column: number): Promise<void> {
  const { monaco } = await loadMonacoModule()
  const targetUri = monaco.Uri.file(filePath).toString()
  for (let i = 0; i < 30; i++) {
    const editor = (window as unknown as { __monacoEditor?: MonacoTypes.editor.IStandaloneCodeEditor }).__monacoEditor
    if (editor) {
      const model = editor.getModel()
      if (model?.uri.toString() === targetUri) {
        editor.setPosition({ lineNumber: line, column })
        editor.revealLineInCenter(line)
        editor.focus()
        return
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
}

export const useProblemsStore = create<ProblemsState>((set, get) => ({
  problems: [],
  isOpen: false,

  setOpen: (open) => set({ isOpen: open }),
  toggle: () => set((s) => ({ isOpen: !s.isOpen })),

  /** Re-read Monaco markers for every open model into the panel's list. */
  refresh: () => {
    // Markers only exist once Monaco is loaded; the import resolves from cache
    // when an editor/file is open, and stays a no-op-ish microtask otherwise.
    void (async () => {
      const { monaco } = await loadMonacoModule()
      const openFiles = useEditorStore.getState().openFiles
      // Map each open file to its model URI string for exact matching. `Uri.file`
      // is the canonical conversion (the old `Uri.parse('file:///' + path)` left
      // backslashes encoded differently on Windows).
      const uriToFile = new Map<string, string>()
      for (const f of openFiles) {
        uriToFile.set(monaco.Uri.file(f.path).toString(), f.path)
      }

      const problems: Problem[] = []
      for (const marker of monaco.editor.getModelMarkers({})) {
        const filePath = marker.resource ? uriToFile.get(marker.resource.toString()) : undefined
        if (!filePath) continue
        problems.push(markerToProblem(marker, filePath, filePath.split(/[/\\]/).pop() || filePath))
      }
      problems.sort((a, b) => {
        if (a.filePath !== b.filePath) return a.filePath.localeCompare(b.filePath)
        if (SEVERITY_RANK[a.severity] !== SEVERITY_RANK[b.severity]) {
          return SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
        }
        return a.line - b.line
      })
      // Monaco fires onDidChangeMarkers even when nothing actually changed;
      // skipping the set when the list is identical keeps every subscriber
      // (StatusBar counts, ProblemsPanel) from re-rendering on no-op marker flushes.
      const current = get().problems
      if (current.length === problems.length && JSON.stringify(current) === JSON.stringify(problems)) return
      set({ problems })
    })()
  },

  openProblem: async (problem) => {
    await useEditorStore.getState().openFile(problem.filePath)
    await revealInEditor(problem.filePath, problem.line, problem.column)
  },
}))

/**
 * Subscribe to Monaco's marker stream once. Called from the editor mount (the
 * only place markers can appear), so this no longer loads Monaco during app
 * startup; the dynamic import resolves from cache there.
 */
let markersSubscribed = false
export async function ensureProblemsSubscription(): Promise<void> {
  if (markersSubscribed) return
  markersSubscribed = true
  const { monaco } = await loadMonacoModule()
  monaco.editor.onDidChangeMarkers(() => useProblemsStore.getState().refresh())
  // Pick up any markers created before the subscription (e.g. a second panel).
  useProblemsStore.getState().refresh()
}
