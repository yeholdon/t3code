import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveChildContextProfile,
  reuseRejectionReason,
  selectReusableChildProfile,
} from "./childContextProfile.ts";

const NOW = DateTime.makeUnsafe("2026-12-10T10:00:00.000Z");
const LATER = DateTime.makeUnsafe("2026-12-10T10:05:00.000Z");
const PARENT_ID = ThreadId.make("thread:parent");
const PROJECT_ID = ProjectId.make("project:default");
const PROVIDER_ID = ProviderInstanceId.make("provider-claude");
const DRIVER = ProviderDriverKind.make("claudeAgent");

function makeChildThread(
  id: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  return {
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: "Auth middleware refactor",
    providerInstanceId: PROVIDER_ID,
    modelSelection: {
      instanceId: PROVIDER_ID,
      model: "claude-sonnet-4-6",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/auth",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: PARENT_ID,
      parentThreadId: PARENT_ID,
      relationshipToParent: "subagent",
    },
    forkedFrom: { type: "node", nodeId: NodeId.make(`node:${id}:seed`) },
    createdBy: "agent",
    creationSource: "mcp",
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeSubagentTask(
  childThreadId: ThreadId,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent {
  return {
    id: NodeId.make(`node:${childThreadId}:task`),
    threadId: PARENT_ID,
    runId: RunId.make("run:parent:1"),
    parentNodeId: NodeId.make("node:parent:root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: DRIVER,
    providerInstanceId: PROVIDER_ID,
    providerThreadId: null,
    childThreadId,
    nativeTaskRef: null,
    prompt:
      "[Role: implementation]\n\nRefactor apps/server/src/auth/jwtVerifier.ts and add token refresh.",
    title: "Auth middleware refactor",
    role: "implementation",
    model: "claude-sonnet-4-6",
    completionWake: "batch_all_terminal",
    batchId: "batch:auth-1",
    status: "completed",
    result: "Updated apps/server/src/auth/jwtVerifier.ts and added unit tests.",
    startedAt: NOW,
    completedAt: LATER,
    updatedAt: LATER,
    ...overrides,
  };
}

function makeRun(
  threadId: ThreadId,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  return {
    id: RunId.make(`run:${threadId}:1`),
    threadId,
    ordinal: 1,
    userMessageId: MessageId.make(`msg:${threadId}:1`),
    providerInstanceId: PROVIDER_ID,
    providerThreadId: null,
    modelSelection: {
      instanceId: PROVIDER_ID,
      model: "claude-sonnet-4-6",
    },
    status: "completed",
    rootNodeId: NodeId.make(`node:${threadId}:root`),
    activeAttemptId: null,
    checkpointId: null,
    contextHandoffId: null,
    requestedAt: NOW,
    startedAt: NOW,
    completedAt: LATER,
    ...overrides,
  };
}

describe("childContextProfile", () => {
  it("derives idle reusable profile with scope paths, role, summary, and keywords", () => {
    const childThread = makeChildThread("thread:child-auth");
    const task = makeSubagentTask(childThread.id);
    const run = makeRun(childThread.id);
    const fileChangeItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item:fc-1"),
      threadId: childThread.id,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Edit jwtVerifier.ts",
      startedAt: NOW,
      completedAt: LATER,
      updatedAt: LATER,
      type: "file_change",
      fileName: "apps/server/src/auth/sessionStore.ts",
    };
    const messages: ReadonlyArray<OrchestrationV2ConversationMessage> = [
      {
        id: MessageId.make("msg:assistant-1"),
        threadId: childThread.id,
        runId: run.id,
        nodeId: run.rootNodeId,
        createdBy: "agent",
        creationSource: "provider",
        role: "assistant",
        text: "Finished token refresh and session store updates.",
        attachments: [],
        streaming: false,
        createdAt: LATER,
        updatedAt: LATER,
      },
    ];

    const profile = deriveChildContextProfile({
      childThread,
      childRuns: [run],
      childMessages: messages,
      childTurnItems: [fileChangeItem],
      childRuntimeRequests: [],
      parentTasks: [task],
      link: "[Auth middleware refactor](t3://thread/thread:child-auth)",
    });

    expect(profile.state).toBe("idle");
    expect(profile.reusable).toBe(true);
    expect(profile.humanTakeover).toBe(false);
    expect(profile.role).toBe("implementation");
    expect(profile.taskCount).toBe(1);
    expect(profile.latestBatchId).toBe("batch:auth-1");
    expect(profile.scopePaths).toContain("apps/server/src/auth/sessionStore.ts");
    expect(profile.scopePaths).toContain("apps/server/src/auth/jwtVerifier.ts");
    expect(profile.keywords).toContain("auth");
    expect(profile.latestSummary).toContain("jwtVerifier.ts");
    expect(profile.branch).toBe("feat/auth");
  });

  it("marks working, blocked, failed, and human_takeover states accurately", () => {
    const workingChild = makeChildThread("thread:child-working");
    const workingProfile = deriveChildContextProfile({
      childThread: workingChild,
      childRuns: [makeRun(workingChild.id, { status: "running", completedAt: null })],
      childMessages: [],
      childTurnItems: [],
      childRuntimeRequests: [],
      parentTasks: [makeSubagentTask(workingChild.id, { status: "running", result: null })],
    });
    expect(workingProfile.state).toBe("working");
    expect(workingProfile.reusable).toBe(false);

    const takenOverChild = makeChildThread("thread:child-takeover", {
      humanTakeoverAt: LATER,
    });
    const takenOverProfile = deriveChildContextProfile({
      childThread: takenOverChild,
      childRuns: [makeRun(takenOverChild.id, { status: "running", completedAt: null })],
      childMessages: [],
      childTurnItems: [],
      childRuntimeRequests: [],
      parentTasks: [makeSubagentTask(takenOverChild.id)],
    });
    expect(takenOverProfile.state).toBe("human_takeover");
    expect(takenOverProfile.humanTakeover).toBe(true);
    expect(takenOverProfile.reusable).toBe(false);

    const blockedChild = makeChildThread("thread:child-blocked");
    const pendingReq: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("req:1"),
      nodeId: NodeId.make("node:blocked:1"),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "command",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("session-blocked-1"),
      },
      createdAt: NOW,
      resolvedAt: null,
    };
    const blockedProfile = deriveChildContextProfile({
      childThread: blockedChild,
      childRuns: [makeRun(blockedChild.id, { status: "waiting", completedAt: null })],
      childMessages: [],
      childTurnItems: [],
      childRuntimeRequests: [pendingReq],
      parentTasks: [makeSubagentTask(blockedChild.id, { status: "waiting", result: null })],
    });
    expect(blockedProfile.state).toBe("blocked");
    expect(blockedProfile.reusable).toBe(false);

    const failedChild = makeChildThread("thread:child-failed");
    const failedProfile = deriveChildContextProfile({
      childThread: failedChild,
      childRuns: [makeRun(failedChild.id, { status: "failed" })],
      childMessages: [],
      childTurnItems: [],
      childRuntimeRequests: [],
      parentTasks: [makeSubagentTask(failedChild.id, { status: "failed" })],
    });
    expect(failedProfile.state).toBe("failed");
    expect(failedProfile.reusable).toBe(false);
    expect(EventId.make("evt:noop")).toBeDefined();
  });

  it("matches same-domain idle child and skips human_takeover, working, or already claimed children", () => {
    const authIdle = deriveChildContextProfile({
      childThread: makeChildThread("thread:child-auth-idle", { title: "Auth JWT middleware" }),
      childRuns: [makeRun(ThreadId.make("thread:child-auth-idle"))],
      childMessages: [],
      childTurnItems: [],
      childRuntimeRequests: [],
      parentTasks: [makeSubagentTask(ThreadId.make("thread:child-auth-idle"))],
    });
    const authTakeover = deriveChildContextProfile({
      childThread: makeChildThread("thread:child-auth-takeover", {
        title: "Auth JWT middleware",
        humanTakeoverAt: LATER,
      }),
      childRuns: [makeRun(ThreadId.make("thread:child-auth-takeover"))],
      childMessages: [],
      childTurnItems: [],
      childRuntimeRequests: [],
      parentTasks: [makeSubagentTask(ThreadId.make("thread:child-auth-takeover"))],
    });
    const uiIdle = deriveChildContextProfile({
      childThread: makeChildThread("thread:child-ui", { title: "Sidebar CSS layout" }),
      childRuns: [makeRun(ThreadId.make("thread:child-ui"))],
      childMessages: [],
      childTurnItems: [],
      childRuntimeRequests: [],
      parentTasks: [
        makeSubagentTask(ThreadId.make("thread:child-ui"), {
          role: "design",
          prompt: "Adjust apps/web/src/components/Sidebar.tsx spacing",
          result: "Updated apps/web/src/components/Sidebar.tsx layout",
        }),
      ],
    });

    const profiles = [authTakeover, uiIdle, authIdle];
    const matched = selectReusableChildProfile(
      profiles,
      {
        task: "Fix edge case in apps/server/src/auth/jwtVerifier.ts expiry handling",
        role: "implementation",
      },
      new Set(),
    );
    expect(matched?.childThreadId).toBe(authIdle.childThreadId);

    // Already claimed in the same batch must not be matched again.
    const claimedResult = selectReusableChildProfile(
      profiles,
      {
        task: "Fix edge case in apps/server/src/auth/jwtVerifier.ts expiry handling",
        role: "implementation",
      },
      new Set([authIdle.childThreadId]),
    );
    expect(claimedResult).toBeNull();

    // Unrelated domain should not force reuse.
    const unrelated = selectReusableChildProfile(
      profiles,
      {
        task: "Benchmark SQLite vacuum query planner for telemetry exports",
        role: "research",
      },
      new Set(),
    );
    expect(unrelated).toBeNull();

    // Explicit reuse rejection reasons.
    expect(reuseRejectionReason(authTakeover, authTakeover.childThreadId, new Set())).toContain(
      "human takeover",
    );
    expect(
      reuseRejectionReason(authIdle, authIdle.childThreadId, new Set([authIdle.childThreadId])),
    ).toContain("already assigned");
    expect(reuseRejectionReason(authIdle, authIdle.childThreadId, new Set())).toBeNull();
  });
});
