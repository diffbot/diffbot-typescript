/**
 * Injection-safe DQL builders: field names are fixed in code and user text is always
 * quoted, so a value cannot close its string and add another clause. Pure functions.
 * Ported from the Python DQL builders used by Diffbot's integrations.
 */
import { ValidationError } from "./errors.js";

/** A date filter reaching further back than this many days needs `searchArchive`. */
export const ARCHIVE_THRESHOLD_DAYS = 150;

const MS_PER_DAY = 86_400_000;
const CONTROL_CHARS = /\p{Cc}/u;

/**
 * Return `value`, trimmed, as a DQL string literal. Throws `ValidationError` for empty
 * values and for newlines or other control characters.
 */
export function quote(value: string): string {
  // Defends against a plain-JS caller passing a non-string.
  if (typeof value !== "string") {
    throw new ValidationError("search values must be strings");
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ValidationError("search values must not be empty");
  }
  if (CONTROL_CHARS.test(trimmed)) {
    throw new ValidationError("search values must not contain newlines or control characters");
  }
  return `"${trimmed.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Return `value` if it is a real calendar date in `YYYY-MM-DD` form, else throw `ValidationError`. */
export function validateDate(value: string, label = "date"): string {
  if (/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) {
    const time = Date.parse(`${value}T00:00:00Z`);
    // The round trip rejects days that roll over, e.g. 2026-02-30.
    if (!Number.isNaN(time) && new Date(time).toISOString().startsWith(value)) return value;
  }
  throw new ValidationError(`${label} must be a real date in YYYY-MM-DD form`);
}

/** Return `value` if it is a two-letter lowercase ISO 639-1 code, else throw `ValidationError`. */
export function validateLanguage(value: string): string {
  if (!/^[a-z]{2}$/.test(value)) {
    throw new ValidationError("language must be a two-letter lowercase ISO 639-1 code");
  }
  return value;
}

export interface DateRange {
  /** Earliest publication date, `YYYY-MM-DD`, inclusive. */
  since?: string;
  /** Latest publication date, `YYYY-MM-DD`, inclusive. */
  until?: string;
}

/**
 * `true` when either bound is more than `ARCHIVE_THRESHOLD_DAYS` (150) days before
 * `now` (UTC), i.e. the query should be sent with `searchArchive: true`.
 */
export function needsArchive(range: DateRange, now: Date = new Date()): boolean {
  const today = Math.floor(now.getTime() / MS_PER_DAY);
  return [range.since, range.until].some(
    (date) =>
      date !== undefined && today - Date.parse(validateDate(date)) / MS_PER_DAY > ARCHIVE_THRESHOLD_DAYS,
  );
}

export interface OrganizationQueryFilters {
  name?: string;
  /** A domain or URL; reduced to the bare domain. */
  homepage?: string;
  industry?: string;
  city?: string;
  country?: string;
  minEmployees?: number;
  maxEmployees?: number;
  minRevenue?: number;
  maxRevenue?: number;
  isPublic?: boolean;
}

export interface PersonQueryFilters {
  name?: string;
  /** Current employer. Constrained to the same employment record as `title`. */
  employer?: string;
  /** Current job title. */
  title?: string;
  city?: string;
  country?: string;
}

export interface NewsQueryFilters extends DateRange {
  /** Entity or topic the article is tagged with. */
  mentions?: string;
  text?: string;
  title?: string;
  publisher?: string;
  /** Two-letter lowercase ISO 639-1 code. */
  language?: string;
}

function textClause(field: string, value: string | undefined): string[] {
  return value === undefined ? [] : [`${field}:${quote(value)}`];
}

function rangeClauses(field: string, min: number | undefined, max: number | undefined): string[] {
  for (const bound of [min, max]) {
    // Number.isFinite also rejects a string from an untyped caller, which would be injected raw.
    if (bound !== undefined && !Number.isFinite(bound)) {
      throw new ValidationError(`bounds for ${field} must be finite numbers`);
    }
    // DQL has no exponent form, which is how JavaScript writes 1e21 and 1e-7.
    if (bound !== undefined && String(bound).includes("e")) {
      throw new ValidationError(`bounds for ${field} are too large or too small to write as a plain decimal`);
    }
  }
  if (min !== undefined && max !== undefined && min > max) {
    throw new ValidationError(`minimum for ${field} must not exceed the maximum`);
  }
  const clauses: string[] = [];
  if (min !== undefined) clauses.push(`${field}>=${String(min)}`);
  if (max !== undefined) clauses.push(`${field}<=${String(max)}`);
  return clauses;
}

/** `https://www.Diffbot.com/products` -> `diffbot.com`. */
function normalizeHomepage(value: string): string {
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/", 1)[0];
  if (!host) throw new ValidationError("homepage must not be empty");
  return host;
}

/** `type:Organization` query. Without `name` or `homepage`, results are sorted by importance. */
export function buildOrganizationQuery(filters: OrganizationQueryFilters): string {
  const { name, homepage, isPublic } = filters;
  const clauses = [
    ...textClause("name", name),
    ...textClause("homepageUri", homepage === undefined ? undefined : normalizeHomepage(homepage)),
    ...textClause("categories.name", filters.industry),
    ...textClause("location.city.name", filters.city),
    ...textClause("location.country.name", filters.country),
    ...rangeClauses("nbEmployees", filters.minEmployees, filters.maxEmployees),
    ...rangeClauses("revenue.value", filters.minRevenue, filters.maxRevenue),
  ];
  if (isPublic !== undefined) clauses.push(`isPublic:${isPublic ? "true" : "false"}`);
  if (!clauses.length) throw new ValidationError("at least one search filter is required");
  if (name === undefined && homepage === undefined) clauses.push("sortBy:importance");
  return ["type:Organization", ...clauses].join(" ");
}

/** `type:Person` query. Without `name`, results are sorted by importance. */
export function buildPersonQuery(filters: PersonQueryFilters): string {
  const { name, employer, title } = filters;
  const clauses = textClause("name", name);
  if (employer !== undefined || title !== undefined) {
    const employment = [...textClause("employer.name", employer), ...textClause("title", title), "isCurrent:true"];
    clauses.push(`employments.{${employment.join(" ")}}`);
  }
  clauses.push(
    ...textClause("location.city.name", filters.city),
    ...textClause("location.country.name", filters.country),
  );
  if (!clauses.length) throw new ValidationError("at least one search filter is required");
  if (name === undefined) clauses.push("sortBy:importance");
  return ["type:Person", ...clauses].join(" ");
}

/**
 * `type:Article` query, newest first. To reach articles older than the threshold, also
 * pass `searchArchive: needsArchive(filters)` to `dql()`.
 */
export function buildNewsQuery(filters: NewsQueryFilters): string {
  const { language, since, until } = filters;
  const clauses = [
    ...textClause("tags.label", filters.mentions),
    ...textClause("text", filters.text),
    ...textClause("title", filters.title),
    ...textClause("siteName", filters.publisher),
  ];
  if (!clauses.length) {
    throw new ValidationError("at least one of mentions, text, title or publisher is required");
  }
  if (language !== undefined) clauses.push(`language:${quote(validateLanguage(language))}`);
  if (since !== undefined) clauses.push(`date>=${quote(validateDate(since, "since"))}`);
  if (until !== undefined) clauses.push(`date<=${quote(validateDate(until, "until"))}`);
  if (since !== undefined && until !== undefined && since > until) {
    throw new ValidationError("since must not be after until");
  }
  return ["type:Article", ...clauses, "sortBy:date"].join(" ");
}
