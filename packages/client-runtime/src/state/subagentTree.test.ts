import {
  EnvironmentId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./models.ts";
import { v2Now, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  ancestorChainKeys,
  buildSubagentTree,
  buildSubagentTreeByParent,
  isSubagentHumanTakeover,
  subagentThreadKey,
  summarizeSubagentTreeNodes,
} from "./subagentTree.ts";
import { createEnvironmentThreadShellAtoms } from "./threadShell.ts";

const localEnvId = EnvironmentId.make("env-local");
const remoteEnvId = EnvironmentId.make("env-remote");

function makeShell(
  environmentId: EnvironmentId,
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): EnvironmentThreadShell {
  const threadId = ThreadId.make(id);
  const raw: OrchestrationV2ThreadShell = {
    ...v2ThreadShell,
    id: threadId,
    title: id,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    ...overrides,
  };
  return presentThreadShell(environmentId, raw);
}

function keyOf(environmentId: EnvironmentId, id: string): string {
  return scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(id)));
}

describe("subagentTree", () => {
  it("keys maps and nodes with scopedThreadKey (colon-separated) matching sidebar lookups", () => {
    const masterId = ThreadId.make("thread:project:1:master");
    const childId = ThreadId.make("thread:subagent:abc");
    const master = makeShell(localEnvId, masterId);
    const child = makeShell(localEnvId, childId, {
      lineage: {
        rootThreadId: masterId,
        parentThreadId: masterId,
        relationshipToParent: "subagent",
      },
    });
    const expectedMasterKey = scopedThreadKey(scopeThreadRef(localEnvId, masterId));
    const expectedChildKey = scopedThreadKey(scopeThreadRef(localEnvId, childId));

    expect(subagentThreadKey(localEnvId, masterId)).toBe(expectedMasterKey);
    expect(expectedMasterKey).toBe(`${localEnvId}:${masterId}`);
    expect(expectedMasterKey.includes("\u0000")).toBe(false);

    const { treeByParent, parentKeyByChild } = buildSubagentTree([master, child]);
    expect([...treeByParent.keys()]).toEqual([expectedMasterKey]);
    const nodes = treeByParent.get(expectedMasterKey);
    expect(nodes).toHaveLength(1);
    expect(nodes?.[0]?.key).toBe(expectedChildKey);
    expect(nodes?.[0]?.parentKey).toBe(expectedMasterKey);
    expect(parentKeyByChild.get(expectedChildKey)).toBe(expectedMasterKey);
  });

  it("groups local subagents under their parent sorted stably by createdAt ascending", () => {
    const master = makeShell(localEnvId, "master");
    const later = makeShell(localEnvId, "child-later", {
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: ThreadId.make("master"),
        relationshipToParent: "subagent",
      },
      createdAt: DateTime.makeUnsafe("2026-06-20T00:02:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-06-20T00:02:00.000Z"),
      status: "completed",
      latestRunId: RunId.make("run-later"),
    });
    const earlier = makeShell(localEnvId, "child-earlier", {
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: ThreadId.make("master"),
        relationshipToParent: "subagent",
      },
      createdAt: DateTime.makeUnsafe("2026-06-20T00:01:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-06-20T00:10:00.000Z"),
      status: "running",
      activeRunId: RunId.make("run-earlier"),
      latestRunId: RunId.make("run-earlier"),
    });

    const treeByParent = buildSubagentTreeByParent([master, later, earlier]);
    const children = treeByParent.get(keyOf(localEnvId, "master"));

    expect(children?.map((node) => node.thread.id)).toEqual([
      ThreadId.make("child-earlier"),
      ThreadId.make("child-later"),
    ]);
    expect(children?.map((node) => node.depth)).toEqual([1, 1]);
    expect(summarizeSubagentTreeNodes(children ?? [])).toEqual({
      totalCount: 2,
      runningCount: 1,
      failedCount: 0,
      pendingRequestCount: 0,
    });
  });

  it("supports remote delegatedFrom threads and nested local grandchildren with recursive rollup", () => {
    const master = makeShell(localEnvId, "master");
    const remoteChild = makeShell(remoteEnvId, "remote-child", {
      delegatedFrom: {
        environmentId: localEnvId,
        threadId: ThreadId.make("master"),
        title: "Master",
      },
      createdAt: DateTime.makeUnsafe("2026-06-20T00:01:00.000Z"),
      status: "starting",
      activeRunId: RunId.make("run-remote"),
      latestRunId: RunId.make("run-remote"),
    });
    const grandchildFailed = makeShell(remoteEnvId, "grandchild-failed", {
      lineage: {
        rootThreadId: ThreadId.make("remote-child"),
        parentThreadId: ThreadId.make("remote-child"),
        relationshipToParent: "subagent",
      },
      createdAt: DateTime.makeUnsafe("2026-06-20T00:02:00.000Z"),
      status: "failed",
      latestRunId: RunId.make("run-gc-failed"),
    });
    const grandchildApproval = makeShell(remoteEnvId, "grandchild-approval", {
      lineage: {
        rootThreadId: ThreadId.make("remote-child"),
        parentThreadId: ThreadId.make("remote-child"),
        relationshipToParent: "subagent",
      },
      createdAt: DateTime.makeUnsafe("2026-06-20T00:03:00.000Z"),
      status: "preparing",
      activeRunId: RunId.make("run-gc-approval"),
      latestRunId: RunId.make("run-gc-approval"),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-1"),
        kind: "command",
        createdAt: v2Now,
      },
    });
    const localQueued = makeShell(localEnvId, "local-queued", {
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: ThreadId.make("master"),
        relationshipToParent: "subagent",
      },
      createdAt: DateTime.makeUnsafe("2026-06-20T00:04:00.000Z"),
      status: "queued",
      latestRunId: RunId.make("run-queued"),
    });

    const { treeByParent, parentKeyByChild } = buildSubagentTree([
      master,
      remoteChild,
      grandchildFailed,
      grandchildApproval,
      localQueued,
    ]);

    const masterChildren = treeByParent.get(keyOf(localEnvId, "master"));
    expect(masterChildren).toHaveLength(2);

    const [firstChild, secondChild] = masterChildren!;
    expect(firstChild!.key).toBe(keyOf(remoteEnvId, "remote-child"));
    expect(firstChild!.depth).toBe(1);
    expect(firstChild!.children.map((node) => [node.key, node.depth])).toEqual([
      [keyOf(remoteEnvId, "grandchild-failed"), 2],
      [keyOf(remoteEnvId, "grandchild-approval"), 2],
    ]);
    expect(firstChild!.rollup).toEqual({
      totalCount: 3,
      runningCount: 2,
      failedCount: 1,
      pendingRequestCount: 1,
    });
    expect(secondChild!.rollup).toEqual({
      totalCount: 1,
      runningCount: 1,
      failedCount: 0,
      pendingRequestCount: 0,
    });
    expect(summarizeSubagentTreeNodes(masterChildren!)).toEqual({
      totalCount: 4,
      runningCount: 3,
      failedCount: 1,
      pendingRequestCount: 1,
    });

    expect(ancestorChainKeys(keyOf(remoteEnvId, "grandchild-approval"), parentKeyByChild)).toEqual([
      keyOf(remoteEnvId, "remote-child"),
      keyOf(localEnvId, "master"),
    ]);
  });

  it("excludes sideChat, fork, and workflowStep threads from the subagent tree", () => {
    const master = makeShell(localEnvId, "master");
    const sideChat = makeShell(localEnvId, "side-chat", {
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: ThreadId.make("master"),
        relationshipToParent: "subagent",
        sideChat: true,
      },
    });
    const forked = makeShell(localEnvId, "forked-thread", {
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: ThreadId.make("master"),
        relationshipToParent: "fork",
      },
    });
    const workflowStep = makeShell(localEnvId, "workflow-step", {
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: ThreadId.make("master"),
        relationshipToParent: "subagent",
        workflowStep: true,
      },
    });
    const realSubagent = makeShell(localEnvId, "real-subagent", {
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: ThreadId.make("master"),
        relationshipToParent: "subagent",
      },
    });

    const treeByParent = buildSubagentTreeByParent([
      master,
      sideChat,
      forked,
      workflowStep,
      realSubagent,
    ]);
    const children = treeByParent.get(keyOf(localEnvId, "master"));
    expect(children?.map((node) => node.thread.id)).toEqual([ThreadId.make("real-subagent")]);
  });

  it("safely ignores orphans, archived parents, archived children, cycles, and enforces maxDepth", () => {
    const archivedParent = makeShell(localEnvId, "archived-parent", {
      archivedAt: v2Now,
    });
    const childOfArchived = makeShell(localEnvId, "child-of-archived", {
      lineage: {
        rootThreadId: ThreadId.make("archived-parent"),
        parentThreadId: ThreadId.make("archived-parent"),
        relationshipToParent: "subagent",
      },
    });
    const orphanMissingParent = makeShell(localEnvId, "orphan-missing", {
      lineage: {
        rootThreadId: ThreadId.make("does-not-exist"),
        parentThreadId: ThreadId.make("does-not-exist"),
        relationshipToParent: "subagent",
      },
    });
    const selfLoop = makeShell(localEnvId, "self-loop", {
      lineage: {
        rootThreadId: ThreadId.make("self-loop"),
        parentThreadId: ThreadId.make("self-loop"),
        relationshipToParent: "subagent",
      },
    });
    const cycleA = makeShell(localEnvId, "cycle-a", {
      lineage: {
        rootThreadId: ThreadId.make("cycle-b"),
        parentThreadId: ThreadId.make("cycle-b"),
        relationshipToParent: "subagent",
      },
    });
    const cycleB = makeShell(localEnvId, "cycle-b", {
      lineage: {
        rootThreadId: ThreadId.make("cycle-a"),
        parentThreadId: ThreadId.make("cycle-a"),
        relationshipToParent: "subagent",
      },
    });

    const root = makeShell(localEnvId, "root");
    const archivedChild = makeShell(localEnvId, "archived-child", {
      archivedAt: v2Now,
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: ThreadId.make("root"),
        relationshipToParent: "subagent",
      },
    });
    const level1 = makeShell(localEnvId, "level-1", {
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: ThreadId.make("root"),
        relationshipToParent: "subagent",
      },
    });
    const level2 = makeShell(localEnvId, "level-2", {
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: ThreadId.make("level-1"),
        relationshipToParent: "subagent",
      },
    });
    const level3 = makeShell(localEnvId, "level-3", {
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: ThreadId.make("level-2"),
        relationshipToParent: "subagent",
      },
    });

    const { treeByParent, parentKeyByChild } = buildSubagentTree(
      [
        archivedParent,
        childOfArchived,
        orphanMissingParent,
        selfLoop,
        cycleA,
        cycleB,
        root,
        archivedChild,
        level1,
        level2,
        level3,
      ],
      { maxDepth: 2 },
    );

    expect([...treeByParent.keys()]).toEqual([keyOf(localEnvId, "root")]);
    const rootChildren = treeByParent.get(keyOf(localEnvId, "root"))!;
    expect(rootChildren.map((node) => node.thread.id)).toEqual([ThreadId.make("level-1")]);
    expect(rootChildren[0]!.children.map((node) => node.thread.id)).toEqual([
      ThreadId.make("level-2"),
    ]);
    // Truncated at maxDepth = 2.
    expect(rootChildren[0]!.children[0]!.children).toEqual([]);
    expect(parentKeyByChild.has(keyOf(localEnvId, "level-3"))).toBe(false);
    expect(parentKeyByChild.has(keyOf(localEnvId, "archived-child"))).toBe(false);
  });

  it("guards ancestorChainKeys against cycles in parent maps", () => {
    const cyclic = new Map<string, string>([
      ["a", "b"],
      ["b", "c"],
      ["c", "a"],
    ]);
    expect(ancestorChainKeys("a", cyclic)).toEqual(["b", "c"]);
    expect(ancestorChainKeys("missing", cyclic)).toEqual([]);
  });

  it("exposes stable subagentTreeByParentAtom and subagentParentKeyByChildAtom from threadShell atoms", () => {
    const connectionPhaseAtom = Atom.family((_id: EnvironmentId) =>
      Atom.make<EnvironmentConnectionPhase>("connected"),
    );
    const masterRaw: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: ThreadId.make("master"),
      title: "Master",
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: null,
        relationshipToParent: null,
      },
    };
    const childRaw: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: ThreadId.make("sub-1"),
      title: "Worker 1",
      status: "running",
      activeRunId: RunId.make("run-sub-1"),
      latestRunId: RunId.make("run-sub-1"),
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: ThreadId.make("master"),
        relationshipToParent: "subagent",
      },
    };
    const unrelatedRaw: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: ThreadId.make("other"),
      title: "Other",
      lineage: {
        rootThreadId: ThreadId.make("other"),
        parentThreadId: null,
        relationshipToParent: null,
      },
    };
    const snapshotAtom = Atom.family((_id: EnvironmentId) =>
      Atom.make<OrchestrationV2ShellSnapshot | null>({
        ...v2ShellSnapshot,
        threads: [masterRaw, childRaw, unrelatedRaw],
      }),
    );
    const catalogValueAtom = Atom.make({
      isReady: true,
      entries: new Map([
        [
          localEnvId,
          {
            target: new PrimaryConnectionTarget({
              environmentId: localEnvId,
              label: "Local",
              httpBaseUrl: "https://example.test",
              wsBaseUrl: "wss://example.test",
            }),
            profile: Option.none(),
            enabled: true,
          },
        ],
      ]),
    });

    const registry = AtomRegistry.make();
    const atoms = createEnvironmentThreadShellAtoms({
      catalogValueAtom,
      connectionPhaseAtom,
      snapshotAtom,
      hiddenThreadTagsAtom: () => Atom.make(null),
      threadGroupsEnabledAtom: () => Atom.make(true),
    });

    const treeBefore = registry.get(atoms.subagentTreeByParentAtom);
    const parentMapBefore = registry.get(atoms.subagentParentKeyByChildAtom);

    expect(treeBefore.get(keyOf(localEnvId, "master"))).toHaveLength(1);
    expect(parentMapBefore.get(keyOf(localEnvId, "sub-1"))).toBe(keyOf(localEnvId, "master"));

    // Updating an unrelated top-level thread should preserve map identities.
    registry.set(snapshotAtom(localEnvId), {
      ...v2ShellSnapshot,
      threads: [masterRaw, childRaw, { ...unrelatedRaw, title: "Other renamed" }],
    });

    expect(registry.get(atoms.subagentTreeByParentAtom)).toBe(treeBefore);
    expect(registry.get(atoms.subagentParentKeyByChildAtom)).toBe(parentMapBefore);

    registry.dispose();
  });

  it("identifies human-taken-over subagent shells via humanTakeoverAt", () => {
    const takenOver = makeShell(localEnvId, "sub-takeover", {
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: ThreadId.make("master"),
        relationshipToParent: "subagent",
      },
      humanTakeoverAt: v2Now,
    });
    const normal = makeShell(localEnvId, "sub-normal", {
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: ThreadId.make("master"),
        relationshipToParent: "subagent",
      },
    });
    expect(isSubagentHumanTakeover(takenOver)).toBe(true);
    expect(takenOver.humanTakeoverAt).toBe(DateTime.formatIso(v2Now));
    expect(isSubagentHumanTakeover(normal)).toBe(false);
    expect(normal.humanTakeoverAt).toBeNull();
  });
});
