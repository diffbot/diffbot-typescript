import {
  API_BASE,
  DEFAULT_TIMEOUT,
  KG_BASE,
  LLM_BASE,
  NLP_HOST_BASE,
  VERSION,
} from "./constants.js";
import { ValidationError } from "./errors.js";
import { HttpClient, type FetchFn, type RetryPolicy } from "./http.js";

export interface DiffbotClientOptions {
  /** Surrounding whitespace is trimmed. A blank token or one with a control character throws `ValidationError`. */
  token: string;
  /** Default request timeout in ms: a whole number of at least 1. Default 30000. */
  timeout?: number;
  /** `false` disables retries entirely; an object overrides individual defaults. */
  retry?: RetryPolicy | false;
  /** Base for `api.diffbot.com` endpoints (Extract, Crawl, Bulk, Custom API, Account). */
  apiBase?: string;
  /** Base for `kg.diffbot.com` endpoints (DQL, DQL reports, Enhance, ontology). */
  kgBase?: string;
  /** Base for `llm.diffbot.com` endpoints (Ask, Research, Web Search). */
  llmBase?: string;
  /** Base for `nl.diffbot.com` (Natural Language). */
  nlpBase?: string;
  /** @deprecated prefer `apiBase`; wins over it when set. */
  analyzeUrl?: string;
  /** @deprecated prefer `llmBase`; wins over it when set. */
  llmUrl?: string;
  /** @deprecated prefer `apiBase`; wins over it when set. */
  crawlerUrl?: string;
  /** @deprecated prefer `llmBase`; wins over it when set. */
  webSearchUrl?: string;
  /** @deprecated prefer `nlpBase`; wins over it when set. */
  nlpUrl?: string;
  /** @deprecated prefer `kgBase`; wins over it when set. */
  dqlUrl?: string;
  /** @deprecated prefer `kgBase`; wins over it when set. */
  ontologyUrl?: string;
  /**
   * Accept page URLs whose host is not public (loopback, private and link-local addresses,
   * `localhost`, `.internal`, ...) in `extract()` and `crawl()`, e.g. for a private Diffbot
   * deployment. Never set this if page URLs can come from untrusted input. Default `false`.
   */
  allowNonPublicUrls?: boolean;
  fetch?: FetchFn;
}

/** Trims the token, or throws `ValidationError` without quoting it. */
function checkToken(token: unknown): string {
  const trimmed = typeof token === "string" ? token.trim() : "";
  if (!trimmed) throw new ValidationError("token is required");
  if (/\p{Cc}/u.test(trimmed)) throw new ValidationError("token must not contain control characters");
  return trimmed;
}

export class DiffbotClient {
  readonly token: string;
  readonly apiBase: string;
  readonly kgBase: string;
  readonly llmBase: string;
  readonly nlpBase: string;
  readonly analyzeUrl: string;
  readonly llmUrl: string;
  /** Search Agent endpoint, used by `research`. Follows `llmBase`. */
  readonly searchAgentUrl: string;
  readonly crawlerUrl: string;
  readonly webSearchUrl: string;
  readonly nlpUrl: string;
  readonly dqlUrl: string;
  readonly ontologyUrl: string;
  readonly allowNonPublicUrls: boolean;
  readonly http: HttpClient;

  constructor(options: DiffbotClientOptions) {
    this.token = checkToken(options.token);
    // Keeps the token out of `util.inspect(client)` and `JSON.stringify(client)`.
    Object.defineProperty(this, "token", { enumerable: false });
    this.allowNonPublicUrls = options.allowNonPublicUrls === true;

    this.apiBase = options.apiBase ?? API_BASE;
    this.kgBase = options.kgBase ?? KG_BASE;
    this.llmBase = options.llmBase ?? LLM_BASE;
    this.nlpBase = options.nlpBase ?? NLP_HOST_BASE;

    // This constructor is the one sanctioned reader of these deprecated aliases: it's
    // what makes them "win over" the matching base when set.
    /* eslint-disable @typescript-eslint/no-deprecated */
    this.analyzeUrl = options.analyzeUrl ?? `${this.apiBase}/v3`;
    this.crawlerUrl = options.crawlerUrl ?? `${this.apiBase}/v3/crawl`;
    this.llmUrl = options.llmUrl ?? `${this.llmBase}/rag/v1/chat/completions`;
    this.searchAgentUrl = `${this.llmBase}/v1/chat/completions`;
    this.webSearchUrl = options.webSearchUrl ?? `${this.llmBase}/api/v1/web_search`;
    this.nlpUrl = options.nlpUrl ?? `${this.nlpBase}/v1/`;
    this.dqlUrl = options.dqlUrl ?? `${this.kgBase}/kg/v3/dql`;
    this.ontologyUrl = options.ontologyUrl ?? `${this.kgBase}/kg/ontology`;
    /* eslint-enable @typescript-eslint/no-deprecated */

    this.http = new HttpClient(
      options.fetch ?? fetch,
      options.timeout ?? DEFAULT_TIMEOUT,
      `diffbot-typescript/${VERSION}`,
      options.retry ?? {},
      this.token,
    );
  }

  async close(): Promise<void> {
    await this.http.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
