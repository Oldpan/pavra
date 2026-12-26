import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { assistantAttention, type AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import { projectEnvironment } from "../../state/projects";
import { useAssistantSession } from "./AssistantActions";

const idle = Atom.make(AsyncResult.initial<never, never>());

export function useChatRoutines(session: AssistantSession | null) {
  const state = useAtomValue(
    session?.routinesSupported && session.openWork
      ? projectEnvironment.pavraRoutinesAtom(session.threadRef)
      : idle,
  );
  return state._tag === "Success" && session?.threadRef.threadId === state.value.threadId
    ? state.value
    : null;
}

export function useAssistantAttention() {
  const session = useAssistantSession()?.session ?? null;
  const routines = useChatRoutines(session);
  const tasks = useAtomValue(
    session?.tasksSupported && session.workspace.activity
      ? projectEnvironment.pavraTasksAtom(session.threadRef)
      : idle,
  );
  return assistantAttention(session, tasks._tag === "Success" ? tasks.value : [], routines);
}
