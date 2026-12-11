import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";

export const DEFAULT_SUBAGENT_TREE_MAX_DEPTH = 4;

/**
 * Canonical key for a thread in the subagent tree. Must match the keys the web
 * sidebar computes via `scopedThreadKey(scopeThreadRef(...))`.
 */
export function subagentThreadKey(
  environmentId: Parameters<typeof scopeThreadRef>[0],
  threadId: Parameters<typeof scopeThreadRef>[1],
): string {
  return scopedThreadKey(scopeThreadRef(environmentId, threadId));
}

export interface SubagentTreeRollup {
  readonly totalCount: number;
  readonly runningCount: number;
  readonly failedCount: number;
  readonly pendingRequestCount: number;
}

export interface SubagentTreeNode {
  readonly thread: EnvironmentThreadShell;
  readonly key: string;
  readonly parentKey: string;
  readonly depth: number;
  readonly children: ReadonlyArray<SubagentTreeNode>;
  readonly rollup: SubagentTreeRollup;
}

export interface BuildSubagentTreeOptions {
  readonly maxDepth?: number;
}

export interface SubagentTreeGraph {
  readonly treeByParent: ReadonlyMap<string, ReadonlyArray<SubagentTreeNode>>;
  readonly parentKeyByChild: ReadonlyMap<string, string>;
}

const EMPTY_SUBAGENT_TREE_NODES: ReadonlyArray<SubagentTreeNode> = Object.freeze([]);
export const EMPTY_SUBAGENT_TREE_BY_PARENT: ReadonlyMap<
  string,
  ReadonlyArray<SubagentTreeNode>
> = new Map();
export const EMPTY_SUBAGENT_PARENT_KEY_BY_CHILD: ReadonlyMap<string, string> = new Map();
export const EMPTY_SUBAGENT_TREE_ROLLUP: SubagentTreeRollup = Object.freeze({
  totalCount: 0,
  runningCount: 0,
  failedCount: 0,
  pendingRequestCount: 0,
});

export function resolveSubagentEffectiveStatus(
  thread: Pick<EnvironmentThreadShell, "runtime" | "source">,
): string {
  return thread.source.activityRunStatus ?? thread.runtime?.status ?? thread.source.status;
}

export function isSubagentStatusRunning(status: string): boolean {
  return (
    status === "running" || status === "starting" || status === "preparing" || status === "queued"
  );
}

export function hasSubagentPendingRequest(
  thread: Pick<EnvironmentThreadShell, "hasPendingApprovals" | "hasPendingUserInput" | "source">,
): boolean {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
    return true;
  }
  const request = thread.source.pendingRuntimeRequest;
  return request != null && request.kind !== "auth_refresh";
}

export function isSubagentHumanTakeover(
  thread: Pick<EnvironmentThreadShell, "humanTakeoverAt" | "source">,
): boolean {
  return thread.humanTakeoverAt != null || thread.source.humanTakeoverAt != null;
}

function resolveSubagentParentKey(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "lineage" | "delegatedFrom">,
): string | null {
  if (thread.lineage.sideChat === true || thread.lineage.workflowStep === true) {
    return null;
  }
  if (thread.lineage.relationshipToParent === "subagent") {
    if (thread.lineage.parentThreadId === null) {
      return null;
    }
    return subagentThreadKey(thread.environmentId, thread.lineage.parentThreadId);
  }
  if (thread.delegatedFrom != null) {
    return subagentThreadKey(thread.delegatedFrom.environmentId, thread.delegatedFrom.threadId);
  }
  return null;
}

function compareSubagentSiblings(
  left: EnvironmentThreadShell,
  right: EnvironmentThreadShell,
): number {
  const leftMs = Date.parse(left.createdAt);
  const rightMs = Date.parse(right.createdAt);
  if (!Number.isNaN(leftMs) && !Number.isNaN(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  if (left.createdAt !== right.createdAt) {
    return left.createdAt < right.createdAt ? -1 : 1;
  }
  return subagentThreadKey(left.environmentId, left.id).localeCompare(
    subagentThreadKey(right.environmentId, right.id),
  );
}

export function summarizeSubagentTreeNodes(
  nodes: ReadonlyArray<SubagentTreeNode>,
): SubagentTreeRollup {
  if (nodes.length === 0) {
    return EMPTY_SUBAGENT_TREE_ROLLUP;
  }
  let totalCount = 0;
  let runningCount = 0;
  let failedCount = 0;
  let pendingRequestCount = 0;
  for (const node of nodes) {
    totalCount += node.rollup.totalCount;
    runningCount += node.rollup.runningCount;
    failedCount += node.rollup.failedCount;
    pendingRequestCount += node.rollup.pendingRequestCount;
  }
  return {
    totalCount,
    runningCount,
    failedCount,
    pendingRequestCount,
  };
}

/**
 * Builds the master-to-subagent forest and child-to-parent lookup map for all
 * unarchived local subagents and remote delegated threads.
 */
export function buildSubagentTree(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  options?: BuildSubagentTreeOptions,
): SubagentTreeGraph {
  const maxDepth = Math.max(0, options?.maxDepth ?? DEFAULT_SUBAGENT_TREE_MAX_DEPTH);
  if (maxDepth === 0 || threads.length === 0) {
    return {
      treeByParent: EMPTY_SUBAGENT_TREE_BY_PARENT,
      parentKeyByChild: EMPTY_SUBAGENT_PARENT_KEY_BY_CHILD,
    };
  }

  const unarchivedByKey = new Map<string, EnvironmentThreadShell>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    unarchivedByKey.set(subagentThreadKey(thread.environmentId, thread.id), thread);
  }

  const childrenByParent = new Map<string, EnvironmentThreadShell[]>();
  const rawParentByChild = new Map<string, string>();
  for (const [childKey, thread] of unarchivedByKey) {
    const parentKey = resolveSubagentParentKey(thread);
    if (parentKey === null || parentKey === childKey) continue;
    if (!unarchivedByKey.has(parentKey)) continue;
    rawParentByChild.set(childKey, parentKey);
    const siblings = childrenByParent.get(parentKey);
    if (siblings === undefined) {
      childrenByParent.set(parentKey, [thread]);
    } else {
      siblings.push(thread);
    }
  }

  if (childrenByParent.size === 0) {
    return {
      treeByParent: EMPTY_SUBAGENT_TREE_BY_PARENT,
      parentKeyByChild: EMPTY_SUBAGENT_PARENT_KEY_BY_CHILD,
    };
  }

  for (const siblings of childrenByParent.values()) {
    if (siblings.length > 1) {
      siblings.sort(compareSubagentSiblings);
    }
  }

  const treeByParent = new Map<string, ReadonlyArray<SubagentTreeNode>>();
  const parentKeyByChild = new Map<string, string>();

  const buildNodes = (
    parentKey: string,
    depth: number,
    visited: ReadonlySet<string>,
  ): ReadonlyArray<SubagentTreeNode> => {
    if (depth > maxDepth) {
      return EMPTY_SUBAGENT_TREE_NODES;
    }
    const rawChildren = childrenByParent.get(parentKey);
    if (rawChildren === undefined || rawChildren.length === 0) {
      return EMPTY_SUBAGENT_TREE_NODES;
    }
    const nodes: SubagentTreeNode[] = [];
    for (const child of rawChildren) {
      const childKey = subagentThreadKey(child.environmentId, child.id);
      if (visited.has(childKey)) {
        continue;
      }
      const nextVisited = new Set(visited);
      nextVisited.add(childKey);
      const children =
        depth < maxDepth ? buildNodes(childKey, depth + 1, nextVisited) : EMPTY_SUBAGENT_TREE_NODES;
      const status = resolveSubagentEffectiveStatus(child);
      let totalCount = 1;
      let runningCount = isSubagentStatusRunning(status) ? 1 : 0;
      let failedCount = status === "failed" ? 1 : 0;
      let pendingRequestCount = hasSubagentPendingRequest(child) ? 1 : 0;
      for (const descendant of children) {
        totalCount += descendant.rollup.totalCount;
        runningCount += descendant.rollup.runningCount;
        failedCount += descendant.rollup.failedCount;
        pendingRequestCount += descendant.rollup.pendingRequestCount;
      }
      parentKeyByChild.set(childKey, parentKey);
      nodes.push({
        thread: child,
        key: childKey,
        parentKey,
        depth,
        children,
        rollup: {
          totalCount,
          runningCount,
          failedCount,
          pendingRequestCount,
        },
      });
    }
    return nodes.length === 0 ? EMPTY_SUBAGENT_TREE_NODES : nodes;
  };

  for (const parentKey of childrenByParent.keys()) {
    if (rawParentByChild.has(parentKey)) {
      continue;
    }
    const nodes = buildNodes(parentKey, 1, new Set([parentKey]));
    if (nodes.length > 0) {
      treeByParent.set(parentKey, nodes);
    }
  }

  return {
    treeByParent: treeByParent.size === 0 ? EMPTY_SUBAGENT_TREE_BY_PARENT : treeByParent,
    parentKeyByChild:
      parentKeyByChild.size === 0 ? EMPTY_SUBAGENT_PARENT_KEY_BY_CHILD : parentKeyByChild,
  };
}

export function buildSubagentTreeByParent(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  options?: BuildSubagentTreeOptions,
): ReadonlyMap<string, ReadonlyArray<SubagentTreeNode>> {
  return buildSubagentTree(threads, options).treeByParent;
}

/**
 * Returns ancestor thread keys from direct parent up to the root thread,
 * stopping safely if a cycle is encountered.
 */
export function ancestorChainKeys(
  targetThreadKey: string,
  parentKeyByChildKey: ReadonlyMap<string, string>,
): ReadonlyArray<string> {
  const ancestors: string[] = [];
  const visited = new Set<string>([targetThreadKey]);
  let current = parentKeyByChildKey.get(targetThreadKey);
  while (current !== undefined && !visited.has(current)) {
    visited.add(current);
    ancestors.push(current);
    current = parentKeyByChildKey.get(current);
  }
  return ancestors;
}

function subagentNodesEqual(
  left: ReadonlyArray<SubagentTreeNode>,
  right: ReadonlyArray<SubagentTreeNode>,
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const leftNode = left[index]!;
    const rightNode = right[index]!;
    if (
      leftNode.key !== rightNode.key ||
      leftNode.parentKey !== rightNode.parentKey ||
      leftNode.depth !== rightNode.depth ||
      leftNode.thread !== rightNode.thread ||
      leftNode.rollup.totalCount !== rightNode.rollup.totalCount ||
      leftNode.rollup.runningCount !== rightNode.rollup.runningCount ||
      leftNode.rollup.failedCount !== rightNode.rollup.failedCount ||
      leftNode.rollup.pendingRequestCount !== rightNode.rollup.pendingRequestCount ||
      !subagentNodesEqual(leftNode.children, rightNode.children)
    ) {
      return false;
    }
  }
  return true;
}

export function subagentTreeByParentEqual(
  left: ReadonlyMap<string, ReadonlyArray<SubagentTreeNode>>,
  right: ReadonlyMap<string, ReadonlyArray<SubagentTreeNode>>,
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [parentKey, rightNodes] of right) {
    const leftNodes = left.get(parentKey);
    if (leftNodes === undefined || !subagentNodesEqual(leftNodes, rightNodes)) {
      return false;
    }
  }
  return true;
}

export function subagentParentKeyByChildEqual(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>,
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [childKey, parentKey] of right) {
    if (left.get(childKey) !== parentKey) {
      return false;
    }
  }
  return true;
}
