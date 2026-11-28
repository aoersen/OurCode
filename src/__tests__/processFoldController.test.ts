import { describe, expect, it, vi } from 'vitest'
import {
  collapseAllExpandedBlocks,
  getExpandedBlockCount,
  registerExpandedBlock,
  subscribeExpandedBlockCount,
} from '@/components/ChatPanel/processFoldController'

describe('processFoldController', () => {
  it('tracks the expanded block count across register / unregister', () => {
    const before = getExpandedBlockCount()
    const unregisterA = registerExpandedBlock(() => {})
    const unregisterB = registerExpandedBlock(() => {})
    expect(getExpandedBlockCount()).toBe(before + 2)

    unregisterA()
    expect(getExpandedBlockCount()).toBe(before + 1)
    unregisterB()
    expect(getExpandedBlockCount()).toBe(before)
  })

  it('notifies subscribers when the count changes', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeExpandedBlockCount(listener)
    const unregister = registerExpandedBlock(() => {})
    expect(listener).toHaveBeenCalledTimes(1)

    unregister()
    expect(listener).toHaveBeenCalledTimes(2)

    unsubscribe()
    registerExpandedBlock(() => {})()
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('collapses every registered block exactly once', () => {
    const collapseA = vi.fn()
    const collapseB = vi.fn()
    const unregisterA = registerExpandedBlock(collapseA)
    const unregisterB = registerExpandedBlock(collapseB)

    collapseAllExpandedBlocks()
    expect(collapseA).toHaveBeenCalledTimes(1)
    expect(collapseB).toHaveBeenCalledTimes(1)

    unregisterA()
    unregisterB()
  })

  it('still collapses blocks that unregister themselves mid-iteration', () => {
    // Real blocks unregister via their effect cleanup as soon as the collapse
    // state flips — the snapshot loop must not skip the remaining blocks.
    const second = vi.fn()
    const unregisterFirst = registerExpandedBlock(() => {
      unregisterFirst()
    })
    const unregisterSecond = registerExpandedBlock(second)

    collapseAllExpandedBlocks()
    expect(second).toHaveBeenCalledTimes(1)

    unregisterFirst()
    unregisterSecond()
  })
})
