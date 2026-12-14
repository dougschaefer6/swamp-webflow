import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { itemInstanceName, model } from "./cms_item.ts";
import {
  retryAfterMs,
  webflowApi,
  webflowPaginated,
  webflowPaginatedResult,
} from "./_client.ts";
import type { WebflowGlobalArgs } from "./_client.ts";

const g: WebflowGlobalArgs = {
  token: "test-key",
  baseUrl: "https://api.example.com/v2",
};

interface Call {
  method: string;
  path: string;
  search: string;
  auth: string | null;
  body: unknown;
}

interface Reply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

/** Ordered log of fetches and logger.info calls, reset per `run`. */
const events: string[] = [];

/** Swap `globalThis.fetch` for a stub that records calls; returns restore. */
function mockFetch(handler: (call: Call) => Reply, calls: Call[]): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input.toString());
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname,
      search: url.search,
      auth: headers.get("authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    };
    calls.push(call);
    events.push(`fetch ${call.method} ${call.path}`);
    const reply = handler(call);
    return Promise.resolve(
      new Response(
        reply.status === 204 ? null : JSON.stringify(reply.body),
        { status: reply.status, headers: reply.headers },
      ),
    );
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

type Write = { spec: string; instance: string; data: Record<string, unknown> };

/** Instance names passed to deleteResource, in order. */
const deleted: string[] = [];

function fakeContext() {
  const writes: Write[] = [];
  deleted.length = 0;
  const context = {
    deleteResource: (instance: string) => {
      deleted.push(instance);
      return Promise.resolve();
    },
    globalArgs: g,
    logger: {
      info: (message: string, props?: Record<string, unknown>) => {
        events.push(`log ${message} ${JSON.stringify(props ?? {})}`);
      },
    },
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => {
      writes.push({ spec, instance, data });
      return Promise.resolve({ spec, instance });
    },
  };
  return { writes, context };
}

function item(id: string, slug: string): Record<string, unknown> {
  return {
    id,
    lastPublished: "2026-10-01T00:00:00.000Z",
    lastUpdated: "2026-10-01T00:00:00.000Z",
    createdOn: "2026-10-01T00:00:00.000Z",
    isArchived: false,
    isDraft: false,
    fieldData: { slug, name: slug },
  };
}

// deno-lint-ignore no-explicit-any
type AnyMethod = { arguments: any; execute: (a: any, c: any) => Promise<any> };
function method(name: keyof typeof model.methods): AnyMethod {
  return model.methods[name] as unknown as AnyMethod;
}

async function run(
  name: keyof typeof model.methods,
  rawArgs: Record<string, unknown>,
  handler: (call: Call) => Reply,
) {
  const calls: Call[] = [];
  events.length = 0;
  const restore = mockFetch(handler, calls);
  const { writes, context } = fakeContext();
  try {
    const m = method(name);
    const args = m.arguments.parse(rawArgs);
    const result = await m.execute(args, context);
    return { calls, writes, result };
  } finally {
    restore();
  }
}

Deno.test("listLive paginates /items/live and writes liveItem resources", async () => {
  const { calls, writes } = await run(
    "listLive",
    { collectionId: "col1" },
    (call) => {
      const offset = new URLSearchParams(call.search).get("offset");
      return offset === "0"
        ? {
          status: 200,
          body: {
            items: [item("a", "Alpha Post")],
            pagination: { total: 2, limit: 100, offset: 0 },
          },
        }
        : {
          status: 200,
          body: {
            items: [item("b", "beta")],
            pagination: { total: 2, limit: 100, offset: 100 },
          },
        };
    },
  );
  assertEquals(calls.length, 2);
  assertEquals(calls[0].path, "/v2/collections/col1/items/live");
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[0].auth, "Bearer test-key");
  assertEquals(writes.map((w) => [w.spec, w.instance]), [
    ["liveItem", "col1-alpha-post"],
    ["liveItem", "col1-beta"],
  ]);
});

Deno.test("getLive reads the live copy of one item", async () => {
  const { calls, writes } = await run(
    "getLive",
    { collectionId: "col1", itemId: "it1" },
    () => ({ status: 200, body: item("it1", "hello") }),
  );
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[0].path, "/v2/collections/col1/items/it1/live");
  assertEquals(writes[0].spec, "liveItem");
  assertEquals(writes[0].instance, "col1-hello");
});

Deno.test("createLive posts to /items/live after a clean slug lookup", async () => {
  const { calls, writes } = await run(
    "createLive",
    { collectionId: "col1", fieldData: { name: "New", slug: "new" } },
    (call) =>
      call.method === "GET"
        ? { status: 200, body: { items: [], pagination: { total: 0 } } }
        : { status: 202, body: item("n1", "new") },
  );
  assertEquals(calls.length, 2);
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[0].path, "/v2/collections/col1/items");
  assertEquals(new URLSearchParams(calls[0].search).get("slug"), "new");
  assertEquals(calls[1].method, "POST");
  assertEquals(calls[1].path, "/v2/collections/col1/items/live");
  assertEquals(calls[1].body, {
    fieldData: { name: "New", slug: "new" },
    isDraft: false,
  });
  assertEquals(writes[0].spec, "liveItem");
});

Deno.test("updateLive patches the live item", async () => {
  const { calls, writes } = await run(
    "updateLive",
    { collectionId: "col1", itemId: "it1", fieldData: { name: "Changed" } },
    () => ({ status: 200, body: item("it1", "hello") }),
  );
  assertEquals(calls[0].method, "PATCH");
  assertEquals(calls[0].path, "/v2/collections/col1/items/it1/live");
  assertEquals(calls[0].body, { fieldData: { name: "Changed" } });
  assertEquals(writes[0].spec, "liveItem");
});

Deno.test("unpublish sends DELETE /items/live with exactly the given ids", async () => {
  const { calls, writes, result } = await run(
    "unpublish",
    { collectionId: "col1", itemIds: ["a", "b"] },
    () => ({ status: 204, body: null }),
  );
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "DELETE");
  assertEquals(calls[0].path, "/v2/collections/col1/items/live");
  assertEquals(calls[0].body, { items: [{ id: "a" }, { id: "b" }] });
  assertEquals(writes.length, 1);
  assertEquals(writes[0].spec, "unpublishResult");
  assertEquals(writes[0].instance, "unpublish-col1");
  assertEquals(writes[0].data.unpublishedIds, ["a", "b"]);
  assertEquals(result.dataHandles.length, 1);
  assertEquals(result.data, undefined);
});

Deno.test("unpublish rejects an empty id list", () => {
  const m = method("unpublish");
  assertEquals(
    m.arguments.safeParse({ collectionId: "col1", itemIds: [] }).success,
    false,
  );
});

Deno.test("bulkUpdate patches /items and records an { items } response", async () => {
  const { calls, writes } = await run(
    "bulkUpdate",
    {
      collectionId: "col1",
      items: [
        { id: "a", fieldData: { name: "A2" } },
        { id: "b", fieldData: { name: "B2" }, isDraft: true },
      ],
    },
    () => ({
      status: 200,
      body: { items: [item("a", "a"), item("b", "b")] },
    }),
  );
  assertEquals(calls[0].method, "PATCH");
  assertEquals(calls[0].path, "/v2/collections/col1/items");
  assertEquals(calls[0].body, {
    items: [
      { id: "a", fieldData: { name: "A2" } },
      { id: "b", fieldData: { name: "B2" }, isDraft: true },
    ],
  });
  assertEquals(writes.map((w) => [w.spec, w.instance]), [
    ["item", "col1-a"],
    ["item", "col1-b"],
  ]);
});

Deno.test("bulkUpdate caps a request at 100 items", () => {
  const m = method("bulkUpdate");
  const items = Array.from({ length: 101 }, (_, i) => ({
    id: `i${i}`,
    fieldData: {},
  }));
  assertEquals(
    m.arguments.safeParse({ collectionId: "col1", items }).success,
    false,
  );
});

Deno.test("bulkCreate posts to /items/bulk with locales", async () => {
  const { calls, writes } = await run(
    "bulkCreate",
    {
      collectionId: "col1",
      items: [{ name: "One", slug: "one" }, { name: "Two", slug: "two" }],
      cmsLocaleIds: ["loc1", "loc2"],
    },
    (call) =>
      call.method === "GET"
        ? { status: 200, body: { items: [], pagination: { total: 0 } } }
        : {
          status: 202,
          body: { items: [item("1", "one"), item("2", "two")] },
        },
  );
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[1].method, "POST");
  assertEquals(calls[1].path, "/v2/collections/col1/items/bulk");
  assertEquals(calls[1].body, {
    isDraft: false,
    isArchived: false,
    fieldData: [{ name: "One", slug: "one" }, { name: "Two", slug: "two" }],
    cmsLocaleIds: ["loc1", "loc2"],
  });
  assertEquals(writes.map((w) => w.instance), ["col1-one", "col1-two"]);
});

Deno.test("bulkCreate handles a single-item response", async () => {
  const { calls, writes } = await run(
    "bulkCreate",
    { collectionId: "col1", items: [{ name: "Solo", slug: "solo" }] },
    (call) =>
      call.method === "GET"
        ? { status: 200, body: { items: [], pagination: { total: 0 } } }
        : { status: 202, body: item("s1", "solo") },
  );
  assertEquals(calls[1].body, {
    isDraft: false,
    isArchived: false,
    fieldData: { name: "Solo", slug: "solo" },
  });
  assertEquals(writes.map((w) => [w.spec, w.instance]), [[
    "item",
    "col1-solo",
  ]]);
});

Deno.test("batchDelete lists, sends { items: [{ id }] } for present ids and records the rest as not found", async () => {
  const { calls, writes, result } = await run(
    "batchDelete",
    { collectionId: "col1", itemIds: ["a", "b", "gone"] },
    (call) =>
      call.method === "GET"
        ? {
          status: 200,
          body: {
            items: [item("a", "alpha"), item("b", "beta"), item("c", "c")],
            pagination: { total: 3 },
          },
        }
        : { status: 204, body: null },
  );
  assertEquals(calls.map((c) => c.method), ["GET", "DELETE"]);
  assertEquals(calls[0].path, "/v2/collections/col1/items");
  assertEquals(calls[1].path, "/v2/collections/col1/items");
  assertEquals(calls[1].body, { items: [{ id: "a" }, { id: "b" }] });
  assertEquals(writes[0].spec, "deleteResult");
  assertEquals(writes[0].instance, "batch-delete-col1");
  assertEquals(writes[0].data.itemIds, ["a", "b"]);
  assertEquals(writes[0].data.notFoundIds, ["gone"]);
  assertEquals(deleted, ["col1-alpha", "col1-beta"]);
  assertEquals(result.dataHandles.length, 1);
});

Deno.test("batchDelete sends no DELETE when none of the ids exist", async () => {
  const { calls, writes } = await run(
    "batchDelete",
    { collectionId: "col1", itemIds: ["x", "y"] },
    () => ({ status: 200, body: { items: [], pagination: { total: 0 } } }),
  );
  assertEquals(calls.map((c) => c.method), ["GET"]);
  assertEquals(writes[0].data.itemIds, []);
  assertEquals(writes[0].data.notFoundIds, ["x", "y"]);
  assertEquals(deleted, []);
});

Deno.test("delete reads the item, deletes it and drops its stored record", async () => {
  const { calls, writes } = await run(
    "delete",
    { collectionId: "col1", itemId: "it1" },
    (call) =>
      call.method === "GET"
        ? { status: 200, body: item("it1", "hello") }
        : { status: 204, body: null },
  );
  assertEquals(calls.map((c) => [c.method, c.path]), [
    ["GET", "/v2/collections/col1/items/it1"],
    ["DELETE", "/v2/collections/col1/items/it1"],
  ]);
  assertEquals(writes[0].data.notFoundIds, []);
  assertEquals(deleted, ["col1-hello"]);
});

Deno.test("batchCreate skips slugs that already exist and posts only the rest", async () => {
  const { calls, writes } = await run(
    "batchCreate",
    {
      collectionId: "col1",
      items: [
        { fieldData: { name: "Old", slug: "old" } },
        { fieldData: { name: "New", slug: "new" } },
      ],
    },
    (call) =>
      call.method === "GET"
        ? {
          status: 200,
          body: { items: [item("o1", "old")], pagination: { total: 1 } },
        }
        : { status: 202, body: { items: [item("n1", "new")] } },
  );
  assertEquals(calls.map((c) => c.method), ["GET", "POST"]);
  assertEquals(calls[1].path, "/v2/collections/col1/items");
  assertEquals(calls[1].body, {
    items: [{ fieldData: { name: "New", slug: "new" }, isDraft: false }],
  });
  assertEquals(writes.map((w) => w.instance), ["col1-old", "col1-new"]);
});

Deno.test("batchCreate sends nothing when every slug already exists", async () => {
  const { calls } = await run(
    "batchCreate",
    { collectionId: "col1", items: [{ fieldData: { slug: "old" } }] },
    () => ({
      status: 200,
      body: { items: [item("o1", "old")], pagination: { total: 1 } },
    }),
  );
  assertEquals(calls.map((c) => c.method), ["GET"]);
});

Deno.test("create fails rather than skip the duplicate guard when the slug lookup is refused", async () => {
  const { calls, writes } = await runRejects(
    "create",
    { collectionId: "col1", fieldData: { slug: "x" } },
    () => ({ status: 403, body: { message: "forbidden" } }),
    "Webflow API 403",
  );
  assertEquals(calls.map((c) => c.method), ["GET"]);
  assertEquals(writes.length, 0);
});

Deno.test("create treats a 404 slug lookup as no existing item", async () => {
  const { calls } = await run(
    "create",
    { collectionId: "col1", fieldData: { slug: "x" } },
    (call) =>
      call.method === "GET"
        ? { status: 404, body: { message: "not found" } }
        : { status: 202, body: item("x1", "x") },
  );
  assertEquals(calls.map((c) => c.method), ["GET", "POST"]);
});

Deno.test("publish succeeds and logs the published count when every id is published", async () => {
  const { writes } = await run(
    "publish",
    { collectionId: "col1", itemIds: ["a", "b"] },
    () => ({ status: 202, body: { publishedItemIds: ["a", "b"], errors: [] } }),
  );
  assertEquals(writes[0].data.publishedItemIds, ["a", "b"]);
  assertEquals(
    events.some((e) => e.includes('"count":2') && e.includes('"requested":2')),
    true,
  );
});

Deno.test("stored items keep only the declared fields", async () => {
  const { writes } = await run(
    "get",
    { collectionId: "col1", itemId: "it1" },
    () => ({
      status: 200,
      body: { ...item("it1", "hello"), vendorExtra: { a: 1 } },
    }),
  );
  assertEquals("vendorExtra" in writes[0].data, false);
  assertEquals(writes[0].data.fieldData, { slug: "hello", name: "hello" });
  assertEquals(writes[0].instance, "col1-hello");
});

Deno.test("batch arguments enforce 1..100 items", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `i${i}`);
  const cases: [keyof typeof model.methods, Record<string, unknown>][] = [
    ["batchDelete", { itemIds: [] }],
    ["batchDelete", { itemIds: ids(101) }],
    ["batchCreate", { items: [] }],
    [
      "batchCreate",
      { items: ids(101).map((slug) => ({ fieldData: { slug } })) },
    ],
    ["bulkCreate", { items: ids(101).map((slug) => ({ slug })) }],
    ["bulkUpdate", { items: [] }],
    ["publish", { itemIds: [] }],
    ["publish", { itemIds: ids(101) }],
  ];
  for (const [name, extra] of cases) {
    assertEquals(
      method(name).arguments.safeParse({ collectionId: "col1", ...extra })
        .success,
      false,
      name,
    );
  }
  assertEquals(
    method("batchDelete").arguments.safeParse({
      collectionId: "col1",
      itemIds: ids(100),
    }).success,
    true,
  );
});

Deno.test("bulkUpdate records a single-object response", async () => {
  const { writes, result } = await run(
    "bulkUpdate",
    { collectionId: "col1", items: [{ id: "a", fieldData: { name: "A2" } }] },
    () => ({ status: 200, body: item("a", "a") }),
  );
  assertEquals(writes.map((w) => [w.spec, w.instance]), [["item", "col1-a"]]);
  assertEquals(result.dataHandles.length, 1);
});

Deno.test("bulkUpdate throws on a partial response but records what succeeded", async () => {
  const calls: Call[] = [];
  events.length = 0;
  const restore = mockFetch(
    () => ({ status: 200, body: { items: [item("a", "a")] } }),
    calls,
  );
  const { writes, context } = fakeContext();
  try {
    const m = method("bulkUpdate");
    const args = m.arguments.parse({
      collectionId: "col1",
      items: [
        { id: "a", fieldData: {} },
        { id: "b", fieldData: {} },
        { id: "c", fieldData: {} },
      ],
    });
    await assertRejects(
      () => m.execute(args, context),
      Error,
      "returned 1 of 3 requested items in collection col1; missing ids: b, c",
    );
  } finally {
    restore();
  }
  assertEquals(writes.map((w) => w.instance), ["col1-a"]);
});

Deno.test("delete treats an HTTP 404 as already deleted and records it", async () => {
  const { writes, result } = await run(
    "delete",
    { collectionId: "col1", itemId: "gone" },
    () => ({ status: 404, body: { message: "not found" } }),
  );
  assertEquals(writes[0].spec, "deleteResult");
  assertEquals(writes[0].instance, "delete-gone");
  assertEquals(writes[0].data.notFoundIds, ["gone"]);
  assertEquals(result.dataHandles.length, 1);
});

Deno.test("delete rethrows a non-404 error whose body mentions 404", async () => {
  await assertRejects(
    () =>
      run(
        "delete",
        { collectionId: "col1", itemId: "x" },
        () => ({ status: 500, body: { message: "upstream 404 cache miss" } }),
      ),
    Error,
    "Webflow API 500",
  );
});

Deno.test("delete logs the target ids before the write, never the token", async () => {
  await run(
    "delete",
    { collectionId: "col1", itemId: "it9" },
    () => ({ status: 204, body: null }),
  );
  const logIdx = events.findIndex((e) => e.startsWith("log Deleting item"));
  const fetchIdx = events.findIndex((e) => e.startsWith("fetch DELETE"));
  assertEquals(logIdx >= 0 && logIdx < fetchIdx, true);
  assertEquals(events[logIdx].includes("it9"), true);
  assertEquals(events.some((e) => e.includes(g.token)), false);
});

/** Run a method that must throw `msg`; returns what it sent and stored. */
async function runRejects(
  name: keyof typeof model.methods,
  rawArgs: Record<string, unknown>,
  handler: (call: Call) => Reply,
  msg: string,
) {
  const calls: Call[] = [];
  events.length = 0;
  const restore = mockFetch(handler, calls);
  const { writes, context } = fakeContext();
  try {
    const m = method(name);
    const args = m.arguments.parse(rawArgs);
    await assertRejects(() => m.execute(args, context), Error, msg);
  } finally {
    restore();
  }
  return { calls, writes };
}

Deno.test("publish records Webflow's per-item errors, then fails", async () => {
  const { calls, writes } = await runRejects(
    "publish",
    { collectionId: "col1", itemIds: ["a", "b"] },
    () => ({
      status: 202,
      body: { publishedItemIds: ["a"], errors: ["b failed"] },
    }),
    "Webflow published 1 of 2 items in collection col1; not published: b",
  );
  assertEquals(calls[0].body, { itemIds: ["a", "b"] });
  assertEquals(
    events.some((e) =>
      e.startsWith("log Published {count} of {requested}") &&
      e.includes('"count":1')
    ),
    true,
  );
  assertEquals(writes[0].spec, "publishResult");
  assertEquals(writes[0].instance, "publish-col1");
  assertEquals(writes[0].data.publishedItemIds, ["a"]);
  assertEquals(writes[0].data.errors, ["b failed"]);
});

Deno.test("createLive skips the publish when the slug already exists", async () => {
  const { calls, writes } = await run(
    "createLive",
    { collectionId: "col1", fieldData: { name: "Dup", slug: "dup" } },
    () => ({
      status: 200,
      body: { items: [item("d1", "dup")], pagination: { total: 1 } },
    }),
  );
  assertEquals(calls.map((c) => c.method), ["GET"]);
  assertEquals(writes.map((w) => [w.spec, w.instance]), [[
    "item",
    "col1-dup",
  ]]);
});

Deno.test("bulkCreate creates only the slugs that do not exist yet", async () => {
  const { calls, writes } = await run(
    "bulkCreate",
    {
      collectionId: "col1",
      items: [{ name: "Old", slug: "old" }, { name: "New", slug: "new" }],
    },
    (call) =>
      call.method === "GET"
        ? {
          status: 200,
          body: { items: [item("o1", "old")], pagination: { total: 1 } },
        }
        : { status: 202, body: item("n1", "new") },
  );
  assertEquals(calls.map((c) => c.method), ["GET", "POST"]);
  // Several slugs list the collection once rather than filtering per slug.
  assertEquals(new URLSearchParams(calls[0].search).get("slug"), null);
  assertEquals(calls[1].body, {
    isDraft: false,
    isArchived: false,
    fieldData: { name: "New", slug: "new" },
  });
  assertEquals(writes.map((w) => w.instance), ["col1-old", "col1-new"]);
});

Deno.test("itemInstanceName prefixes the collection, falls back to the id and suffixes locales", () => {
  assertEquals(itemInstanceName({ id: "abc", fieldData: {} }, "c1"), "c1-abc");
  assertEquals(
    itemInstanceName({ fieldData: {} }, "c1", "Fallback1"),
    "c1-fallback1",
  );
  assertEquals(
    itemInstanceName({
      id: "abc",
      cmsLocaleIds: ["locA", "locB"],
      fieldData: { slug: "post" },
    }, "c1"),
    "c1-post-loca-locb",
  );
  // The same slug in two collections gets two names.
  assertEquals(
    itemInstanceName({ fieldData: { slug: "launch" } }, "blog") !==
      itemInstanceName({ fieldData: { slug: "launch" } }, "news"),
    true,
  );
  let threw = false;
  try {
    itemInstanceName({ fieldData: {} }, "c1");
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

Deno.test("liveItem schema accepts a 202 body without isDraft/isArchived", () => {
  const { isDraft: _d, isArchived: _a, ...bare } = item("l1", "live");
  const live = model.resources.liveItem.schema.safeParse(bare);
  assertEquals(live.success, true);
});

Deno.test("pagination stops on an empty page despite a larger total", async () => {
  const calls: Call[] = [];
  const restore = mockFetch(
    () => ({ status: 200, body: { items: [], pagination: { total: 500 } } }),
    calls,
  );
  try {
    const items = await webflowPaginated("/collections/c/items", g, "items");
    assertEquals(items.length, 0);
    assertEquals(calls.length, 1);
  } finally {
    restore();
  }
});

Deno.test("pagination retries once on a 429, honouring Retry-After", async () => {
  const calls: Call[] = [];
  const restore = mockFetch(
    () =>
      calls.length === 1
        ? { status: 429, body: {}, headers: { "retry-after": "0" } }
        : {
          status: 200,
          body: { items: [item("a", "a")], pagination: { total: 1 } },
        },
    calls,
  );
  try {
    const items = await webflowPaginated("/collections/c/items", g, "items");
    assertEquals(items.length, 1);
    assertEquals(calls.length, 2);
  } finally {
    restore();
  }
});

Deno.test("pagination gives up after the third 429", async () => {
  const calls: Call[] = [];
  const restore = mockFetch(
    () => ({ status: 429, body: {}, headers: { "retry-after": "0" } }),
    calls,
  );
  try {
    await assertRejects(
      () => webflowPaginated("/collections/c/items", g, "items"),
      Error,
      "Webflow API 429",
    );
    assertEquals(calls.length, 3);
  } finally {
    restore();
  }
});

Deno.test("retryAfterMs caps long waits and defaults a missing header", () => {
  assertEquals(retryAfterMs("2"), 2000);
  assertEquals(retryAfterMs("3600"), 30_000);
  assertEquals(retryAfterMs(null), 5_000);
  assertEquals(retryAfterMs("not-a-date"), 5_000);
});

Deno.test("live methods surface API errors", async () => {
  await assertRejects(
    () =>
      run(
        "getLive",
        { collectionId: "col1", itemId: "missing" },
        () => ({ status: 404, body: { message: "not found" } }),
      ),
    Error,
    "Webflow API 404",
  );
});

Deno.test("mutating methods are covered by the token check", () => {
  const appliesTo = model.checks["webflow-token-valid"].appliesTo;
  for (
    const m of [
      "createLive",
      "updateLive",
      "unpublish",
      "bulkUpdate",
      "bulkCreate",
    ]
  ) {
    assertEquals(appliesTo.includes(m), true, m);
  }
});

Deno.test("every model ends its upgrades at the current version", async () => {
  const manifest = await Deno.readTextFile(
    new URL("./manifest.yaml", import.meta.url),
  );
  const release = manifest.match(/^version: "([^"]+)"/m)?.[1];
  for (
    const file of [
      "site.ts",
      "collection.ts",
      "cms_item.ts",
      "page.ts",
      "designer.ts",
    ]
  ) {
    const mod = await import(`./${file}`);
    assertEquals(mod.model.version, release, file);
    const upgrades = mod.model.upgrades as { toVersion: string }[] | undefined;
    // A model first published at this release has no upgrade history yet.
    if (upgrades) assertEquals(upgrades.at(-1)?.toVersion, release, file);
  }
});

Deno.test("a single GET retries a 429 and a 503, honouring Retry-After", async () => {
  const calls: Call[] = [];
  const restore = mockFetch(
    () =>
      calls.length === 1
        ? { status: 429, body: {}, headers: { "retry-after": "0" } }
        : calls.length === 2
        ? { status: 503, body: {}, headers: { "retry-after": "0" } }
        : { status: 200, body: item("a", "a") },
    calls,
  );
  try {
    const got = await webflowApi("/collections/c/items/a", g) as {
      id: string;
    };
    assertEquals(got.id, "a");
    assertEquals(calls.length, 3);
  } finally {
    restore();
  }
});

Deno.test("writes and non-transient errors are never retried", async () => {
  for (
    const [method, status] of [["POST", 429], ["PATCH", 503], ["GET", 500]]
  ) {
    const calls: Call[] = [];
    const restore = mockFetch(
      () => ({
        status: status as number,
        body: {},
        headers: { "retry-after": "0" },
      }),
      calls,
    );
    try {
      await assertRejects(
        () =>
          webflowApi("/collections/c/items", g, {
            method: method as string,
            body: method === "GET" ? undefined : { x: 1 },
          }),
        Error,
        `Webflow API ${status}`,
      );
      assertEquals(calls.length, 1, `${method} ${status}`);
    } finally {
      restore();
    }
  }
});

Deno.test("every REST request carries an abort signal (timeout)", async () => {
  const original = globalThis.fetch;
  let signal: AbortSignal | null | undefined;
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    signal = init?.signal;
    return Promise.resolve(new Response("{}", { status: 200 }));
  }) as typeof fetch;
  try {
    await webflowApi("/sites", g);
    assertEquals(signal instanceof AbortSignal, true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("paging advances by the items returned and stops on a repeated page", async () => {
  const calls: Call[] = [];
  const restore = mockFetch(
    () => ({
      status: 200,
      body: {
        items: [item("a", "a"), item("b", "b")],
        pagination: { total: 5 },
      },
    }),
    calls,
  );
  try {
    const r = await webflowPaginatedResult(
      "/x",
      g,
      "items",
      undefined,
      { idKey: "id" },
    );
    assertEquals(r.items.length, 2);
    assertEquals(r.truncated, true);
    assertEquals(new URLSearchParams(calls[1].search).get("offset"), "2");
  } finally {
    restore();
  }
});

Deno.test("paging rejects a non-array items key", async () => {
  const calls: Call[] = [];
  const restore = mockFetch(
    () => ({ status: 200, body: { items: { not: "an array" } } }),
    calls,
  );
  try {
    await assertRejects(
      () => webflowPaginated("/x", g, "items"),
      Error,
      "non-array",
    );
  } finally {
    restore();
  }
});

Deno.test("batchCreate sends a slug repeated in one input only once", async () => {
  const { calls } = await run(
    "batchCreate",
    {
      collectionId: "col1",
      items: [
        { fieldData: { name: "A", slug: "same" } },
        { fieldData: { name: "B", slug: "same" } },
      ],
    },
    (call) =>
      call.method === "GET"
        ? { status: 200, body: { items: [], pagination: { total: 0 } } }
        : { status: 202, body: { items: [item("n1", "same")] } },
  );
  assertEquals(calls[1].body, {
    items: [{ fieldData: { name: "A", slug: "same" }, isDraft: false }],
  });
});

Deno.test("bulkCreate sends a slug repeated in one input only once", async () => {
  const { calls } = await run(
    "bulkCreate",
    {
      collectionId: "col1",
      items: [{ name: "A", slug: "same" }, { name: "B", slug: "same" }],
    },
    (call) =>
      call.method === "GET"
        ? { status: 200, body: { items: [], pagination: { total: 0 } } }
        : { status: 202, body: item("n1", "same") },
  );
  assertEquals(calls[1].body, {
    isDraft: false,
    isArchived: false,
    fieldData: { name: "A", slug: "same" },
  });
});
