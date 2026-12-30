/**
 * Seed an active provider_connections row for a unit test that dispatches a named
 * connection through the chat pipeline. The final admission gate reads the durable
 * quarantine ledger for every named connection, so a fixture id with no row is
 * refused as target_missing before the stubbed executor runs.
 */
import { getDbInstance } from "../../src/lib/db/core.ts";

export function seedConnectionRow(
  id: string,
  provider = "openai",
  options: { baseUrl?: string; accessToken?: string } = {}
): void {
  const psd = options.baseUrl ? JSON.stringify({ baseUrl: options.baseUrl }) : null;
  getDbInstance()
    .prepare(
      "INSERT OR REPLACE INTO provider_connections (id, provider, auth_type, is_active, access_token, provider_specific_data, created_at, updated_at) VALUES (?, ?, 'apikey', 1, ?, ?, '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z')"
    )
    .run(id, provider, options.accessToken ?? null, psd);
}
