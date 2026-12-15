import { createContext, useContext } from "react";

import type { AssistantActions, AssistantSession } from "@t3tools/client-runtime/pavra/workspace";

export const AssistantActionsContext = createContext<AssistantActions | null>(null);
export function useAssistantActions() {
  return useContext(AssistantActionsContext);
}

export const AssistantSessionContext = createContext<AssistantSession | null>(null);
export function useAssistantSession() {
  return useContext(AssistantSessionContext);
}
