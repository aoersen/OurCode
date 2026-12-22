import { describe, it, expect, beforeEach, vi } from 'vitest'

// Actions persist through window.electronAPI; the fetchModels side effect is
// stubbed per-test so no network happens on the auto hand-off.
const mockApi = {
  getConfigGroups: vi.fn(async () => [] as any[]),
  saveConfigGroup: vi.fn(async (g: any) => ({ ...g, id: g.id ?? 'generated' })),
  deleteConfigGroup: vi.fn(async () => {}),
  resolveEnvVar: vi.fn(async () => ''),
}
vi.stubGlobal('window', { electronAPI: mockApi })

import { isConfigGroupEnabled, useConfigStore } from '@/stores/configStore'
import type { ApiConfigGroup } from '@/types'

function makeGroup(id: string, enabled?: boolean): ApiConfigGroup {
  return {
    id,
    name: `配置 ${id}`,
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    systemPrompt: '',
    defaultModel: `${id}-model`,
    provider: 'custom',
    customHeaders: {},
    enabled,
    createdAt: 0,
    updatedAt: 0,
  }
}

/** Functioning in-memory localStorage (the global stub in vitest.setup is a no-op). */
function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)) },
    removeItem: (key: string) => { map.delete(key) },
    clear: () => { map.clear() },
    key: () => null,
    length: 0,
  }
}

const fetchModels = vi.fn(async () => {})

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
  mockApi.getConfigGroups.mockReset()
  mockApi.getConfigGroups.mockResolvedValue([])
  mockApi.saveConfigGroup.mockClear()
  fetchModels.mockClear()
  useConfigStore.setState({
    configGroups: [makeGroup('a', true), makeGroup('b', false), makeGroup('c', true)],
    activeConfigGroupId: 'a',
    models: [],
    modelsCache: {},
    configLoadError: null,
    fetchModels,
  })
})

describe('API 配置总开关', () => {
  it('缺省字段视为启用，仅显式 false 表示停用', () => {
    expect(isConfigGroupEnabled(makeGroup('x'))).toBe(true)
    expect(isConfigGroupEnabled(makeGroup('x', true))).toBe(true)
    expect(isConfigGroupEnabled(makeGroup('x', false))).toBe(false)
    expect(isConfigGroupEnabled(undefined)).toBe(false)
  })

  it('停用当前使用中的配置：自动切到下一个启用中的配置并保存开关', async () => {
    await useConfigStore.getState().setConfigGroupEnabled('a', false)

    const state = useConfigStore.getState()
    expect(mockApi.saveConfigGroup).toHaveBeenCalledWith(expect.objectContaining({ id: 'a', enabled: false }))
    expect(state.activeConfigGroupId).toBe('c')
    expect(state.configGroups.find((g) => g.id === 'a')?.enabled).toBe(false)
    // The new active group's model list is (re)loaded so the pickers agree.
    expect(fetchModels).toHaveBeenCalledWith('c')
  })

  it('全部配置停用后活动组置空', async () => {
    useConfigStore.setState({ configGroups: [makeGroup('a', true)] })
    await useConfigStore.getState().setConfigGroupEnabled('a', false)
    expect(useConfigStore.getState().activeConfigGroupId).toBeNull()
  })

  it('停用中的配置不能被设为活动组', () => {
    useConfigStore.getState().setActiveConfigGroup('b')
    expect(useConfigStore.getState().activeConfigGroupId).toBe('a')
    expect(fetchModels).not.toHaveBeenCalled()
  })

  it('重新启用唯一的配置时自动接管活动组', async () => {
    useConfigStore.setState({
      configGroups: [makeGroup('a', false)],
      activeConfigGroupId: null,
    })
    await useConfigStore.getState().setConfigGroupEnabled('a', true)
    expect(useConfigStore.getState().activeConfigGroupId).toBe('a')
    expect(fetchModels).toHaveBeenCalledWith('a')
  })

  it('启动加载时跳过已停用的上次使用配置', async () => {
    const storage = memoryStorage()
    storage.setItem('lastActiveConfigGroupId', 'b')
    vi.stubGlobal('localStorage', storage)
    mockApi.getConfigGroups.mockResolvedValue([makeGroup('a', true), makeGroup('b', false)])
    useConfigStore.setState({ configGroups: [], activeConfigGroupId: null, fetchModels })

    await useConfigStore.getState().loadConfigGroups()

    expect(useConfigStore.getState().activeConfigGroupId).toBe('a')
  })
})

describe('API 配置加载失败', () => {
  it('读取失败时保留上一次的列表，并把错误暴露给设置页', async () => {
    useConfigStore.setState({ configGroups: [makeGroup('a', true)], activeConfigGroupId: 'a', fetchModels })
    mockApi.getConfigGroups.mockRejectedValueOnce(new Error('database is locked'))

    await useConfigStore.getState().loadConfigGroups()

    const state = useConfigStore.getState()
    expect(state.configLoadError).toBe('database is locked')
    // 读失败不等于配置被删：上一次成功加载的列表必须留着。
    expect(state.configGroups.map((g) => g.id)).toEqual(['a'])
  })

  it('读取成功后清除上一次的错误', async () => {
    useConfigStore.setState({ configLoadError: 'database is locked' })
    mockApi.getConfigGroups.mockResolvedValueOnce([makeGroup('a', true)])

    await useConfigStore.getState().loadConfigGroups()

    expect(useConfigStore.getState().configLoadError).toBeNull()
  })

  it('保存后以主进程返回为准：新密钥落库后清掉 keyUnreadable 标记', async () => {
    const unreadable = { ...makeGroup('a', true), apiKey: '', keyUnreadable: true }
    useConfigStore.setState({ configGroups: [unreadable], activeConfigGroupId: 'a', fetchModels })
    mockApi.saveConfigGroup.mockResolvedValueOnce({ ...unreadable, apiKey: 'sk-new', keyUnreadable: undefined })

    await useConfigStore.getState().updateConfigGroup('a', { apiKey: 'sk-new' })

    const group = useConfigStore.getState().configGroups.find((g) => g.id === 'a')!
    expect(group.apiKey).toBe('sk-new')
    expect(group.keyUnreadable).toBeUndefined()
  })

  it('未填新密钥时主进程保留原密文，界面状态也继续标记失效', async () => {
    const unreadable = { ...makeGroup('a', true), apiKey: '', keyUnreadable: true }
    useConfigStore.setState({ configGroups: [unreadable], activeConfigGroupId: 'a', fetchModels })
    mockApi.saveConfigGroup.mockResolvedValueOnce({ ...unreadable, name: '改名' })

    await useConfigStore.getState().updateConfigGroup('a', { name: '改名' })

    const group = useConfigStore.getState().configGroups.find((g) => g.id === 'a')!
    expect(group.name).toBe('改名')
    expect(group.apiKey).toBe('')
    expect(group.keyUnreadable).toBe(true)
  })
})
