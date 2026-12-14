import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  model,
  wellKnownContentType,
  wellKnownNameAllowed,
} from "./site_config.ts";
import type { WebflowGlobalArgs } from "./_client.ts";

const g: WebflowGlobalArgs = {
  token: "test-key",
  baseUrl: "https://api.example.com/v2",
};

interface Call {
  method: string;
  path: string;
  body: unknown;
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
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input.toString());
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    };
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
  };
  try {
    const m = method(name);
    const exec = () => m.execute(m.arguments.parse(rawArgs), context);
    if (expectError !== undefined) {
      await assertRejects(exec, Error, expectError);
    } else {
      await exec();
    }
    return { calls, writes };
  } finally {
    globalThis.fetch = original;
  }
}

const writesOnly = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

const robots = {
  rules: [{ userAgent: "*", allows: ["/"], disallows: ["/private"] }],
  sitemap: "https://www.example.com/sitemap.xml",
};

function api(extra?: (c: Call) => Reply | undefined) {
  return (c: Call): Reply => {
    const r = extra?.(c);
    if (r) return r;
    if (c.method === "GET" && c.path === "/v2/sites/s1/robots_txt") {
      return { status: 200, body: robots };
    }
    return {
      status: 500,
      body: { message: `unexpected ${c.method} ${c.path}` },
    };
  };
}

Deno.test("getRobotsTxt stores the rules", async () => {
  const { writes } = await run("getRobotsTxt", { siteId: "s1" }, api());
  assertEquals(writes[0].spec, "robotsTxt");
  assertEquals(writes[0].instance, "robots-s1");
  assertEquals(writes[0].data.rules, robots.rules);
  assertEquals(writes[0].data.sitemap, robots.sitemap);
});

Deno.test("getRobotsTxt surfaces Webflow's Enterprise-only refusal", async () => {
  await run(
    "getRobotsTxt",
    { siteId: "s1" },
    () => ({ status: 403, body: { message: "Enterprise only" } }),
    "403",
  );
});

for (
  const [name, verb] of [
    ["replaceRobotsTxt", "PUT"],
    ["updateRobotsTxt", "PATCH"],
    ["deleteRobotsTxt", "DELETE"],
  ] as const
) {
  const args = {
    siteId: "s1",
    rules: [{ userAgent: "BadBot", disallows: ["/"] }],
  };
  Deno.test(`${name} is a dry run by default and records the current rules`, async () => {
    const { calls, writes } = await run(name, args, api());
    assertEquals(writesOnly(calls), []);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].data.dryRun, true);
    assertEquals(writes[0].data.before, robots);
    assertEquals(
      (writes[0].data.request as { method: string }).method,
      verb,
    );
  });
  Deno.test(`${name} with dryRun false sends ${verb} and refreshes robotsTxt`, async () => {
    const { calls, writes } = await run(
      name,
      { ...args, dryRun: false },
      api((c) => c.method === verb ? { status: 200, body: robots } : undefined),
    );
    assertEquals(writesOnly(calls), [
      {
        method: verb,
        path: "/v2/sites/s1/robots_txt",
        body: { rules: args.rules },
      },
    ]);
    assertEquals(writes.map((w) => w.spec), ["change", "robotsTxt"]);
  });
}

Deno.test("replace and update need rules or a sitemap", () => {
  for (const name of ["replaceRobotsTxt", "updateRobotsTxt"] as const) {
    assertEquals(
      method(name).arguments.safeParse({ siteId: "s1" }).success,
      false,
    );
  }
});

Deno.test("well-known names follow Webflow's extension rule", () => {
  for (
    const ok of [
      "security.txt",
      "assetlinks.json",
      "apple-app-site-association",
      "apple-app-site-association.noext.txt",
    ]
  ) {
    assertEquals(wellKnownNameAllowed(ok), true, ok);
  }
  for (const bad of ["x.html", "../etc", "a/b.txt", ".hidden", "x.js"]) {
    assertEquals(wellKnownNameAllowed(bad), false, bad);
  }
});

Deno.test("setWellKnown rejects files of 100 KB or more", () => {
  const args = method("setWellKnown").arguments;
  assertEquals(
    args.safeParse({
      siteId: "s1",
      fileName: "a.txt",
      fileData: "x".repeat(102400),
    }).success,
    false,
  );
  assertEquals(
    args.safeParse({ siteId: "s1", fileName: "a.txt", fileData: "x" }).success,
    true,
  );
});

Deno.test("setWellKnown dry run sends nothing", async () => {
  const { calls, writes } = await run(
    "setWellKnown",
    {
      siteId: "s1",
      fileName: "security.txt",
      fileData: "Contact: x",
      contentType: "text/plain",
    },
    api(),
  );
  assertEquals(calls, []);
  assertEquals(writes[0].data.dryRun, true);
});

Deno.test("setWellKnown and deleteWellKnown send the documented bodies", async () => {
  const put = await run(
    "setWellKnown",
    {
      siteId: "s1",
      fileName: "security.txt",
      fileData: "Contact: x",
      contentType: "text/plain",
      dryRun: false,
    },
    () => ({ status: 200, body: {} }),
  );
  assertEquals(put.calls, [{
    method: "PUT",
    path: "/v2/sites/s1/well_known",
    body: {
      fileName: "security.txt",
      fileData: "Contact: x",
      contentType: "text/plain",
    },
  }]);
  const del = await run(
    "deleteWellKnown",
    { siteId: "s1", fileNames: ["security.txt"], dryRun: false },
    () => ({ status: 204, body: null }),
  );
  assertEquals(del.calls, [{
    method: "DELETE",
    path: "/v2/sites/s1/well_known",
    body: { fileNames: ["security.txt"] },
  }]);
  assertEquals(del.writes[0].data.applied, true);
});

Deno.test("setWellKnown infers the content type from the file name", async () => {
  assertEquals(wellKnownContentType("assetlinks.json"), "application/json");
  assertEquals(wellKnownContentType("security.txt"), "text/plain");
  assertEquals(
    wellKnownContentType("apple-app-site-association"),
    "text/plain",
  );
  const { writes } = await run(
    "setWellKnown",
    { siteId: "s1", fileName: "security.txt", fileData: "Contact: x" },
    api(),
  );
  assertEquals(
    (writes[0].data.request as { body: { contentType: string } }).body
      .contentType,
    "text/plain",
  );
});

Deno.test("setWellKnown accepts Webflow's empty-bodied 201", async () => {
  const { writes } = await run(
    "setWellKnown",
    {
      siteId: "s1",
      fileName: "security.txt",
      fileData: "Contact: x",
      dryRun: false,
    },
    () => ({ status: 201, body: undefined }),
  );
  assertEquals(writes[0].data.applied, true);
});
