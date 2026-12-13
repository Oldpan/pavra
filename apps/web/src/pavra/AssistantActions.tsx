import { createContext, useContext } from "react";

import type { AssistantActions } from "@t3tools/client-runtime/pavra/workspace";

export const AssistantActionsContext = createContext<AssistantActions | null>(null);
export function useAssistantActions() {
  return useContext(AssistantActionsContext);
}
