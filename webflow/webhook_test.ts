import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { model } from "./webhook.ts";
import { urlDigest } from "./_client.ts";
import type { WebflowGlobalArgs } from "./_client.ts";

const g: WebflowGlobalArgs = {
  token: "test-key",
  baseUrl: "https://api.example.com/v2",
};

interface Call {
  method: string;
  path: string;
  body: unknown;
  /** Query string, kept off the object so exact-call assertions stay short. */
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

const hooks = [
  {
    id: "w1",
    triggerType: "form_submission",
    url: "https://hooks.example.com/forms",
    filter: { name: "Contact" },
  },
  {
    id: "w2",
    triggerType: "site_publish",
    url: "https://hooks.example.com/publish",
    filter: null,
  },
];

function api(extra?: (c: Call) => Reply | undefined) {
  return (c: Call): Reply => {
    const r = extra?.(c);
    if (r) return r;
    if (c.method === "GET" && c.path === "/v2/sites/s1/webhooks") {
      return {
        status: 200,
        body: {
          webhooks: hooks,
          pagination: { limit: 100, offset: 0, total: 2 },
        },
      };
    }
    if (c.method === "GET" && c.path === "/v2/webhooks/w2") {
      return { status: 200, body: hooks[1] };
    }
    if (c.method === "GET" && c.path.startsWith("/v2/webhooks/")) {
      return { status: 404, body: { message: "not found" } };
    }
    return {
      status: 500,
      body: { message: `unexpected ${c.method} ${c.path}` },
    };
  };
}

Deno.test("list stores each webhook by id", async () => {
  const { writes } = await run("list", { siteId: "s1" }, api());
  assertEquals(writes.map((w) => w.instance), ["w1", "w2"]);
});

Deno.test("get stores one webhook", async () => {
  const { calls, writes } = await run("get", { webhookId: "w2" }, api());
  assertEquals(calls[0].path, "/v2/webhooks/w2");
  assertEquals(writes[0].data.triggerType, "site_publish");
});

Deno.test("create is a dry run by default", async () => {
  const { calls, writes } = await run(
    "create",
    {
      siteId: "s1",
      triggerType: "collection_item_changed",
      url: "https://hooks.example.com/cms",
    },
    api(),
  );
  assertEquals(writesOnly(calls), []);
  assertEquals(writes[0].spec, "change");
  assertEquals(writes[0].data.dryRun, true);
  assertEquals(
    (writes[0].data.request as { body: unknown }).body,
    {
      triggerType: "collection_item_changed",
      urlHost: "hooks.example.com",
      urlDigest: await urlDigest("https://hooks.example.com/cms"),
    },
  );
});

Deno.test("create returns an existing identical registration", async () => {
  const { calls, writes } = await run(
    "create",
    {
      siteId: "s1",
      triggerType: "form_submission",
      url: "https://hooks.example.com/forms",
      filter: { name: "Contact" },
      dryRun: false,
    },
    api(),
  );
  assertEquals(writesOnly(calls), []);
  assertEquals(writes.find((w) => w.spec === "webhook")?.instance, "w1");
});

Deno.test("a different form filter is not treated as a duplicate", async () => {
  const { calls } = await run(
    "create",
    {
      siteId: "s1",
      triggerType: "form_submission",
      url: "https://hooks.example.com/forms",
      filter: { name: "Quote" },
      dryRun: false,
    },
    api((c) =>
      c.method === "POST"
        ? {
          status: 201,
          body: {
            id: "w3",
            triggerType: "form_submission",
            url: "https://hooks.example.com/forms",
          },
        }
        : undefined
    ),
  );
  assertEquals(writesOnly(calls).length, 1);
  assertEquals(writesOnly(calls)[0].body, {
    triggerType: "form_submission",
    url: "https://hooks.example.com/forms",
    filter: { name: "Quote" },
  });
});

Deno.test("create rejects http urls, unknown triggers and misplaced filters", () => {
  const args = method("create").arguments;
  const base = { siteId: "s1", url: "https://h.example.com/x" };
  assertEquals(
    args.safeParse({ ...base, triggerType: "site_publish" }).success,
    true,
  );
  assertEquals(
    args.safeParse({
      ...base,
      triggerType: "site_publish",
      url: "http://h.example.com",
    }).success,
    false,
  );
  assertEquals(
    args.safeParse({ ...base, triggerType: "memberships_user_account_added" })
      .success,
    false,
  );
  assertEquals(
    args.safeParse({
      ...base,
      triggerType: "site_publish",
      filter: { name: "Contact" },
    }).success,
    false,
  );
});

Deno.test("remove verifies the webhook exists before deleting", async () => {
  const { calls } = await run(
    "remove",
    { webhookId: "gone", dryRun: false },
    api(),
    "404",
  );
  assertEquals(writesOnly(calls), []);
});

Deno.test("remove dry run records the registration it would delete", async () => {
  const { calls, writes } = await run("remove", { webhookId: "w2" }, api());
  assertEquals(writesOnly(calls), []);
  assertEquals(writes[0].data.before, {
    id: "w2",
    triggerType: "site_publish",
    urlHost: "hooks.example.com",
    urlDigest: await urlDigest("https://hooks.example.com/publish"),
    filter: null,
  });
});

Deno.test("the full receiver url is never stored, in resources or records", async () => {
  const secretUrl = "https://hooks.example.com/cms?token=secret123";
  const { writes } = await run(
    "create",
    {
      siteId: "s1",
      triggerType: "collection_item_changed",
      url: secretUrl,
      dryRun: false,
    },
    api((c) =>
      c.method === "POST"
        ? {
          status: 201,
          body: {
            id: "w9",
            triggerType: "collection_item_changed",
            url: secretUrl,
          },
        }
        : undefined
    ),
  );
  assertEquals(writes.map((w) => w.spec).sort(), ["change", "webhook"]);
  for (const w of writes) {
    assertEquals(JSON.stringify(w.data).includes("secret123"), false, w.spec);
  }
  const stored = writes.find((w) => w.spec === "webhook")!.data;
  assertEquals(stored.urlHost, "hooks.example.com");
  assertEquals(stored.urlDigest, await urlDigest(secretUrl));
  assertEquals("url" in stored, false);
});

Deno.test("list stores host and digest, not the url", async () => {
  const { writes } = await run("list", { siteId: "s1" }, api());
  assertEquals("url" in writes[0].data, false);
  assertEquals(writes[0].data.urlHost, "hooks.example.com");
});

Deno.test("create marks the url argument sensitive", () => {
  const url = method("create").arguments.shape.url;
  assertEquals(url.meta()?.sensitive, true);
});

Deno.test("list pages past 100 webhooks", async () => {
  const many = Array.from({ length: 150 }, (_, i) => ({
    id: `h${i}`,
    triggerType: "site_publish",
    url: `https://hooks.example.com/${i}`,
  }));
  const { calls, writes } = await run(
    "list",
    { siteId: "s1" },
    (c) => {
      const offset = Number(
        new URLSearchParams(c.search).get("offset") ?? 0,
      );
      return {
        status: 200,
        body: {
          webhooks: many.slice(offset, offset + 100),
          pagination: { limit: 100, offset, total: 150 },
        },
      };
    },
  );
  assertEquals(calls.length, 2);
  assertEquals(writes.length, 150);
});

Deno.test("remove with dryRun false deletes the webhook", async () => {
  const { calls, writes, deleted } = await run(
    "remove",
    { webhookId: "w2", dryRun: false },
    api((c) => c.method === "DELETE" ? { status: 204, body: null } : undefined),
  );
  assertEquals(writesOnly(calls), [
    { method: "DELETE", path: "/v2/webhooks/w2", body: null },
  ]);
  assertEquals(writes[0].data.applied, true);
  assertEquals(deleted, ["w2"]);
});

Deno.test("create refuses to act on an incomplete webhook list", async () => {
  const { calls } = await run(
    "create",
    {
      siteId: "s1",
      triggerType: "site_publish",
      url: "https://hooks.example.com/new",
      dryRun: false,
    },
    () => ({
      status: 200,
      body: { webhooks: hooks, pagination: { limit: 2, offset: 0, total: 9 } },
    }),
    "incomplete list",
  );
  assertEquals(writesOnly(calls), []);
});

Deno.test("webhook urls never appear in change record names", async () => {
  const { writes } = await run(
    "create",
    {
      siteId: "s1",
      triggerType: "collection_item_changed",
      url: "https://hooks.example.com/cms?token=secret123",
    },
    api(),
  );
  assertEquals(writes[0].instance.includes("secret123"), false);
  assertEquals(writes[0].instance.includes("hooks"), false);
});

Deno.test("create change records are named per site", async () => {
  const empty = () => ({ status: 200, body: { webhooks: [] } });
  const args = {
    triggerType: "site_publish",
    url: "https://hooks.example.com/publish",
  };
  const a = await run("create", { ...args, siteId: "s1" }, empty);
  const b = await run("create", { ...args, siteId: "s2" }, empty);
  assertEquals(
    a.writes[0].instance.startsWith("create-s1-site-publish-"),
    true,
  );
  assertEquals(
    b.writes[0].instance.startsWith("create-s2-site-publish-"),
    true,
  );
});
