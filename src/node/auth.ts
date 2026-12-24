import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveTokenFromEnv, type TokenSource } from "@diffbot/typescript";

const TOKEN_ENV_VAR = "DIFFBOT_API_TOKEN";

export function defaultCredentialsPath(): string {
  return join(homedir(), ".diffbot", "credentials");
}

/** Mutable for tests; defaults to `~/.diffbot/credentials`. */
export const authConfig: { credentialsPath?: string } = {};

/**
 * The token in a credentials file, or `""`. A file that is missing, unreadable or not UTF-8
 * is the same as no file: no error is thrown, since one could quote the content.
 */
function readCredentialsFile(path?: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path ?? defaultCredentialsPath()));
  } catch {
    return "";
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith(`${TOKEN_ENV_VAR}=`)) {
      const token = trimmed.slice(TOKEN_ENV_VAR.length + 1).trim();
      if (token) return token;
    }
  }
  return "";
}

/**
 * Resolve a Diffbot API token from an explicit arg, an `env` object, then
 * `process.env`, then `~/.diffbot/credentials`. Superset of the core
 * `resolveTokenFromEnv` — same first three steps, plus the file fallback.
 */
export function resolveToken(token?: string | null, env?: TokenSource): string {
  const fromEnv = resolveTokenFromEnv(token, env);
  if (fromEnv) {
    return fromEnv;
  }
  return readCredentialsFile(authConfig.credentialsPath);
}
