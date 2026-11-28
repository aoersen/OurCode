import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  parsePorcelainZ,
  classifyCandidates,
  captureRunPreState,
  buildRunCommandCheckpoint,
  type RunFileState,
} from '@/services/runCommandCheckpoint'

function fileState(overrides: Partial<RunFileState> = {}): RunFileState {
  return { existed: true, content: 'x', tracked: true, ...overrides }
}

describe('parsePorcelainZ', () => {
  it('parses plain modified / untracked entries', () => {
    const entries = parsePorcelainZ(' M src/a.ts\0?? new.txt\0A  added.ts\0')
    expect(entries).toEqual([
      { code: ' M', path: 'src/a.ts' },
      { code: '??', path: 'new.txt' },
      { code: 'A ', path: 'added.ts' },
    ])
  })

  it('keeps spaces inside paths intact (-z form)', () => {
    const entries = parsePorcelainZ(' M my dir/file one.ts\0')
    expect(entries).toEqual([{ code: ' M', path: 'my dir/file one.ts' }])
  })

  it('rename entries carry their trailing old-path item in renameFrom', () => {
    const entries = parsePorcelainZ('R  new.ts\0old.ts\0 M after.ts\0')
    expect(entries).toEqual([
      { code: 'R ', path: 'new.ts', renameFrom: 'old.ts' },
      { code: ' M', path: 'after.ts' },
    ])
  })

  it('rename entries without an old-path item do not crash', () => {
    const entries = parsePorcelainZ('R  new.ts\0')
    expect(entries).toEqual([{ code: 'R ', path: 'new.ts', renameFrom: undefined }])
  })

  it('survives empty and garbage output', () => {
    expect(parsePorcelainZ('')).toEqual([])
    expect(parsePorcelainZ('ab\0')).toEqual([])
  })
})

describe('classifyCandidates', () => {
  it('files dirty before the run come from the capture', () => {
    const pre = new Map([['a.ts', fileState()]])
    const post = new Map([['a.ts', ' M']])
    expect(classifyCandidates(pre, post)).toEqual([{ rel: 'a.ts', source: 'captured' }])
  })

  it('a dirty file the command cleaned back to HEAD is still captured', () => {
    const pre = new Map([['a.ts', fileState()]])
    expect(classifyCandidates(pre, new Map())).toEqual([{ rel: 'a.ts', source: 'captured' }])
  })

  it('files clean before the run come from HEAD (modified or deleted)', () => {
    const post = new Map([['a.ts', ' M'], ['b.ts', ' D']])
    expect(classifyCandidates(new Map(), post)).toEqual([
      { rel: 'a.ts', source: 'head' },
      { rel: 'b.ts', source: 'head' },
    ])
  })

  it('untracked files the command created are marked as new', () => {
    const post = new Map([['gen.txt', '??']])
    expect(classifyCandidates(new Map(), post)).toEqual([{ rel: 'gen.txt', source: 'new' }])
  })

  it('oversized captures are skipped (revert would write empty content)', () => {
    const pre = new Map([['big.bin', fileState({ oversized: true })]])
    const post = new Map([['big.bin', ' M']])
    expect(classifyCandidates(pre, post)).toEqual([{ rel: 'big.bin', source: 'skip' }])
  })

  it('an untracked file deleted by the command is captured (restore-able)', () => {
    const pre = new Map([['gone.txt', fileState({ tracked: false })]])
    expect(classifyCandidates(pre, new Map())).toEqual([{ rel: 'gone.txt', source: 'captured' }])
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Stub the renderer bridge for one repo: clean before the command, then
 *  `postStatus` after it. */
function stubRepo(postStatus: string): {
  stat: ReturnType<typeof vi.fn>
  readFile: ReturnType<typeof vi.fn>
  checkpointCreate: ReturnType<typeof vi.fn>
} {
  const stat = vi.fn(async () => ({ size: 10, isFile: true }))
  const readFile = vi.fn(async () => ({ content: 'x', encoding: 'utf-8', hasBom: false }))
  const checkpointCreate = vi.fn(async () => ({ ok: true }))
  let statusCalls = 0
  vi.stubGlobal('window', {
    electronAPI: {
      gitExec: vi.fn(async (_cwd: string, args: string[]) => {
        if (args[0] === 'rev-parse') return { success: true, output: 'E:\\proj' }
        if (args[0] === 'status') {
          // First status = pre-state (clean), second = post-state.
          const output = statusCalls++ === 0 ? '' : postStatus
          return { success: true, output }
        }
        return { success: false, output: '' }
      }),
      gitExecRaw: vi.fn(async () => ({ success: true, output: 'head-content' })),
      stat,
      readFile,
      checkpointCreate,
    },
  })
  return { stat, readFile, checkpointCreate }
}

describe('buildRunCommandCheckpoint', () => {
  it('records command-created files without reading their contents', async () => {
    const { stat, readFile, checkpointCreate } = stubRepo(
      '?? out_749/a.smali\0?? out_749/b.smali\0'
    )
    const pre = await captureRunPreState('E:\\proj', 'E:\\proj')
    expect(pre).not.toBeNull()

    const cp = await buildRunCommandCheckpoint(pre!, 'apktool d app.apk', 's1')

    // After an unzip this used to stat+read every new file (thousands of IPC
    // round-trips). Existence is already proven by `git status`; the snapshot
    // only needs "absent before".
    expect(stat).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
    expect(cp?.files).toEqual([
      { path: 'E:\\proj\\out_749\\a.smali', content: '', existed: false },
      { path: 'E:\\proj\\out_749\\b.smali', content: '', existed: false },
    ])
    expect(checkpointCreate).toHaveBeenCalledTimes(1)
  })

  it('does not snapshot an untracked directory as a file', async () => {
    const { checkpointCreate } = stubRepo('?? out_749/\0')
    const pre = await captureRunPreState('E:\\proj', 'E:\\proj')
    const cp = await buildRunCommandCheckpoint(pre!, 'unzip app.apk', 's1')
    expect(cp).toBeNull()
    expect(checkpointCreate).not.toHaveBeenCalled()
  })

  it('still snapshots a modified tracked file from HEAD', async () => {
    const { stat, readFile } = stubRepo(' M src/a.ts\0')
    const pre = await captureRunPreState('E:\\proj', 'E:\\proj')
    const cp = await buildRunCommandCheckpoint(pre!, 'format', 's1')
    expect(stat).toHaveBeenCalled()
    expect(readFile).toHaveBeenCalled()
    expect(cp?.files).toEqual([
      { path: 'E:\\proj\\src\\a.ts', content: 'head-content', existed: true },
    ])
  })
})
