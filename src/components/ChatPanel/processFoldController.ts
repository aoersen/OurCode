/**
 * 「收起」悬浮入口的全局折叠控制器。
 *
 * 运行期间「思考与执行过程」块会自动展开，长任务的块可能几十屏高 —— 块底部
 * 自带的收起按钮往往在视口之外。用户向上翻看历史后，悬浮在消息区底部的
 * 「回到最新」旁边需要一个一键收起入口：每个展开中的折叠块把自身的收起回调
 * 登记进来，悬浮按钮据登记数量决定是否显示，并一次收起全部展开块。
 *
 * 放在模块级而非 store：作用域只限当前挂载的对话树，切会话 / 卸载即注销，
 * 不会跨会话残留；也更不会因为一次展开/收起触发整棵消息列表重渲染。
 */

type CollapseFn = () => void

const expandedBlocks = new Set<CollapseFn>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

/**
 * 登记一个已展开的折叠块，返回注销函数。只在展开期间调用（effect 的清理
 * 函数负责注销），收起后数量自然回落，悬浮按钮随之隐藏。
 */
export function registerExpandedBlock(collapse: CollapseFn): () => void {
  expandedBlocks.add(collapse)
  notify()
  return () => {
    expandedBlocks.delete(collapse)
    notify()
  }
}

/** 一次性收起所有已展开的思考 / 执行过程块。 */
export function collapseAllExpandedBlocks(): void {
  // 先取快照：每个回调收起后都会随 effect 清理把自己从集合里移除，直接遍历
  // 原集合会在迭代中修改集合。
  for (const collapse of Array.from(expandedBlocks)) collapse()
}

/** 当前已展开的块数量 —— useSyncExternalStore 的快照（原始值，引用稳定）。 */
export function getExpandedBlockCount(): number {
  return expandedBlocks.size
}

export function subscribeExpandedBlockCount(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
