import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type { PavraGoalTaskLink } from "@t3tools/contracts/pavraWorkspace";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { useMessages } from "gt-react";
import { Link2Icon, MonitorIcon, Unlink2Icon } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";

export function hasSessionActivity(session: AssistantSession): boolean {
  return session.workspace.activity?.threadId === session.threadRef.threadId;
}

function sessionTaskLinks(session: AssistantSession): readonly PavraGoalTaskLink[] {
  return session.tasksSupported && hasSessionActivity(session)
    ? (session.workspace.activity?.links ?? [])
    : [];
}

export function GoalTaskLinkMenu({
  session,
  taskId,
  taskTitle,
  variant = "icon",
}: {
  readonly session: AssistantSession;
  readonly taskId: string;
  readonly taskTitle: string;
  readonly variant?: "icon" | "button";
}) {
  const m = useMessages();
  const acopy = pavraActivityCopy(m);
  const [pending, setPending] = useState(false);
  const inFlightRef = useRef(false);
  if (
    !session.tasksSupported ||
    !hasSessionActivity(session) ||
    session.workspace.goals.length === 0
  )
    return null;
  const archived = session.workspace.chats.some(
    (chat) => chat.threadId === session.threadRef.threadId && chat.archived,
  );
  const links = sessionTaskLinks(session);
  const linkedGoalIds = new Set(
    links.filter((link) => link.taskId === taskId).map((link) => link.goalId),
  );
  if (archived && linkedGoalIds.size === 0) return null;
  const toggleLink = async (goalId: string, linked: boolean) => {
    if (inFlightRef.current || pending || (archived && linked)) return;
    inFlightRef.current = true;
    setPending(true);
    await session.save({ action: "goalTask", goalId, taskId, linked }).finally(() => {
      inFlightRef.current = false;
      setPending(false);
    });
  };
  const label = acopy.link + " · " + taskTitle;
  const trigger =
    variant === "button" ? (
      <MenuTrigger
        render={
          <Button
            className="self-start pointer-coarse:min-h-11"
            size="sm"
            variant="outline"
            disabled={pending}
            aria-label={label}
          />
        }
      >
        <Link2Icon aria-hidden />
        <span>{acopy.link}</span>
      </MenuTrigger>
    ) : (
      <SharedTooltipTrigger
        label={acopy.link}
        render={
          <MenuTrigger
            render={
              <Button size="icon-sm" variant="ghost-muted" disabled={pending} aria-label={label} />
            }
          />
        }
      >
        <Link2Icon aria-hidden />
      </SharedTooltipTrigger>
    );
  return (
    <Menu>
      {trigger}
      <MenuPopup align={variant === "button" ? "start" : "end"}>
        <MenuGroup>
          <MenuGroupLabel>{acopy.chooseGoal}</MenuGroupLabel>
          <p className="max-w-64 px-2 pb-1.5 text-xs leading-relaxed text-muted-foreground">
            {acopy.linkHint}
          </p>
          <MenuSeparator />
          {session.workspace.goals.map((goal) => (
            <MenuCheckboxItem
              key={goal.id}
              className="pointer-coarse:min-h-11"
              checked={linkedGoalIds.has(goal.id)}
              disabled={pending || (archived && !linkedGoalIds.has(goal.id))}
              onCheckedChange={(checked) => void toggleLink(goal.id, checked)}
            >
              <span
                dir="auto"
                className={cn(
                  "block max-w-[min(16rem,calc(100vw-5rem))] whitespace-normal wrap-anywhere",
                  goal.completed && "text-muted-foreground line-through",
                )}
              >
                {goal.title}
              </span>
            </MenuCheckboxItem>
          ))}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

export function GoalLinkedTasks({
  session,
  goalId,
  showHeading = false,
  onOpenTask,
}: {
  readonly session: AssistantSession;
  readonly goalId: string;
  readonly showHeading?: boolean;
  readonly onOpenTask?: () => void;
}) {
  const acopy = pavraActivityCopy(useMessages());
  const [pendingTaskId, setPendingTaskId] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const links = sessionTaskLinks(session).filter((link) => link.goalId === goalId);
  if (links.length === 0) return null;
  const unlink = async (taskId: string) => {
    if (inFlightRef.current || pendingTaskId !== null) return;
    inFlightRef.current = true;
    setPendingTaskId(taskId);
    await session.save({ action: "goalTask", goalId, taskId, linked: false }).finally(() => {
      inFlightRef.current = false;
      setPendingTaskId(null);
    });
  };
  return (
    <div className={cn("min-w-0", showHeading ? "grid grid-cols-1 gap-1.5" : "mt-1.5")}>
      {showHeading && (
        <div className="text-xs font-medium text-muted-foreground">{acopy.linked}</div>
      )}
      <ul aria-label={acopy.linked} className="m-0 flex list-none flex-col gap-1 p-0">
        {links.map((link) => (
          <li
            key={link.taskId}
            className="flex min-w-0 items-center gap-1 rounded-lg border border-border/70 bg-muted/25 ps-2 pe-1 py-0.5"
          >
            <button
              type="button"
              className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-start text-xs text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={() => {
                onOpenTask?.();
                session.openSource({ kind: "task", taskId: link.taskId }, link.title);
              }}
            >
              <MonitorIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span dir="auto" className="min-w-0 flex-1 truncate">
                {link.title}
              </span>
            </button>
            <SharedTooltipTrigger
              label={acopy.actions.unlinkTask}
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={pendingTaskId !== null}
                  aria-label={acopy.actions.unlinkTask + " · " + link.title}
                  onClick={() => void unlink(link.taskId)}
                />
              }
            >
              <Unlink2Icon aria-hidden />
            </SharedTooltipTrigger>
          </li>
        ))}
      </ul>
      {showHeading && (
        <p className="text-xs leading-relaxed text-muted-foreground">{acopy.linkHint}</p>
      )}
    </div>
  );
}
