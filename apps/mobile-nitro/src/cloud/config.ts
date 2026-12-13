// Official T3 Connect defaults are disabled in Pavra so the client never
// connects to or authenticates against upstream T3 Connect services by default.
export const CLERK_PUBLISHABLE_KEY: string | null = null;
export const CLERK_RELAY_JWT_TEMPLATE: string | null = null;
export const RELAY_URL: string | null = null;

export function hasCloudConfig(): boolean {
  return CLERK_PUBLISHABLE_KEY !== null && CLERK_RELAY_JWT_TEMPLATE !== null && RELAY_URL !== null;
}
