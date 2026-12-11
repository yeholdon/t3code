import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { buildSubagentTreeByParent } from "@t3tools/client-runtime/state/subagent-tree";
import * as DateTime from "effect/DateTime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT:
    () =>
    (strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>) =>
      strings.reduce(
        (acc, part, index) => acc + part + (index < values.length ? String(values[index]) : ""),
        "",
      ),
  useMessages: () => (value: string) => value,
}));

import { SidebarSubagentTree } from "../sidebar/SidebarSubagentTree";
import { SubagentTakeoverBanner } from "./SubagentTakeoverBanner";

const now = DateTime.makeUnsafe("2026-12-10T10:00:00.000Z");
const envId = EnvironmentId.make("env-local");

function makeShell(id: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) {
  const raw: OrchestrationV2ThreadShell = {
    id: ThreadId.make(id),
    projectId: ProjectId.make("proj-1"),
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("master"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RunId.make(`run-${id}`),
    activeRunId: null,
    status: "completed",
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

describe("SubagentTakeoverBanner & SidebarSubagentTree takeover badge", () => {
  it("renders direct takeover status, parent navigation, and hand-back action button", () => {
    const html = renderToStaticMarkup(
      <SubagentTakeoverBanner
        parentTitle="Release Orchestrator"
        onOpenParent={() => {}}
        onReleaseTakeover={() => {}}
      />,
    );
    expect(html).toContain('data-testid="subagent-takeover-banner"');
    expect(html).toContain("Direct takeover active");
    expect(html).toContain("Release Orchestrator");
    expect(html).toContain("Hand back to parent");
    expect(html).toContain('data-testid="subagent-release-takeover-button"');
  });

  it("disables the hand-back button while releasing takeover", () => {
    const html = renderToStaticMarkup(
      <SubagentTakeoverBanner
        parentTitle={null}
        onOpenParent={null}
        onReleaseTakeover={() => {}}
        isReleasing
      />,
    );
    expect(html).toContain("Handing back");
    expect(html).toContain("disabled");
    expect(html).not.toContain('data-testid="subagent-takeover-open-parent-button"');
  });

  it("renders takeover badge in SidebarSubagentTree for taken-over children", () => {
    const master = makeShell("master", { title: "Master" });
    const takenOverChild = makeShell("child-direct", {
      title: "Direct debug child",
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: ThreadId.make("master"),
        relationshipToParent: "subagent",
      },
      humanTakeoverAt: now,
    });
    const normalChild = makeShell("child-normal", {
      title: "Automated child",
      lineage: {
        rootThreadId: ThreadId.make("master"),
        parentThreadId: ThreadId.make("master"),
        relationshipToParent: "subagent",
      },
    });
    const tree = buildSubagentTreeByParent([master, takenOverChild, normalChild]);
    const nodes = tree.get(`${envId}:${master.id}`) ?? [];

    const html = renderToStaticMarkup(
      <SidebarSubagentTree
        nodes={nodes}
        collapsedKeys={new Set()}
        activeThreadKey={null}
        onToggleExpand={() => {}}
        onSelectThread={() => {}}
      />,
    );
    expect(html).toContain('data-testid="sidebar-subagent-takeover-badge"');
    expect(html).toContain('data-subagent-status="human_takeover"');
    expect(html).toContain("Direct debug child");
    expect(html).toContain("Automated child");
  });
});
