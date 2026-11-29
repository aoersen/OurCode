import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { isGeneratedDir, isGeneratedPath } from '../services/generated-dirs'
import { FileSystemService } from '../services/file-system'

const dirs: string[] = []

async function makeWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'generated-dirs-'))
  dirs.push(root)
  return root
}

afterEach(async () => {
  for (const d of dirs.splice(0)) {
    try { await rm(d, { recursive: true, force: true }) } catch { /* 清理失败忽略 */ }
  }
})

describe('isGeneratedDir', () => {
  it('matches bare output/dependency directory names', () => {
    for (const name of ['node_modules', 'dist', 'build', 'out', 'coverage', 'target', 'bin', 'obj', '.git', '__pycache__', '.next', '.venv']) {
      expect(isGeneratedDir(name)).toBe(true)
    }
  })

  it('matches suffixed build-output dirs (out_749 / dist_v2 / build-1)', () => {
    // 用户截图里的 out_749 就是这一类：Cocos / Unity 打包产物目录
    for (const name of ['out_749', 'dist_v2', 'build-1', 'release_windows', 'Out_1', 'coverage.old']) {
      expect(isGeneratedDir(name)).toBe(true)
    }
  })

  it('never matches ordinary source directories', () => {
    for (const name of ['src', 'app', 'output', 'outcome', 'buildings', 'distribution', 'blueprint', 'resources']) {
      expect(isGeneratedDir(name)).toBe(false)
    }
  })
})

describe('isGeneratedPath', () => {
  it('matches a generated segment anywhere in the path, both separators', () => {
    expect(isGeneratedPath('C:\\proj\\out_749\\res\\a.json')).toBe(true)
    expect(isGeneratedPath('/home/u/proj/node_modules/pkg/index.js')).toBe(true)
    expect(isGeneratedPath('C:\\proj\\src\\app.ts')).toBe(false)
    expect(isGeneratedPath('C:\\proj\\blueprint\\outline.ts')).toBe(false)
  })
})

describe('FileSystemService.watch ignores generated directories', () => {
  it('reports changes in source dirs but not inside out_749', async () => {
    const root = await makeWorkspace()
    await mkdir(join(root, 'src'), { recursive: true })
    await mkdir(join(root, 'out_749', 'res'), { recursive: true })

    const service = new FileSystemService()
    const seen: string[] = []
    service.watch(root, (p) => seen.push(p))
    try {
      // chokidar 初始扫描完成后才开始监听（ignoreInitial: true）
      await new Promise((r) => setTimeout(r, 800))

      // 正例：源码目录改动必须上报
      await writeFile(join(root, 'src', 'a.ts'), 'export const a = 1\n')
      const deadline = Date.now() + 5000
      while (!seen.some((p) => p.includes('a.ts')) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(seen.some((p) => p.includes('a.ts'))).toBe(true)

      // 反例：构建产物目录（out_749）的改动被忽略
      const before = seen.length
      await writeFile(join(root, 'out_749', 'res', 'b.json'), '{"b":1}')
      await new Promise((r) => setTimeout(r, 800))
      expect(seen.length).toBe(before)
    } finally {
      service.unwatch(root)
    }
  }, 20000)
})
