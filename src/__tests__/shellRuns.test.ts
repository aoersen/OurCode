import { describe, it, expect, vi } from 'vitest'

// Same hermetic fakes as toolsHelpers.test.ts — helpers.ts imports the context
// engine and the ui store at module load.
vi.mock('../services/tools/context', () => ({
  loadIgnorePatterns: vi.fn(async () => {}),
  isIgnoredPath: vi.fn(() => false),
}))
vi.mock('@/stores/uiStore', () => ({
  useUIStore: { getState: () => ({ rootPath: 'C:/proj' }) },
}))

import { runCommand } from '../services/tools/helpers'
import { killShellRun, isShellRunLive } from '../services/tools/shellRuns'

describe('shell run registry', () => {
  it('is live while run_command is executing and gone once it settles', async () => {
    let finish: (value: { success: boolean; output: string }) => void = () => {}
    const shellExec = vi.fn(() => new Promise<{ success: boolean; output: string }>((resolve) => {
      finish = resolve
    }))
    const shellKill = vi.fn(async () => true)
    vi.stubGlobal('window', { electronAPI: { shellExec, shellKill } })

    const pending = runCommand('npm run build', 'C:/proj', 120_000, undefined, 'tc-build')
    expect(isShellRunLive('tc-build')).toBe(true)

    // The UI's 结束 button kills exactly this shell:exec call.
    const options = (shellExec.mock.calls[0] as unknown[])[2] as { requestId: string }
    expect(await killShellRun('tc-build')).toBe(true)
    expect(shellKill).toHaveBeenCalledWith(options.requestId)

    finish({ success: true, output: 'ok' })
    await expect(pending).resolves.toBe('ok')
    expect(isShellRunLive('tc-build')).toBe(false)
  })

  it('does not register without a tool-call id (background / non-UI callers)', async () => {
    const shellExec = vi.fn(async () => ({ success: true, output: 'ok' }))
    vi.stubGlobal('window', { electronAPI: { shellExec, shellKill: vi.fn(async () => true) } })

    await expect(runCommand('git status', 'C:/proj')).resolves.toBe('ok')
    expect(shellExec).toHaveBeenCalledTimes(1)
  })

  it('killShellRun returns false for an unknown or already finished command', async () => {
    expect(await killShellRun('missing-tool-call')).toBe(false)
  })
})
