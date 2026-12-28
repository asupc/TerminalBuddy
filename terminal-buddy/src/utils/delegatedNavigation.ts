import type { AiSession } from '../services/tauri';

/** 一次遍历所有层级；按会话去重，损坏谱系不会让导航无限递归。 */
export function delegatedDescendants(parentId: string, byParent: Record<string, AiSession[]>): (AiSession & { navigationDepth: number })[] {
  const result: (AiSession & { navigationDepth: number })[] = [];
  const seen = new Set([parentId]);
  const visit = (id: string, depth: number) => {
    for (const child of byParent[id] ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      result.push({ ...child, navigationDepth: depth });
      visit(child.id, depth + 1);
    }
  };
  visit(parentId, 1);
  return result;
}

export function delegatedNeedsAttention(session: AiSession): boolean {
  return session.status === 'approval' || session.status === 'error' || (session.approvals?.length ?? 0) > 0;
}

/** 中间层未打开时，孙会话仍由已打开的祖先行承载，不能重复成为根标签。 */
export function hasOpenDelegatedAncestor(id: string, openedIds: Set<string>, sessionsById: Record<string, AiSession>): boolean {
  const seen = new Set([id]);
  let parentId = sessionsById[id]?.delegatedFrom?.parentSessionId;
  while (parentId && !seen.has(parentId)) {
    if (openedIds.has(parentId)) return true;
    seen.add(parentId);
    parentId = sessionsById[parentId]?.delegatedFrom?.parentSessionId;
  }
  return false;
}

/** 标签关闭按服务端谱系递归收集，不依赖中间层标签是否打开。 */
export function delegatedSessionIds(rootId: string, parents: Record<string, string>): Set<string> {
  const children = new Map<string, string[]>();
  for (const [id, parentId] of Object.entries(parents)) {
    const list = children.get(parentId) ?? [];
    list.push(id);
    children.set(parentId, list);
  }
  const ids = new Set([rootId]);
  const queue = [rootId];
  for (let i = 0; i < queue.length; i += 1) {
    for (const id of children.get(queue[i]) ?? []) {
      if (ids.has(id)) continue;
      ids.add(id);
      queue.push(id);
    }
  }
  return ids;
}

/** 自动派生的导航行关闭后不因状态推送重现；显式打开子会话仍可查看。 */
export function delegatedNavigationVisible(id: string, openedIds: Set<string>, closedIds: Record<string, true>, parents: Record<string, string>): boolean {
  if (openedIds.has(id)) return true;
  const seen = new Set<string>();
  let cursor: string | undefined = id;
  while (cursor && !seen.has(cursor)) {
    if (closedIds[cursor]) return false;
    seen.add(cursor);
    cursor = parents[cursor];
  }
  return true;
}
