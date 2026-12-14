import { z } from "npm:zod@4.3.6";
import { sanitizeId } from "./_client.ts";
import {
  actionErrors,
  actionWarnings,
  authorizeUrl,
  awaitAuthorizationCode,
  canonicalizeMediaQueries,
  createPkce,
  DesignerGlobalArgsSchema,
  discoverOAuth,
  exchangeCode,
  refreshAccessToken,
  registerClient,
  swampSecretWriter,
  WEBFLOW_MEDIA_QUERIES,
  WebflowMcpClient,
  writeWithRetry,
} from "./_mcp.ts";
import type { DesignerGlobalArgs, SecretWriter, ToolResult } from "./_mcp.ts";

/** Tools this model calls. `listTools` fails if Webflow drops any of them. */
export const REQUIRED_TOOLS = [
  "data_pages_tool",
  "data_element_tool",
  "data_element_settings_tool",
  "data_element_builder",
  "data_whtml_builder",
  "data_style_tool",
] as const;

/** Method context fields this model uses. */
export interface DesignerContext {
  globalArgs: DesignerGlobalArgs;
  repoDir?: string;
  methodName?: string;
  signal?: AbortSignal;
  logger: {
    info: (message: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (
    spec: string,
    instance: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
  /** Test seam: replaces the `swamp vault put` writer. */
  secretWriter?: SecretWriter;
}

const ElementIdSchema = z.object({
  component: z.string().describe("element.id.component, copied verbatim"),
  element: z.string().describe("element.id.element, copied verbatim"),
  prop: z.string().optional().describe(
    "Text prop id, only for elements inside a component text prop",
  ),
});

const PositionSchema = z.enum(["append", "prepend", "before", "after"])
  .describe("append/prepend insert as a child; before/after as a sibling");

const BreakpointSchema = z.enum([
  "main",
  "small",
  "medium",
  "large",
  "xl",
  "xxl",
  "tiny",
]);

const StylePropertySchema = z.object({
  property_name: z.string().describe("Longhand CSS property name"),
  property_value: z.string().optional().describe("Literal CSS value"),
  variable_as_value: z.string().optional().describe(
    "Variable ID to use as the value instead of a literal",
  ),
});

const AuthStatusSchema = z.object({
  clientId: z.string(),
  // swamp-quality-ignore credentials-sensitive-field: holds a vault name, not a secret
  credentialVault: z.string(),
  clientIdKey: z.string(),
  // swamp-quality-ignore credentials-sensitive-field: holds a vault key name, not a secret
  refreshTokenKey: z.string(),
  accessTokenExpiresIn: z.number().nullable(),
  scope: z.string().nullable(),
  loggedInAt: z.string(),
}).strict();

const ToolCatalogSchema = z.object({
  serverName: z.string(),
  serverVersion: z.string(),
  protocolVersion: z.string(),
  toolCount: z.number(),
  missingRequiredTools: z.array(z.string()),
  refreshTokenRotated: z.boolean(),
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      requiredArgs: z.array(z.string()),
      inputSchema: z.unknown(),
    }).strict(),
  ),
  fetchedAt: z.string(),
}).strict();

const LookupSchema = z.object({
  siteId: z.string(),
  pageId: z.string(),
  tool: z.string(),
  action: z.string(),
  result: z.array(z.unknown()),
  truncated: z.boolean().describe(
    "True when Webflow matched more items than the limit returned",
  ),
  fetchedAt: z.string(),
}).strict();

const ChangeSchema = z.object({
  siteId: z.string(),
  pageId: z.string().nullable(),
  tool: z.string(),
  labels: z.array(z.string()),
  result: z.array(z.unknown()),
  errors: z.array(z.string()),
  warnings: z.array(z.string()).describe(
    "Non-fatal Webflow warnings, e.g. missing_font or partial_success",
  ),
  appliedAt: z.string(),
}).strict();

function purpose(context: DesignerContext): string {
  return `Automated swamp model method ${
    context.methodName ?? "call"
  } managing Webflow page structure, elements, bindings and styles for a scripted site build.`;
}

function requireCredentials(
  g: DesignerGlobalArgs,
): { clientId: string; refreshToken: string } {
  if (!g.clientId || !g.refreshToken) {
    throw new Error(
      "clientId and refreshToken are not set. Run the `login` method, then point both globalArguments at the vault keys it wrote.",
    );
  }
  return { clientId: g.clientId, refreshToken: g.refreshToken };
}

/** An open session plus any failure to persist a rotated refresh token. */
export interface Connection {
  client: WebflowMcpClient;
  rotated: boolean;
  /**
   * Set when Webflow rotated the refresh token and every vault write
   * failed. The method still finishes its work with the access token it
   * already holds, then fails with this error.
   */
  persistError: Error | null;
}

/**
 * Refresh the access token, persist a rotated refresh token, and open an
 * initialized MCP session.
 */
export async function connect(context: DesignerContext): Promise<Connection> {
  const g = context.globalArgs;
  const { clientId, refreshToken } = requireCredentials(g);
  const endpoints = await discoverOAuth(g.mcpUrl, context.signal);
  const tokens = await refreshAccessToken(
    endpoints.tokenEndpoint,
    clientId,
    refreshToken,
    g.mcpUrl,
    context.signal,
  );
  const rotated = tokens.refreshToken !== null &&
    tokens.refreshToken !== refreshToken;
  let persistError: Error | null = null;
  if (rotated) {
    const write = context.secretWriter ??
      swampSecretWriter(g.swampBinary, context.repoDir);
    const failure = await writeWithRetry(
      write,
      g.credentialVault,
      g.refreshTokenKey,
      tokens.refreshToken!,
    );
    if (failure) {
      persistError = new Error(
        `Webflow rotated the refresh token but writing it to ${g.credentialVault}/${g.refreshTokenKey} failed 3 times, so the stored token is now stale and \`login\` must be re-run: ${failure.message}`,
      );
    } else {
      context.logger.info(
        "Stored rotated Webflow refresh token in vault {vault}",
        { vault: g.credentialVault },
      );
    }
  }
  const client = new WebflowMcpClient(
    g.mcpUrl,
    tokens.accessToken,
    g.agentId,
    context.signal,
  );
  try {
    await client.initialize();
  } catch (err) {
    await client.close().catch(() => {});
    throw withStaleTokenNote(err, persistError);
  }
  return { client, rotated, persistError };
}

/**
 * Append the stale-token failure to `err` when a rotated refresh token
 * could not be stored, so the caller learns `login` must be re-run even
 * when something else failed first. Returns `err` unchanged otherwise.
 */
export function withStaleTokenNote(
  err: unknown,
  persistError: Error | null,
): unknown {
  if (!persistError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`${message}. Also: ${persistError.message}`, {
    cause: err,
  });
}

/**
 * Connect, run `work`, close the session, then surface a failed token
 * persist after the work's own outcome.
 */
async function withConnection<T>(
  context: DesignerContext,
  work: (c: Connection) => Promise<T>,
): Promise<T> {
  const conn = await connect(context);
  let value: T;
  try {
    value = await work(conn);
  } catch (err) {
    throw withStaleTokenNote(err, conn.persistError);
  } finally {
    await conn.client.close();
  }
  if (conn.persistError) throw conn.persistError;
  return value;
}

/** True when any `{total_matches, matches}` group returned fewer than matched. */
export function isTruncated(blocks: unknown[]): boolean {
  let truncated = false;
  const walk = (n: unknown, depth: number) => {
    if (truncated || depth > 12 || n === null || typeof n !== "object") return;
    if (Array.isArray(n)) {
      for (const x of n) walk(x, depth + 1);
      return;
    }
    const o = n as Record<string, unknown>;
    if (
      typeof o.total_matches === "number" && Array.isArray(o.matches) &&
      o.total_matches > o.matches.length
    ) {
      truncated = true;
      return;
    }
    for (const v of Object.values(o)) walk(v, depth + 1);
  };
  walk(blocks, 0);
  return truncated;
}

async function readTool(
  context: DesignerContext,
  tool: string,
  action: string,
  pageId: string,
  instance: string,
  args: Record<string, unknown>,
): Promise<{ dataHandles: unknown[] }> {
  const g = context.globalArgs;
  context.logger.info("Reading {action} via {tool} on page {pageId}", {
    action,
    tool,
    pageId,
  });
  return await withConnection(context, async ({ client }) => {
    const result = await client.callTool(
      tool,
      { siteId: g.siteId, pageId, ...args },
      purpose(context),
    );
    const errors = actionErrors(result);
    if (errors.length > 0) {
      throw new Error(`Webflow ${tool} ${action} failed: ${errors.join("; ")}`);
    }
    const truncated = isTruncated(result.blocks);
    const handle = await context.writeResource("lookup", sanitizeId(instance), {
      siteId: g.siteId,
      pageId,
      tool,
      action,
      result: result.blocks,
      truncated,
      fetchedAt: new Date().toISOString(),
    });
    context.logger.info("Stored {action} result (truncated: {truncated})", {
      action,
      truncated,
    });
    return { dataHandles: [handle] };
  });
}

/**
 * Run a write tool, always record what came back, then fail if any
 * action failed. Webflow runs actions sequentially and does not roll
 * back, so the record shows which earlier actions did land.
 */
async function writeTool(
  context: DesignerContext,
  tool: string,
  pageId: string | null,
  labels: string[],
  args: Record<string, unknown>,
): Promise<{ dataHandles: unknown[] }> {
  const g = context.globalArgs;
  const toolArgs: Record<string, unknown> = { ...args };
  if (pageId !== null) {
    toolArgs.siteId = g.siteId;
    toolArgs.pageId = pageId;
  }
  context.logger.info("Applying {count} {tool} action(s) on page {pageId}", {
    count: labels.length,
    tool,
    pageId: pageId ?? "(site)",
  });
  return await withConnection(context, async ({ client }) => {
    const result: ToolResult = await client.callTool(
      tool,
      toolArgs,
      purpose(context),
    );
    const errors = actionErrors(result);
    const warnings = actionWarnings(result);
    for (const w of warnings) {
      // logger.warning does not render in swamp output, so warnings log at info.
      context.logger.info("Webflow warning: {warning}", { warning: w });
    }
    const handle = await context.writeResource(
      "change",
      sanitizeId(`${context.methodName ?? tool}-${pageId ?? g.siteId}`),
      {
        siteId: g.siteId,
        pageId,
        tool,
        labels,
        result: result.blocks,
        errors,
        warnings,
        appliedAt: new Date().toISOString(),
      },
    );
    if (errors.length > 0) {
      throw new Error(
        `Webflow ${tool} reported ${errors.length} failed action(s): ${
          errors.join("; ")
        }`,
      );
    }
    context.logger.info("Applied {count} {tool} action(s) with no failures", {
      count: labels.length,
      tool,
    });
    return { dataHandles: [handle] };
  });
}

/** Every method except `login` opens a Webflow session. */
const METHODS_NEEDING_SESSION = [
  "listTools",
  "getPageTree",
  "queryElements",
  "getElementSettings",
  "getBindableSources",
  "getStyles",
  "createPage",
  "buildElements",
  "insertHtml",
  "setElementSettings",
  "editElements",
  "removeElement",
  "createStyle",
  "updateStyle",
];

/** Write actions `editElements` accepts; removal has its own method. */
const EDIT_ACTIONS = [
  "move_element",
  "set_text",
  "set_style",
  "set_link",
  "set_image_asset",
  "set_heading_level",
  "set_attributes",
  "remove_attribute",
  "set_display_name",
] as const;

// Method argument schemas, hoisted so each execute is typed from its schema
// and the registry can read every method from this file.

const LoginArgs = z.object({
  timeoutSeconds: z.number().int().min(30).max(1800).default(300)
    .describe("How long to wait for the browser callback"),
  reuseClient: z.boolean().default(true).describe(
    "Reuse the clientId global argument when set instead of registering a new client",
  ),
});

const ListToolsArgs = z.object({});

const GetPageTreeArgs = z.object({
  pageId: z.string().describe("Webflow page ID"),
  depth: z.number().int().min(-1).default(-1).describe(
    "Tree depth: 0 = root only, -1 = whole tree",
  ),
  scopeComponentId: z.string().optional().describe(
    "Root the tree at this component definition instead of the page",
  ),
});

const QueryElementsArgs = z.object({
  pageId: z.string().describe("Webflow page ID"),
  queries: z.array(
    z.object({ label: z.string() }).passthrough(),
  ).min(1).describe(
    "Webflow query_elements entries: element_filter, component_filter, element_id, scope_element_id, return_parent, children_depth, limit",
  ),
});

const GetElementSettingsArgs = z.object({
  pageId: z.string().describe("Webflow page ID"),
  elementId: ElementIdSchema,
  mode: z.enum([
    "all_raw_settings",
    "all_resolved_settings",
    "query_settings",
  ]).default("all_raw_settings").describe(
    "raw = stored values with binding metadata; resolved = bindings evaluated",
  ),
});

const GetBindableSourcesArgs = z.object({
  pageId: z.string().describe("Webflow page ID"),
  elementId: ElementIdSchema,
  settingKey: z.string().optional().describe(
    "Only sources compatible with this setting (e.g. richText, altText)",
  ),
  limit: z.number().int().min(1).max(200).default(50),
});

const GetStylesArgs = z.object({
  pageId: z.string().describe(
    "Any site page ID; Webflow requires one even though styles are site-wide",
  ),
  nameContains: z.array(z.string()).optional().describe(
    "Style name path; one segment = substring match on the style name",
  ),
  breakpoints: z.array(BreakpointSchema).optional().describe(
    "Extra breakpoints to include; omit for the main breakpoint only",
  ),
  limit: z.number().int().min(1).max(200).default(50),
});

const CreatePageArgs = z.object({
  title: z.string().describe("Page title"),
  slug: z.string().describe("URL slug"),
  draft: z.boolean().default(true).describe(
    "Draft pages are excluded from site publishes",
  ),
  duplicateOf: z.string().optional().describe(
    "Page ID to copy layout and styles from",
  ),
  parentFolderId: z.string().optional().describe(
    "Folder to nest the page under",
  ),
  seoTitle: z.string().optional(),
  seoDescription: z.string().optional(),
});

const BuildElementsArgs = z.object({
  pageId: z.string().describe("Webflow page ID"),
  actions: z.array(z.object({
    build_label: z.string(),
    parent_element_id: ElementIdSchema,
    creation_position: PositionSchema,
    element_schema: z.object({ type: z.string() }).passthrough()
      .describe(
        "Webflow ElementSchema: type plus set_text, set_style, set_link, settings (bindings) and children",
      ),
    scope_component_id: z.string().optional(),
    return_element_info: z.boolean().optional(),
  })).min(1),
});

const InsertHtmlArgs = z.object({
  pageId: z.string().describe("Webflow page ID"),
  actions: z.array(z.object({
    build_label: z.string(),
    parent_element_id: ElementIdSchema,
    creation_position: PositionSchema,
    html: z.string().min(1).describe(
      "One root element; no <style> tags",
    ),
    css: z.string().optional().describe("Raw CSS rules, no <style> tags"),
    scope_component_id: z.string().optional(),
    return_element_info: z.boolean().optional(),
  })).min(1).max(5),
});

const SetElementSettingsArgs = z.object({
  pageId: z.string().describe("Webflow page ID"),
  operations: z.array(z.object({
    label: z.string(),
    element_id: ElementIdSchema,
    settings: z.array(z.object({ key: z.string() }).passthrough()).min(1)
      .describe(
        "Each: key plus one of clear, binding {source_type: cms|page|prop|locale, ...}, static_* or attributes",
      ),
    scope_component_id: z.string().optional(),
  })).min(1),
});

const EditElementsArgs = z.object({
  pageId: z.string().describe("Webflow page ID"),
  actions: z.array(z.object({ label: z.string() }).passthrough())
    .min(1).describe(
      `Webflow data_element_tool actions; each has label plus one of: ${
        EDIT_ACTIONS.join(", ")
      }`,
    ),
});

const RemoveElementArgs = z.object({
  pageId: z.string().describe("Webflow page ID"),
  elementId: ElementIdSchema,
  scopeComponentId: z.string().optional(),
});

const CreateStyleArgs = z.object({
  pageId: z.string().describe(
    "Any site page ID; Webflow requires one even though styles are site-wide",
  ),
  name: z.string(),
  parentStyleNames: z.array(z.string()).optional(),
  properties: z.array(StylePropertySchema),
});

const UpdateStyleArgs = z.object({
  pageId: z.string().describe(
    "Any site page ID; Webflow requires one even though styles are site-wide",
  ),
  styleName: z.string(),
  parentStyleNames: z.array(z.string()).optional(),
  breakpoint: BreakpointSchema.optional().describe(
    "Defaults to main (all devices)",
  ),
  pseudo: z.string().optional().describe(
    "Pseudo state such as hover; defaults to none",
  ),
  properties: z.array(StylePropertySchema).optional(),
  removeProperties: z.array(z.string()).optional(),
});

/**
 * `@dougschaefer/webflow-designer` model — page structure and design
 * through Webflow's hosted MCP server, the only headless surface that can
 * build elements, write styles, bind elements to CMS fields and create
 * pages. `login` runs a one-time browser sign-in and stores the client ID
 * and refresh token in a vault; every other method refreshes its own
 * access token and persists a rotated refresh token. `listTools` doubles
 * as the contract check against Webflow's fast-moving tool schemas.
 */
export const model = {
  type: "@dougschaefer/webflow-designer",
  version: "2026.12.14.2",
  upgrades: [
    {
      toVersion: "2026.10.15.2",
      description:
        "change records gain a warnings field; globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.1",
      description:
        "The webflow-designer-credentials pre-flight check is labelled (policy) so it can be skipped selectively, and a stale-token warning from a failed vault write is kept when the method itself fails; globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: DesignerGlobalArgsSchema,
  resources: {
    authStatus: {
      description:
        "Outcome of a Webflow MCP sign-in: client ID, vault and keys written, token lifetime",
      schema: AuthStatusSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    toolCatalog: {
      description:
        "Webflow MCP server version and tool list, with any tools this model needs that are missing",
      schema: ToolCatalogSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    lookup: {
      description:
        "Result of a read-only Webflow designer query (element tree, settings, bindable sources, styles)",
      schema: LookupSchema,
      lifetime: "30d",
      garbageCollection: 20,
    },
    change: {
      description:
        "Record of a Webflow designer write: actions sent, Webflow's per-action results and any failures",
      schema: ChangeSchema,
      lifetime: "90d",
      garbageCollection: 50,
    },
  },
  methods: {
    login: {
      description:
        "One-time browser sign-in. Registers an OAuth client if needed, waits on a loopback callback, and writes the client ID and refresh token to the credential vault.",
      arguments: LoginArgs,
      execute: async (
        args: z.infer<typeof LoginArgs>,
        context: DesignerContext,
      ) => {
        const g = context.globalArgs;
        const redirectUri = `http://127.0.0.1:${g.redirectPort}/callback`;
        const endpoints = await discoverOAuth(g.mcpUrl, context.signal);
        const clientId = args.reuseClient && g.clientId
          ? g.clientId
          : await registerClient(
            endpoints.registrationEndpoint,
            redirectUri,
            context.signal,
          );
        const pkce = await createPkce();
        const url = authorizeUrl(
          endpoints,
          clientId,
          redirectUri,
          g.mcpUrl,
          pkce,
        );
        context.logger.info(
          "Open this URL to sign in to Webflow (waiting {seconds}s): {url}",
          { seconds: args.timeoutSeconds, url },
        );
        const timeout = AbortSignal.timeout(args.timeoutSeconds * 1000);
        const signal = context.signal
          ? AbortSignal.any([timeout, context.signal])
          : timeout;
        const code = await awaitAuthorizationCode(
          g.redirectPort,
          pkce.state,
          signal,
        );
        const tokens = await exchangeCode(
          endpoints.tokenEndpoint,
          clientId,
          code,
          pkce.verifier,
          redirectUri,
          g.mcpUrl,
          context.signal,
        );
        if (!tokens.refreshToken) {
          throw new Error(
            "Webflow issued no refresh token, so unattended runs are not possible with this server",
          );
        }
        const write = context.secretWriter ??
          swampSecretWriter(g.swampBinary, context.repoDir);
        // Refresh token first: if the client ID write then fails, the
        // vault still holds a matching pair whenever reuseClient was used.
        for (
          const [key, value] of [
            [g.refreshTokenKey, tokens.refreshToken],
            [g.clientIdKey, clientId],
          ] as const
        ) {
          const failure = await writeWithRetry(
            write,
            g.credentialVault,
            key,
            value,
          );
          if (failure) {
            throw new Error(
              `Signed in, but writing ${g.credentialVault}/${key} failed; ${g.credentialVault}/${g.refreshTokenKey} and ${g.credentialVault}/${g.clientIdKey} may not match. Re-run \`login\`: ${failure.message}`,
            );
          }
        }
        context.logger.info(
          "Stored Webflow client ID and refresh token in vault {vault}",
          { vault: g.credentialVault },
        );
        const handle = await context.writeResource("authStatus", "current", {
          clientId,
          credentialVault: g.credentialVault,
          clientIdKey: g.clientIdKey,
          refreshTokenKey: g.refreshTokenKey,
          accessTokenExpiresIn: tokens.expiresIn,
          scope: tokens.scope,
          loggedInAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    listTools: {
      description:
        "Contract check: list the Webflow MCP server's tools and fail if any tool this model calls is missing. Also reports whether the refresh token rotated.",
      arguments: ListToolsArgs,
      execute: (
        _args: z.infer<typeof ListToolsArgs>,
        context: DesignerContext,
      ) =>
        withConnection(context, async ({ client, rotated }) => {
          const tools = await client.listTools();
          const names = new Set(tools.map((t) => String(t.name)));
          const missing = REQUIRED_TOOLS.filter((t) => !names.has(t));
          const handle = await context.writeResource("toolCatalog", "current", {
            serverName: String(client.serverInfo.name ?? ""),
            serverVersion: String(client.serverInfo.version ?? ""),
            protocolVersion: client.protocolVersion,
            toolCount: tools.length,
            missingRequiredTools: missing,
            refreshTokenRotated: rotated,
            tools: tools.map((t) => ({
              name: String(t.name),
              description: String(t.description ?? ""),
              requiredArgs:
                ((t.inputSchema as { required?: string[] } | undefined)
                  ?.required) ?? [],
              inputSchema: t.inputSchema ?? null,
            })),
            fetchedAt: new Date().toISOString(),
          });
          context.logger.info(
            "Webflow MCP {version} exposes {count} tools; refresh token rotated: {rotated}",
            {
              version: String(client.serverInfo.version ?? "unknown"),
              count: tools.length,
              rotated,
            },
          );
          if (missing.length > 0) {
            throw new Error(
              `Webflow MCP no longer exposes tools this model calls: ${
                missing.join(", ")
              }. Update @dougschaefer/webflow-designer.`,
            );
          }
          return { dataHandles: [handle] };
        }),
    },

    getPageTree: {
      description:
        "Read a page's element tree headlessly (no Designer tab needed).",
      arguments: GetPageTreeArgs,
      execute: (
        args: z.infer<typeof GetPageTreeArgs>,
        context: DesignerContext,
      ) =>
        readTool(
          context,
          "data_element_tool",
          "get_all_elements",
          args.pageId,
          `getPageTree-${args.pageId}`,
          {
            actions: [{
              label: "tree",
              get_all_elements: {
                depth: args.depth,
                ...(args.scopeComponentId
                  ? { scope_component_id: args.scopeComponentId }
                  : {}),
              },
            }],
          },
        ),
    },

    queryElements: {
      description:
        "Find elements on a page by type, text, style, tag, attribute or component, with optional parent/ancestor lookup.",
      arguments: QueryElementsArgs,
      execute: (
        args: z.infer<typeof QueryElementsArgs>,
        context: DesignerContext,
      ) =>
        readTool(
          context,
          "data_element_tool",
          "query_elements",
          args.pageId,
          `queryElements-${args.pageId}`,
          {
            actions: [{
              label: "query",
              query_elements: { queries: args.queries },
            }],
          },
        ),
    },

    getElementSettings: {
      description:
        "Read an element's settings, including any CMS, page or prop bindings.",
      arguments: GetElementSettingsArgs,
      execute: (
        args: z.infer<typeof GetElementSettingsArgs>,
        context: DesignerContext,
      ) =>
        readTool(
          context,
          "data_element_settings_tool",
          "get_settings",
          args.pageId,
          `getElementSettings-${args.elementId.element}`,
          {
            actions: [{
              label: "settings",
              get_settings: {
                type: args.mode,
                element_id: {
                  component: args.elementId.component,
                  element: args.elementId.element,
                },
              },
            }],
          },
        ),
    },

    getBindableSources: {
      description:
        "List the CMS fields, page fields, locale fields and props an element can bind to.",
      arguments: GetBindableSourcesArgs,
      execute: (
        args: z.infer<typeof GetBindableSourcesArgs>,
        context: DesignerContext,
      ) =>
        readTool(
          context,
          "data_element_settings_tool",
          "get_bindable_sources",
          args.pageId,
          `getBindableSources-${args.elementId.element}`,
          {
            actions: [{
              label: "sources",
              get_bindable_sources: {
                queries: [{
                  label: "sources",
                  element_id: {
                    component: args.elementId.component,
                    element: args.elementId.element,
                  },
                  limit: args.limit,
                  ...(args.settingKey ? { setting_key: args.settingKey } : {}),
                }],
              },
            }],
          },
        ),
    },

    getStyles: {
      description:
        "Query site styles (classes) by name, with properties and optional breakpoints.",
      arguments: GetStylesArgs,
      execute: (
        args: z.infer<typeof GetStylesArgs>,
        context: DesignerContext,
      ) =>
        readTool(
          context,
          "data_style_tool",
          "query_styles",
          args.pageId,
          `getStyles-${context.globalArgs.siteId}`,
          {
            actions: [{
              label: "styles",
              query_styles: {
                queries: [{
                  label: "styles",
                  include_properties: true,
                  limit: args.limit,
                  ...(args.nameContains
                    ? { name_path: args.nameContains }
                    : {}),
                  ...(args.breakpoints
                    ? { include_breakpoints: args.breakpoints }
                    : {}),
                }],
              },
            }],
          },
        ),
    },

    createPage: {
      description:
        "Create a page, optionally as a duplicate of an existing page. Defaults to a draft so it is never published by accident.",
      arguments: CreatePageArgs,
      execute: (
        args: z.infer<typeof CreatePageArgs>,
        context: DesignerContext,
      ) => {
        const g = context.globalArgs;
        const seo = args.seoTitle || args.seoDescription
          ? {
            seo: {
              ...(args.seoTitle ? { title: args.seoTitle } : {}),
              ...(args.seoDescription
                ? { description: args.seoDescription }
                : {}),
            },
          }
          : {};
        return writeTool(context, "data_pages_tool", null, [args.slug], {
          actions: [{
            label: args.slug,
            create_page: {
              site_id: g.siteId,
              title: args.title,
              slug: args.slug,
              draft: args.draft,
              ...(args.duplicateOf ? { duplicateOf: args.duplicateOf } : {}),
              ...(args.parentFolderId
                ? { parentFolderId: args.parentFolderId }
                : {}),
              ...seo,
            },
          }],
        });
      },
    },

    buildElements: {
      description:
        "Create elements (including RichText, CMSCollection, forms, tabs, sliders, modals) under a parent, with nested children, styles, links and CMS-bound settings.",
      arguments: BuildElementsArgs,
      execute: (
        args: z.infer<typeof BuildElementsArgs>,
        context: DesignerContext,
      ) =>
        writeTool(
          context,
          "data_element_builder",
          args.pageId,
          args.actions.map((a) => a.build_label),
          { actions: args.actions },
        ),
    },

    insertHtml: {
      description:
        "Insert elements from an HTML fragment (single root) and optional CSS rules. Up to 5 fragments per call.",
      arguments: InsertHtmlArgs,
      execute: (
        args: z.infer<typeof InsertHtmlArgs>,
        context: DesignerContext,
      ) => {
        const bad: string[] = [];
        const actions = args.actions.map((a) => {
          if (!a.css) return a;
          const { css, unsupported } = canonicalizeMediaQueries(a.css);
          for (const q of unsupported) {
            bad.push(`${a.build_label}: @media ${q}`);
          }
          return { ...a, css };
        });
        if (bad.length > 0) {
          throw new Error(
            `Webflow only accepts these media queries: ${
              WEBFLOW_MEDIA_QUERIES.join(", ")
            }. Rejected before sending: ${bad.join("; ")}`,
          );
        }
        return writeTool(
          context,
          "data_whtml_builder",
          args.pageId,
          args.actions.map((a) => a.build_label),
          { actions },
        );
      },
    },

    setElementSettings: {
      description:
        "Write element settings, including binding a setting to a CMS field, page field or component prop.",
      arguments: SetElementSettingsArgs,
      execute: (
        args: z.infer<typeof SetElementSettingsArgs>,
        context: DesignerContext,
      ) =>
        writeTool(
          context,
          "data_element_settings_tool",
          args.pageId,
          args.operations.map((o) => o.label),
          {
            actions: [{
              label: "settings",
              set_settings: {
                operations: args.operations.map((o) => ({
                  ...o,
                  element_id: {
                    component: o.element_id.component,
                    element: o.element_id.element,
                  },
                })),
              },
            }],
          },
        ),
    },

    editElements: {
      description:
        "Edit existing elements: move, set text, styles, links, images, heading levels, attributes or Navigator names. Removal is the separate removeElement method.",
      arguments: EditElementsArgs,
      execute: (
        args: z.infer<typeof EditElementsArgs>,
        context: DesignerContext,
      ) => {
        for (const a of args.actions) {
          const keys = Object.keys(a).filter((k) => k !== "label");
          if (
            keys.length !== 1 ||
            !(EDIT_ACTIONS as readonly string[]).includes(keys[0])
          ) {
            throw new Error(
              `Action ${a.label} must carry exactly one of ${
                EDIT_ACTIONS.join(", ")
              }; got ${keys.join(", ") || "none"}`,
            );
          }
        }
        return writeTool(
          context,
          "data_element_tool",
          args.pageId,
          args.actions.map((a) => a.label),
          { actions: args.actions },
        );
      },
    },

    removeElement: {
      description:
        "Remove one element and its children from a page. Not reversible through the API.",
      arguments: RemoveElementArgs,
      execute: (
        args: z.infer<typeof RemoveElementArgs>,
        context: DesignerContext,
      ) =>
        writeTool(context, "data_element_tool", args.pageId, ["remove"], {
          actions: [{
            label: "remove",
            remove_element: {
              id: args.elementId,
              ...(args.scopeComponentId
                ? { scope_component_id: args.scopeComponentId }
                : {}),
            },
          }],
        }),
    },

    createStyle: {
      description:
        "Create a style (class), or a combo class when parentStyleNames is set.",
      arguments: CreateStyleArgs,
      execute: (
        args: z.infer<typeof CreateStyleArgs>,
        context: DesignerContext,
      ) =>
        writeTool(context, "data_style_tool", args.pageId, [args.name], {
          actions: [{
            label: args.name,
            create_style: {
              name: args.name,
              properties: args.properties,
              ...(args.parentStyleNames
                ? { parent_style_names: args.parentStyleNames }
                : {}),
            },
          }],
        }),
    },

    updateStyle: {
      description:
        "Set or remove properties on a style at a breakpoint and pseudo state.",
      arguments: UpdateStyleArgs,
      execute: (
        args: z.infer<typeof UpdateStyleArgs>,
        context: DesignerContext,
      ) => {
        if (!args.properties?.length && !args.removeProperties?.length) {
          throw new Error("Pass properties, removeProperties, or both");
        }
        return writeTool(
          context,
          "data_style_tool",
          args.pageId,
          [args.styleName],
          {
            actions: [{
              label: args.styleName,
              update_style: {
                style_name: args.styleName,
                ...(args.parentStyleNames
                  ? { parent_style_names: args.parentStyleNames }
                  : {}),
                ...(args.breakpoint ? { breakpoint_id: args.breakpoint } : {}),
                ...(args.pseudo ? { pseudo: args.pseudo } : {}),
                ...(args.properties ? { properties: args.properties } : {}),
                ...(args.removeProperties
                  ? { remove_properties: args.removeProperties }
                  : {}),
              },
            }],
          },
        );
      },
    },
  },
  checks: {
    "webflow-designer-credentials": {
      description:
        "Verify clientId and refreshToken are set before a method that needs a Webflow session.",
      labels: ["policy"],
      appliesTo: METHODS_NEEDING_SESSION,
      execute: (context: { globalArgs: DesignerGlobalArgs }) => {
        const g = context.globalArgs;
        if (g.clientId && g.refreshToken) {
          return Promise.resolve({ pass: true });
        }
        return Promise.resolve({
          pass: false,
          errors: [
            "clientId or refreshToken is empty. Run `login`, then set both globalArguments to the vault keys it wrote.",
          ],
        });
      },
    },
  },
};
