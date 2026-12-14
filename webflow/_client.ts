import { z } from "npm:zod@4.3.6";

/**
 * Shared Webflow API v2 client and schemas for extension models.
 *
 * Credentials are passed via globalArguments, typically resolved from vault:
 *   token: ${{ vault.get(<client-vault>, webflow-token) }}
 */

export const WebflowGlobalArgsSchema = z.object({
  token: z.string().meta({ sensitive: true }).describe(
    "Webflow OAuth bearer token. Use: ${{ vault.get(<client-vault>, webflow-token) }}",
  ),
  baseUrl: z
    .string()
    .default("https://api.webflow.com/v2")
    .describe("Webflow API v2 base URL"),
});

export type WebflowGlobalArgs = {
  token: string;
  baseUrl: string;
};

/** Method context fields these models use. */
export interface MethodContext {
  globalArgs: WebflowGlobalArgs;
  logger: {
    info: (message: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (
    spec: string,
    instance: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
  /** Removes every version of a stored resource (swamp runtime). */
  deleteResource?: (instance: string) => Promise<void>;
}

/** Context passed to pre-flight checks. */
export type CheckContext = Pick<MethodContext, "globalArgs">;

/**
 * Error thrown for a non-2xx Webflow response. Carries the HTTP status so
 * callers branch on `status` rather than matching text in the message.
 */
export class WebflowApiError extends Error {
  readonly status: number;
  readonly retryAfter: string | null;

  constructor(
    status: number,
    statusText: string,
    body: string,
    retryAfter: string | null = null,
  ) {
    super(`Webflow API ${status} ${statusText}: ${body}`);
    this.name = "WebflowApiError";
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

/** True when `err` is a Webflow API error with the given HTTP status. */
export function isWebflowStatus(err: unknown, status: number): boolean {
  return err instanceof WebflowApiError && err.status === status;
}

/** Per-request timeout for REST calls, so a stalled request cannot hold the model lock. */
export const REST_TIMEOUT_MS = 60_000;

/** Total attempts (first try plus retries) for an idempotent GET. */
export const GET_MAX_ATTEMPTS = 3;

/** Statuses worth retrying on an idempotent GET: rate limit and transient gateway errors. */
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

/** Longest Retry-After wait honoured before a retry. */
const MAX_RETRY_AFTER_MS = 30_000;
/** Wait used when a 429 carries no usable Retry-After header. */
const DEFAULT_RETRY_AFTER_MS = 5_000;
/** First backoff for a 5xx without Retry-After; doubles per retry. */
const BASE_BACKOFF_MS = 1_000;

/**
 * Milliseconds to wait before retrying a 429. Webflow documents
 * `X-RateLimit-*` headers on CMS 429s; `Retry-After` is honoured when
 * present (seconds or an HTTP date) and capped at 30 s.
 */
export function retryAfterMs(header: string | null): number {
  if (header === null || header.trim() === "") return DEFAULT_RETRY_AFTER_MS;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(header) - Date.now();
  if (!Number.isFinite(ms)) return DEFAULT_RETRY_AFTER_MS;
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

/** Wait before retry number `retry` (0-based) of a retryable error. */
function retryWaitMs(err: WebflowApiError, retry: number): number {
  if (err.status === 429 || err.retryAfter !== null) {
    return retryAfterMs(err.retryAfter);
  }
  return BASE_BACKOFF_MS * 2 ** retry;
}

/** One HTTP request with a timeout; throws WebflowApiError on non-2xx. */
async function webflowRequest(
  url: string,
  fetchOpts: RequestInit,
): Promise<unknown> {
  const resp = await fetch(url, {
    ...fetchOpts,
    signal: AbortSignal.timeout(REST_TIMEOUT_MS),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new WebflowApiError(
      resp.status,
      resp.statusText,
      body,
      resp.headers.get("retry-after"),
    );
  }

  // Some endpoints (204, or 201 with no body such as PUT well_known)
  // answer with an empty body; treat any empty 2xx as {}.
  const text = await resp.text();
  if (text.trim() === "") return {};
  return JSON.parse(text);
}

/**
 * Call the Webflow Data API. Every request carries a 60 s timeout. A GET,
 * being idempotent, is retried on 429 (after `Retry-After`, capped at 30 s)
 * and on 502/503/504 (with backoff), up to {@link GET_MAX_ATTEMPTS} attempts
 * in total. Writes are never retried.
 */
export async function webflowApi(
  path: string,
  globalArgs: WebflowGlobalArgs,
  options?: {
    method?: string;
    params?: Record<string, string>;
    body?: unknown;
  },
): Promise<unknown> {
  const base = globalArgs.baseUrl.endsWith("/")
    ? globalArgs.baseUrl
    : globalArgs.baseUrl + "/";
  const url = new URL(path.startsWith("/") ? path.slice(1) : path, base);
  if (options?.params) {
    for (const [k, v] of Object.entries(options.params)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, v);
    }
  }

  const headers: Record<string, string> = {
    "Authorization": `Bearer ${globalArgs.token}`,
    "Accept": "application/json",
  };

  const method = options?.method ?? "GET";
  const fetchOpts: RequestInit = { method, headers };

  if (options?.body) {
    headers["Content-Type"] = "application/json";
    fetchOpts.body = JSON.stringify(options.body);
  }

  const attempts = method === "GET" ? GET_MAX_ATTEMPTS : 1;
  for (let i = 0;; i++) {
    try {
      return await webflowRequest(url.toString(), fetchOpts);
    } catch (err) {
      const retryable = err instanceof WebflowApiError &&
        RETRYABLE_STATUSES.has(err.status);
      if (!retryable || i >= attempts - 1) throw err;
      const wait = retryWaitMs(err as WebflowApiError, i);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** Result of a paged GET, with a flag for a walk that hit the page cap. */
export interface PagedResult {
  items: unknown[];
  /** Webflow's reported total, when the response carried one. */
  total?: number;
  /**
   * True when the walk ended before collecting every item: it hit
   * `maxPages`, or the endpoint repeated a page while `total` says more exist.
   */
  truncated: boolean;
}

/** Upper bound on pages walked by {@link webflowPaginated} (100 items each). */
export const MAX_PAGES = 1_000;

/**
 * Walk an offset/limit listing to the end and report whether it completed.
 * Each page is a GET and so inherits {@link webflowApi}'s retry.
 */
export async function webflowPaginatedResult(
  path: string,
  globalArgs: WebflowGlobalArgs,
  itemsKey: string,
  params?: Record<string, string>,
  options?: { maxPages?: number; idKey?: string },
): Promise<PagedResult> {
  const maxPages = options?.maxPages ?? MAX_PAGES;
  const idKey = options?.idKey;
  const seen = new Set<unknown>();
  const allItems: unknown[] = [];
  let offset = 0;
  const limit = 100;
  let total: number | undefined;

  for (let page = 0; page < maxPages; page++) {
    const result = await webflowApi(path, globalArgs, {
      params: { ...params, limit: String(limit), offset: String(offset) },
    }) as Record<string, unknown>;

    const raw = result[itemsKey];
    if (raw !== undefined && !Array.isArray(raw)) {
      throw new Error(
        `Webflow returned a non-array "${itemsKey}" from ${path}`,
      );
    }
    const items = (raw as unknown[] | undefined) ?? [];
    const pagination = result.pagination as
      | { total?: number; limit?: number; offset?: number }
      | undefined;
    if (typeof pagination?.total === "number") total = pagination.total;
    // An empty page ends the walk even if `total` claims more remain, so a
    // stale or inconsistent total can never loop forever.
    if (items.length === 0) return { items: allItems, total, truncated: false };
    let added = 0;
    for (const item of items) {
      if (idKey !== undefined) {
        const id = (item as Record<string, unknown> | null)?.[idKey];
        if (id !== undefined && seen.has(id)) continue;
        seen.add(id);
      }
      allItems.push(item);
      added++;
    }
    // An endpoint that ignores offset returns the same page again; stop
    // rather than loop, and let the caller compare the count with `total`.
    if (added === 0) {
      return {
        items: allItems,
        total,
        truncated: total !== undefined && allItems.length < total,
      };
    }

    if (total === undefined || allItems.length >= total) {
      return { items: allItems, total, truncated: false };
    }
    // Advance by what was actually returned, in case Webflow caps the page
    // below the requested limit.
    offset += items.length;
  }
  return { items: allItems, total, truncated: true };
}

/** Walk an offset/limit listing to the end and return every item. */
export async function webflowPaginated(
  path: string,
  globalArgs: WebflowGlobalArgs,
  itemsKey: string,
  params?: Record<string, string>,
): Promise<unknown[]> {
  const { items, truncated } = await webflowPaginatedResult(
    path,
    globalArgs,
    itemsKey,
    params,
  );
  if (truncated) {
    throw new Error(
      `Webflow listing ${path} exceeded ${MAX_PAGES} pages; refusing a partial result`,
    );
  }
  return items;
}

/**
 * Reduce a Webflow object to the fields `schema` declares before it is
 * stored. A full parse strips unknown keys at every level; when the object
 * does not parse (Webflow omitted a field), only the top-level declared keys
 * are kept so the write still reaches swamp's own validation unchanged.
 */
export function declaredOnly(
  schema: z.ZodObject,
  value: Record<string, unknown>,
): Record<string, unknown> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(schema.shape)) {
    if (value[k] !== undefined) out[k] = value[k];
  }
  return out;
}

export function sanitizeId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

/**
 * Record of a planned or applied write. Every write method in the schema,
 * redirect, site-config and webhook models stores one, whether it ran as a
 * dry run (the default) or for real, so the request that was or would have
 * been sent can always be reviewed.
 */
export const ChangeRecordSchema = z.object({
  action: z.string().describe("Method that produced the record"),
  dryRun: z.boolean().describe("True when nothing was sent to Webflow"),
  applied: z.boolean().describe("True when Webflow accepted the write"),
  request: z.object({
    method: z.string(),
    path: z.string(),
    body: z.unknown().optional(),
  }).describe("The write request that was, or would have been, sent"),
  before: z.unknown().optional().describe(
    "State read from Webflow before the write, when it can be read",
  ),
  after: z.unknown().optional().describe("Webflow's response to the write"),
  note: z.string().optional().describe("Why the write was skipped, if it was"),
  recordedAt: z.string(),
});

/** A change record as stored by {@link recordChange}. */
export type ChangeRecord = z.infer<typeof ChangeRecordSchema>;

/**
 * SHA-256 of a string as hex, cut to 16 characters. Used to identify a
 * webhook receiver URL, which may carry a secret, without storing it.
 */
export async function urlDigest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

/** Host of a URL for logging, without path or query; "invalid-url" otherwise. */
export function urlHost(value: unknown): string {
  try {
    return new URL(String(value)).host;
  } catch {
    return "invalid-url";
  }
}

/** Shared `dryRun` argument: writes plan only unless explicitly disabled. */
export const DryRunArg = z.boolean().default(true).describe(
  "Plan only, send no write to Webflow. Defaults to true; pass false to apply.",
);

/** Store a `change` record and return its data handle. */
export function recordChange(
  context: Pick<MethodContext, "writeResource">,
  instance: string,
  record: Omit<ChangeRecord, "recordedAt">,
): Promise<unknown> {
  return context.writeResource("change", sanitizeId(instance), {
    ...record,
    recordedAt: new Date().toISOString(),
  });
}

/** Resource definition for the `change` record, shared by write models. */
export const changeResource = {
  description:
    "Record of a write method run: the request, the state before it, and whether it was a dry run or applied",
  schema: ChangeRecordSchema,
  lifetime: "90d",
  garbageCollection: 50,
} as const;

/**
 * Pre-flight check that the token reaches the Data API (`GET /sites`)
 * before any of the listed write methods runs. Labelled `live` so it can
 * be skipped offline. Dry runs still read from Webflow, so they are gated
 * too.
 */
export function tokenCheck(description: string, appliesTo: string[]) {
  return {
    description,
    labels: ["live"],
    appliesTo,
    execute: async (context: CheckContext) => {
      try {
        const result = await webflowApi("/sites", context.globalArgs) as {
          sites?: unknown[];
        };
        if (!Array.isArray(result.sites)) {
          return {
            pass: false,
            errors: [
              "Webflow API returned an unexpected response from /sites; the token may lack sites:read",
            ],
          };
        }
        return { pass: true };
      } catch (err) {
        return {
          pass: false,
          errors: [`Webflow API check failed: ${String(err)}`],
        };
      }
    },
  };
}
