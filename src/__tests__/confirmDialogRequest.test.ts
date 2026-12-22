import { describe, it, expect, afterEach } from 'vitest'
import {
  askConfirm,
  setConfirmRequestHandler,
  type ConfirmRequest,
} from '@/components/Common/confirmDialogRequest'

describe('askConfirm request channel', () => {
  afterEach(() => {
    setConfirmRequestHandler(null)
  })

  it('resolves false when no host is mounted (callers never proceed unasked)', async () => {
    await expect(askConfirm({ message: '确定删除？' })).resolves.toBe(false)
  })

  it('normalizes a plain string into ConfirmOptions and resolves the host answer', async () => {
    let seen: ConfirmRequest | null = null
    setConfirmRequestHandler((request) => {
      seen = request
      request.resolve(true)
    })

    await expect(askConfirm('确定删除此对话？')).resolves.toBe(true)
    expect(seen?.options).toEqual({ message: '确定删除此对话？' })
  })

  it('passes structured options through untouched and supports cancelling', async () => {
    let seen: ConfirmRequest | null = null
    setConfirmRequestHandler((request) => {
      seen = request
      request.resolve(false)
    })

    const options = { title: '删除', message: '删除后不可恢复', confirmText: '删除', variant: 'danger' as const }
    await expect(askConfirm(options)).resolves.toBe(false)
    expect(seen?.options).toBe(options)
  })
})
