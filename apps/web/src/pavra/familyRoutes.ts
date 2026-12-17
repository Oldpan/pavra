export const FAMILY_PAGE_PATH = "/family" as const;
export const FAMILY_CHATS_PAGE_PATH = "/family-chats" as const;
export const FAMILY_ADD_ENVIRONMENT_PARAM = "addEnvironment" as const;

function isAddEnvironmentParamTruthy(value: unknown): boolean {
  return value === "1" || value === '"1"' || value === 1 || value === true || value === "true";
}

export function hasAddEnvironmentQueryParam(
  search: string | Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (search === null || search === undefined) return false;
  if (typeof search === "string") {
    const query = search.startsWith("?") ? search.slice(1) : search;
    if (query.length === 0) return false;
    return isAddEnvironmentParamTruthy(
      new URLSearchParams(query).get(FAMILY_ADD_ENVIRONMENT_PARAM),
    );
  }
  return isAddEnvironmentParamTruthy(search[FAMILY_ADD_ENVIRONMENT_PARAM]);
}
