import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { model } from "./collection.ts";
import type { WebflowGlobalArgs } from "./_client.ts";

const g: WebflowGlobalArgs = {
  token: "test-key",
  baseUrl: "https://api.example.com/v2",
};

type Write = { spec: string; instance: string; data: Record<string, unknown> };

// deno-lint-ignore no-explicit-any
type AnyMethod = { arguments: any; execute: (a: any, c: any) => Promise<any> };

async function run(
  name: keyof typeof model.methods,
  rawArgs: Record<string, unknown>,
  reply: (path: string, params: URLSearchParams) => Response,
) {
  const paths: string[] = [];
  const writes: Write[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = new URL(input.toString());
    paths.push(`${url.pathname}?${url.searchParams}`);
    return Promise.resolve(reply(url.pathname, url.searchParams));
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
  };
  try {
    const m = model.methods[name] as unknown as AnyMethod;
    const result = await m.execute(m.arguments.parse(rawArgs), context);
    return { paths, writes, result };
  } finally {
    globalThis.fetch = original;
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

Deno.test("list pages through every collection and stores each in full", async () => {
  const page1 = Array.from(
    { length: 100 },
    (_, i) => ({ id: `c${i}`, slug: `Coll ${i}` }),
  );
  const r = await run(
    "list",
    { siteId: "s/1" },
    (path, params) => {
      const detail = path.match(/^\/v2\/collections\/([^/]+)$/);
      if (detail) {
        const id = decodeURIComponent(detail[1]);
        const entry = [...page1, { id: "last" }].find((c) => c.id === id);
        return json({ ...entry, fields: [{ id: `${id}-f` }] });
      }
      return json(
        params.get("offset") === "0"
          ? { collections: page1, pagination: { total: 101 } }
          : {
            collections: [{ id: "last" }],
            pagination: { total: 101 },
          },
      );
    },
  );
  // Two list pages, then one detail read per collection.
  assertEquals(r.paths.length, 2 + 101);
  assertEquals(r.paths[0].startsWith("/v2/sites/s%2F1/collections"), true);
  assertEquals(r.writes.length, 101);
  assertEquals(r.writes[0].instance, "coll-0-c0");
  assertEquals(r.writes[0].data.fields, [{ id: "c0-f" }]);
  // Falls back to the ID when a collection has no slug.
  assertEquals(r.writes[100].instance, "last");
});

Deno.test("get stores the collection with its field schema", async () => {
  const r = await run(
    "get",
    { collectionId: "col1" },
    () =>
      json({
        id: "col1",
        slug: "blogs",
        displayName: "Blogs",
        fields: [{ id: "f1", slug: "name", type: "PlainText" }],
      }),
  );
  assertEquals(r.paths, ["/v2/collections/col1?"]);
  assertEquals(r.writes[0].spec, "collection");
  assertEquals(r.writes[0].instance, "blogs-col1");
  assertEquals(
    (r.writes[0].data.fields as unknown[]).length,
    1,
  );
});

Deno.test("get surfaces a Webflow error and writes nothing", async () => {
  const writes: Write[] = [];
  const original = globalThis.fetch;
  globalThis.fetch =
    (() =>
      Promise.resolve(json({ message: "not found" }, 404))) as typeof fetch;
  try {
    const m = model.methods.get as unknown as AnyMethod;
    await assertRejects(
      () =>
        m.execute(m.arguments.parse({ collectionId: "missing" }), {
          globalArgs: g,
          logger: { info: () => {} },
          writeResource: (
            spec: string,
            instance: string,
            data: Record<string, unknown>,
          ) => {
            writes.push({ spec, instance, data });
            return Promise.resolve({});
          },
        }),
      Error,
      "404",
    );
    assertEquals(writes, []);
  } finally {
    globalThis.fetch = original;
  }
});

// --- schema-management methods (create, update, createField, updateField) ---

interface WCall {
  method: string;
  path: string;
  body: unknown;
}
type WReply = { status: number; body: unknown };

/** Like `run`, but records method and body and can expect a rejection. */
async function runW(
  name: keyof typeof model.methods,
  rawArgs: Record<string, unknown>,
  handler: (call: WCall) => WReply,
  expectError?: string,
) {
  const calls: WCall[] = [];
  const writes: Write[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input.toString());
    const call: WCall = {
      method: init?.method ?? "GET",
      path: url.pathname,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    };
    calls.push(call);
    const reply = handler(call);
    return Promise.resolve(json(reply.body, reply.status));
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
  };
  try {
    const m = model.methods[name] as unknown as AnyMethod;
    const exec = () => m.execute(m.arguments.parse(rawArgs), context);
    if (expectError !== undefined) {
      await assertRejects(exec, Error, expectError);
    } else await exec();
    return { calls, writes, sent: calls.filter((c) => c.method !== "GET") };
  } finally {
    globalThis.fetch = original;
  }
}

const blogs = {
  id: "col1",
  slug: "blogs",
  displayName: "Blogs",
  singularName: "Blog",
  fields: [
    { id: "f1", slug: "name", type: "PlainText", displayName: "Name" },
    { id: "f2", slug: "body", type: "RichText", displayName: "Body" },
  ],
};

function schemaApi(extra?: (c: WCall) => WReply | undefined) {
  return (c: WCall): WReply => {
    const r = extra?.(c);
    if (r) return r;
    if (c.method === "GET" && c.path === "/v2/sites/s1/collections") {
      return { status: 200, body: { collections: [blogs] } };
    }
    if (c.method === "GET" && c.path === "/v2/collections/col1") {
      return { status: 200, body: blogs };
    }
    return {
      status: 500,
      body: { message: `unexpected ${c.method} ${c.path}` },
    };
  };
}

Deno.test("create is a dry run by default and records the request", async () => {
  const fields = [
    { type: "PlainText", displayName: "Subtitle" },
    {
      type: "Option",
      displayName: "Kind",
      metadata: { options: [{ name: "News" }, { name: "Feature" }] },
    },
    {
      type: "Reference",
      displayName: "Author",
      metadata: { collectionId: "c2" },
    },
  ];
  const r = await runW(
    "create",
    { siteId: "s1", displayName: "Posts", singularName: "Post", fields },
    schemaApi(),
  );
  assertEquals(r.sent, []);
  assertEquals(r.writes.length, 1);
  assertEquals(r.writes[0].spec, "change");
  assertEquals(r.writes[0].data.dryRun, true);
  assertEquals(r.writes[0].data.request, {
    method: "POST",
    path: "/sites/s1/collections",
    body: { displayName: "Posts", singularName: "Post", fields },
  });
});

Deno.test("create with dryRun false posts and stores the collection", async () => {
  const r = await runW(
    "create",
    { siteId: "s1", displayName: "Posts", singularName: "Post", dryRun: false },
    schemaApi((c) =>
      c.method === "POST"
        ? {
          status: 200,
          body: { id: "col9", slug: "posts", displayName: "Posts", fields: [] },
        }
        : undefined
    ),
  );
  assertEquals(r.sent.map((c) => c.path), ["/v2/sites/s1/collections"]);
  assertEquals(r.writes.map((w) => [w.spec, w.instance]), [
    ["change", "create-s1-posts"],
    ["collection", "posts-col9"],
  ]);
});

Deno.test("create returns an existing collection with the same name", async () => {
  const r = await runW(
    "create",
    { siteId: "s1", displayName: "Blogs", singularName: "Blog", dryRun: false },
    schemaApi(),
  );
  assertEquals(r.sent, []);
  assertEquals(
    r.writes.find((w) => w.spec === "collection")?.instance,
    "blogs-col1",
  );
});

Deno.test("field definitions are validated per shape", () => {
  const args = model.methods.createField.arguments;
  const ok = (field: unknown) =>
    args.safeParse({ collectionId: "c", field }).success;
  assertEquals(ok({ type: "Number", displayName: "Price" }), true);
  assertEquals(ok({ type: "Option", displayName: "K" }), false);
  assertEquals(
    ok({ type: "Option", displayName: "K", metadata: { options: [] } }),
    false,
  );
  assertEquals(ok({ type: "MultiReference", displayName: "Tags" }), false);
  assertEquals(ok({ type: "Bogus", displayName: "X" }), false);
  assertEquals(
    ok({ type: "Number", displayName: "X", validations: { min: 1 } }),
    false,
  );
});

Deno.test("createField skips a field whose displayName exists", async () => {
  const r = await runW(
    "createField",
    {
      collectionId: "col1",
      field: { type: "PlainText", displayName: "Body" },
      dryRun: false,
    },
    schemaApi(),
  );
  assertEquals(r.sent, []);
  assertEquals(r.writes[0].data.applied, false);
});

Deno.test("createField with dryRun false posts the field and refreshes", async () => {
  const r = await runW(
    "createField",
    {
      collectionId: "col1",
      field: { type: "Switch", displayName: "Featured", isRequired: false },
      dryRun: false,
    },
    schemaApi((c) =>
      c.method === "POST"
        ? { status: 200, body: { id: "f3", type: "Switch" } }
        : undefined
    ),
  );
  assertEquals(r.sent, [{
    method: "POST",
    path: "/v2/collections/col1/fields",
    body: { type: "Switch", displayName: "Featured", isRequired: false },
  }]);
  assertEquals(r.writes.map((w) => w.spec), ["change", "collection"]);
});

Deno.test("updateField fails for a field not in the collection", async () => {
  const r = await runW(
    "updateField",
    { collectionId: "col1", fieldId: "nope", helpText: "x", dryRun: false },
    schemaApi(),
    "is not in collection",
  );
  assertEquals(r.sent, []);
});

Deno.test("updateField dry run records the field's current state", async () => {
  const r = await runW(
    "updateField",
    { collectionId: "col1", fieldId: "f2", displayName: "Post body" },
    schemaApi(),
  );
  assertEquals(r.sent, []);
  assertEquals(r.writes[0].data.before, blogs.fields[1]);
  assertEquals(r.writes[0].data.request, {
    method: "PATCH",
    path: "/collections/col1/fields/f2",
    body: { displayName: "Post body" },
  });
});

Deno.test("update needs at least one change and patches only given keys", async () => {
  assertEquals(
    model.methods.update.arguments.safeParse({ collectionId: "col1" }).success,
    false,
  );
  const r = await runW(
    "update",
    { collectionId: "col1", singularName: "Article", dryRun: false },
    schemaApi((c) =>
      c.method === "PATCH"
        ? { status: 200, body: { ...blogs, singularName: "Article" } }
        : undefined
    ),
  );
  assertEquals(r.sent[0].body, { singularName: "Article" });
  assertEquals(r.writes.map((w) => w.spec), ["change", "collection"]);
});

Deno.test("list retries a rate-limited per-collection read instead of failing mid-list", async () => {
  let detailCalls = 0;
  const r = await run(
    "list",
    { siteId: "s1" },
    (path) => {
      if (path === "/v2/collections/c1") {
        detailCalls++;
        if (detailCalls === 1) {
          return new Response("{}", {
            status: 429,
            headers: { "retry-after": "0" },
          });
        }
        return json({ id: "c1", slug: "blogs", fields: [] });
      }
      return json({ collections: [{ id: "c1" }], pagination: { total: 1 } });
    },
  );
  assertEquals(detailCalls, 2);
  assertEquals(r.writes.map((w) => w.instance), ["blogs-c1"]);
});

Deno.test("stored collections drop undeclared keys", async () => {
  const full = {
    id: "col1",
    displayName: "Blogs",
    singularName: "Blog",
    slug: "blogs",
    createdOn: "2026-10-01T00:00:00.000Z",
    lastUpdated: "2026-10-01T00:00:00.000Z",
    vendorExtra: 1,
    fields: [{
      id: "f1",
      isEditable: true,
      isRequired: false,
      type: "Option",
      slug: "kind",
      displayName: "Kind",
      validations: { options: [{ id: "o1", name: "A" }] },
      fieldExtra: 2,
    }],
  };
  const r = await run("get", { collectionId: "col1" }, () => json(full));
  const data = r.writes[0].data as Record<string, unknown>;
  assertEquals("vendorExtra" in data, false);
  const field = (data.fields as Record<string, unknown>[])[0];
  assertEquals("fieldExtra" in field, false);
  assertEquals(field.validations, { options: [{ id: "o1", name: "A" }] });
});

Deno.test("two sites with the same collection slug get different names", async () => {
  // Each fake site answers only its own list path, so the test proves the
  // site is used, not just the collection id.
  const reply = (siteId: string, id: string) => (path: string) =>
    path === `/v2/collections/${id}`
      ? json({ id, slug: "blog", fields: [] })
      : path === `/v2/sites/${siteId}/collections`
      ? json({ collections: [{ id }], pagination: { total: 1 } })
      : json({ message: `unexpected ${path}` }, 404);
  const a = await run("list", { siteId: "s1" }, reply("s1", "colA"));
  const b = await run("list", { siteId: "s2" }, reply("s2", "colB"));
  assertEquals(a.writes[0].instance, "blog-cola");
  assertEquals(b.writes[0].instance, "blog-colb");
});

Deno.test("create change records are named per site", async () => {
  const empty = () => ({ status: 200, body: { collections: [] } });
  const args = { displayName: "Posts", singularName: "Post" };
  const a = await runW("create", { ...args, siteId: "s1" }, empty);
  const b = await runW("create", { ...args, siteId: "s2" }, empty);
  assertEquals(a.writes[0].instance, "create-s1-posts");
  assertEquals(b.writes[0].instance, "create-s2-posts");
});
