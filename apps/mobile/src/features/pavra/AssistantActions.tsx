import { createContext, useContext, useRef, type ReactNode, type RefObject } from "react";

import type { AssistantActions, AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

export const AssistantActionsContext = createContext<AssistantActions | null>(null);
export function useAssistantActions() {
  return useContext(AssistantActionsContext);
}

export interface AssistantSessionBinding {
  readonly session: AssistantSession;
  readonly tasksSupported: boolean;
  readonly familyChatSupported?: boolean;
  readonly openShareToFamily?: (options?: {
    readonly sourceThreadId?: ThreadId;
    readonly initialMessageId?: string;
  }) => void;
  readonly chatSearchOpen?: boolean;
  readonly showChatSearchButton?: boolean;
  readonly onToggleChatSearch?: () => void;
  readonly review: ReactNode;
}

export const AssistantSessionContext = createContext<AssistantSessionBinding | null>(null);
export function useAssistantSession() {
  return useContext(AssistantSessionContext);
}

export const AssistantNameContext = createContext<string | undefined>(undefined);
export type AssistantDraft = (prompt: string) => boolean;
export const AssistantDraftContext = createContext<RefObject<AssistantDraft | null> | null>(null);

export function useAssistantDraft() {
  const ref = useRef<AssistantDraft | null>(null);
  return { ref, insert: (text: string) => ref.current?.(text) ?? false };
}
