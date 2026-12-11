import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isSubagentHumanTakeover,
  isSubagentStatusRunning,
  resolveSubagentEffectiveStatus,
  summarizeSubagentTreeNodes,
  type SubagentTreeNode,
} from "@t3tools/client-runtime/state/subagent-tree";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { ChevronRightIcon, HandIcon } from "lucide-react";
import { memo } from "react";
import { msg, useGT, useMessages } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export type SubagentVisualStatusKind =
  | "pending_approval"
  | "pending_input"
  | "running"
  | "human_takeover"
  | "failed"
  | "completed"
  | "cancelled"
  | "idle";

export interface SubagentStatusPresentation {
  readonly kind: SubagentVisualStatusKind;
  readonly dotClassName: string;
  readonly label: string;
}

const SUBAGENT_STATUS_DOT_CLASS: Readonly<Record<SubagentVisualStatusKind, string>> = {
  pending_approval: "bg-warning",
  pending_input: "bg-primary",
  running: "bg-info animate-pulse",
  human_takeover: "bg-warning",
  failed: "bg-error",
  completed: "bg-success",
  cancelled: "bg-muted-foreground/55",
  idle: "bg-muted-foreground/55",
};

const SUBAGENT_STATUS_LABEL = {
  pending_approval: msg("Pending approval"),
  pending_input: msg("Awaiting input"),
  running: msg("Running"),
  human_takeover: msg("Human takeover"),
  failed: msg("Failed"),
  completed: msg("Completed"),
  cancelled: msg("Cancelled"),
  idle: msg("Idle"),
} as const;

export function resolveSubagentStatusKind(
  thread: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "humanTakeoverAt" | "runtime" | "source"
  >,
): SubagentVisualStatusKind {
  const pendingRequest = thread.source.pendingRuntimeRequest;
  if (
    thread.hasPendingApprovals ||
    (pendingRequest != null &&
      pendingRequest.kind !== "user_input" &&
      pendingRequest.kind !== "auth_refresh")
  ) {
    return "pending_approval";
  }
  if (thread.hasPendingUserInput || pendingRequest?.kind === "user_input") {
    return "pending_input";
  }
  const effectiveStatus = resolveSubagentEffectiveStatus(thread);
  if (isSubagentStatusRunning(effectiveStatus)) {
    return "running";
  }
  if (isSubagentHumanTakeover(thread)) {
    return "human_takeover";
  }
  if (effectiveStatus === "failed") {
    return "failed";
  }
  if (effectiveStatus === "completed") {
    return "completed";
  }
  if (
    effectiveStatus === "cancelled" ||
    effectiveStatus === "interrupted" ||
    effectiveStatus === "rolled_back"
  ) {
    return "cancelled";
  }
  return "idle";
}

export function resolveSubagentStatusPresentation(
  thread: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "humanTakeoverAt" | "runtime" | "source"
  >,
  resolve?: MessageResolver,
): SubagentStatusPresentation {
  const kind = resolveSubagentStatusKind(thread);
  const rawLabel = SUBAGENT_STATUS_LABEL[kind];
  return {
    kind,
    dotClassName: SUBAGENT_STATUS_DOT_CLASS[kind],
    label: resolve ? resolve(rawLabel) : rawLabel,
  };
}

export interface SidebarSubagentTreeProps {
  readonly nodes: ReadonlyArray<SubagentTreeNode>;
  readonly collapsedKeys: ReadonlySet<string>;
  readonly activeThreadKey: string | null;
  readonly onToggleExpand: (threadKey: string) => void;
  readonly onSelectThread: (threadRef: ScopedThreadRef) => void;
  readonly navigationParent?: string | undefined;
}

function SubagentTreeBranch(props: {
  readonly nodes: ReadonlyArray<SubagentTreeNode>;
  readonly collapsedKeys: ReadonlySet<string>;
  readonly activeThreadKey: string | null;
  readonly onToggleExpand: (threadKey: string) => void;
  readonly onSelectThread: (threadRef: ScopedThreadRef) => void;
  readonly navigationParent?: string | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <ul
      role="group"
      aria-label={gt`Subagents`}
      className="ms-3.5 flex flex-col gap-px border-s border-sidebar-border/70 ps-1.5 py-0.5"
    >
      {props.nodes.map((node) => {
        const hasChildren = node.children.length > 0;
        const isExpanded = hasChildren && !props.collapsedKeys.has(node.key);
        const isActive = props.activeThreadKey === node.key;
        const status = resolveSubagentStatusPresentation(node.thread, messages);
        const humanTakeover = isSubagentHumanTakeover(node.thread);
        const title = node.thread.title.trim() || gt`Untitled subagent`;
        const threadRef = scopeThreadRef(node.thread.environmentId, node.thread.id);
        const nestedRollup = hasChildren ? summarizeSubagentTreeNodes(node.children) : null;
        const nestedCountLabel =
          nestedRollup === null
            ? null
            : nestedRollup.runningCount > 0
              ? `${nestedRollup.runningCount}/${nestedRollup.totalCount}`
              : `${nestedRollup.totalCount}`;
        const tooltipLabel =
          humanTakeover && status.kind !== "human_takeover"
            ? `${title} (${status.label} · ${gt`Human takeover`})`
            : `${title} (${status.label})`;

        return (
          <li key={node.key} role="presentation" className="list-none">
            <div
              data-testid="sidebar-subagent-row"
              data-subagent-depth={node.depth}
              data-subagent-key={node.key}
              data-sidebar-parent={props.navigationParent}
              className={cn(
                "group/subagent-row flex h-7 min-w-0 items-center gap-1 rounded-md px-1 text-xs transition-colors",
                isActive
                  ? "bg-sidebar-row-active font-medium text-sidebar-foreground"
                  : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              )}
            >
              {hasChildren ? (
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  aria-label={
                    isExpanded ? gt`Collapse nested subagents` : gt`Expand nested subagents`
                  }
                  data-testid="sidebar-subagent-expand-button"
                  onClick={(event) => {
                    event.stopPropagation();
                    props.onToggleExpand(node.key);
                  }}
                  onPointerDown={(event) => event.stopPropagation()}
                  className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                >
                  <ChevronRightIcon
                    aria-hidden
                    className={cn("size-3 transition-transform", isExpanded && "rotate-90")}
                  />
                </button>
              ) : (
                <span aria-hidden className="inline-block size-3 shrink-0" />
              )}
              <SharedTooltipTrigger
                side="right"
                label={tooltipLabel}
                render={
                  <button
                    type="button"
                    aria-current={isActive ? "page" : undefined}
                    aria-label={`${title}, ${status.label}`}
                    onClick={() => props.onSelectThread(threadRef)}
                    className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                <span
                  aria-hidden
                  data-subagent-status={status.kind}
                  className={cn("size-1.5 shrink-0 rounded-full", status.dotClassName)}
                />
                <span className="min-w-0 flex-1 truncate">{title}</span>
                {humanTakeover ? (
                  <span
                    data-testid="sidebar-subagent-takeover-badge"
                    className="inline-flex shrink-0 items-center gap-0.5 rounded bg-warning/15 px-1 py-0.5 text-3xs leading-none font-medium text-warning"
                  >
                    <HandIcon aria-hidden className="size-2.5" />
                    <span>{gt`Direct`}</span>
                  </span>
                ) : null}
                {nestedCountLabel !== null ? (
                  <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                    {nestedCountLabel}
                  </span>
                ) : null}
              </SharedTooltipTrigger>
            </div>
            {isExpanded ? (
              <SubagentTreeBranch
                nodes={node.children}
                collapsedKeys={props.collapsedKeys}
                activeThreadKey={props.activeThreadKey}
                onToggleExpand={props.onToggleExpand}
                onSelectThread={props.onSelectThread}
                navigationParent={node.key}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export const SidebarSubagentTree = memo(function SidebarSubagentTree(
  props: SidebarSubagentTreeProps,
) {
  if (props.nodes.length === 0) {
    return null;
  }
  return (
    <li role="presentation" data-testid="sidebar-subagent-tree" className="list-none">
      <SubagentTreeBranch
        nodes={props.nodes}
        collapsedKeys={props.collapsedKeys}
        activeThreadKey={props.activeThreadKey}
        onToggleExpand={props.onToggleExpand}
        onSelectThread={props.onSelectThread}
        navigationParent={props.navigationParent}
      />
    </li>
  );
});
