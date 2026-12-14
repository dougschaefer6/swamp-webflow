import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { model } from "./redirect.ts";
import type { WebflowGlobalArgs } from "./_client.ts";

const g: WebflowGlobalArgs = {
  token: "test-key",
  baseUrl: "https://api.example.com/v2",
};

interface Call {
  method: string;
  path: string;
  body: unknown;
  /** Query string, non-enumerable so exact-call assertions stay short. */
  search?: string;
}

type Write = { spec: string; instance: string; data: Record<string, unknown> };
type Reply = { status: number; body: unknown };

// deno-lint-ignore no-explicit-any
type AnyMethod = { arguments: any; execute: (a: any, c: any) => Promise<any> };

function method(name: keyof typeof model.methods): AnyMethod {
  return model.methods[name] as unknown as AnyMethod;
}

/** Run a method against a fake fetch; `expectError` asserts a rejection. */
async function run(
  name: keyof typeof model.methods,
  rawArgs: Record<string, unknown>,
  handler: (call: Call) => Reply,
  expectError?: string,
) {
  const calls: Call[] = [];
  const writes: Write[] = [];
  const deleted: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input.toString());
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    };
    Object.defineProperty(call, "search", {
      value: url.search,
      enumerable: false,
    });
    calls.push(call);
    const reply = handler(call);
    return Promise.resolve(
      new Response(
        reply.status === 204 ? null : JSON.stringify(reply.body),
        { status: reply.status },
      ),
    );
  }) as typeof fetch;
  const context = {
    globalArgs: g,
    logger: { info: () => {} },
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => {
      writes.push({ spec, instance, data });
      return Promise.resolve({ spec, instance });
    },
    deleteResource: (instance: string) => {
      deleted.push(instance);
      return Promise.resolve();
    },
  };
  try {
    const m = method(name);
    const exec = () => m.execute(m.arguments.parse(rawArgs), context);
    if (expectError !== undefined) {
      await assertRejects(exec, Error, expectError);
    } else {
      await exec();
    }
    return { calls, writes, deleted };
  } finally {
    globalThis.fetch = original;
  }
}

const writesOnly = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

const rules = [
  { id: "r1", fromUrl: "/old", toUrl: "/new" },
  { id: "r2", fromUrl: "/a", toUrl: "https://example.com/b" },
];

function site(extra?: (c: Call) => Reply | undefined) {
  return (c: Call): Reply => {
    const r = extra?.(c);
    if (r) return r;
    if (c.method === "GET" && c.path === "/v2/sites/s1/redirects") {
      return {
        status: 200,
        body: {
          redirects: rules,
          pagination: { limit: 100, offset: 0, total: 2 },
        },
      };
    }
    return {
      status: 500,
      body: { message: `unexpected ${c.method} ${c.path}` },
    };
  };
}

Deno.test("list stores every redirect by id", async () => {
  const { calls, writes } = await run("list", { siteId: "s1" }, site());
  assertEquals(calls.length, 1);
  assertEquals(writes.map((w) => [w.spec, w.instance]), [
    ["redirect", "r1"],
    ["redirect", "r2"],
  ]);
});

Deno.test("list fails when Webflow reports more rules than it returned", async () => {
  const { writes } = await run(
    "list",
    { siteId: "s1" },
    () => ({
      status: 200,
      body: { redirects: rules, pagination: { limit: 2, offset: 0, total: 5 } },
    }),
    "incomplete",
  );
  assertEquals(writes.length, 0);
});

Deno.test("create is a dry run by default and sends no write", async () => {
  const { calls, writes } = await run(
    "create",
    { siteId: "s1", fromUrl: "/x", toUrl: "/y" },
    site(),
  );
  assertEquals(writesOnly(calls), []);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].spec, "change");
  assertEquals(writes[0].data.dryRun, true);
  assertEquals(writes[0].data.request, {
    method: "POST",
    path: "/sites/s1/redirects",
    body: { fromUrl: "/x", toUrl: "/y" },
  });
});

Deno.test("create with dryRun false posts the rule and stores it", async () => {
  const { calls, writes } = await run(
    "create",
    { siteId: "s1", fromUrl: "/x", toUrl: "/y", dryRun: false },
    site((c) =>
      c.method === "POST"
        ? { status: 200, body: { id: "r3", fromUrl: "/x", toUrl: "/y" } }
        : undefined
    ),
  );
  assertEquals(writesOnly(calls).map((c) => c.method), ["POST"]);
  assertEquals(writes.map((w) => w.spec), ["change", "redirect"]);
  assertEquals(writes[1].instance, "r3");
});

Deno.test("create returns the existing identical rule without posting", async () => {
  const { calls, writes } = await run(
    "create",
    { siteId: "s1", fromUrl: "/old", toUrl: "/new", dryRun: false },
    site(),
  );
  assertEquals(writesOnly(calls), []);
  assertEquals(writes.map((w) => w.spec), ["change", "redirect"]);
  assertEquals(writes[0].data.applied, false);
});

Deno.test("create refuses a fromUrl that already redirects elsewhere", async () => {
  const { calls } = await run(
    "create",
    { siteId: "s1", fromUrl: "/old", toUrl: "/other", dryRun: false },
    site(),
    "use update",
  );
  assertEquals(writesOnly(calls), []);
});

Deno.test("create validates paths", () => {
  const args = method("create").arguments;
  assertEquals(
    args.safeParse({ siteId: "s", fromUrl: "old", toUrl: "/n" }).success,
    false,
  );
  assertEquals(
    args.safeParse({ siteId: "s", fromUrl: "/o", toUrl: "ftp://x" }).success,
    false,
  );
});

Deno.test("update and delete verify the rule id before any write", async () => {
  const base = { siteId: "s1", redirectId: "nope", dryRun: false };
  for (
    const [name, args] of [
      ["update", { ...base, toUrl: "/z" }],
      ["delete", base],
    ] as const
  ) {
    const { calls } = await run(name, args, site(), "is not on site");
    assertEquals(writesOnly(calls), []);
  }
});

Deno.test("delete dry run records the rule it would remove", async () => {
  const { calls, writes, deleted } = await run(
    "delete",
    { siteId: "s1", redirectId: "r1" },
    site(),
  );
  assertEquals(writesOnly(calls), []);
  assertEquals(writes[0].data.before, rules[0]);
  assertEquals(writes[0].data.dryRun, true);
  assertEquals(deleted, []);
});

Deno.test("delete with dryRun false sends DELETE to the rule path", async () => {
  const { calls, writes, deleted } = await run(
    "delete",
    { siteId: "s1", redirectId: "r1", dryRun: false },
    site((c) =>
      c.method === "DELETE"
        ? { status: 200, body: { redirects: [] } }
        : undefined
    ),
  );
  assertEquals(writesOnly(calls), [
    { method: "DELETE", path: "/v2/sites/s1/redirects/r1", body: null },
  ]);
  assertEquals(writes[0].data.applied, true);
  assertEquals(deleted, ["r1"]);
});

Deno.test("update with dryRun false patches only the given fields", async () => {
  const { calls, writes } = await run(
    "update",
    { siteId: "s1", redirectId: "r1", toUrl: "/newer", dryRun: false },
    site((c) =>
      c.method === "PATCH"
        ? { status: 200, body: { id: "r1", fromUrl: "/old", toUrl: "/newer" } }
        : undefined
    ),
  );
  assertEquals(writesOnly(calls)[0].body, { toUrl: "/newer" });
  assertEquals(writes[1].data.toUrl, "/newer");
});

Deno.test("writes refuse to act on an incomplete redirect list", async () => {
  const truncated = () => ({
    status: 200,
    body: { redirects: rules, pagination: { limit: 2, offset: 0, total: 9 } },
  });
  for (
    const [name, args] of [
      ["create", { siteId: "s1", fromUrl: "/x", toUrl: "/y", dryRun: false }],
      ["delete", { siteId: "s1", redirectId: "r1", dryRun: false }],
    ] as const
  ) {
    const { calls } = await run(name, args, truncated, "incomplete list");
    assertEquals(writesOnly(calls), []);
  }
});

Deno.test("list pages past 100 redirects", async () => {
  const many = Array.from({ length: 230 }, (_, i) => ({
    id: `r${i}`,
    fromUrl: `/old-${i}`,
    toUrl: `/new-${i}`,
  }));
  const { calls, writes } = await run(
    "list",
    { siteId: "s1" },
    (c) => {
      const offset = Number(new URLSearchParams(c.search).get("offset") ?? 0);
      return {
        status: 200,
        body: {
          redirects: many.slice(offset, offset + 100),
          pagination: { limit: 100, offset, total: 230 },
        },
      };
    },
  );
  assertEquals(calls.length, 3);
  assertEquals(writes.length, 230);
  // Only the declared fields are stored.
  assertEquals(Object.keys(writes[0].data).sort(), ["fromUrl", "id", "toUrl"]);
});

Deno.test("create change records are named per site and per exact fromUrl", async () => {
  const empty = () => ({
    status: 200,
    body: { redirects: [], pagination: { total: 0 } },
  });
  const names: string[] = [];
  for (
    const [siteId, fromUrl] of [
      ["s1", "/old-page"],
      ["s2", "/old-page"],
      ["s1", "/Old_Page"],
    ]
  ) {
    const { writes } = await run(
      "create",
      { siteId, fromUrl, toUrl: "/new" },
      empty,
    );
    names.push(writes[0].instance);
  }
  assertEquals(names[0].startsWith("create-s1-"), true);
  assertEquals(names[1].startsWith("create-s2-"), true);
  // sanitizeId folds these two paths together; the hash keeps them apart.
  assertEquals(new Set(names).size, 3);
});
