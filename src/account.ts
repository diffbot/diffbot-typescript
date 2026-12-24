import type { DiffbotClient } from "./client.js";
import { AuthError } from "./errors.js";
import { ensureOk, type CallOptions } from "./http.js";
import { readObject } from "./response.js";
import type { AccountResponse } from "./types/account.js";
import { checkNumber } from "./validate.js";

export type { AccountResponse, AccountUsage } from "./types/account.js";

export interface AccountOptions extends CallOptions {
  /** Window, in days, for the `usage` array: a whole number of at least 1 (API default: 31). */
  days?: number;
}

/**
 * `GET /v4/account`: plan, status and per-day usage for the token. Free, and the only
 * documented token probe. The response includes the token itself and any child tokens,
 * so never log it.
 */
export async function account(client: DiffbotClient, options: AccountOptions = {}): Promise<AccountResponse> {
  checkNumber("days", options.days, { min: 1, integer: true });
  const params: Record<string, string | number> = { token: client.token };
  if (options.days !== undefined) params.days = options.days;
  const response = await client.http.get(`${client.apiBase}/v4/account`, { params, signal: options.signal });
  await ensureOk(response, client.token);
  return readObject<AccountResponse>(response, client.token);
}

/**
 * `true` if the token is accepted, `false` if the API rejects it (`AuthError`). Every other
 * failure (network, 5xx, rate limit, ...) propagates: it says nothing about the token.
 */
export async function verifyToken(client: DiffbotClient, options: CallOptions = {}): Promise<boolean> {
  try {
    await account(client, { days: 1, signal: options.signal });
    return true;
  } catch (error) {
    if (error instanceof AuthError) return false;
    throw error;
  }
}
