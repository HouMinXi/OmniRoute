/**
 * Synthetic connection ids that never have a persisted provider_connections row:
 * the shared no-auth path and the per-provider environment-key fallback.
 *
 * Kept in a leaf module with no imports so both the credential selection code and
 * the dispatch admission gate can share the spelling without pulling each other's
 * module graphs into a cycle.
 */
export const SYNTHETIC_NOAUTH_CONNECTION_ID = "noauth";
export const ENV_CONNECTION_PREFIX = "env:";

export function isSyntheticConnectionId(connectionId: string): boolean {
  return (
    connectionId === SYNTHETIC_NOAUTH_CONNECTION_ID ||
    connectionId.startsWith(ENV_CONNECTION_PREFIX)
  );
}
