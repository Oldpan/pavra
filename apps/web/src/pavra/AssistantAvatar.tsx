import avatar from "../../../../assets/pavra/assistant.png";
import { cn } from "~/lib/utils";
import "./assistant.css";

interface AssistantAvatarProps {
  readonly className?: string;
}

export function AssistantAvatar({ className }: AssistantAvatarProps) {
  return (
    <span
      aria-hidden="true"
      data-pavra-assistant-avatar=""
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-xl ring-1 ring-inset ring-black/8 select-none dark:ring-white/15",
        className,
      )}
    >
      <img
        src={avatar}
        alt=""
        draggable={false}
        className="size-full translate-x-[1%] object-contain select-none"
      />
    </span>
  );
}
