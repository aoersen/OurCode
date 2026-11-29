import { test, expect, _electron as electron, type Page } from '@playwright/test'
import { APP_LAUNCH_ARGS } from './helpers'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

/**
 * 超大消息的 markdown 渲染必须走 worker：1) 不能卡住 UI，2) 渲染结果必须完整
 * （含代码高亮与尾部文本），3) worker 失败时同步兜底也不能白屏。
 * 纯 Node 单测覆盖不到 Worker/CSP/DOMPurify 这条真实链路。
 */

const SEED_GROUP = {
  id: 'huge-group-1',
  name: '演示配置组',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-demo',
  systemPrompt: '',
  defaultModel: 'gpt-4o',
  provider: 'openai',
  customHeaders: {},
  color: '#3b82f6',
}

async function launchSandbox(dir: string): Promise<{ app: Awaited<ReturnType<typeof electron.launch>>; win: Page }> {
  const app = await electron.launch({
    args: [...APP_LAUNCH_ARGS],
    env: { ...process.env, OURCODE_USER_DATA: dir },
  })
  let win: Page | null = null
  for (let i = 0; i < 40 && !win; i++) {
    for (const p of app.windows()) {
      try {
        if (await p.evaluate(() => typeof (window as any).electronAPI !== 'undefined')) {
          win = p
          break
        }
      } catch { /* closed mid-poll */ }
    }
    if (!win) await new Promise((r) => setTimeout(r, 500))
  }
  if (!win) {
    await app.close()
    throw new Error('main window not found')
  }
  await win.evaluate((group) => {
    localStorage.setItem('hasCompletedOnboarding', 'true')
    void (window as any).electronAPI.saveConfigGroup(group)
  }, SEED_GROUP)
  return { app, win }
}

test('超大消息经由 markdown worker 完整渲染', async () => {
  test.setTimeout(120_000)
  const userData = mkdtempSync(join(tmpdir(), 'markdown-worker-ud-'))
  const { app, win } = await launchSandbox(userData)
  try {
    // Count worker constructions across the reload (monkey-patch must be
    // installed before the app's modules run, hence addInitScript + reload).
    await win.addInitScript(() => {
      const OriginalWorker = window.Worker
      const urls: string[] = []
      ;(window as any).__workerUrls = urls
      // @ts-expect-error — subclassing the native Worker keeps its behavior.
      window.Worker = class extends OriginalWorker {
        constructor(scriptURL: string | URL, options?: WorkerOptions) {
          super(scriptURL, options)
          urls.push(String(scriptURL))
        }
      }
    })

    // ~70 KB code block + a tail marker after it.
    const hugeContent =
      '# 超大回答\n\n```ts\n' +
      'const answer = 42\n'.repeat(4000) +
      '```\n\nHUGE_END_MARKER\n'

    await win.evaluate(async ({ group, content }) => {
      const api = (window as any).electronAPI
      await api.saveSession({
        id: 'huge-session',
        title: '超大消息',
        configGroupId: group.id,
        model: 'gpt-4o',
        modelParams: {},
        messages: [
          { id: 'm-user', role: 'user', content: '给我一段很长的代码', sortOrder: 0, contextFiles: [], tokenCount: 0, createdAt: Date.now() - 1000 },
          { id: 'm-assistant', role: 'assistant', content, sortOrder: 1, contextFiles: [], tokenCount: 0, createdAt: Date.now() },
        ],
        createdAt: Date.now() - 1000,
        updatedAt: Date.now(),
      })
      localStorage.setItem('lastActiveSessionId', 'huge-session')
    }, { group: SEED_GROUP, content: hugeContent })

    await win.reload()
    await win.waitForTimeout(2000)

    // The skeleton is replaced by the parsed HTML; the tail marker must be
    // present (a truncated/stuck worker render would miss it).
    const body = win.locator('.markdown-body').first()
    await expect(body).toContainText('HUGE_END_MARKER', { timeout: 30_000 })
    await expect(win.locator('.markdown-body[aria-busy="true"]')).toHaveCount(0)
    await expect(win.locator('.code-block code.hljs').first()).toBeVisible()

    // The parse really happened off the UI thread.
    const workerUrls = await win.evaluate(() => (window as any).__workerUrls as string[])
    expect(workerUrls.some((url) => url.includes('markdown.worker'))).toBe(true)
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})
