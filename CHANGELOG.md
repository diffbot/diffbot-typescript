# Changelog

All notable changes to `@diffbot/typescript` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/) (pre-1.0: a minor bump may break).

## [Unreleased]

### ⚠ Breaking changes

- **Node.js 22 or newer is required** (`engines.node` is now `>=22`). Node 18 and 20 are
  end-of-life and are no longer tested.
- **Page URLs are validated by default**, in `extract()`, crawl seeds and the crawl
  `notifyWebhook`. `ValidationError` is thrown, without sending a request, for non-http(s)
  schemes, a missing host, embedded credentials, whitespace, control characters,
  backslashes before the query string, and loopback, private, link-local, CGNAT or
  reserved hosts (including `localhost`, `.local`, `.internal`). Create the client with
  `allowNonPublicUrls: true` to accept such hosts; it does not turn off the other checks.
- **`dql()` throws `ValidationError` for `extra: { searchArchive }`.** Use the named
  `searchArchive` option.
- **`extract()` accepts only a plain API name**: 1-100 letters, digits, `-` or `_`, and not
  `crawl`, `bulk`, `custom`, `account` or `search`. Its options and `extra` can no longer
  replace `token`, `url` or a parameter that has its own option or is already set.
- **Crawl create and delete are sent at most once.** `crawl()` no longer retries its create
  request on a 429, a 5xx or a timeout, whatever the `retry` setting, and neither request
  follows a redirect. After such a failure, check with `crawlGetJob()`.
- **Numbers are checked before anything is sent.** NaN, infinities, and out-of-range or
  fractional values throw `ValidationError` in every numeric option, including `timeout`,
  `retry` and the `workers` of `dqlParallel()` (at least 1).
- **`DiffbotClient` rejects a whitespace-only token** and one with a control character, and
  trims the rest. `client.token` is no longer enumerable, so `util.inspect(client)`,
  `JSON.stringify(client)` and `{ ...client }` leave it out.
- **An HTTP 200 that is not a valid answer now fails.** Bodies that are not JSON or lack a
  part the SDK reads throw the new `InvalidResponseError` (an `APIError`) instead of
  `SyntaxError` or `TypeError`. A non-zero `errorCode` throws `APIError` from every call,
  including `crawlDeleteJob()`, `crawlListJobs()` and CSV or raw exports. `ask()` throws for
  an error event, a stream cut inside an event, and a stream with no answer. A watched crawl
  throws `JobError` if its job disappears.
- **`ask()` and `webSearch()` do not follow a redirect to another origin**, since some
  runtimes would send the token along. It is raised as `APIError`.

### Added

- **Cancellation:** every call takes a `signal` (`AbortSignal`), in its options or as a new
  last argument, and rejects at once with the signal's reason. Leaving an `ask()`, `jsonl`
  or `crawl()` loop early, or calling `return()`, closes the connection.
- `InvalidResponseError`, and the `allowNonPublicUrls` client option.
- `dql()` / `dqlParallel()` option `searchArchive`, sent as the `searchArchive=1` query param.
- DQL helpers: `quote`, `validateDate`, `validateLanguage`, `needsArchive`
  (`ARCHIVE_THRESHOLD_DAYS` = 150), `buildOrganizationQuery`, `buildPersonQuery`,
  `buildNewsQuery`.
- `validatePublicUrl()`, the URL check `extract()` uses. It does no DNS lookup.
- `redactSecrets()`. Errors thrown by the SDK are now scrubbed of the Diffbot token, also
  where it is percent-encoded or JSON-escaped.

### Fixed

- **`https://` is added only to URLs with no scheme.** A bare host starting with `http`
  (such as `httpbin.org`) was sent without one, and `HTTPS://...` got a second one.
- `dqlParallel()` stops after a failure: it cancels the running queries and does not send
  the rest.
- Default crawl job names are unique. Two crawls started in the same second shared one.
- `crawl()` sends an explicit `crawlDelay: 0`, `obeyRobots: false` or `useProxies: false`,
  which it used to drop.
- Error messages are capped at 500 characters and say when they were cut. `body` keeps the
  full text.
- An unreadable or undecodable credentials file counts as absent instead of throwing.
- No request timer is left running after a call settles.
- **`ask()` / `askJson()` no longer abort slow LLM streams after 30s.** The transport
  timeout also covers reading the streamed body, so long RAG answers failed with
  `TimeoutError`. Streams now get at least 120s (or the client timeout, if larger),
  and both functions accept a per-call `timeout` option.

## [0.6.0] - 2026-11-17

First release since 0.3.0. It rolls up three development lines that were never
published on their own: the shared transport, full typing and DQL over POST (planned
as 0.4.0), typed completions plus `account`/`verifyToken`/`crawlDownload`/extract
options (0.5.0), and parameter completion on existing endpoints (0.6.0). No new
Diffbot API areas are added.

### ⚠ Breaking changes

- **DQL is sent as `POST` with a JSON body.** `dql()` / `dqlParallel()` keep the same
  signature and results, but mocks, proxies, or mirrors keyed on `GET` + `?query=` stop
  matching. See [Migrating DQL](#migrating-dql-mocks-proxies-mirrors) below.
- **`crawl()` throws `APIError` when the create call answers HTTP 200 with an
  `errorCode` body** (for example `505`, job name over 30 characters). It used to yield
  `JobCreated` for a job that was never created.
- **A `Retry-After` above `maxDelayMs` (default 5000 ms) is no longer waited out or
  retried.** The call fails at once with `RateLimitError` (`retryAfter` = raw header),
  or `APIError` with `headers["retry-after"]` for a 5xx. Raise `retry.maxDelayMs` to
  keep waiting.
- **`crawlGetJob()` returns `undefined` instead of `{}` for a missing job** (runtime
  change, not only a type change).
- **`dql()` throws `ValidationError` when `extra` repeats a named option** (including
  the new `type`, `col`, `filterExclude`, ...). Code that passed `extra: { type: "text" }`
  must use the named `type` option.
- **Requests are now retried by default** (`429`, `5xx`, connection errors; 3 attempts
  with backoff and jitter). `crawlDeleteJob` is never retried. Pass `retry: false` for
  the old single-attempt behavior.
- **Type-level:** handlers return specific response types instead of `JsonObject`;
  `ChatMessage.role` narrows to `"system" | "user" | "assistant"`; a built-in extract
  API name with an option that API lacks is now a type error. Data shapes at runtime
  are unchanged.

### Added

- **Transport:** per-host base URLs (`apiBase`, `kgBase`, `llmBase`, `nlpBase`; the
  older `*Url` options still win when both are set); repeated query params (array
  values); `HttpClient.delete()`; raw `body` / `contentType` on every request
  (`URLSearchParams` is form-encoded); a per-call `timeout`; the `retry` policy with
  per-call `retryable: false`.
- **Errors:** `NotFoundError` (404) and `JobError`, both subclasses of `APIError`. Error
  response headers are exposed on `APIError.headers`.
- **Typing:** vendored OpenAPI specs under `openapi/`, `pnpm gen:types` generating
  `src/generated/*`, hand-written facade types in `src/types/*`, real `dql()`
  overloads, and type tests. `typescript-eslint` strict-type-checked runs on `src/`.
- `account({ days })` and `verifyToken()` over `GET /v4/account` (`AccountResponse`).
  `verifyToken()` returns `false` only on `AuthError`. The account body contains the
  token and `childTokens`; don't log it.
- `crawlDownload(client, name, { format?, type?, num? })` over `GET /v3/crawl/data`:
  `format: "csv"` and the CSV-only `type: "urls"` return text, otherwise
  `CrawlDataRecord[]`. The `crawl()` watcher uses it. For tools that can't hold a watch
  loop: `crawl(..., { watch: false })`, poll `crawlGetJob`, then `crawlDownload`.
- `extract()` optional fifth argument `ExtractOptions`: `timeout` (server-side, default
  30000), `mode`, per-API typed `fields`, `fallback`, `discussion`, `paging`,
  `maxPages`, `naturalLanguage`, `summaryNumSentences`, `maxTags`, `tagConfidence`,
  `categoryConfidence`, `useProxy`; `proxy`/`proxyAuth` via typed `extra`.
- `dql()` / `dqlParallel()` named options `type` (`"query" | "text" |
  "queryTextFallback" | "crawl"`), `col`, `filterExclude`, `exportseparator`,
  `exportfile`, `jsonmode`, `nonCanonicalFacts`, `noDedupArticles`, `cluster` (sent in
  the POST body). `report` and `view` stay reachable through `extra`.
- `crawl()` create options `urlCrawlRegEx`, `urlProcessRegEx`, `pageProcessPattern`,
  `maxToCrawlPerSubdomain`, `maxToProcessPerSubdomain`, `useCanonical`,
  `notifyWebhook`, `notifyEmail`; `customHeaders` accepts `string | readonly string[]`
  (repeated params).
- `nlp(client, text, { fields, lang?, format?, documentType?, customSummary? })` on the
  existing `POST nl.diffbot.com/v1/` endpoint (single document; result typed as
  `Pick<NaturalLanguageResponse, F>`). `entities()` is unchanged. Exports `NlpOptions`,
  `NlpResponse`.
- `webSearch()` `text` accepts a string or 1-5 strings (repeated `text=`); 0 or more
  than 5 throws `ValidationError` before any request.
- `askJson()` optional `parse` hook for caller-side validation.
- `dql(..., { format: "jsonl" })` streams entities, and `format: "csv"` returns text
  (both used to fail in `JSON.parse`).
- Live test workflow (push to `main`, manual dispatch, twice-monthly cron; never on PRs).

### Changed

- `dql()` request shape: `POST {dqlUrl}?token=…` with `{ query, size, from?, format?,
  filter?, exportspec?, …extra }`. Same defaults (`size` 10, `from` only if non-zero,
  `format` only if not `json`). The token stays in the query string; the query text no
  longer appears in URLs, and the URL length limit is gone.
- `extract()` keeps its request timeout at least 10 s above the wire `timeout`
  (including the 30 s default), so the client no longer aborts just before the server
  answers. A larger client-level `timeout` still wins.
- The user agent is now `diffbot-typescript/0.6.0`.

### Fixed

- `dql(..., { raw: true })` no longer corrupts binary exports (`xls`/`xlsx`, non-UTF-8
  CSV); the body is read as bytes.
- `crawl()`'s URL-report CSV parser no longer splits a quoted field on an inner comma.
- `crawl()` no longer reports `JobCreated` for a create that failed with HTTP 200 +
  `errorCode` (the watch loop then ended silently).
- `APIError.apiMessage` falls back to the body's `error` field, so `{ errorCode, error }`
  bodies give a readable message instead of raw JSON.
- A retried attempt's response body is discarded before the retry, so its connection
  is released instead of staying pinned until garbage collection.

### Known limitations

- `nlp()` requires `fields` (no default); `entities()` remains the shortcut. The
  spec's `errors` key is not in the `Pick` type.
- `cluster` is typed `string` (the vendored spec declares it `never`).
- `crawl()` has no `extra`; recurring-crawl admin (`repeat`, `maxRounds`,
  `seedRecrawlFrequency`, `onlyProcessIfNew`) is deliberately not exposed.
- `extract()` `extra` collisions with `token`/`url`/`timeout` are caught only by the
  compiler, not at runtime.
- `crawlDownload` with `format: "csv"` or `type: "urls"` returns a JSON error body as
  text rather than throwing.
- No generic success-path response headers; use `client.http.get/post` for the raw
  `Response`.

### Migrating DQL: mocks, proxies, mirrors

Anything keyed on `GET` + `?query=` stops matching. Before:

```ts
fetch: async (input) => {
  const url = new URL(String(input));
  if (url.pathname === "/kg/v3/dql" && url.searchParams.get("query")?.includes("Acme")) {
    return Response.json({ data: [] });
  }
  /* ... */
};
```

After:

```ts
fetch: async (input, init) => {
  const url = new URL(String(input));
  if (url.pathname === "/kg/v3/dql" && init?.method === "POST") {
    const { query } = JSON.parse(String(init.body)) as { query: string };
    if (query.includes("Acme")) return Response.json({ data: [] });
  }
  /* ... */
};
```

GET-only proxies/caches or a custom `dqlUrl` mirror that rejects POST: pin 0.3.x, or
call the endpoint with GET yourself via the existing low-level client:

```ts
const res = await client.http.get(client.dqlUrl, {
  params: { token: client.token, query: "type:Organization", size: 10 },
});
```
