import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  batchKeyForTask,
  DELEGATED_RESULT_INLINE_BYTES,
  evaluateBatchBarrier,
  filterReadyPendingTaskIds,
  formatBatchCompletionSummary,
  formatDelegatedCompletionWakeDetail,
} from "./delegatedBatchBarrier.ts";

const threadId = ThreadId.make("thread:batch-unit");
const runId1 = RunId.make("run:batch-unit:1");
const runId2 = RunId.make("run:batch-unit:2");
const parentNodeId = NodeId.make("node:batch-unit:root");
const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");

const ts = (iso: string) => DateTime.makeUnsafe(iso);

function makeParentRun(overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run {
  const now = ts("2026-12-09T00:00:00.000Z");
  return {
    id: runId1,
    threadId,
    ordinal: 1,
    rootNodeId: parentNodeId,
    providerThreadId: null,
    providerInstanceId,
    userMessageId: MessageId.make("message:batch-unit:1"),
    activeAttemptId: null,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    status: "completed",
    checkpointId: null,
    contextHandoffId: null,
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    ...overrides,
  };
}

function makeTask(
  id: string,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent {
  const now = ts("2026-12-09T00:00:00.000Z");
  return {
    id: NodeId.make(id),
    threadId,
    runId: runId1,
    parentNodeId,
    origin: "app_owned",
    createdBy: "agent",
    driver,
    providerInstanceId,
    providerThreadId: null,
    childThreadId: ThreadId.make(`thread:child:${id}`),
    nativeTaskRef: null,
    prompt: `Task ${id}`,
    title: `Title ${id}`,
    model: "gpt-5.4",
    completionWake: "batch_all_terminal",
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    ...overrides,
  };
}

describe("delegatedBatchBarrier", () => {
  it("resolves batch key from explicit batchId, falling back to runId or null", () => {
    assert.equal(batchKeyForTask({ batchId: "batch-alpha", runId: runId1 }), "batch-alpha");
    assert.equal(batchKeyForTask({ batchId: undefined, runId: runId1 }), runId1);
    assert.equal(batchKeyForTask({ batchId: undefined, runId: null }), null);
  });

  it("bypasses the barrier for non-batch_all_terminal wake policies", () => {
    const parentRun = makeParentRun({ status: "running" });
    const runningSibling = makeTask("task:sibling", {
      completionWake: "batch_all_terminal",
      status: "running",
    });
    for (const completionWake of ["always", "settled_only", undefined] as const) {
      const task = makeTask(`task:${completionWake ?? "none"}`, {
        ...(completionWake === undefined ? {} : { completionWake }),
        status: "completed",
        result: "done",
      });
      if (completionWake === undefined) {
        delete (task as { completionWake?: unknown }).completionWake;
      }
      const decision = evaluateBatchBarrier({
        parentRun,
        task,
        updatedTask: task,
        siblingTasks: [runningSibling, task],
      });
      assert.isTrue(decision.ready);
      assert.equal(decision.batchKey, null);
      assert.deepEqual(decision.readyTaskIds, [task.id]);
    }
  });

  it("holds a single batch_all_terminal task while parent run is live and releases once non-live", () => {
    const task = makeTask("task:single", { status: "completed", result: "ok" });

    for (const liveStatus of ["preparing", "starting", "running"] as const) {
      const decision = evaluateBatchBarrier({
        parentRun: makeParentRun({ status: liveStatus }),
        task,
        updatedTask: task,
        siblingTasks: [task],
      });
      assert.isFalse(decision.ready, `parent status ${liveStatus} should hold barrier`);
      assert.deepEqual(decision.readyTaskIds, []);
    }

    for (const settledStatus of ["waiting", "completed", "failed", "interrupted"] as const) {
      const decision = evaluateBatchBarrier({
        parentRun: makeParentRun({ status: settledStatus }),
        task,
        updatedTask: task,
        siblingTasks: [task],
      });
      assert.isTrue(decision.ready, `parent status ${settledStatus} should release barrier`);
      assert.deepEqual(decision.readyTaskIds, [task.id]);
    }
  });

  it("holds multi-task batch until all siblings are terminal and returns readyTaskIds sorted by startedAt", () => {
    const parentRun = makeParentRun({ status: "completed" });
    const taskA = makeTask("task:a", {
      startedAt: ts("2026-12-09T00:00:01.000Z"),
      status: "running",
    });
    const taskB = makeTask("task:b", {
      startedAt: ts("2026-12-09T00:00:02.000Z"),
      status: "running",
    });
    const taskC = makeTask("task:c", {
      startedAt: ts("2026-12-09T00:00:03.000Z"),
      status: "running",
    });

    // C finishes first -> blocked by A & B
    const taskCDone = { ...taskC, status: "completed" as const, result: "C done" };
    const afterC = evaluateBatchBarrier({
      parentRun,
      task: taskC,
      updatedTask: taskCDone,
      siblingTasks: [taskA, taskB, taskC],
    });
    assert.isFalse(afterC.ready);
    assert.deepEqual(afterC.readyTaskIds, []);

    const taskCPending = {
      ...taskCDone,
      completionDelivery: { state: "pending" as const, observedByRunId: null },
    };

    // A finishes second -> still blocked by B
    const taskADone = { ...taskA, status: "failed" as const, result: "A failed" };
    const afterA = evaluateBatchBarrier({
      parentRun,
      task: taskA,
      updatedTask: taskADone,
      siblingTasks: [taskA, taskB, taskCPending],
    });
    assert.isFalse(afterA.ready);

    const taskAPending = {
      ...taskADone,
      completionDelivery: { state: "pending" as const, observedByRunId: null },
    };

    // B finishes last (cancelled) -> releases all three in startedAt order: A, B, C
    const taskBDone = { ...taskB, status: "cancelled" as const, result: "B cancelled" };
    const afterB = evaluateBatchBarrier({
      parentRun,
      task: taskB,
      updatedTask: taskBDone,
      siblingTasks: [taskAPending, taskB, taskCPending],
    });
    assert.isTrue(afterB.ready);
    assert.deepEqual(afterB.readyTaskIds, [taskA.id, taskB.id, taskC.id]);
  });

  it("isolates explicit batchId cohorts within the same parent run and supports cross-run batchId", () => {
    const parentRun = makeParentRun({ status: "completed" });
    const b1a = makeTask("task:b1:a", {
      batchId: "batch-1",
      startedAt: ts("2026-12-09T00:00:01.000Z"),
      status: "completed",
      completionDelivery: { state: "pending", observedByRunId: null },
    });
    const b1b = makeTask("task:b1:b", {
      batchId: "batch-1",
      startedAt: ts("2026-12-09T00:00:02.000Z"),
      status: "completed",
    });
    const b2Running = makeTask("task:b2:a", {
      batchId: "batch-2",
      startedAt: ts("2026-12-09T00:00:03.000Z"),
      status: "running",
    });

    const b1Decision = evaluateBatchBarrier({
      parentRun,
      task: b1b,
      updatedTask: b1b,
      siblingTasks: [b1a, b1b, b2Running],
    });
    assert.isTrue(b1Decision.ready);
    assert.equal(b1Decision.batchKey, "batch-1");
    assert.deepEqual(b1Decision.readyTaskIds, [b1a.id, b1b.id]);

    // Cross-run explicit batchId
    const r1Task = makeTask("task:cross:1", {
      runId: runId1,
      batchId: "batch-cross",
      startedAt: ts("2026-12-09T00:00:01.000Z"),
      status: "completed",
      completionDelivery: { state: "pending", observedByRunId: null },
    });
    const r2Task = makeTask("task:cross:2", {
      runId: runId2,
      batchId: "batch-cross",
      startedAt: ts("2026-12-09T00:00:05.000Z"),
      status: "interrupted",
    });
    const crossDecision = evaluateBatchBarrier({
      parentRun: makeParentRun({ id: runId2, status: "completed" }),
      task: r2Task,
      updatedTask: r2Task,
      siblingTasks: [r1Task, r2Task],
    });
    assert.isTrue(crossDecision.ready);
    assert.deepEqual(crossDecision.readyTaskIds, [r1Task.id, r2Task.id]);
  });

  it("excludes disposed, acknowledged, delivered, and claimed tasks to prevent duplicate delivery", () => {
    const parentRun = makeParentRun({ status: "completed" });
    const delivered = makeTask("task:delivered", {
      startedAt: ts("2026-12-09T00:00:01.000Z"),
      status: "completed",
      completionDelivery: { state: "delivered", observedByRunId: null },
    });
    const disposed = makeTask("task:disposed", {
      startedAt: ts("2026-12-09T00:00:02.000Z"),
      status: "running",
      completionDelivery: { state: "disposed", observedByRunId: null },
    });
    const acknowledged = makeTask("task:ack", {
      startedAt: ts("2026-12-09T00:00:03.000Z"),
      status: "completed",
      completionDelivery: { state: "acknowledged", observedByRunId: runId1 },
    });
    const pending = makeTask("task:pending", {
      startedAt: ts("2026-12-09T00:00:04.000Z"),
      status: "completed",
      completionDelivery: { state: "pending", observedByRunId: null },
    });

    const decision = evaluateBatchBarrier({
      parentRun,
      task: pending,
      updatedTask: pending,
      siblingTasks: [delivered, disposed, acknowledged, pending],
    });
    assert.isTrue(decision.ready);
    assert.deepEqual(decision.readyTaskIds, [pending.id]);

    // When all tasks are already delivered, ready must be false (no empty re-delivery).
    const allDelivered = evaluateBatchBarrier({
      parentRun,
      task: delivered,
      updatedTask: delivered,
      siblingTasks: [delivered, disposed, acknowledged],
    });
    assert.isFalse(allDelivered.ready);
    assert.deepEqual(allDelivered.readyTaskIds, []);
  });

  it("filterReadyPendingTaskIds holds incomplete batch tasks while allowing ready always tasks", () => {
    const parentRun = makeParentRun({ status: "completed" });
    const alwaysPending = makeTask("task:always", {
      completionWake: "always",
      status: "completed",
      completionDelivery: { state: "pending", observedByRunId: null },
    });
    const batchDone = makeTask("task:batch:1", {
      completionWake: "batch_all_terminal",
      status: "completed",
      completionDelivery: { state: "pending", observedByRunId: null },
    });
    const batchRunning = makeTask("task:batch:2", {
      completionWake: "batch_all_terminal",
      status: "running",
    });

    const ready = filterReadyPendingTaskIds({
      parentRun,
      subagents: [alwaysPending, batchDone, batchRunning],
      candidates: [alwaysPending, batchDone],
      parentIsLive: false,
      requireAlwaysWhenParentLive: true,
    });
    assert.deepEqual(ready, [alwaysPending.id]);
  });

  it("formats batch completion summary with status header and respects 16 KB inline budget", () => {
    const taskA = makeTask("task:a", {
      title: "Build",
      status: "completed",
      result: "Build succeeded",
    });
    const taskB = makeTask("task:b", {
      title: "Lint",
      status: "completed",
      result: "Lint clean",
    });
    const taskC = makeTask("task:c", {
      title: "Tests",
      status: "failed",
      result: "2 tests failed",
    });

    const summary = formatBatchCompletionSummary(
      [taskA.id, taskB.id, taskC.id],
      [taskA, taskB, taskC],
    );
    assert.isTrue(
      summary.startsWith("[Batch summary: 3/3 tasks finished (2 completed, 1 failed)]\n\n"),
    );
    assert.include(summary, "Build succeeded");
    assert.include(summary, "Lint clean");
    assert.include(summary, "2 tests failed");

    // 16 KB budget overflow falls back to task_status hint
    const huge = makeTask("task:huge", {
      title: "Huge",
      status: "completed",
      result: "x".repeat(DELEGATED_RESULT_INLINE_BYTES + 100),
    });
    const budgeted = formatBatchCompletionSummary([huge.id], [huge]);
    assert.isTrue(budgeted.startsWith("[Batch summary: 1/1 task finished (1 completed)]\n\n"));
    assert.include(budgeted, `Use task_status with taskId ${huge.id} to read the result.`);

    // Non-batch tasks keep exact legacy formatting without batch header
    const alwaysTask = makeTask("task:legacy", {
      completionWake: "always",
      title: "Legacy",
      status: "completed",
      result: "Legacy result",
    });
    const legacyText = formatDelegatedCompletionWakeDetail([alwaysTask.id], [alwaysTask]);
    assert.isFalse(legacyText.includes("[Batch summary:"));
    assert.include(legacyText, "Legacy result");
  });

  it("releases remaining batch siblings when one sibling is taken over by the user and notes it in summary", () => {
    const parentRun = makeParentRun({ status: "completed" });
    const taskA = makeTask("task:batch:a", {
      batchId: "batch:takeover-release",
      title: "Backend API",
      status: "completed",
      result: "API ready",
      completionDelivery: { state: "pending", observedByRunId: null },
    });
    const taskB = makeTask("task:batch:b", {
      batchId: "batch:takeover-release",
      title: "Frontend Polish",
      status: "interrupted",
      result: "Taken over by user directly in child thread.",
      takenOverAt: ts("2026-12-09T10:00:05.000Z"),
      completionDelivery: { state: "disposed", observedByRunId: null },
    });

    const decision = evaluateBatchBarrier({
      parentRun,
      task: taskA,
      updatedTask: taskA,
      siblingTasks: [taskA, taskB],
    });
    assert.isTrue(decision.ready);
    assert.deepEqual(decision.readyTaskIds, [taskA.id]);

    const summary = formatBatchCompletionSummary([taskA.id], [taskA, taskB]);
    assert.isTrue(
      summary.startsWith(
        "[Batch summary: 1/1 task finished (1 completed); 1 taken over by user]\n\n",
      ),
    );
    assert.include(summary, "API ready");
  });
});
