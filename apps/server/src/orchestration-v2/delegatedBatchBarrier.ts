import type { NodeId, OrchestrationV2Run, OrchestrationV2Subagent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const DELEGATED_RESULT_INLINE_BYTES = 16_000;

export function isTerminalDelegatedTaskStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

/** Matches Orchestrator's live-run check: waiting runs have finished their agent turn. */
export function isLiveParentRun(run: Pick<OrchestrationV2Run, "status">): boolean {
  return run.status === "preparing" || run.status === "starting" || run.status === "running";
}

export function batchKeyForTask(
  task: Pick<OrchestrationV2Subagent, "batchId" | "runId">,
): string | null {
  return task.batchId ?? task.runId ?? null;
}

function compareTasksByStartedAt(
  left: OrchestrationV2Subagent,
  right: OrchestrationV2Subagent,
): number {
  const leftMs =
    left.startedAt === null ? Number.MAX_SAFE_INTEGER : DateTime.toEpochMillis(left.startedAt);
  const rightMs =
    right.startedAt === null ? Number.MAX_SAFE_INTEGER : DateTime.toEpochMillis(right.startedAt);
  if (leftMs !== rightMs) return leftMs - rightMs;
  return left.id.localeCompare(right.id);
}

export interface BatchBarrierInput {
  readonly parentRun: OrchestrationV2Run | undefined;
  readonly task: OrchestrationV2Subagent;
  readonly updatedTask: OrchestrationV2Subagent;
  readonly siblingTasks: ReadonlyArray<OrchestrationV2Subagent>;
}

export interface BatchBarrierDecision {
  readonly ready: boolean;
  readonly batchKey: string | null;
  readonly readyTaskIds: ReadonlyArray<NodeId>;
  readonly batchTasks: ReadonlyArray<OrchestrationV2Subagent>;
}

/**
 * Evaluates whether a `batch_all_terminal` delegated task cohort is ready to wake the parent.
 *
 * Non-`batch_all_terminal` tasks bypass the barrier and preserve existing delivery semantics.
 */
export function evaluateBatchBarrier(input: BatchBarrierInput): BatchBarrierDecision {
  if (input.updatedTask.completionWake !== "batch_all_terminal") {
    return {
      ready: true,
      batchKey: null,
      readyTaskIds: [input.updatedTask.id],
      batchTasks: [input.updatedTask],
    };
  }

  const batchKey = batchKeyForTask(input.updatedTask);
  if (batchKey === null) {
    return {
      ready: true,
      batchKey: null,
      readyTaskIds: [input.updatedTask.id],
      batchTasks: [input.updatedTask],
    };
  }

  const byId = new Map<NodeId, OrchestrationV2Subagent>();
  for (const sibling of input.siblingTasks) {
    byId.set(sibling.id, sibling);
  }
  byId.set(input.updatedTask.id, input.updatedTask);

  const batchTasks = Array.from(byId.values())
    .filter(
      (candidate) =>
        candidate.origin === "app_owned" &&
        candidate.completionWake === "batch_all_terminal" &&
        batchKeyForTask(candidate) === batchKey &&
        candidate.completionDelivery?.state !== "disposed" &&
        candidate.completionDelivery?.state !== "acknowledged",
    )
    .toSorted(compareTasksByStartedAt);

  if (input.parentRun !== undefined && isLiveParentRun(input.parentRun)) {
    return {
      ready: false,
      batchKey,
      readyTaskIds: [],
      batchTasks,
    };
  }

  if (batchTasks.some((candidate) => !isTerminalDelegatedTaskStatus(candidate.status))) {
    return {
      ready: false,
      batchKey,
      readyTaskIds: [],
      batchTasks,
    };
  }

  const readyTaskIds = batchTasks
    .filter((candidate) => {
      const state = candidate.completionDelivery?.state;
      return state === undefined || state === "pending";
    })
    .map((candidate) => candidate.id);

  return {
    ready: readyTaskIds.length > 0,
    batchKey,
    readyTaskIds,
    batchTasks,
  };
}

/**
 * Filters pending terminal tasks eligible for a follow-up wake delivery, ensuring
 * `batch_all_terminal` cohorts are only pulled in once their entire batch is terminal
 * and the parent run is no longer live.
 */
export function filterReadyPendingTaskIds(input: {
  readonly parentRun: OrchestrationV2Run;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly candidates: ReadonlyArray<OrchestrationV2Subagent>;
  readonly parentIsLive: boolean;
  readonly requireAlwaysWhenParentLive?: boolean;
}): ReadonlyArray<NodeId> {
  const readyIds: Array<NodeId> = [];
  const seen = new Set<NodeId>();
  const evaluatedBatches = new Map<string, BatchBarrierDecision>();

  for (const candidate of input.candidates) {
    if (seen.has(candidate.id)) continue;
    if (candidate.completionWake === "batch_all_terminal") {
      const key = batchKeyForTask(candidate);
      let decision = key === null ? undefined : evaluatedBatches.get(key);
      if (decision === undefined) {
        decision = evaluateBatchBarrier({
          parentRun: input.parentRun,
          task: candidate,
          updatedTask: candidate,
          siblingTasks: input.subagents,
        });
        if (key !== null) {
          evaluatedBatches.set(key, decision);
        }
      }
      if (!decision.ready) continue;
      for (const id of decision.readyTaskIds) {
        if (!seen.has(id)) {
          seen.add(id);
          readyIds.push(id);
        }
      }
      continue;
    }

    if (
      !input.requireAlwaysWhenParentLive ||
      !input.parentIsLive ||
      candidate.completionWake === "always"
    ) {
      seen.add(candidate.id);
      readyIds.push(candidate.id);
    }
  }

  return readyIds;
}

function formatDelegatedTaskEntries(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  inlineByteBudget: number,
): string {
  let remainingBytes = inlineByteBudget;
  return taskIds
    .map((taskId) => {
      const task = tasks.find((candidate) => candidate.id === taskId);
      // A follow-up gets a fresh task id; the child thread links it to the task delegate_task returned.
      const thread = task?.childThreadId == null ? "" : ` in child thread ${task.childThreadId}`;
      const label = `Delegated task ${taskId}${task?.title == null ? "" : ` (${task.title})`}${thread}${task === undefined ? " reached a terminal state" : ` [${task.status}]`}`;
      if (task?.result != null) {
        const detail = `${label}:\n${task.result}`;
        const bytes = Buffer.byteLength(detail);
        if (bytes <= remainingBytes) {
          remainingBytes -= bytes;
          return detail;
        }
      }
      return `${label}. Use task_status with taskId ${taskId} to read the result.`;
    })
    .join("\n\n");
}

/**
 * Formats a `batch_all_terminal` completion wake message with a batch summary header
 * while preserving the 16 KB inline budget and `task_status` fallback notice.
 */
export function formatBatchCompletionSummary(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  inlineByteBudget: number = DELEGATED_RESULT_INLINE_BYTES,
): string {
  let completed = 0;
  let failed = 0;
  let cancelled = 0;
  let interrupted = 0;

  const batchKeys = new Set<string>();
  for (const taskId of taskIds) {
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (task !== undefined) {
      const key = batchKeyForTask(task);
      if (key !== null) batchKeys.add(key);
    }
    switch (task?.status) {
      case "completed":
        completed += 1;
        break;
      case "failed":
        failed += 1;
        break;
      case "cancelled":
        cancelled += 1;
        break;
      case "interrupted":
        interrupted += 1;
        break;
      default:
        break;
    }
  }

  const taskIdSet = new Set(taskIds);
  const takenOverCount = tasks.filter(
    (candidate) =>
      !taskIdSet.has(candidate.id) &&
      candidate.origin === "app_owned" &&
      candidate.completionWake === "batch_all_terminal" &&
      candidate.takenOverAt != null &&
      batchKeys.has(batchKeyForTask(candidate) ?? ""),
  ).length;

  const breakdownParts: Array<string> = [];
  if (completed > 0) breakdownParts.push(`${completed} completed`);
  if (failed > 0) breakdownParts.push(`${failed} failed`);
  if (cancelled > 0) breakdownParts.push(`${cancelled} cancelled`);
  if (interrupted > 0) breakdownParts.push(`${interrupted} interrupted`);

  const total = taskIds.length;
  const noun = total === 1 ? "task" : "tasks";
  const breakdown = breakdownParts.length > 0 ? ` (${breakdownParts.join(", ")})` : "";
  const takenOverSuffix = takenOverCount > 0 ? `; ${takenOverCount} taken over by user` : "";
  const header = `[Batch summary: ${total}/${total} ${noun} finished${breakdown}${takenOverSuffix}]`;
  const body = formatDelegatedTaskEntries(taskIds, tasks, inlineByteBudget);

  return body.length === 0 ? header : `${header}\n\n${body}`;
}

export function formatDelegatedCompletionWakeDetail(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
): string {
  const hasBatchTask = taskIds.some(
    (taskId) =>
      tasks.find((candidate) => candidate.id === taskId)?.completionWake === "batch_all_terminal",
  );
  if (hasBatchTask) {
    return formatBatchCompletionSummary(taskIds, tasks);
  }
  return formatDelegatedTaskEntries(taskIds, tasks, DELEGATED_RESULT_INLINE_BYTES);
}
