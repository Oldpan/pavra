import type { ServerConfig } from "@t3tools/contracts/server";

export type PavraHostConfigSlice =
  | Pick<
      ServerConfig,
      | "pavraAssistant"
      | "pavraWorkspace"
      | "pavraJournal"
      | "pavraMemory"
      | "pavraProactive"
      | "pavraProactiveOutreach"
      | "pavraExecutableIdeas"
      | "pavraGoalBookkeeping"
      | "pavraInteractiveSpaces"
      | "pavraMuse"
      | "pavraNode"
      | "pavraMachine"
    >
  | null
  | undefined;

function isPavraCoordinatorHost(
  config: Pick<ServerConfig, "pavraNode" | "pavraMachine"> | null | undefined,
): boolean {
  return config != null && config.pavraNode === undefined && config.pavraMachine?.role !== "member";
}

export function isPavraMemorySupported(config: PavraHostConfigSlice): boolean {
  return isPavraCoordinatorHost(config) && config?.pavraMemory === true;
}

export function isPavraProactiveSupported(config: PavraHostConfigSlice): boolean {
  return isPavraCoordinatorHost(config) && config?.pavraProactive === true;
}

export function isPavraProactiveOutreachSupported(config: PavraHostConfigSlice): boolean {
  return isPavraCoordinatorHost(config) && config?.pavraProactiveOutreach === true;
}

export function isPavraExecutableIdeasSupported(config: PavraHostConfigSlice): boolean {
  return isPavraCoordinatorHost(config) && config?.pavraExecutableIdeas === true;
}

export function isPavraGoalBookkeepingSupported(config: PavraHostConfigSlice): boolean {
  return isPavraCoordinatorHost(config) && config?.pavraGoalBookkeeping === true;
}

export function isPavraInteractiveSpacesSupported(config: PavraHostConfigSlice): boolean {
  return isPavraCoordinatorHost(config) && config?.pavraInteractiveSpaces === true;
}

export function isPavraMuseSupported(config: PavraHostConfigSlice): boolean {
  return isPavraCoordinatorHost(config) && config?.pavraMuse === true;
}

export function pavraHostCapabilities(config: PavraHostConfigSlice) {
  const coordinator = isPavraCoordinatorHost(config);
  return {
    assistant: coordinator && config?.pavraAssistant === true,
    workspace: coordinator && config?.pavraWorkspace === true,
    journal: coordinator && config?.pavraJournal === true,
    memory: coordinator && config?.pavraMemory === true,
    proactive: coordinator && config?.pavraProactive === true,
    proactiveOutreach: coordinator && config?.pavraProactiveOutreach === true,
    executableIdeas: coordinator && config?.pavraExecutableIdeas === true,
    goalBookkeeping: coordinator && config?.pavraGoalBookkeeping === true,
    interactiveSpaces: coordinator && config?.pavraInteractiveSpaces === true,
    muse: coordinator && config?.pavraMuse === true,
  } as const;
}
