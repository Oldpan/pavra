export const FAMILY_PAGE_PATH = "/family" as const;
export const FAMILY_CHATS_PAGE_PATH = "/family-chats" as const;
export const FAMILY_ADD_ENVIRONMENT_PARAM = "addEnvironment" as const;

export function hasAddEnvironmentQueryParam(
  search: string | Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (search === null || search === undefined) return false;
  if (typeof search === "string") {
    const query = search.startsWith("?") ? search.slice(1) : search;
    if (query.length === 0) return false;
    return new URLSearchParams(query).get(FAMILY_ADD_ENVIRONMENT_PARAM) === "1";
  }
  const value = search[FAMILY_ADD_ENVIRONMENT_PARAM];
  return value === "1" || value === 1 || value === true;
}
