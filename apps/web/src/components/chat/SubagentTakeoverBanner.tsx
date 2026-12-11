import { CornerUpLeftIcon, HandIcon, RotateCcwIcon } from "lucide-react";
import { useGT } from "gt-react";

import { Button } from "../ui/button";

export interface SubagentTakeoverBannerProps {
  readonly parentTitle?: string | null;
  readonly onOpenParent?: (() => void) | null;
  readonly onReleaseTakeover: () => void;
  readonly isReleasing?: boolean;
}

export function SubagentTakeoverBanner(props: SubagentTakeoverBannerProps) {
  const gt = useGT();
  const isReleasing = props.isReleasing === true;
  return (
    <div
      role="status"
      data-testid="subagent-takeover-banner"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-warning/30 bg-warning/10 px-4 py-2 text-xs text-foreground"
    >
      <div className="flex min-w-0 items-center gap-2">
        <HandIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
        <span className="truncate font-medium">{gt`Direct takeover active`}</span>
        <span className="hidden text-muted-foreground sm:inline">
          {gt`Replies here will not auto-report to the parent thread.`}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {props.onOpenParent != null ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="subagent-takeover-open-parent-button"
            onClick={props.onOpenParent}
          >
            <CornerUpLeftIcon aria-hidden className="size-3" />
            <span className="max-w-36 truncate">
              {props.parentTitle?.trim() || gt`Parent thread`}
            </span>
          </Button>
        ) : null}
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={isReleasing}
          data-testid="subagent-release-takeover-button"
          onClick={props.onReleaseTakeover}
        >
          <RotateCcwIcon aria-hidden className="size-3" />
          <span>{isReleasing ? gt`Handing back…` : gt`Hand back to parent`}</span>
        </Button>
      </div>
    </div>
  );
}
