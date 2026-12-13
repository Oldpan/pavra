import type { ReactNode } from "react";

import { useAssistantActions } from "./AssistantActions";

/** Reads `useAssistantActions` only when mounted, passing a boolean so memoized trees skip reaction updates. */
export function PersonalAssistantActiveGate(props: {
  readonly children: (active: boolean) => ReactNode;
}) {
  const actions = useAssistantActions();
  return props.children(actions !== null);
}
