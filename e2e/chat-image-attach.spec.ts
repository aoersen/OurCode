import { test, expect, _electron as electron, type Page } from '@playwright/test'
import { APP_LAUNCH_ARGS } from './helpers'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

/**
 * 图片附件（视觉输入）在真实渲染进程里的接线验证：FileReader/canvas 解码只有
 * 在浏览器环境才跑得通，Node 单测覆盖不到。userData 用临时目录沙箱，不碰真实数据。
 */

// 1×1 PNG — small enough to skip the downscale branch (which needs a real
// screenshot and is covered by the pure logic in utils/imageAttach.ts).
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

const SEED_GROUP = {
  id: 'vis-group-1',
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
  await win.reload()
  await win.waitForTimeout(2000)
  return { app, win }
}

test('图片附件：选择 → 缩略图 → 移除 → 发送并落库', async () => {
  test.setTimeout(120000)
  const userData = mkdtempSync(join(tmpdir(), 'image-attach-ud-'))
  const shotDir = mkdtempSync(join(tmpdir(), 'image-attach-files-'))
  const a = join(shotDir, 'shot-a.png')
  const b = join(shotDir, 'shot-b.png')
  const txt = join(shotDir, 'notes.txt')
  writeFileSync(a, PNG_1PX)
  writeFileSync(b, PNG_1PX)
  writeFileSync(txt, 'not an image')

  const { app, win } = await launchSandbox(userData)
  try {
    // This case exercises the running conversation's composer (ChatInput).
    // The empty-session launch pad has its own case below.
    await win.evaluate(async (group) => {
      const api = (window as any).electronAPI
      await api.saveSession({
        id: 'image-attach-session',
        title: '图片附件',
        configGroupId: group.id,
        model: 'gpt-4o',
        modelParams: {},
        messages: [{
          id: 'image-attach-seed-msg',
          role: 'user',
          content: '先开一个会话',
          sortOrder: 0,
          contextFiles: [],
          tokenCount: 0,
          createdAt: Date.now(),
        }],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      localStorage.setItem('lastActiveSessionId', 'image-attach-session')
    }, SEED_GROUP)
    await win.reload()
    await win.waitForTimeout(2500)
    await expect(win.locator('.chat-input-box')).toBeVisible({ timeout: 10000 })

    const imageInput = win.locator('input[type=file][accept*="image"]').first()
    await expect(imageInput).toHaveCount(1)

    const thumb = (name: string) => win.locator(`img[alt="${name}"]`)

    await imageInput.setInputFiles([a, b])
    await expect(thumb('shot-a.png')).toBeVisible()
    await expect(thumb('shot-b.png')).toBeVisible()
    // Downscaled/re-encoded payloads render as data URLs, never blob: or file:.
    expect(await thumb('shot-a.png').getAttribute('src')).toMatch(/^data:image\/png;base64,/)

    // A non-image sneaking in through the input must not become an image part.
    await imageInput.setInputFiles([txt])
    await expect(thumb('notes.txt')).toHaveCount(0)

    // Oversized screenshot → downscaled + re-encoded, so the request stays small
    // and the media type follows what the canvas actually produced (JPEG).
    await win.evaluate(() =>
      (async () => {
        const canvas = document.createElement('canvas')
        canvas.width = 2200
        canvas.height = 1600
        const ctx = canvas.getContext('2d')!
        const grad = ctx.createLinearGradient(0, 0, 2200, 1600)
        grad.addColorStop(0, '#1f6feb')
        grad.addColorStop(1, '#f85149')
        ctx.fillStyle = grad
        ctx.fillRect(0, 0, 2200, 1600)
        for (let i = 0; i < 4000; i++) {
          ctx.fillStyle = `rgb(${(i * 7) % 255},${(i * 13) % 255},${(i * 29) % 255})`
          ctx.fillRect((i * 37) % 2200, (i * 91) % 1600, 3, 3)
        }
        const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), 'image/png'))
        const dt = new DataTransfer()
        dt.items.add(new File([blob], 'big.png', { type: 'image/png' }))
        const input = document.querySelector('input[type=file][accept*="image"]') as HTMLInputElement
        input.files = dt.files
        input.dispatchEvent(new Event('change', { bubbles: true }))
      })()
    )
    await expect(thumb('big.png')).toBeVisible()
    const big = await thumb('big.png').evaluate((el: HTMLImageElement) => ({
      prefix: el.src.slice(0, 24),
      width: el.naturalWidth,
      height: el.naturalHeight,
    }))
    expect(big.prefix).toMatch(/^data:image\/jpeg;base64,/)
    expect(Math.max(big.width, big.height)).toBe(1568)

    // Image-only send: the textarea is empty, yet the message is sendable.
    const send = win.locator('.chat-input-box button', { hasText: /^发送$/ })
    await expect(send).toBeEnabled()

    // The toolbar image button opens a chooser bound to the image input (the
    // second button used to be a duplicate of the file button). When the native
    // dialog can't be intercepted this asserts nothing — the onChange path above
    // already covers the input itself.
    const chooserPromise = win.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null)
    await win.locator('button[title^="添加图片"]').click()
    const chooser = await chooserPromise
    if (chooser) expect(chooser.isMultiple()).toBe(true)

    // Removing an attachment drops its thumbnail (the × is group-hover only).
    const holderB = win.locator('div.group:has(img[alt="shot-b.png"])')
    await holderB.hover()
    await holderB.locator('button[title="移除图片"]').click()
    await expect(thumb('shot-b.png')).toHaveCount(0)
    await expect(thumb('shot-a.png')).toBeVisible()

    // Send it. The demo key is invalid, so the run fails — the user message and
    // its attachment are already durable by then, which is what we check below.
    await win.locator('textarea[data-ai-input]').fill('这张图里有什么')
    await win.locator('.chat-input-box button', { hasText: /^发送$/ }).click()
    // The composer's copy is gone; what remains is the bubble's rendering.
    await expect(thumb('shot-a.png')).toHaveCount(1)

    const readAttachments = () =>
      win.evaluate(async () => {
        const sessions = await (window as any).electronAPI.getSessions()
        const msgs = sessions.flatMap((s: any) => s.messages || [])
        return msgs.find((m: any) => m.attachments?.length)?.attachments ?? null
      })

    // What actually reached SQLite: a clean media type (the ";base64" suffix
    // leak was the bug that made every vision request fail) and raw base64.
    await expect.poll(readAttachments, { timeout: 20000, message: 'attachment never became durable' }).not.toBeNull()
    const saved = await readAttachments()
    expect(saved).toHaveLength(2)
    expect(saved[0]).toMatchObject({ name: 'shot-a.png', mimeType: 'image/png' })
    expect(saved[1]).toMatchObject({ name: 'big.png', mimeType: 'image/jpeg' })
    expect(saved[0].dataBase64.startsWith('data:')).toBe(false)

    // Later saves in the same run (the renderer strips base64 once it is
    // durable) must not blank the stored copy.
    await win.waitForTimeout(3000)
    expect(await readAttachments()).toHaveLength(2)
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
    rmSync(shotDir, { recursive: true, force: true })
  }
})

test('欢迎页：粘贴/拖入图片、文件树拖文件 → 首发落库', async () => {
  test.setTimeout(120000)
  const userData = mkdtempSync(join(tmpdir(), 'welcome-image-ud-'))
  // Simulates a node dragged out of the left file tree. It only travels in the
  // custom MIME type, never in dataTransfer.files.
  const TREE_FILE = 'D:\\gitee\\magic\\README.md'

  const { app, win } = await launchSandbox(userData)
  try {
    // Nothing seeded: no session means the welcome launch pad is the surface.
    const textarea = win.locator('textarea[data-ai-input]')
    await expect(textarea).toBeVisible({ timeout: 10000 })
    await expect(win.locator('input[type=file][accept*="image"]')).toHaveCount(1)

    const thumb = (name: string) => win.locator(`img[alt="${name}"]`)

    // Ctrl/Cmd+V with a screenshot on the clipboard must stage it.
    await win.evaluate(async () => {
      const bytes = Uint8Array.from(
        atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
        (c) => c.charCodeAt(0),
      )
      const dt = new DataTransfer()
      dt.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }))
      document.querySelector('textarea[data-ai-input]')!.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
      )
    })
    await expect(thumb('pasted.png')).toBeVisible()

    // Dropping anywhere else on the page (not just the box) must still land in
    // the composer — the drag over the greeting is the common path.
    await win.evaluate(async () => {
      const bytes = Uint8Array.from(
        atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
        (c) => c.charCodeAt(0),
      )
      const dt = new DataTransfer()
      dt.items.add(new File([bytes], 'dropped.png', { type: 'image/png' }))
      const target = document.querySelector('h1')!
      target.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }))
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
    })
    await expect(thumb('dropped.png')).toBeVisible()

    // A file dragged out of the app's own tree becomes a path chip. It carries
    // the custom MIME type only (no File objects), so this exercises the
    // internal-drag branch rather than the OS-file branch.
    await win.evaluate((treePath) => {
      const dt = new DataTransfer()
      dt.setData('application/x-ourcode-path', treePath)
      dt.setData('text/plain', treePath)
      const target = document.querySelector('h1')!
      target.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }))
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
    }, TREE_FILE)
    await expect(win.getByTitle(TREE_FILE)).toBeVisible()

    // Images + a file alone are a complete message — no typed text required.
    const send = win.locator('.chat-input-box button[aria-label="发送"]')
    await expect(send).toBeEnabled()
    await send.click()

    // The demo key is invalid, so the run itself fails; the user message and
    // its attachments must already be durable by then.
    const readMessage = () =>
      win.evaluate(async () => {
        const sessions = await (window as any).electronAPI.getSessions()
        const msgs = sessions.flatMap((s: any) => s.messages || [])
        const msg = msgs.find((m: any) => m.attachments?.length)
        return msg
          ? {
              content: msg.content,
              contextFiles: msg.contextFiles || [],
              names: msg.attachments.map((a: any) => a.name),
            }
          : null
      })

    await expect.poll(readMessage, { timeout: 20000, message: 'welcome message never became durable' }).not.toBeNull()
    const sent = await readMessage()
    expect(sent!.names).toEqual(['pasted.png', 'dropped.png'])
    expect(sent!.contextFiles).toEqual([TREE_FILE])
    expect(sent!.content).toContain('README.md')
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

test('欢迎页：从左侧文件树真实拖拽文件 → chip', async () => {
  test.setTimeout(150000)
  const userData = mkdtempSync(join(tmpdir(), 'welcome-tree-ud-'))
  const projectDir = mkdtempSync(join(tmpdir(), 'welcome-tree-proj-'))
  writeFileSync(join(projectDir, 'notes.md'), '# hello', 'utf-8')

  const { app, win } = await launchSandbox(userData)
  try {
    // Open a real workspace through the patched folder dialog, then drop a real
    // tree node onto the composer with actual mouse events — this exercises the
    // dragstart payload and Chromium's effectAllowed negotiation, which the
    // synthetic DataTransfer case above cannot.
    await app.evaluate(({ dialog }, folder) => {
      ;(dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
    }, projectDir)
    await win.keyboard.press('Control+o')
    await win.waitForTimeout(1500)
    const projName = projectDir.split(/[/\\]/).pop() || ''
    const card = win.locator(`div.group:has-text("${projName}")`).first()
    await expect(card).toBeVisible({ timeout: 8000 })
    await card.dblclick()
    await expect(win.locator('#file-tree-root')).toBeVisible({ timeout: 8000 })
    const node = win.locator('#file-tree-root').getByText('notes.md', { exact: true }).first()
    await expect(node).toBeVisible({ timeout: 8000 })

    await win.dragAndDrop('#file-tree-root >> text=notes.md', '[data-welcome-drop]')
    await expect(win.getByTitle(join(projectDir, 'notes.md'))).toBeVisible({ timeout: 5000 })
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
    rmSync(projectDir, { recursive: true, force: true })
  }
})
