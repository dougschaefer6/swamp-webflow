import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { model, REQUIRED_TOOLS, withStaleTokenNote } from "./designer.ts";
import { isTruncated } from "./designer.ts";
import {
  actionErrors,
  actionWarnings,
  assertTrustedEndpoint,
  awaitAuthorizationCode,
  canonicalizeMediaQueries,
  DesignerGlobalArgsSchema,
  extractJson,
  findIssuedSession,
  parseSseMessage,
  swampSecretWriter,
  unsupportedMediaQueries,
  writeWithRetry,
} from "./_mcp.ts";
import type { DesignerGlobalArgs } from "./_mcp.ts";

const SES = "ses_" + "A".repeat(27);

const g: DesignerGlobalArgs = {
  siteId: "site1",
  credentialVault: "webflow-mcp",
  clientId: "client1",
  refreshToken: "rt-old",
  clientIdKey: "webflow-mcp-client-id",
  refreshTokenKey: "webflow-mcp-refresh-token",
  mcpUrl: "https://mcp.example.com/mcp",
  redirectPort: 53682,
  swampBinary: "swamp",
  agentId: "swamp|webflow-designer|test1",
};

interface Rpc {
  method: string;
  params: Record<string, unknown>;
  headers: Headers;
}

interface ServerOptions {
  /** Refresh token the token endpoint returns; null = none. */
  rotateTo?: string | null;
  /** OAuth error code the token endpoint answers with (status 400). */
  tokenError?: string;
  /** Content blocks for tools/call, by tool name. */
  toolContent?: (name: string, args: Record<string, unknown>) => {
    content: { type: string; text: string }[];
    isError?: boolean;
  };
  tools?: string[];
  /** Answer tools/call as an SSE stream instead of JSON. */
  sse?: boolean;
}

function mockServer(opts: ServerOptions) {
  const rpcs: Rpc[] = [];
  const tokenForms: Record<string, string>[] = [];
  const original = globalThis.fetch;
  const handle = (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(input.toString());
    const json = (body: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json", ...headers },
      });
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return json({ authorization_servers: ["https://mcp.example.com"] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json({
        authorization_endpoint: "https://mcp.example.com/oauth/authorize",
        token_endpoint: "https://mcp.example.com/oauth/token",
        registration_endpoint: "https://mcp.example.com/oauth/register",
      });
    }
    if (url.pathname === "/oauth/token") {
      tokenForms.push(
        Object.fromEntries(new URLSearchParams(String(init?.body))),
      );
      if (opts.tokenError) {
        return new Response(JSON.stringify({ error: opts.tokenError }), {
          status: 400,
        });
      }
      const rt = opts.rotateTo === undefined ? "rt-old" : opts.rotateTo;
      return json({
        access_token: "at-1",
        expires_in: 3600,
        ...(rt === null ? {} : { refresh_token: rt }),
      });
    }
    if (url.pathname === "/mcp") {
      const msg = JSON.parse(String(init?.body));
      rpcs.push({
        method: msg.method,
        params: msg.params,
        headers: new Headers(init?.headers),
      });
      if (msg.method === "initialize") {
        return json({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-06-18",
            serverInfo: { name: "webflow", version: "9.9.9" },
          },
        }, { "mcp-session-id": "transport-1" });
      }
      if (msg.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (msg.method === "tools/list") {
        return json({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: (opts.tools ?? [...REQUIRED_TOOLS]).map((name) => ({
              name,
              description: `${name} tool`,
              inputSchema: { required: ["actions"] },
            })),
          },
        });
      }
      if (msg.method === "tools/call") {
        const result = opts.toolContent?.(
          msg.params.name,
          msg.params.arguments,
        ) ?? {
          content: [{
            type: "text",
            text: JSON.stringify({ label: "a", action: "x", result: {} }),
          }],
        };
        const body = { jsonrpc: "2.0", id: msg.id, result };
        if (opts.sse) {
          return new Response(
            `event: message\ndata: ${JSON.stringify(body)}\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return json(body);
      }
    }
    return new Response("unexpected " + url, { status: 500 });
  };
  globalThis.fetch =
    ((input: string | URL | Request, init?: RequestInit) =>
      Promise.resolve(handle(input, init))) as typeof fetch;
  return {
    rpcs,
    tokenForms,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

type Write = { spec: string; instance: string; data: Record<string, unknown> };

// deno-lint-ignore no-explicit-any
type AnyMethod = { arguments: any; execute: (a: any, c: any) => Promise<any> };

async function run(
  name: keyof typeof model.methods,
  rawArgs: Record<string, unknown>,
  opts: ServerOptions = {},
  globals: DesignerGlobalArgs = g,
) {
  const server = mockServer(opts);
  const writes: Write[] = [];
  const secrets: { vault: string; key: string; value: string }[] = [];
  const logs: string[] = [];
  const context = {
    globalArgs: globals,
    methodName: name,
    logger: {
      info: (m: string, p?: Record<string, unknown>) =>
        logs.push(`${m} ${JSON.stringify(p ?? {})}`),
    },
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => {
      writes.push({ spec, instance, data });
      return Promise.resolve({ spec, instance });
    },
    secretWriter: (vault: string, key: string, value: string) => {
      secrets.push({ vault, key, value });
      return Promise.resolve();
    },
  };
  const m = model.methods[name] as unknown as AnyMethod;
  let error: unknown = null;
  let result: unknown = null;
  try {
    result = await m.execute(m.arguments.parse(rawArgs), context);
  } catch (err) {
    error = err;
  } finally {
    server.restore();
  }
  return { ...server, writes, secrets, logs, result, error };
}

Deno.test("extractJson keeps JSON values and leftover text", () => {
  assertEquals(
    extractJson('{"a":"}{"}{"b":[1,{"c":2}]}\n{"d":"\\"x"}'),
    { values: [{ a: "}{" }, { b: [1, { c: 2 }] }, { d: '"x' }], rest: "" },
  );
  assertEquals(extractJson("plain text"), { values: [], rest: "plain text" });
  assertEquals(
    extractJson('Note: {"label":"x","error":{"message":"boom"}} trailing'),
    {
      values: [{ label: "x", error: { message: "boom" } }],
      rest: "Note:  trailing",
    },
  );
  // Brackets in prose that are not JSON stay as text.
  assertEquals(extractJson("[session_id issued]").values, []);
});

Deno.test("parseSseMessage returns a null-id error rather than losing it", () => {
  const body =
    'data: {"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"overloaded"}}\n\n';
  assertEquals(
    (parseSseMessage(body, 3) as { error: { message: string } }).error.message,
    "overloaded",
  );
});

Deno.test("parseSseMessage returns the message matching the request id", () => {
  const body = 'data: {"jsonrpc":"2.0","method":"notify"}\n\n' +
    'data: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\n\n';
  assertEquals(parseSseMessage(body, 7), {
    jsonrpc: "2.0",
    id: 7,
    result: { ok: true },
  });
});

Deno.test("findIssuedSession pulls a ses_ id from anywhere in the result", () => {
  assertEquals(
    findIssuedSession({ content: [{ text: `session_id: ${SES}\n...` }] }),
    SES,
  );
  assertEquals(findIssuedSession({ content: [] }), null);
});

Deno.test("actionErrors reports action-level and nested failures", () => {
  assertEquals(
    actionErrors({
      blocks: [
        { label: "ok", action: "x", result: [{ status: "success" }] },
        { label: "bad", action: "y", error: { message: "403 nope" } },
        {
          label: "inner",
          action: "z",
          result: [{ status: "error", message: "no such element" }],
        },
      ],
      isError: false,
    }),
    ["bad: 403 nope", "inner: no such element"],
  );
  assertEquals(actionErrors({ blocks: [], isError: true }).length, 1);
  // Builder tools return a bare array of per-build entries.
  assertEquals(
    actionErrors({
      blocks: [[
        { build_label: "ok", status: "success", message: "created" },
        { build_label: "hero", status: "error", message: "bad parent" },
      ]],
      isError: false,
    }),
    ["hero: bad parent"],
  );
});

Deno.test("methods fail clearly before login", async () => {
  const r = await run("getPageTree", { pageId: "p1" }, {}, {
    ...g,
    clientId: undefined,
    refreshToken: undefined,
  });
  assert(String(r.error).includes("Run the `login` method"));
  assertEquals(r.rpcs.length, 0);
});

Deno.test("getPageTree refreshes, initializes and sends Webflow's required args", async () => {
  const r = await run("getPageTree", { pageId: "p1", depth: 2 }, {
    toolContent: () => ({
      content: [
        { type: "text", text: `[session_id issued]\nsession_id: ${SES}` },
        {
          type: "text",
          text: JSON.stringify({
            label: "tree",
            action: "get_all_elements",
            result: { root: 1 },
          }),
        },
      ],
    }),
  });
  assertEquals(r.error, null);
  assertEquals(r.tokenForms[0].grant_type, "refresh_token");
  assertEquals(r.tokenForms[0].resource, g.mcpUrl);
  assertEquals(r.rpcs.map((x) => x.method), [
    "initialize",
    "notifications/initialized",
    "tools/call",
  ]);
  const call = r.rpcs[2];
  assertEquals(call.headers.get("authorization"), "Bearer at-1");
  assertEquals(call.headers.get("mcp-session-id"), "transport-1");
  const args = call.params.arguments as Record<string, unknown>;
  assertEquals(call.params.name, "data_element_tool");
  assertEquals(args.siteId, "site1");
  assertEquals(args.pageId, "p1");
  assertEquals(args.session_id, "start");
  assertEquals(args.agent_id, g.agentId);
  assert(String(args.context).split(" ").length >= 15);
  assertEquals(args.actions, [{
    label: "tree",
    get_all_elements: { depth: 2 },
  }]);
  assertEquals(r.secrets, []);
  assertEquals(r.writes[0].spec, "lookup");
  assertEquals(r.writes[0].data.result, [{
    label: "tree",
    action: "get_all_elements",
    result: { root: 1 },
  }]);
});

Deno.test("a rotated refresh token is written to the credential vault", async () => {
  const r = await run("getPageTree", { pageId: "p1" }, { rotateTo: "rt-new" });
  assertEquals(r.error, null);
  assertEquals(r.secrets, [{
    vault: "webflow-mcp",
    key: "webflow-mcp-refresh-token",
    value: "rt-new",
  }]);
  assert(!r.logs.join("\n").includes("rt-new"));
});

Deno.test("tool calls over SSE are parsed", async () => {
  const r = await run("queryElements", {
    pageId: "p1",
    queries: [{ label: "rt", element_filter: { type: "RichText" } }],
  }, { sse: true });
  assertEquals(r.error, null);
  assertEquals(r.writes[0].data.action, "query_elements");
});

Deno.test("a failed write action is recorded, then the method fails", async () => {
  const r = await run("buildElements", {
    pageId: "p1",
    actions: [{
      build_label: "hero",
      parent_element_id: { component: "c", element: "e" },
      creation_position: "append",
      element_schema: { type: "Section" },
    }],
  }, {
    toolContent: () => ({
      content: [{
        type: "text",
        text: JSON.stringify({
          label: "hero",
          error: { message: "Parent cannot have children" },
        }),
      }],
    }),
  });
  assert(String(r.error).includes("Parent cannot have children"));
  assertEquals(r.writes.length, 1);
  assertEquals(r.writes[0].spec, "change");
  assertEquals(r.writes[0].data.errors, ["hero: Parent cannot have children"]);
});

Deno.test("createPage defaults to a draft and targets the site", async () => {
  const r = await run("createPage", { title: "Test", slug: "wf-test" });
  assertEquals(r.error, null);
  const args = r.rpcs[2].params.arguments as Record<string, unknown>;
  assertEquals(args.siteId, undefined);
  assertEquals(args.actions, [{
    label: "wf-test",
    create_page: {
      site_id: "site1",
      title: "Test",
      slug: "wf-test",
      draft: true,
    },
  }]);
});

Deno.test("editElements refuses remove_element and multi-action entries", async () => {
  const r = await run("editElements", {
    pageId: "p1",
    actions: [{
      label: "x",
      remove_element: { id: { component: "c", element: "e" } },
    }],
  });
  assert(String(r.error).includes("must carry exactly one of"));
  assertEquals(r.rpcs.length, 0);
});

Deno.test("setElementSettings passes CMS bindings through", async () => {
  const r = await run("setElementSettings", {
    pageId: "p1",
    operations: [{
      label: "bind",
      element_id: { component: "c", element: "e" },
      settings: [{
        key: "richText",
        binding: { source_type: "cms", collection_id: "col", field_id: "f" },
      }],
    }],
  });
  assertEquals(r.error, null);
  const args = r.rpcs[2].params.arguments as Record<string, unknown>;
  assertEquals(args.actions, [{
    label: "settings",
    set_settings: {
      operations: [{
        label: "bind",
        element_id: { component: "c", element: "e" },
        settings: [{
          key: "richText",
          binding: { source_type: "cms", collection_id: "col", field_id: "f" },
        }],
      }],
    },
  }]);
});

Deno.test("updateStyle needs something to change", async () => {
  const r = await run("updateStyle", { pageId: "p1", styleName: "hero" });
  assert(String(r.error).includes("Pass properties"));
});

Deno.test("listTools records the catalog and fails when a required tool is gone", async () => {
  const ok = await run("listTools", {}, { rotateTo: null });
  assertEquals(ok.error, null);
  assertEquals(ok.writes[0].data.serverVersion, "9.9.9");
  assertEquals(ok.writes[0].data.missingRequiredTools, []);
  assertEquals(ok.writes[0].data.refreshTokenRotated, false);

  const gone = await run("listTools", {}, {
    tools: REQUIRED_TOOLS.filter((t) => t !== "data_style_tool"),
  });
  assert(String(gone.error).includes("data_style_tool"));
  assertEquals(gone.writes[0].data.missingRequiredTools, ["data_style_tool"]);
});

Deno.test("connect surfaces a failed vault write after rotation", async () => {
  const server = mockServer({ rotateTo: "rt-new" });
  try {
    const m = model.methods.getPageTree as unknown as AnyMethod;
    await assertRejects(
      () =>
        m.execute(m.arguments.parse({ pageId: "p1" }), {
          globalArgs: g,
          methodName: "getPageTree",
          logger: { info: () => {} },
          writeResource: () => Promise.resolve({}),
          secretWriter: () => Promise.reject(new Error("vault offline")),
        }),
      Error,
      "must be re-run",
    );
  } finally {
    server.restore();
  }
});

Deno.test("actionErrors finds failures at any depth and in text", () => {
  const errs = (blocks: unknown[], isError = false) =>
    actionErrors({ blocks, isError });
  assertEquals(
    errs([{ label: "a", result: { status: "failed", message: "nope" } }]),
    ["a: nope"],
  );
  assertEquals(
    errs([{
      label: "b",
      result: { data: [{ success: false, message: "x" }] },
    }]),
    ["b: x"],
  );
  assertEquals(errs(['oops {"status": "error"} trailing']).length, 1);
  assertEquals(errs(["Informational note only"]), []);
  assertEquals(errs(["Informational note only"], true).length, 1);
  assertEquals(
    errs([{ label: "ok", result: [{ status: "success" }] }]),
    [],
  );
});

Deno.test("a write error mixed with prose and session notes still fails the method", async () => {
  const r = await run("buildElements", {
    pageId: "p1",
    actions: [{
      build_label: "hero",
      parent_element_id: { component: "c", element: "e" },
      creation_position: "append",
      element_schema: { type: "Section" },
    }],
  }, {
    toolContent: () => ({
      content: [{
        type: "text",
        text: `[session_id issued]\nsession_id: ${SES}\n` +
          '{"label":"hero","error":{"message":"bad parent"}}\nNote: see guide',
      }],
    }),
  });
  assert(String(r.error).includes("bad parent"));
  assertEquals(r.writes[0].data.errors, ["hero: bad parent"]);
});

Deno.test("an invalid_grant refresh says to re-run login", async () => {
  const r = await run("getPageTree", { pageId: "p1" }, {
    tokenError: "invalid_grant",
  });
  assert(String(r.error).includes("Re-run the `login` method"));
  assertEquals(r.rpcs.length, 0);
});

Deno.test("a failed rotation write lets the work finish, then fails", async () => {
  const server = mockServer({ rotateTo: "rt-new" });
  const writes: unknown[] = [];
  let attempts = 0;
  try {
    const m = model.methods.getPageTree as unknown as AnyMethod;
    await assertRejects(
      () =>
        m.execute(m.arguments.parse({ pageId: "p1" }), {
          globalArgs: g,
          methodName: "getPageTree",
          logger: { info: () => {} },
          writeResource: (_s: string, _i: string, d: unknown) => {
            writes.push(d);
            return Promise.resolve({});
          },
          secretWriter: () => {
            attempts++;
            return Promise.reject(new Error("vault offline"));
          },
        }),
      Error,
      "must be re-run",
    );
    assertEquals(attempts, 3);
    assertEquals(writes.length, 1);
    assert(server.rpcs.some((x) => x.method === "tools/call"));
  } finally {
    server.restore();
  }
});

Deno.test("a failing method still reports the stale token after a failed rotation write", async () => {
  const server = mockServer({ rotateTo: "rt-new" });
  try {
    const m = model.methods.getPageTree as unknown as AnyMethod;
    const err = await assertRejects(
      () =>
        m.execute(m.arguments.parse({ pageId: "p1" }), {
          globalArgs: g,
          methodName: "getPageTree",
          logger: { info: () => {} },
          writeResource: () => Promise.reject(new Error("datastore full")),
          secretWriter: () => Promise.reject(new Error("vault offline")),
        }),
      Error,
    );
    // Both the work's own failure and the stale-token instruction survive.
    assert(err.message.includes("datastore full"), err.message);
    assert(err.message.includes("must be re-run"), err.message);
  } finally {
    server.restore();
  }
});

Deno.test("withStaleTokenNote leaves errors alone when nothing went stale", () => {
  const base = new Error("boom");
  assertEquals(withStaleTokenNote(base, null), base);
  const noted = withStaleTokenNote(base, new Error("login again")) as Error;
  assertEquals(noted.message, "boom. Also: login again");
  assertEquals(noted.cause, base);
});

Deno.test("the designer credentials check carries a label so it can be skipped", () => {
  const check = model.checks["webflow-designer-credentials"];
  assertEquals(check.labels, ["policy"]);
});

Deno.test("writeWithRetry recovers from a transient failure", async () => {
  let n = 0;
  const err = await writeWithRetry(
    () => (++n < 2 ? Promise.reject(new Error("blip")) : Promise.resolve()),
    "v",
    "k",
    "x",
    3,
    1,
  );
  assertEquals(err, null);
  assertEquals(n, 2);
});

Deno.test("lookups for different elements on one page do not overwrite", async () => {
  const a = await run("getElementSettings", {
    pageId: "p1",
    elementId: { component: "p1", element: "el-a" },
  });
  const b = await run("getElementSettings", {
    pageId: "p1",
    elementId: { component: "p1", element: "el-b" },
  });
  assertEquals(a.writes[0].instance, "getelementsettings-el-a");
  assertEquals(b.writes[0].instance, "getelementsettings-el-b");
  assertEquals(a.writes[0].data.truncated, false);
});

Deno.test("isTruncated flags groups that matched more than they returned", () => {
  assertEquals(isTruncated([{ total_matches: 3, matches: [1, 2] }]), true);
  assertEquals(
    isTruncated([{ data: [{ total_matches: 2, matches: [1, 2] }] }]),
    false,
  );
});

Deno.test("OAuth endpoints and mcpUrl must be https in the server's domain", () => {
  assertTrustedEndpoint("https://auth.example.com/token", g.mcpUrl);
  let threw = 0;
  for (
    const bad of ["http://mcp.example.com/token", "https://evil.test/token"]
  ) {
    try {
      assertTrustedEndpoint(bad, g.mcpUrl);
    } catch {
      threw++;
    }
  }
  assertEquals(threw, 2);
  assertEquals(
    DesignerGlobalArgsSchema.safeParse({
      siteId: "s",
      credentialVault: "v",
      mcpUrl: "http://mcp.example.com/mcp",
    }).success,
    false,
  );
  assertEquals(
    DesignerGlobalArgsSchema.safeParse({ siteId: "s", credentialVault: "-x" })
      .success,
    false,
  );
});

Deno.test("login listener ignores stray requests and returns the matching code", async () => {
  const port = 48000 + Math.floor(Math.random() * 1000);
  const ac = new AbortController();
  const pending = awaitAuthorizationCode(port, "good", ac.signal);
  const stray = await fetch(
    `http://127.0.0.1:${port}/callback?state=bad&code=x`,
  );
  assertEquals(stray.status, 400);
  await stray.body?.cancel();
  const ok = await fetch(
    `http://127.0.0.1:${port}/callback?state=good&code=c1`,
  );
  await ok.body?.cancel();
  assertEquals(await pending, "c1");
});

Deno.test("login listener rejects at once on an aborted signal and on a busy port", async () => {
  const ac = new AbortController();
  ac.abort();
  await assertRejects(
    () => awaitAuthorizationCode(48999, "s", ac.signal),
    Error,
    "cancelled",
  );
  const port = 47000 + Math.floor(Math.random() * 1000);
  const busy = Deno.listen({ hostname: "127.0.0.1", port });
  try {
    await assertRejects(
      () => awaitAuthorizationCode(port, "s", new AbortController().signal),
      Error,
      "in use",
    );
  } finally {
    busy.close();
  }
});

Deno.test("login listener times out", async () => {
  const port = 46000 + Math.floor(Math.random() * 1000);
  await assertRejects(
    () => awaitAuthorizationCode(port, "s", AbortSignal.timeout(50)),
    Error,
    "Timed out",
  );
});

Deno.test("swampSecretWriter validates names and reports a failing CLI", async () => {
  await assertRejects(
    () => swampSecretWriter("true", undefined)("-v", "k", "x"),
    Error,
    "invalid name",
  );
  await swampSecretWriter("true", undefined)("vault", "key", "secret");
  await assertRejects(
    () => swampSecretWriter("false", undefined)("vault", "key", "secret"),
    Error,
    "exited 1",
  );
});

Deno.test("actionWarnings reports warnings and partial_success without failing", () => {
  const result = {
    blocks: [[{
      build_label: "hero",
      status: "partial_success",
      message: "WHTML element inserted",
      data: {
        warnings: [{
          code: "missing_font",
          message: 'Font "Figtree" could not be installed or is unavailable',
        }],
      },
    }]],
    isError: false,
  };
  assertEquals(actionErrors(result), []);
  assertEquals(actionWarnings(result), [
    'hero: [missing_font] Font "Figtree" could not be installed or is unavailable',
  ]);
  assertEquals(
    actionWarnings({
      blocks: [{ label: "x", status: "partial_success", message: "half" }],
      isError: false,
    }),
    ["x: partial_success: half"],
  );
  assertEquals(
    actionWarnings({
      blocks: [{ label: "ok", status: "success" }],
      isError: false,
    }),
    [],
  );
});

Deno.test("unsupportedMediaQueries accepts only Webflow breakpoints", () => {
  assertEquals(
    unsupportedMediaQueries(
      "@media screen and (max-width: 991px){.a{b:c}}@media screen and (min-width:1440px){.a{b:c}}",
    ),
    [],
  );
  assertEquals(
    unsupportedMediaQueries(
      "@media (max-width: 991px){.a{b:c}}@media screen and (max-width: 800px){.a{b:c}}",
    ),
    ["(max-width: 991px)", "screen and (max-width: 800px)"],
  );
});

Deno.test("insertHtml rejects an unsupported media query before calling Webflow", async () => {
  const r = await run("insertHtml", {
    pageId: "p1",
    actions: [{
      build_label: "hero",
      parent_element_id: { component: "c", element: "e" },
      creation_position: "append",
      html: '<section class="h"></section>',
      css: ".h{padding:1px}@media (max-width: 991px){.h{padding:0}}",
    }],
  });
  assert(
    String(r.error).includes(
      "Rejected before sending: hero: @media (max-width: 991px)",
    ),
  );
  assertEquals(r.rpcs.length, 0);
  assertEquals(r.tokenForms.length, 0);
});

Deno.test("a partial_success write records its warnings and still succeeds", async () => {
  const r = await run("insertHtml", {
    pageId: "p1",
    actions: [{
      build_label: "hero",
      parent_element_id: { component: "c", element: "e" },
      creation_position: "append",
      html: "<section></section>",
      css: "@media screen and (max-width: 767px){.h{padding:0}}",
    }],
  }, {
    toolContent: () => ({
      content: [{
        type: "text",
        text: JSON.stringify([{
          build_label: "hero",
          status: "partial_success",
          data: {
            warnings: [{
              code: "missing_font",
              message: "Figtree unavailable",
            }],
          },
        }]),
      }],
    }),
  });
  assertEquals(r.error, null);
  assertEquals(r.writes[0].data.errors, []);
  assertEquals(r.writes[0].data.warnings, [
    "hero: [missing_font] Figtree unavailable",
  ]);
  assert(r.logs.some((l) => l.includes("Webflow warning")));
});

Deno.test("canonicalizeMediaQueries fixes harmless variants and skips comments", () => {
  const { css, unsupported } = canonicalizeMediaQueries(
    "@media(max-width:991px){.a{b:c}}" +
      "@MEDIA SCREEN AND ( MAX-WIDTH : 767px ){.a{b:c}}" +
      "@media screen and(min-width:1440px){.a{b:c}}" +
      "/* @media (max-width: 900px) { */.z{b:c}",
  );
  assertEquals(unsupported, ["(max-width:991px)"]);
  assert(css.includes("@media screen and (max-width: 767px){"));
  assert(css.includes("@media screen and (min-width: 1440px){"));
  assert(!css.includes("900px"));
});

Deno.test("insertHtml sends the canonical media query form", async () => {
  const r = await run("insertHtml", {
    pageId: "p1",
    actions: [{
      build_label: "hero",
      parent_element_id: { component: "c", element: "e" },
      creation_position: "append",
      html: "<section></section>",
      css: ".h{padding:1px}@media SCREEN and(max-width:479px){.h{padding:0}}",
    }],
  });
  assertEquals(r.error, null);
  const sent = (r.rpcs[2].params.arguments as { actions: { css: string }[] })
    .actions[0].css;
  assertEquals(
    sent,
    ".h{padding:1px}@media screen and (max-width: 479px){.h{padding:0}}",
  );
});

Deno.test("a bypass attempt with @media( and no screen keyword is still caught", async () => {
  const r = await run("insertHtml", {
    pageId: "p1",
    actions: [{
      build_label: "hero",
      parent_element_id: { component: "c", element: "e" },
      creation_position: "append",
      html: "<section></section>",
      css: "@MEDIA(max-width: 800px){.h{padding:0}}",
    }],
  });
  assert(String(r.error).includes("Rejected before sending"));
  assertEquals(r.rpcs.length, 0);
});
