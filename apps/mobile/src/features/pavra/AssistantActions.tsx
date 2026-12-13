import { createContext, useContext, useRef, type RefObject } from "react";

import type { AssistantActions } from "@t3tools/client-runtime/pavra/workspace";

export const AssistantActionsContext = createContext<AssistantActions | null>(null);
export function useAssistantActions() {
  return useContext(AssistantActionsContext);
}

export const AssistantNameContext = createContext<string | undefined>(undefined);
export type AssistantDraft = (prompt: string) => boolean;
export const AssistantDraftContext = createContext<RefObject<AssistantDraft | null> | null>(null);

export function useAssistantDraft() {
  const ref = useRef<AssistantDraft | null>(null);
  return { ref, insert: (text: string) => ref.current?.(text) ?? false };
}
