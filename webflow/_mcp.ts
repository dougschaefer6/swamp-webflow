import { z } from "npm:zod@4.3.6";

/**
 * OAuth and MCP client for Webflow's hosted MCP server.
 *
 * Webflow exposes element building, styles, CMS field bindings and page
 * creation only through its MCP server (https://mcp.webflow.com/mcp); the
 * public Data API v2 has no endpoints for them. This module speaks MCP
 * JSON-RPC over streamable HTTP directly, authenticated with an OAuth
 * public client (dynamic client registration + PKCE) whose refresh token
 * lives in a swamp vault.
 *
 * Webflow rotates the refresh token on every refresh. Models cannot write
 * to a vault through their context, so the new token is persisted by
 * piping it to `swamp vault put` over stdin, which keeps the value out of
 * the process argument list.
 */

/** Vault and key names: no leading dash, so neither can be read as a CLI flag. */
const VAULT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/;

/** Per-request network timeout. A stalled stream must not hold the model lock. */
export const REQUEST_TIMEOUT_MS = 60_000;

export const DesignerGlobalArgsSchema = z.object({
  siteId: z.string().describe("Webflow site ID every method targets"),
  // swamp-quality-ignore credentials-sensitive-field: holds a vault name, not a secret
  credentialVault: z.string().regex(VAULT_NAME_RE).describe(
    "Vault that `login` and token rotation write the client ID and refresh token to. Give each definition its own keys; see README.",
  ),
  clientId: z.string().optional().describe(
    "OAuth client ID issued by `login`. Use: ${{ vault.get(<vault>, webflow-mcp-client-id) }}",
  ),
  refreshToken: z.string().optional().meta({ sensitive: true }).describe(
    "OAuth refresh token stored by `login`. Use: ${{ vault.get(<vault>, webflow-mcp-refresh-token) }}",
  ),
  clientIdKey: z.string().regex(VAULT_NAME_RE).default(
    "webflow-mcp-client-id",
  ).describe("Vault key the client ID is written to"),
  // swamp-quality-ignore credentials-sensitive-field: holds a vault key name, not a secret
  refreshTokenKey: z.string().regex(VAULT_NAME_RE).default(
    "webflow-mcp-refresh-token",
  ).describe("Vault key the refresh token is written to"),
  mcpUrl: z.string().url().refine((u) => u.startsWith("https://"), {
    message: "mcpUrl must use https",
  }).default("https://mcp.webflow.com/mcp").describe(
    "Webflow MCP server endpoint (https only)",
  ),
  redirectPort: z.number().int().min(1024).max(65535).default(53682)
    .describe("Loopback port `login` listens on for the OAuth callback"),
  swampBinary: z.string().default("swamp").describe(
    "swamp executable used to write rotated tokens to the vault; it receives the refresh token on stdin, so name only a trusted swamp binary",
  ),
  agentId: z.string().default("swamp|webflow-designer|swmp1").describe(
    "Agent identity Webflow attributes calls to (model|harness|suffix)",
  ),
});

export type DesignerGlobalArgs = z.infer<typeof DesignerGlobalArgsSchema>;

/** Abort on the caller's signal or after the per-request timeout. */
export function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

/** Writes one secret to a vault. Injectable so tests never spawn swamp. */
export type SecretWriter = (
  vault: string,
  key: string,
  value: string,
) => Promise<void>;

/** Env vars that would switch a child `swamp` into remote mode, where stdin is refused. */
const REMOTE_ENV = ["SWAMP_SERVE_URL", "SWAMP_SERVER_URL"];

/** Default writer: `swamp vault put <vault> <key> -y` with the value on stdin. */
export function swampSecretWriter(
  swampBinary: string,
  repoDir: string | undefined,
): SecretWriter {
  return async (vault, key, value) => {
    if (!VAULT_NAME_RE.test(vault) || !VAULT_NAME_RE.test(key)) {
      throw new Error(`Refusing vault write to invalid name ${vault}/${key}`);
    }
    const args = ["vault", "put", vault, key, "-y"];
    if (repoDir) args.push("--repo-dir", repoDir);
    const env = Deno.env.toObject();
    for (const k of REMOTE_ENV) delete env[k];
    // Models have no vault-write API, so a rotated refresh token is stored
    // through the CLI. Arguments are an array (no shell), names are
    // validated above, and the secret travels on stdin, not argv.
    // swamp-quality-ignore deno-command: swamp CLI is the only vault-write path a model has
    const child = new Deno.Command(swampBinary, {
      args,
      env,
      clearEnv: true,
      stdin: "piped",
      stdout: "null",
      stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(value));
    await writer.close();
    const { code, stderr } = await child.output();
    if (code !== 0) {
      throw new Error(
        `swamp vault put ${vault} ${key} exited ${code}: ${
          new TextDecoder().decode(stderr).trim()
        }`,
      );
    }
  };
}

/** Retry a vault write with backoff; returns the last error, or null on success. */
export async function writeWithRetry(
  write: SecretWriter,
  vault: string,
  key: string,
  value: string,
  attempts = 3,
  baseDelayMs = 500,
): Promise<Error | null> {
  let last: Error | null = null;
  for (let i = 0; i < attempts; i++) {
    try {
      await write(vault, key, value);
      return null;
    } catch (err) {
      last = err instanceof Error ? err : new Error(String(err));
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, baseDelayMs * 2 ** i));
      }
    }
  }
  return last;
}

/** OAuth endpoints discovered from the MCP server's metadata. */
export interface OAuthEndpoints {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
}

async function getJson(
  url: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const resp = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: requestSignal(signal),
  });
  if (!resp.ok) {
    throw new Error(`GET ${url} returned ${resp.status}: ${await resp.text()}`);
  }
  return await resp.json() as Record<string, unknown>;
}

/** Registrable domain approximation: the last two host labels. */
function baseDomain(host: string): string {
  return host.split(".").slice(-2).join(".");
}

/**
 * Require an https endpoint in the MCP server's own domain, so tampered
 * metadata cannot send tokens elsewhere.
 */
export function assertTrustedEndpoint(endpoint: string, mcpUrl: string): void {
  const e = new URL(endpoint);
  const domain = baseDomain(new URL(mcpUrl).hostname);
  if (
    e.protocol !== "https:" ||
    (e.hostname !== domain && !e.hostname.endsWith(`.${domain}`))
  ) {
    throw new Error(
      `Refusing OAuth endpoint ${endpoint}: must be https within ${domain}`,
    );
  }
}

/**
 * Discover the authorization server via RFC 9728 protected-resource
 * metadata, then read its RFC 8414 metadata.
 */
export async function discoverOAuth(
  mcpUrl: string,
  signal?: AbortSignal,
): Promise<OAuthEndpoints> {
  const u = new URL(mcpUrl);
  const prm = await getJson(
    `${u.origin}/.well-known/oauth-protected-resource${u.pathname}`,
    signal,
  );
  const servers = prm.authorization_servers as string[] | undefined;
  const issuer = (servers?.[0] ?? u.origin).replace(/\/$/, "");
  assertTrustedEndpoint(issuer, mcpUrl);
  const as = await getJson(
    `${issuer}/.well-known/oauth-authorization-server`,
    signal,
  );
  const authorizationEndpoint = as.authorization_endpoint as string;
  const tokenEndpoint = as.token_endpoint as string;
  const registrationEndpoint = as.registration_endpoint as string;
  if (!authorizationEndpoint || !tokenEndpoint || !registrationEndpoint) {
    throw new Error(
      `Webflow OAuth metadata at ${issuer} is missing an authorization, token or registration endpoint`,
    );
  }
  for (
    const e of [authorizationEndpoint, tokenEndpoint, registrationEndpoint]
  ) {
    assertTrustedEndpoint(e, mcpUrl);
  }
  return { authorizationEndpoint, tokenEndpoint, registrationEndpoint };
}

/** Register a public (no secret) client for the loopback redirect URI. */
export async function registerClient(
  registrationEndpoint: string,
  redirectUri: string,
  signal?: AbortSignal,
): Promise<string> {
  const resp = await fetch(registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "swamp @dougschaefer/webflow-designer",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    signal: requestSignal(signal),
  });
  if (!resp.ok) {
    throw new Error(
      `Webflow client registration returned ${resp.status}: ${await resp
        .text()}`,
    );
  }
  const body = await resp.json() as { client_id?: string };
  if (!body.client_id) {
    throw new Error("Webflow client registration returned no client_id");
  }
  return body.client_id;
}

function base64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Random PKCE verifier with its S256 challenge, plus a random state. */
export async function createPkce(): Promise<
  { verifier: string; challenge: string; state: string }
> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = base64Url(new Uint8Array(digest));
  const state = base64Url(crypto.getRandomValues(new Uint8Array(16)));
  return { verifier, challenge, state };
}

/** Build the browser authorization URL for the code + PKCE flow. */
export function authorizeUrl(
  endpoints: OAuthEndpoints,
  clientId: string,
  redirectUri: string,
  mcpUrl: string,
  pkce: { challenge: string; state: string },
): string {
  const url = new URL(endpoints.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("code_challenge", pkce.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", pkce.state);
  url.searchParams.set("resource", mcpUrl);
  return url.toString();
}

/** Token endpoint response fields this client relies on. */
export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number | null;
  scope: string | null;
}

/** Thrown when the token endpoint rejects the refresh token itself. */
export class RefreshRejectedError extends Error {
  constructor(detail: string) {
    super(
      `Webflow rejected the stored refresh token (${detail}). Re-run the \`login\` method.`,
    );
    this.name = "RefreshRejectedError";
  }
}

async function tokenRequest(
  tokenEndpoint: string,
  form: Record<string, string>,
  signal?: AbortSignal,
): Promise<TokenSet> {
  const resp = await fetch(tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(form).toString(),
    signal: requestSignal(signal),
  });
  if (!resp.ok) {
    // The error body is an OAuth error object, never a token.
    const text = await resp.text();
    let code = "";
    try {
      code = String((JSON.parse(text) as { error?: string }).error ?? "");
    } catch {
      // Not JSON; report the raw body below.
    }
    if (form.grant_type === "refresh_token" && code === "invalid_grant") {
      throw new RefreshRejectedError(code);
    }
    throw new Error(`Webflow token endpoint returned ${resp.status}: ${text}`);
  }
  const body = await resp.json() as Record<string, unknown>;
  if (typeof body.access_token !== "string") {
    throw new Error("Webflow token endpoint returned no access_token");
  }
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string"
      ? body.refresh_token
      : null,
    expiresIn: typeof body.expires_in === "number" ? body.expires_in : null,
    scope: typeof body.scope === "string" ? body.scope : null,
  };
}

/** Exchange an authorization code for tokens. */
export function exchangeCode(
  tokenEndpoint: string,
  clientId: string,
  code: string,
  verifier: string,
  redirectUri: string,
  mcpUrl: string,
  signal?: AbortSignal,
): Promise<TokenSet> {
  return tokenRequest(tokenEndpoint, {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    resource: mcpUrl,
  }, signal);
}

/** Trade a refresh token for a fresh access token. */
export function refreshAccessToken(
  tokenEndpoint: string,
  clientId: string,
  refreshToken: string,
  mcpUrl: string,
  signal?: AbortSignal,
): Promise<TokenSet> {
  return tokenRequest(tokenEndpoint, {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken,
    resource: mcpUrl,
  }, signal);
}

/** One parsed MCP tool result. */
export interface ToolResult {
  /** JSON values found in the text blocks, plus any leftover text. */
  blocks: unknown[];
  /** True when Webflow flagged the call as failed. */
  isError: boolean;
}

/** End index of the balanced JSON value starting at `i`, or -1. */
function balancedEnd(text: string, i: number): number {
  let depth = 0;
  let inString = false;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (inString) {
      if (c === "\\") j++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

/**
 * Pull every top-level JSON object or array out of a text block (Webflow
 * returns `{...}{...}` for multi-action calls and may mix in prose), and
 * keep whatever text is left so nothing is silently dropped.
 */
export function extractJson(text: string): { values: unknown[]; rest: string } {
  const values: unknown[] = [];
  let rest = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "{" || c === "[") {
      const end = balancedEnd(text, i);
      if (end !== -1) {
        try {
          values.push(JSON.parse(text.slice(i, end + 1)));
          i = end + 1;
          continue;
        } catch {
          // Brackets in prose; treat as text.
        }
      }
    }
    rest += c;
    i++;
  }
  return { values, rest: rest.trim() };
}

const SESSION_RE = /\b(ses_[0-9A-Za-z]{27})\b/;

/** Pull a Webflow-issued `ses_` correlation ID out of a raw tool result. */
export function findIssuedSession(raw: unknown): string | null {
  const m = JSON.stringify(raw ?? null).match(SESSION_RE);
  return m ? m[1] : null;
}

/** Lines of Webflow session bookkeeping, which are not results. */
const SESSION_NOTE_RE =
  /^(\[session_id[^\n]*|session_id: ses_\w+|This is the first-call issuance[^\n]*)$/gm;

/**
 * Read the JSON-RPC message with the given id from an SSE body. An error
 * message with a null id (a transport-level failure) is returned too, so
 * the server's reason is not lost.
 */
export function parseSseMessage(body: string, id: number): unknown {
  let orphanError: unknown = null;
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    try {
      const msg = JSON.parse(data) as { id?: unknown; error?: unknown };
      if (msg.id === id) return msg;
      if (msg.id === null && msg.error) orphanError = msg;
    } catch {
      // Not a JSON-RPC message; skip.
    }
  }
  if (orphanError) return orphanError;
  throw new Error(`MCP stream ended without a response to request ${id}`);
}

/**
 * Minimal MCP client: initialize once, then tools/list and tools/call.
 * Tracks both the transport session (Mcp-Session-Id header) and Webflow's
 * own `session_id` correlation argument across calls in one run.
 */
export class WebflowMcpClient {
  private nextId = 1;
  private transportSession: string | null = null;
  private webflowSession = "start";
  serverInfo: Record<string, unknown> = {};
  protocolVersion = "";

  constructor(
    private readonly mcpUrl: string,
    private readonly accessToken: string,
    private readonly agentId: string,
    private readonly signal?: AbortSignal,
  ) {}

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "Authorization": `Bearer ${this.accessToken}`,
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
    };
    if (this.transportSession) {
      headers["Mcp-Session-Id"] = this.transportSession;
    }
    if (this.protocolVersion) {
      headers["MCP-Protocol-Version"] = this.protocolVersion;
    }
    return headers;
  }

  private async post(message: Record<string, unknown>): Promise<Response> {
    return await fetch(this.mcpUrl, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
      signal: requestSignal(this.signal),
    });
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const resp = await this.post({ id, method, params });
    const sid = resp.headers.get("mcp-session-id");
    if (sid) this.transportSession = sid;
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`Webflow MCP ${method} returned ${resp.status}: ${text}`);
    }
    const contentType = resp.headers.get("content-type") ?? "";
    let msg: {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
    try {
      msg = (contentType.includes("text/event-stream")
        ? parseSseMessage(text, id)
        : JSON.parse(text)) as typeof msg;
    } catch (err) {
      throw new Error(
        `Webflow MCP ${method} returned an unreadable ${resp.status} response (${contentType}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    if (msg.error) {
      throw new Error(
        `Webflow MCP ${method} error ${msg.error.code}: ${msg.error.message}`,
      );
    }
    return msg.result ?? {};
  }

  /** Open the MCP session. Must run before any other call. */
  async initialize(): Promise<void> {
    const result = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "swamp-webflow-designer", version: "1" },
    });
    this.protocolVersion = (result.protocolVersion as string) ?? "2025-06-18";
    this.serverInfo = (result.serverInfo as Record<string, unknown>) ?? {};
    const resp = await this.post({
      method: "notifications/initialized",
      params: {},
    });
    await resp.body?.cancel();
    if (!resp.ok) {
      throw new Error(
        `Webflow MCP rejected notifications/initialized with ${resp.status}`,
      );
    }
  }

  /** End the transport session. Best effort: a server may not support DELETE. */
  async close(): Promise<void> {
    if (!this.transportSession) return;
    try {
      const resp = await fetch(this.mcpUrl, {
        method: "DELETE",
        headers: this.headers(),
        signal: requestSignal(this.signal),
      });
      await resp.body?.cancel();
    } catch {
      // Session cleanup is advisory; the server expires it anyway.
    }
    this.transportSession = null;
  }

  /** List every tool with its input schema, following pagination. */
  async listTools(): Promise<Record<string, unknown>[]> {
    const tools: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    do {
      const result = await this.request(
        "tools/list",
        cursor ? { cursor } : {},
      );
      tools.push(...((result.tools as Record<string, unknown>[]) ?? []));
      cursor = result.nextCursor as string | undefined;
    } while (cursor);
    return tools;
  }

  /**
   * Call a Webflow tool. Adds the agent_id, session_id and context
   * arguments every Webflow tool requires, and carries the issued
   * `ses_` ID forward to later calls in this run.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    purpose: string,
  ): Promise<ToolResult> {
    const result = await this.request("tools/call", {
      name,
      arguments: {
        ...args,
        session_id: this.webflowSession,
        agent_id: this.agentId,
        context: purpose,
      },
    });
    const issued = findIssuedSession(result);
    if (issued) this.webflowSession = issued;
    const blocks: unknown[] = [];
    for (
      const c of (result.content as { type: string; text?: string }[]) ?? []
    ) {
      if (c.type !== "text" || typeof c.text !== "string") continue;
      const { values, rest } = extractJson(
        c.text.replace(SESSION_NOTE_RE, ""),
      );
      blocks.push(...values);
      if (rest) blocks.push(rest);
    }
    if (result.structuredContent && blocks.length === 0) {
      blocks.push(result.structuredContent);
    }
    return { blocks, isError: result.isError === true };
  }
}

const FAILED_STATUSES = new Set(["error", "failed", "failure"]);
const TEXT_ERROR_RE =
  /"status"\s*:\s*"(error|failed|failure)"|"error"\s*:\s*[{"]|"success"\s*:\s*false/i;

/**
 * Find every failure in a Webflow tool result, at any depth: an `error`
 * key, a `status` of error/failed/failure, or `success: false`. Leftover
 * text counts as a failure when it carries an error marker or Webflow set
 * `isError`.
 */
export function actionErrors(result: ToolResult): string[] {
  const errors: string[] = [];
  const walk = (node: unknown, label: string, depth: number) => {
    if (depth > 12 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n, label, depth + 1);
      return;
    }
    const o = node as Record<string, unknown>;
    const here = String(o.label ?? o.build_label ?? label);
    if (o.error) {
      const e = o.error as Record<string, unknown> | string;
      errors.push(
        `${here}: ${
          typeof e === "string" ? e : String(e.message ?? JSON.stringify(e))
        }`,
      );
    }
    if (
      typeof o.status === "string" &&
      FAILED_STATUSES.has(o.status.toLowerCase())
    ) {
      errors.push(`${here}: ${String(o.message ?? o.status)}`);
    }
    if (o.success === false) {
      errors.push(`${here}: ${String(o.message ?? "success: false")}`);
    }
    for (const [k, v] of Object.entries(o)) {
      if (k !== "error") walk(v, here, depth + 1);
    }
  };
  for (const b of result.blocks) {
    if (typeof b === "string") {
      if (result.isError || TEXT_ERROR_RE.test(b)) errors.push(b.slice(0, 500));
      continue;
    }
    walk(b, "action", 0);
  }
  if (result.isError && errors.length === 0) {
    errors.push("Webflow flagged the tool call as failed with no detail");
  }
  return errors;
}

/**
 * Collect non-fatal warnings from a Webflow tool result: any `warnings`
 * array (e.g. `missing_font` when a font-family names a font the site does
 * not load) and any `partial_success` status. These do not fail a method,
 * but the change record and the log must show them.
 */
export function actionWarnings(result: ToolResult): string[] {
  const warnings: string[] = [];
  // Returns how many warnings the subtree produced, so a partial_success
  // node adds a generic line only when nothing more specific sits below it.
  const walk = (node: unknown, label: string, depth: number): number => {
    if (depth > 12 || node === null || typeof node !== "object") return 0;
    if (Array.isArray(node)) {
      return node.reduce((n, x) => n + walk(x, label, depth + 1), 0);
    }
    const o = node as Record<string, unknown>;
    const here = String(o.label ?? o.build_label ?? label);
    let found = 0;
    if (Array.isArray(o.warnings)) {
      for (const w of o.warnings) {
        const wo = (w && typeof w === "object" ? w : {}) as Record<
          string,
          unknown
        >;
        const code = wo.code ? `[${String(wo.code)}] ` : "";
        const msg = typeof w === "string"
          ? w
          : String(wo.message ?? JSON.stringify(w));
        warnings.push(`${here}: ${code}${msg}`);
        found++;
      }
    }
    for (const [k, v] of Object.entries(o)) {
      if (k !== "warnings") found += walk(v, here, depth + 1);
    }
    if (
      String(o.status).toLowerCase() === "partial_success" && found === 0
    ) {
      warnings.push(`${here}: partial_success: ${String(o.message ?? "")}`);
      found++;
    }
    return found;
  };
  for (const b of result.blocks) walk(b, "action", 0);
  return [...new Set(warnings)];
}

/** The only media queries Webflow's WHTML builder accepts (its breakpoints). */
export const WEBFLOW_MEDIA_QUERIES = [
  "screen and (max-width: 991px)",
  "screen and (max-width: 767px)",
  "screen and (max-width: 479px)",
  "screen and (min-width: 1280px)",
  "screen and (min-width: 1440px)",
  "screen and (min-width: 1920px)",
] as const;

/** Lowercase, collapse whitespace and canonicalize `(`, `)` and `:` spacing. */
function normalizeMediaQuery(q: string): string {
  return q.toLowerCase().replace(/\s+/g, " ").replace(/\s*\(\s*/g, " (")
    .replace(/\s*\)\s*/g, ") ").replace(/\s*:\s*/g, ": ").replace(
      /\s+/g,
      " ",
    ).trim();
}

/**
 * Rewrite every `@media` rule in `css` to Webflow's exact breakpoint form,
 * and report any query that maps to no Webflow breakpoint. Spacing, case and
 * `@media(` without a space are normalized, so harmless variants are fixed
 * instead of being rejected by Webflow mid-batch. Comments are stripped
 * first, so a commented-out rule is never checked.
 */
export function canonicalizeMediaQueries(
  css: string,
): { css: string; unsupported: string[] } {
  const allowed = new Set<string>(WEBFLOW_MEDIA_QUERIES);
  const unsupported: string[] = [];
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = stripped.replace(/@media\s*([^{]+)\{/gi, (whole, raw: string) => {
    const q = normalizeMediaQuery(raw);
    if (allowed.has(q)) return `@media ${q}{`;
    unsupported.push(raw.trim());
    return whole;
  });
  return { css: out, unsupported };
}

/** Queries in `css` that map to no Webflow breakpoint. */
export function unsupportedMediaQueries(css: string): string[] {
  return canonicalizeMediaQueries(css).unsupported;
}

/**
 * Wait on the loopback redirect for the authorization code. Requests with
 * the wrong state or no code are answered 400 and ignored, so a stray or
 * prefetch request cannot end the sign-in; only the matching callback, an
 * explicit OAuth error with the right state, or the signal stops it.
 */
export async function awaitAuthorizationCode(
  port: number,
  expectedState: string,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    throw new Error(
      "Sign-in was cancelled before the callback listener started",
    );
  }
  const controller = new AbortController();
  let settle!: { resolve: (c: string) => void; reject: (e: Error) => void };
  const outcome = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject };
  });
  const onAbort = () =>
    settle.reject(
      new Error("Timed out waiting for the Webflow sign-in callback"),
    );
  signal.addEventListener("abort", onAbort, { once: true });
  let server: Deno.HttpServer;
  try {
    server = Deno.serve({
      hostname: "127.0.0.1",
      port,
      signal: controller.signal,
      onListen: () => {},
    }, (req) => {
      const url = new URL(req.url);
      if (url.pathname !== "/callback") {
        return new Response("Not found", { status: 404 });
      }
      if (url.searchParams.get("state") !== expectedState) {
        return new Response("Unknown sign-in request", { status: 400 });
      }
      const error = url.searchParams.get("error");
      if (error) {
        settle.reject(new Error(`Webflow sign-in failed: ${error}`));
        return new Response(`Sign-in failed: ${error}`, { status: 400 });
      }
      const code = url.searchParams.get("code");
      if (!code) {
        return new Response("Callback had no code", { status: 400 });
      }
      settle.resolve(code);
      return new Response(
        "Signed in to Webflow for swamp. You can close this tab.",
      );
    });
  } catch (err) {
    signal.removeEventListener("abort", onAbort);
    if (err instanceof Deno.errors.AddrInUse) {
      throw new Error(
        `Port ${port} is in use; set the redirectPort global argument to a free port and retry`,
      );
    }
    throw err;
  }
  try {
    return await outcome;
  } finally {
    signal.removeEventListener("abort", onAbort);
    controller.abort();
    await server.finished;
  }
}
