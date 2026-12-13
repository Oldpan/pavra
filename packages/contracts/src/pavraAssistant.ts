import * as Schema from "effect/Schema";
import { ProjectId, ThreadId } from "./baseSchemas.ts";

// MEMORY.md is the short index. Longer notes stay in the assistant's private home.
export const PAVRA_MEMORY_LINES = 200;
export const PAVRA_MEMORY_CHARS = 16_000;
// A UI hint only. The server verifies the stored identity, project, thread and working folder.
export const PAVRA_ASSISTANT_PROJECT_PREFIX = "pavra-home-";
export function isPavraAssistantProject(id: string): boolean {
  return id.startsWith(PAVRA_ASSISTANT_PROJECT_PREFIX);
}
export const PAVRA_ASSISTANT_THREAD_PREFIX = "pavra-assistant-";
export const PAVRA_SUPERVISOR_THREAD_PREFIX = "pavra-supervisor-";
export function isPavraAgentThread(id: string): boolean {
  return (
    id.startsWith(PAVRA_ASSISTANT_THREAD_PREFIX) || id.startsWith(PAVRA_SUPERVISOR_THREAD_PREFIX)
  );
}
const role = Schema.optionalKey(Schema.Literals(["personal", "supervisor"]));

export const PavraAssistantRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("open"),
    role,
    // Only applied to a newly created thread. All devices then see the user's chosen title.
    initialTitle: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  }),
  Schema.Struct({ action: Schema.Literal("read"), role }),
  Schema.Struct({
    action: Schema.Literal("save"),
    role,
    id: Schema.String.check(Schema.isUUID()),
    revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    content: Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
  }),
]);
export type PavraAssistantRequest = typeof PavraAssistantRequest.Type;

export const PavraAssistantSnapshot = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  name: Schema.String,
  projectId: ProjectId,
  threadId: ThreadId,
  content: Schema.String,
  revision: Schema.String,
  // A stale edit returns the current version without overwriting either editor.
  conflict: Schema.Boolean,
});
export type PavraAssistantSnapshot = typeof PavraAssistantSnapshot.Type;
