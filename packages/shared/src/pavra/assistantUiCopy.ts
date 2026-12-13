import { mFallback, msg, type M } from "gt-i18n";

export function pavraAssistantUiCopy(resolve: M = mFallback, name?: string) {
  return {
    welcome: resolve(msg("How can I help today?")),
    placeholder:
      name && name !== "Pavra"
        ? resolve(msg`Message ${{ name }}…`)
        : resolve(msg("Message Pavra…")),
    plan: resolve(msg("Plan my day")),
    planPrompt: resolve(msg("Help me plan today. Ask me about my priorities first.")),
    preferences: resolve(msg("Get to know me")),
    preferencesPrompt: resolve(msg("Ask me one question about how I like to work.")),
    machines: resolve(msg("Check my tasks")),
    machinesPrompt: resolve(
      msg("What have I asked my machines to do, and what still needs my attention?"),
    ),
    supervisor: resolve(msg("Machine supervisor")),
    supervisorDescription: resolve(
      msg("Check a task or ask me to coordinate work in an authorized project on this machine."),
    ),
    supervisorPlaceholder: resolve(msg("Message this machine’s supervisor…")),
  };
}
