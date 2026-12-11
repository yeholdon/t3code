import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2SubagentRole,
  OrchestrationV2TurnItem,
  OrchestratorMcpBatchDispatchItem,
  OrchestratorMcpChildContextProfile,
  OrchestratorMcpChildSessionState,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const MAX_BRIEF_CHARS = 500;
const MAX_SUMMARY_CHARS = 600;
const MAX_SCOPE_PATHS = 12;
const MAX_KEYWORDS = 12;

const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const ROLE_PREFIX_REGEX = /^\s*\[role:\s*(implementation|research|review|design|test|general)\]/i;
const PATH_TOKEN_REGEX =
  /(?:^|[\s`"'(])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+(?:\.[A-Za-z0-9]{1,10})?)(?=$|[\s`"',):;!?])/g;
const KEYWORD_STOPWORDS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "your",
  "have",
  "will",
  "should",
  "must",
  "only",
  "when",
  "then",
  "also",
  "make",
  "sure",
  "please",
  "task",
  "work",
  "code",
  "file",
  "files",
  "update",
  "check",
  "return",
  "report",
  "summary",
  "subagent",
  "child",
  "thread",
  "session",
  "src",
  "apps",
  "packages",
  "index",
  "test",
  "tests",
  "spec",
]);

function truncateText(value: string | null | undefined, maxChars: number): string | null {
  if (value == null) return null;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return null;
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function inferRoleFromPrompt(
  prompt: string | null | undefined,
): OrchestrationV2SubagentRole | null {
  if (prompt == null) return null;
  const match = ROLE_PREFIX_REGEX.exec(prompt);
  if (match === null) return null;
  const raw = match[1]?.toLowerCase();
  if (
    raw === "implementation" ||
    raw === "research" ||
    raw === "review" ||
    raw === "design" ||
    raw === "test" ||
    raw === "general"
  ) {
    return raw;
  }
  return null;
}

function normalizeScopePath(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\.\//, "").replace(/\\/g, "/");
  if (cleaned.length < 3 || cleaned.length > 180) return null;
  if (
    cleaned.startsWith("http://") ||
    cleaned.startsWith("https://") ||
    cleaned.startsWith("//") ||
    cleaned.includes("://")
  ) {
    return null;
  }
  if (!cleaned.includes("/")) return null;
  return cleaned;
}

export function extractScopePathsFromText(text: string | null | undefined): ReadonlyArray<string> {
  if (text == null || text.length === 0) return [];
  const results: Array<string> = [];
  const seen = new Set<string>();
  PATH_TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PATH_TOKEN_REGEX.exec(text)) !== null) {
    const candidate = match[1];
    if (candidate === undefined) continue;
    const normalized = normalizeScopePath(candidate);
    if (normalized === null || seen.has(normalized)) continue;
    seen.add(normalized);
    results.push(normalized);
    if (results.length >= MAX_SCOPE_PATHS) break;
  }
  return results;
}

function extractScopePathsFromTurnItems(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<string> {
  const results: Array<string> = [];
  const seen = new Set<string>();
  const push = (value: unknown) => {
    if (typeof value !== "string" || results.length >= MAX_SCOPE_PATHS) return;
    const normalized = normalizeScopePath(value);
    if (normalized !== null && !seen.has(normalized)) {
      seen.add(normalized);
      results.push(normalized);
    }
  };
  for (const item of turnItems) {
    if (results.length >= MAX_SCOPE_PATHS) break;
    if (item.type === "file_change") {
      push(item.fileName);
      for (const change of item.changes ?? []) {
        push(change.path);
      }
      continue;
    }
    if (item.type === "command_execution" && item.input) {
      for (const extracted of extractScopePathsFromText(item.input)) {
        push(extracted);
      }
      continue;
    }
    if (item.title) {
      for (const extracted of extractScopePathsFromText(item.title)) {
        push(extracted);
      }
    }
  }
  return results;
}

export function extractKeywords(
  sources: ReadonlyArray<string | null | undefined>,
): ReadonlyArray<string> {
  const counts = new Map<string, number>();
  for (const source of sources) {
    if (source == null || source.length === 0) continue;
    const tokens = source
      .toLowerCase()
      .split(/[^a-z0-9_\u4e00-\u9fff]+/u)
      .filter((token) => {
        if (token.length < 2) return false;
        if (/^\d+$/.test(token)) return false;
        if (KEYWORD_STOPWORDS.has(token)) return false;
        // Skip very short ASCII tokens.
        if (/^[a-z0-9_]+$/.test(token) && token.length < 3) return false;
        return true;
      });
    for (const token of tokens) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .toSorted((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, MAX_KEYWORDS)
    .map(([token]) => token);
}

function compareTasksChronologically(
  left: OrchestrationV2Subagent,
  right: OrchestrationV2Subagent,
): number {
  const leftMs = DateTime.toEpochMillis(left.startedAt ?? left.updatedAt);
  const rightMs = DateTime.toEpochMillis(right.startedAt ?? right.updatedAt);
  if (leftMs !== rightMs) return leftMs - rightMs;
  return left.id.localeCompare(right.id);
}

function latestTimestamp(
  timestamps: ReadonlyArray<DateTime.Utc | null | undefined>,
  fallback: DateTime.Utc,
): DateTime.Utc {
  let latest = fallback;
  let latestMs = DateTime.toEpochMillis(fallback);
  for (const candidate of timestamps) {
    if (candidate == null) continue;
    const ms = DateTime.toEpochMillis(candidate);
    if (ms > latestMs) {
      latest = candidate;
      latestMs = ms;
    }
  }
  return latest;
}

export interface DeriveChildContextProfileInput {
  readonly childThread: OrchestrationV2AppThread;
  readonly childRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly childMessages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly childTurnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly childRuntimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly parentTasks: ReadonlyArray<OrchestrationV2Subagent>;
  readonly link?: string;
}

/**
 * Derives a lightweight, read-only context profile for a child subagent thread
 * so the master thread can decide whether to reuse an existing child session or spawn a new one.
 */
export function deriveChildContextProfile(
  input: DeriveChildContextProfileInput,
): OrchestratorMcpChildContextProfile {
  const {
    childThread,
    childRuns,
    childMessages,
    childTurnItems,
    childRuntimeRequests,
    parentTasks,
    link,
  } = input;

  const sortedTasks = parentTasks
    .filter((task) => task.origin === "app_owned" && task.childThreadId === childThread.id)
    .toSorted(compareTasksChronologically);
  const earliestTask = sortedTasks[0];
  const latestTask = sortedTasks.at(-1);
  const latestTaskWithResult = [...sortedTasks]
    .reverse()
    .find((task) => task.result != null && task.result.trim().length > 0);

  const sortedRuns = [...childRuns].toSorted((left, right) => right.ordinal - left.ordinal);
  const latestRun = sortedRuns[0];
  const hasActiveRun = sortedRuns.some((run) => ACTIVE_RUN_STATUSES.has(run.status));
  const hasLivePendingRequest = childRuntimeRequests.some(
    (request) =>
      request.status === "pending" &&
      request.responseCapability.type === "live" &&
      request.kind !== "auth_refresh",
  );

  const humanTakeover = childThread.humanTakeoverAt != null;
  const humanTakeoverAt =
    childThread.humanTakeoverAt == null ? null : DateTime.formatIso(childThread.humanTakeoverAt);

  let state: OrchestratorMcpChildSessionState;
  if (humanTakeover) {
    state = "human_takeover";
  } else if (hasLivePendingRequest) {
    state = "blocked";
  } else if (hasActiveRun) {
    state = "working";
  } else if (latestRun?.status === "failed" || latestTask?.status === "failed") {
    state = "failed";
  } else {
    state = "idle";
  }

  const reusable =
    !humanTakeover &&
    state === "idle" &&
    childThread.archivedAt === null &&
    childThread.deletedAt === null;

  const firstUserMessage = [...childMessages]
    .filter((message) => message.role === "user")
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
    )[0];
  const latestAssistantMessage = [...childMessages]
    .filter((message) => message.role === "assistant" && message.text.trim().length > 0)
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    )[0];

  const initialBrief = truncateText(
    earliestTask?.prompt ?? firstUserMessage?.text ?? null,
    MAX_BRIEF_CHARS,
  );
  const latestSummary = truncateText(
    latestTaskWithResult?.result ?? latestAssistantMessage?.text ?? null,
    MAX_SUMMARY_CHARS,
  );
  const role: OrchestrationV2SubagentRole | null =
    latestTask?.role ??
    earliestTask?.role ??
    inferRoleFromPrompt(earliestTask?.prompt ?? firstUserMessage?.text) ??
    null;

  const scopePathSet = new Set<string>();
  const addScopePaths = (paths: ReadonlyArray<string>) => {
    for (const entry of paths) {
      if (scopePathSet.size >= MAX_SCOPE_PATHS) return;
      scopePathSet.add(entry);
    }
  };
  addScopePaths(extractScopePathsFromTurnItems(childTurnItems));
  for (const task of [...sortedTasks].reverse()) {
    addScopePaths(extractScopePathsFromText(task.prompt));
    addScopePaths(extractScopePathsFromText(task.result));
  }
  addScopePaths(extractScopePathsFromText(latestSummary));
  const scopePaths = Array.from(scopePathSet);

  const keywords = extractKeywords([
    childThread.title,
    role,
    ...scopePaths,
    initialBrief,
    latestSummary,
  ]);

  const lastActive = latestTimestamp(
    [
      childThread.updatedAt,
      latestRun?.completedAt,
      latestRun?.startedAt,
      latestRun?.requestedAt,
      latestTask?.updatedAt,
      childThread.humanTakeoverAt,
    ],
    childThread.updatedAt,
  );

  return {
    childThreadId: childThread.id,
    ...(link === undefined ? {} : { link }),
    title: childThread.title,
    role,
    state,
    reusable,
    humanTakeover,
    humanTakeoverAt,
    latestTaskId: latestTask?.id ?? null,
    latestBatchId: latestTask?.batchId ?? null,
    taskCount: sortedTasks.length,
    initialBrief,
    latestSummary,
    scopePaths,
    keywords,
    providerInstanceId: childThread.providerInstanceId,
    model: latestRun?.modelSelection.model ?? childThread.modelSelection.model ?? null,
    branch: childThread.branch,
    worktreePath: childThread.worktreePath,
    lastActiveAt: DateTime.formatIso(lastActive),
  };
}

function pathDirectory(filePath: string): string {
  const slashIndex = filePath.lastIndexOf("/");
  return slashIndex === -1 ? "" : filePath.slice(0, slashIndex);
}

/**
 * Scores reusable child profiles against a batch dispatch item and picks the strongest
 * domain match above threshold, avoiding children already claimed in the same batch.
 */
export function selectReusableChildProfile(
  profiles: ReadonlyArray<OrchestratorMcpChildContextProfile>,
  item: Pick<OrchestratorMcpBatchDispatchItem, "task" | "title" | "role" | "isolation" | "target">,
  claimedChildIds: ReadonlySet<ThreadId>,
): OrchestratorMcpChildContextProfile | null {
  const itemPaths = extractScopePathsFromText(`${item.title ?? ""}\n${item.task}`);
  const itemPathSet = new Set(itemPaths);
  const itemDirSet = new Set(itemPaths.map(pathDirectory).filter(Boolean));
  const itemKeywords = new Set(extractKeywords([item.title, item.role, item.task, ...itemPaths]));

  let bestProfile: OrchestratorMcpChildContextProfile | null = null;
  let bestScore = 0;

  for (const profile of profiles) {
    if (!profile.reusable || profile.humanTakeover) continue;
    if (claimedChildIds.has(profile.childThreadId)) continue;
    if (item.isolation === "worktree" && profile.worktreePath === null) continue;
    if (
      item.target?.providerInstanceId !== undefined &&
      item.target.providerInstanceId !== profile.providerInstanceId
    ) {
      continue;
    }
    if (item.target?.model !== undefined && item.target.model !== profile.model) {
      continue;
    }

    let score = 0;
    for (const path of profile.scopePaths) {
      if (itemPathSet.has(path)) {
        score += 6;
      } else {
        const dir = pathDirectory(path);
        if (dir.length > 0 && itemDirSet.has(dir)) {
          score += 4;
        }
      }
    }

    if (item.role !== undefined && profile.role === item.role) {
      score += 3;
    }

    for (const keyword of profile.keywords) {
      if (itemKeywords.has(keyword)) {
        score += 2;
      }
    }

    const titleTokens = extractKeywords([profile.title]);
    for (const token of titleTokens) {
      if (itemKeywords.has(token)) {
        score += 2;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestProfile = profile;
    }
  }

  return bestScore >= 4 ? bestProfile : null;
}

/**
 * Checks whether an explicitly targeted child thread can be reused by a batch dispatch item.
 * Returns null when eligible, or a human-readable rejection reason otherwise.
 */
export function reuseRejectionReason(
  profile: OrchestratorMcpChildContextProfile | undefined,
  requestedChildThreadId: ThreadId,
  claimedChildIds: ReadonlySet<ThreadId>,
): string | null {
  if (profile === undefined) {
    return `Child thread ${requestedChildThreadId} was not found under this parent thread.`;
  }
  if (profile.humanTakeover) {
    return `Child thread ${requestedChildThreadId} is currently under direct human takeover and cannot be automatically reused.`;
  }
  if (claimedChildIds.has(requestedChildThreadId)) {
    return `Child thread ${requestedChildThreadId} was already assigned to another item in this batch.`;
  }
  if (profile.state === "working") {
    return `Child thread ${requestedChildThreadId} is currently busy (working).`;
  }
  if (profile.state === "blocked") {
    return `Child thread ${requestedChildThreadId} is blocked awaiting approval or user input.`;
  }
  return null;
}
