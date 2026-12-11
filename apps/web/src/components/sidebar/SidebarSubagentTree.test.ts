import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { resolveSubagentStatusPresentation } from "./SidebarSubagentTree";

const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const envId = EnvironmentId.make("env-local");

function makeSubagentShell(overrides: Partial<OrchestrationV2ThreadShell> = {}) {
  const raw: OrchestrationV2ThreadShell = {
    id: ThreadId.make("sub-1"),
    projectId: ProjectId.make("proj-1"),
    title: "Worker",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("master"),
      parentThreadId: ThreadId.make("master"),
      relationshipToParent: "subagent",
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RunId.make("run-1"),
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
  return presentThreadShell(envId, raw);
}

describe("resolveSubagentStatusPresentation", () => {
  it("prioritizes pending approval and user input over running status", () => {
    const approval = makeSubagentShell({
      status: "running",
      activeRunId: RunId.make("run-1"),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-approval"),
        kind: "command",
        createdAt: now,
      },
    });
    expect(resolveSubagentStatusPresentation(approval)).toMatchObject({
      kind: "pending_approval",
      label: "Pending approval",
    });

    const userInput = makeSubagentShell({
      status: "running",
      activeRunId: RunId.make("run-1"),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-input"),
        kind: "user_input",
        createdAt: now,
      },
    });
    expect(resolveSubagentStatusPresentation(userInput)).toMatchObject({
      kind: "pending_input",
      label: "Awaiting input",
    });
  });

  it("maps running, failed, completed, cancelled, and idle statuses to semantic styles", () => {
    for (const status of ["running", "starting", "preparing", "queued"] as const) {
      expect(resolveSubagentStatusPresentation(makeSubagentShell({ status }))).toMatchObject({
        kind: "running",
        dotClassName: "bg-info animate-pulse",
      });
    }
    expect(
      resolveSubagentStatusPresentation(makeSubagentShell({ status: "failed" })),
    ).toMatchObject({
      kind: "failed",
      dotClassName: "bg-error",
    });
    expect(
      resolveSubagentStatusPresentation(makeSubagentShell({ status: "completed" })),
    ).toMatchObject({
      kind: "completed",
      dotClassName: "bg-success",
    });
    expect(
      resolveSubagentStatusPresentation(makeSubagentShell({ status: "cancelled" })),
    ).toMatchObject({
      kind: "cancelled",
    });
    expect(resolveSubagentStatusPresentation(makeSubagentShell({ status: "idle" }))).toMatchObject({
      kind: "idle",
    });
  });

  it("shows human_takeover status for directly taken over idle/completed subagents while keeping live running priority", () => {
    const takenOverIdle = makeSubagentShell({
      status: "completed",
      humanTakeoverAt: now,
    });
    expect(resolveSubagentStatusPresentation(takenOverIdle)).toMatchObject({
      kind: "human_takeover",
      label: "Human takeover",
      dotClassName: "bg-warning",
    });

    const takenOverRunning = makeSubagentShell({
      status: "running",
      activeRunId: RunId.make("run-1"),
      humanTakeoverAt: now,
    });
    expect(resolveSubagentStatusPresentation(takenOverRunning)).toMatchObject({
      kind: "running",
      dotClassName: "bg-info animate-pulse",
    });
  });
});
