import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// Each fetchModels call parks here so tests control when/with what it settles.
const requests: Array<{ group: string; resolve: (ids: string[]) => void; reject: (err: Error) => void }> = []

vi.mock('@/services/llm/LLMClient', () => ({
  fetchModels: vi.fn((group: { id: string }) => new Promise<string[]>((resolve, reject) => {
    requests.push({ group: group.id, resolve, reject })
  })),
  sendLLMRequest: vi.fn(),
}))

const saveConfigGroup = vi.fn(async (group: unknown) => group)
const deleteConfigGroup = vi.fn(async () => {})
vi.stubGlobal('window', { electronAPI: { saveConfigGroup, deleteConfigGroup } })

import {
  getLastModelForGroup,
  setLastModelForGroup,
  useConfigStore,
} from '@/stores/configStore'
import { isCurrentModelUnlisted, withCurrentModel } from '@/services/llm/modelList'
import type { ApiConfigGroup, ModelInfo } from '@/types'

function makeGroup(id: string, defaultModel = '', provider = 'custom'): ApiConfigGroup {
  return {
    id,
    name: id,
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    systemPrompt: '',
    defaultModel,
    provider,
    customHeaders: {},
    createdAt: 0,
    updatedAt: 0,
  } as ApiConfigGroup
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

let errorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
  requests.length = 0
  saveConfigGroup.mockClear()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  useConfigStore.setState({
    configGroups: [makeGroup('A'), makeGroup('B')],
    activeConfigGroupId: 'A',
    models: [],
    modelsCache: {},
    isLoadingModels: false,
    modelsError: null,
    customModels: [],
    favoriteModelIds: [],
  })
})

afterEach(() => {
  errorSpy.mockRestore()
})

const modelIds = () => useConfigStore.getState().models.map((m) => m.id)

describe('fetchModels 的加载状态', () => {
  it('切到有缓存的提供商后，旧请求完成也不会把 spinner 永久留在屏幕上', async () => {
    useConfigStore.setState({ modelsCache: { B: { models: ['b-model'], timestamp: Date.now() } } })

    const inflight = useConfigStore.getState().fetchModels('A')
    expect(useConfigStore.getState().isLoadingModels).toBe(true)

    // Provider switch with a warm cache: answered synchronously, list is B's.
    useConfigStore.getState().setActiveConfigGroup('B')
    expect(modelIds()).toEqual(['b-model'])
    expect(useConfigStore.getState().isLoadingModels).toBe(false)

    // A's late response is superseded: it must not overwrite B's list or
    // re-raise the spinner.
    requests.find((r) => r.group === 'A')!.resolve(['a-model'])
    await inflight
    expect(modelIds()).toEqual(['b-model'])
    expect(useConfigStore.getState().isLoadingModels).toBe(false)
  })

  it('成功拉取后写入列表、清 loading、记录缓存', async () => {
    const inflight = useConfigStore.getState().fetchModels('A')
    expect(useConfigStore.getState().isLoadingModels).toBe(true)

    requests[0].resolve(['m1', 'm2'])
    await inflight
    expect(modelIds()).toEqual(['m1', 'm2'])
    expect(useConfigStore.getState().isLoadingModels).toBe(false)
    expect(useConfigStore.getState().modelsError).toBe(null)
    expect(useConfigStore.getState().modelsCache.A?.models).toEqual(['m1', 'm2'])
  })

  it('失败后清 loading 并给出错误，而不是一直转圈', async () => {
    const inflight = useConfigStore.getState().fetchModels('A')
    requests[0].reject(new Error('boom'))
    await inflight
    expect(useConfigStore.getState().isLoadingModels).toBe(false)
    expect(useConfigStore.getState().modelsError).toBe('boom')
  })

  it('同一组并发请求以最新一次为准，旧响应不覆盖新列表', async () => {
    const first = useConfigStore.getState().fetchModels('A')
    const second = useConfigStore.getState().fetchModels('A')

    requests[1].resolve(['new'])
    await second
    expect(modelIds()).toEqual(['new'])
    expect(useConfigStore.getState().isLoadingModels).toBe(false)

    requests[0].resolve(['old'])
    await first
    expect(modelIds()).toEqual(['new'])
    expect(useConfigStore.getState().isLoadingModels).toBe(false)
  })

  it('删除使用中的配置后，旧列表不会留在新配置组的标题下', async () => {
    useConfigStore.setState({
      models: [{ id: 'deleted-provider-model', name: 'deleted-provider-model', isFree: false, isFavorite: false }],
      modelsCache: { B: { models: ['b-model'], timestamp: Date.now() } },
      isLoadingModels: true,
    })

    await useConfigStore.getState().deleteConfigGroup('A')

    expect(useConfigStore.getState().activeConfigGroupId).toBe('B')
    expect(modelIds()).toEqual(['b-model'])
    expect(useConfigStore.getState().isLoadingModels).toBe(false)
  })

  it('切到同一配置组不重新拉取，也不清空正在显示的列表', () => {
    useConfigStore.setState({ modelsCache: { A: { models: ['a-model'], timestamp: Date.now() } } })
    // Populate A's list the normal way.
    useConfigStore.setState({ activeConfigGroupId: 'B', models: [] })
    useConfigStore.getState().setActiveConfigGroup('A')
    expect(modelIds()).toEqual(['a-model'])
    const callsAfterSwitch = requests.length

    // Session switches call setActiveConfigGroup for the same group every time;
    // that must not blank the picker or hit the network.
    useConfigStore.getState().setActiveConfigGroup('A')
    expect(modelIds()).toEqual(['a-model'])
    expect(requests.length).toBe(callsAfterSwitch)
    expect(useConfigStore.getState().isLoadingModels).toBe(false)
  })

  it('显式刷新带 force 时绕过未过期缓存，真正重新请求接口', async () => {
    useConfigStore.setState({ modelsCache: { A: { models: ['stale-model'], timestamp: Date.now() } } })

    const inflight = useConfigStore.getState().fetchModels('A', { force: true })
    expect(requests.length).toBe(1)

    requests[0].resolve(['fresh-model'])
    await inflight
    expect(modelIds()).toEqual(['fresh-model'])
    expect(useConfigStore.getState().modelsCache.A?.models).toEqual(['fresh-model'])
  })

  it('切到别的提供商时先显示该组自己的缓存列表，并清掉上一组的错误', () => {
    useConfigStore.setState({
      activeConfigGroupId: 'A',
      models: [{ id: 'a-model', name: 'a-model', isFree: false, isFavorite: false }],
      modelsError: 'A 的模型列表挂了',
      modelsCache: { B: { models: ['b-model'], timestamp: Date.now() - 2 * 60 * 60 * 1000 } },
    })

    useConfigStore.getState().setActiveConfigGroup('B')

    // The picker must never show provider A's list (or A's error) under B.
    expect(modelIds()).toEqual(['b-model'])
    expect(useConfigStore.getState().modelsError).toBe(null)
  })
})

describe('withCurrentModel', () => {
  const listed: ModelInfo[] = [
    { id: 'glm-5.3', name: 'glm-5.3', isFree: false, isFavorite: false },
  ]

  it('接口没返回的当前模型补一行，并保留已知规格', () => {
    const result = withCurrentModel(listed, 'grok/auto')
    expect(result.map((m) => m.id)).toEqual(['grok/auto', 'glm-5.3'])
    expect(result[0].name).toBe('grok/auto')
  })

  it('已在列表中时原样返回；空 id 不做任何事', () => {
    expect(withCurrentModel(listed, 'glm-5.3')).toBe(listed)
    expect(withCurrentModel(listed, '')).toBe(listed)
  })

  it('isCurrentModelUnlisted 只在缺失时返回 true', () => {
    expect(isCurrentModelUnlisted(listed, 'grok/auto')).toBe(true)
    expect(isCurrentModelUnlisted(listed, 'glm-5.3')).toBe(false)
    expect(isCurrentModelUnlisted(listed, '')).toBe(false)
  })
})

describe('改默认模型时清理记住的选择', () => {
  it('默认模型变化后，旧的选择不再压过新默认值', async () => {
    setLastModelForGroup('A', 'old-pick')
    expect(getLastModelForGroup('A')).toBe('old-pick')

    await useConfigStore.getState().updateConfigGroup('A', { defaultModel: 'new-model' })
    expect(getLastModelForGroup('A')).toBe('')
    expect(useConfigStore.getState().configGroups.find((g) => g.id === 'A')?.defaultModel).toBe('new-model')
  })

  it('只改名称等其它字段时保留记住的选择', async () => {
    setLastModelForGroup('A', 'old-pick')
    await useConfigStore.getState().updateConfigGroup('A', { name: 'renamed' })
    expect(getLastModelForGroup('A')).toBe('old-pick')
  })
})
