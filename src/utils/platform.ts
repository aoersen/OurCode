/**
 * Host-platform helpers for prompt / tool-description text.
 *
 * The preload exposes `process.platform` synchronously — the exact value the
 * main process uses to pick powershell.exe vs bash for run_command — so the
 * renderer can build platform-correct shell guidance without an IPC
 * round-trip. Tests (Node environment, no electron bridge) fall back to the
 * legacy navigator.platform tokens, and to null when neither exists.
 */

import { pickPrompt } from '@/services/prompts'

export type HostPlatform = 'win32' | 'darwin' | 'linux'

export function hostPlatform(): HostPlatform | null {
  if (typeof window !== 'undefined' && window.electronAPI?.platform) {
    return window.electronAPI.platform
  }
  if (typeof navigator !== 'undefined' && navigator.platform) {
    const platform = String(navigator.platform)
    if (/win/i.test(platform)) return 'win32'
    if (/mac/i.test(platform)) return 'darwin'
    if (/linux/i.test(platform)) return 'linux'
  }
  return null
}

/** One-line shell guidance for the model — the run_command tool description
 *  and the agent-mode instruction share this so neither hardcodes PowerShell. */
export function shellEnvironmentNote(): string {
  switch (hostPlatform()) {
    case 'win32':
      return pickPrompt(
        '当前是 Windows，命令走 PowerShell：没有 grep/&& 等 Unix 命令，赋值用 $env:NAME=... 而不是 set NAME=...，需要搜索用 search_in_files，连续执行分多次调用',
        'The host is Windows and commands run in PowerShell: Unix commands like grep and && are unavailable, assign environment variables with $env:NAME=... instead of set NAME=..., use search_in_files for searching, and run chained steps as separate calls',
      )
    case 'darwin':
      return pickPrompt(
        '当前是 macOS，命令走 bash：grep、&& 等 Unix 命令可用，需要搜索用 search_in_files，连续执行可串联或分多次调用',
        'The host is macOS and commands run in bash: Unix commands like grep and && are available, use search_in_files for searching, and chained steps may be combined or split across calls',
      )
    case 'linux':
      return pickPrompt(
        '当前是 Linux，命令走 bash：grep、&& 等 Unix 命令可用，需要搜索用 search_in_files，连续执行可串联或分多次调用',
        'The host is Linux and commands run in bash: Unix commands like grep and && are available, use search_in_files for searching, and chained steps may be combined or split across calls',
      )
    default:
      return pickPrompt(
        '命令在本机默认 shell 执行（Windows 是 PowerShell，macOS/Linux 是 bash），需要搜索用 search_in_files，连续执行分多次调用',
        'Commands run in the host default shell (PowerShell on Windows, bash on macOS/Linux); use search_in_files for searching and run chained steps as separate calls',
      )
  }
}
