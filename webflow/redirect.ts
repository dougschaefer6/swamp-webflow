import { z } from "npm:zod@4.3.6";
import {
  changeResource,
  DryRunArg,
  isWebflowStatus,
  recordChange,
  sanitizeId,
  tokenCheck,
  urlDigest,
  webflowApi,
  WebflowGlobalArgsSchema,
  webflowPaginatedResult,
} from "./_client.ts";
import type { MethodContext, WebflowGlobalArgs } from "./_client.ts";

const RedirectSchema = z.object({
  id: z.string(),
  fromUrl: z.string(),
  toUrl: z.string(),
});

/** The declared redirect fields, so stored records match RedirectSchema. */
function toRedirect(
  r: Record<string, unknown>,
): z.infer<typeof RedirectSchema> {
  return {
    id: String(r.id),
    fromUrl: String(r.fromUrl ?? ""),
    toUrl: String(r.toUrl ?? ""),
  };
}

/** A redirect path: must start with `/`, no whitespace. */
const UrlPath = (what: string) =>
  z.string().min(1).regex(/^\/\S*$/, `${what} must be a path starting with /`);

/** Destination: a site path or an absolute http(s) URL. */
const Destination = z.string().min(1).regex(
  /^(\/\S*|https?:\/\/\S+)$/,
  "toUrl must be a path starting with / or an absolute http(s) URL",
);

function redirectsPath(siteId: string): string {
  return `/sites/${encodeURIComponent(siteId)}/redirects`;
}

/**
 * Read every 301 rule on a site, paging with offset/limit (100 per page).
 * Rules are de-duplicated by id, so an endpoint that ignores offset ends the
 * walk instead of looping; `truncated` is true when Webflow's pagination
 * total says more rules exist than were collected.
 */
export async function readRedirects(
  siteId: string,
  g: WebflowGlobalArgs,
): Promise<{ redirects: Record<string, unknown>[]; truncated: boolean }> {
  const { items, total, truncated } = await webflowPaginatedResult(
    redirectsPath(siteId),
    g,
    "redirects",
    undefined,
    { idKey: "id" },
  );
  const redirects = items as Record<string, unknown>[];
  return {
    redirects,
    truncated: truncated ||
      (total !== undefined && total > redirects.length),
  };
}

/** Error for a redirect list Webflow reports as incomplete. */
function incompleteList(siteId: string): Error {
  return new Error(
    `Webflow reports more redirects on site ${siteId} than it returned; refusing to write against an incomplete list`,
  );
}

/** Find one rule by id in the site's list; throws when it is not there. */
async function requireRedirect(
  siteId: string,
  redirectId: string,
  g: WebflowGlobalArgs,
): Promise<Record<string, unknown>> {
  const { redirects, truncated } = await readRedirects(siteId, g);
  if (truncated) throw incompleteList(siteId);
  const found = redirects.find((r) => r.id === redirectId);
  if (!found) {
    throw new Error(
      `Redirect ${redirectId} is not on site ${siteId}; run list and check the ID`,
    );
  }
  return found;
}

// Method argument schemas, hoisted so each execute is typed from its schema
// and the registry can read every method from this file.

const ListArgs = z.object({
  siteId: z.string().describe("Webflow site ID"),
});

const CreateArgs = z.object({
  siteId: z.string().describe("Webflow site ID"),
  fromUrl: UrlPath("fromUrl").describe("Source path, e.g. /old-page"),
  toUrl: Destination.describe("Destination path or absolute URL"),
  dryRun: DryRunArg,
});

const UpdateArgs = z.object({
  siteId: z.string().describe("Webflow site ID"),
  redirectId: z.string().describe("Redirect rule ID (from list)"),
  fromUrl: UrlPath("fromUrl").optional(),
  toUrl: Destination.optional(),
  dryRun: DryRunArg,
}).refine(
  (a) => a.fromUrl !== undefined || a.toUrl !== undefined,
  "Give fromUrl, toUrl or both",
);

const DeleteArgs = z.object({
  siteId: z.string().describe("Webflow site ID"),
  redirectId: z.string().describe("Redirect rule ID (from list)"),
  dryRun: DryRunArg,
});

/**
 * `@dougschaefer/webflow-redirect` model — manages a Webflow site's 301
 * redirect rules through the Data API v2 `/sites/{id}/redirects` endpoints,
 * the usual companion to a slug change made with webflow-page.updateSettings.
 * List stores every rule as a `redirect` resource. Create, update and delete
 * default to a dry run that stores the request as a `change` record; create
 * returns the existing rule when the same fromUrl already points at the same
 * toUrl, and update and delete verify the rule ID against the site's list
 * first. Webflow serves these endpoints to Enterprise workspaces only and
 * needs the `sites:read` / `sites:write` scopes.
 */
export const model = {
  type: "@dougschaefer/webflow-redirect",
  version: "2026.12.14.2",
  globalArguments: WebflowGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Initial release of the webflow-redirect model; no earlier version exists",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    redirect: {
      description: "Webflow 301 redirect rule (fromUrl to toUrl)",
      schema: RedirectSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    change: changeResource,
  },
  methods: {
    list: {
      description:
        "List every 301 redirect rule on a site and store each as a redirect resource. Enterprise workspaces only.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: MethodContext,
      ) => {
        const { redirects, truncated } = await readRedirects(
          args.siteId,
          context.globalArgs,
        );
        context.logger.info(
          "Found {count} redirects on site {siteId}{more}",
          {
            count: redirects.length,
            siteId: args.siteId,
            more: truncated ? " (Webflow reports more than it returned)" : "",
          },
        );
        if (truncated) {
          throw new Error(
            `Webflow returned ${redirects.length} redirects but reports more; the list is incomplete`,
          );
        }
        const handles = [];
        for (const r of redirects) {
          handles.push(
            await context.writeResource(
              "redirect",
              sanitizeId(String(r.id)),
              toRedirect(r),
            ),
          );
        }
        return { dataHandles: handles };
      },
    },

    create: {
      description:
        "Add a 301 redirect. Dry run by default. Returns the existing rule when fromUrl already redirects to the same toUrl, and fails when it redirects elsewhere (use update).",
      labels: ["live"],
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const path = redirectsPath(args.siteId);
        const body = { fromUrl: args.fromUrl, toUrl: args.toUrl };
        const request = { method: "POST", path, body };
        // Site-scoped, plus a hash of the exact fromUrl: sanitizeId folds
        // "/Old_Page" and "/old-page" together, the hash keeps them apart.
        const instance = `create-${args.siteId}-${args.fromUrl}-${
          (await urlDigest(args.fromUrl)).slice(0, 8)
        }`;
        const { redirects, truncated } = await readRedirects(args.siteId, g);
        if (truncated) throw incompleteList(args.siteId);
        const existing = redirects.find((r) => r.fromUrl === args.fromUrl);
        if (existing && existing.toUrl !== args.toUrl) {
          throw new Error(
            `${args.fromUrl} already redirects to ${
              String(existing.toUrl)
            } (rule ${String(existing.id)}); use update to change it`,
          );
        }
        if (existing) {
          context.logger.info(
            "Redirect {fromUrl} -> {toUrl} already exists as {id}",
            { fromUrl: args.fromUrl, toUrl: args.toUrl, id: existing.id },
          );
          const changeHandle = await recordChange(
            context,
            instance,
            {
              action: "create",
              dryRun: args.dryRun,
              applied: false,
              request,
              before: existing,
              note: "The same redirect already exists",
            },
          );
          const handle = await context.writeResource(
            "redirect",
            sanitizeId(String(existing.id)),
            toRedirect(existing),
          );
          return { dataHandles: [handle, changeHandle] };
        }
        if (args.dryRun) {
          context.logger.info(
            "DRY RUN: would add redirect {fromUrl} -> {toUrl} on site {siteId}",
            { ...body, siteId: args.siteId },
          );
          const handle = await recordChange(
            context,
            instance,
            { action: "create", dryRun: true, applied: false, request },
          );
          return { dataHandles: [handle] };
        }
        context.logger.info(
          "Adding redirect {fromUrl} -> {toUrl} on site {siteId}",
          { ...body, siteId: args.siteId },
        );
        const created = await webflowApi(path, g, {
          method: "POST",
          body,
        }) as Record<string, unknown>;
        const changeHandle = await recordChange(
          context,
          instance,
          {
            action: "create",
            dryRun: false,
            applied: true,
            request,
            after: created,
          },
        );
        if (typeof created.id !== "string" || created.id === "") {
          throw new Error(
            "Webflow accepted the redirect but returned no id; run list to confirm it",
          );
        }
        const handle = await context.writeResource(
          "redirect",
          sanitizeId(created.id),
          toRedirect(created),
        );
        return { dataHandles: [handle, changeHandle] };
      },
    },

    update: {
      description:
        "Change a redirect's fromUrl and/or toUrl. Dry run by default. Verifies the rule ID against the site's list first.",
      labels: ["live"],
      arguments: UpdateArgs,
      execute: async (
        args: z.infer<typeof UpdateArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const before = await requireRedirect(
          args.siteId,
          args.redirectId,
          g,
        );
        const path = `${redirectsPath(args.siteId)}/${
          encodeURIComponent(args.redirectId)
        }`;
        const body: Record<string, string> = {};
        if (args.fromUrl !== undefined) body.fromUrl = args.fromUrl;
        if (args.toUrl !== undefined) body.toUrl = args.toUrl;
        const request = { method: "PATCH", path, body };
        if (args.dryRun) {
          context.logger.info(
            "DRY RUN: would change redirect {id} from {oldFrom} -> {oldTo}",
            {
              id: args.redirectId,
              oldFrom: before.fromUrl,
              oldTo: before.toUrl,
            },
          );
          const handle = await recordChange(
            context,
            `update-${args.redirectId}`,
            { action: "update", dryRun: true, applied: false, request, before },
          );
          return { dataHandles: [handle] };
        }
        context.logger.info(
          "Changing redirect {id} from {oldFrom} -> {oldTo}",
          { id: args.redirectId, oldFrom: before.fromUrl, oldTo: before.toUrl },
        );
        const updated = await webflowApi(path, g, {
          method: "PATCH",
          body,
        }) as Record<string, unknown>;
        const changeHandle = await recordChange(
          context,
          `update-${args.redirectId}`,
          {
            action: "update",
            dryRun: false,
            applied: true,
            request,
            before,
            after: updated,
          },
        );
        const handle = await context.writeResource(
          "redirect",
          sanitizeId(args.redirectId),
          toRedirect({ ...before, ...updated, id: args.redirectId }),
        );
        return { dataHandles: [handle, changeHandle] };
      },
    },

    delete: {
      description:
        "Destructive: remove a 301 redirect. Dry run by default. Verify the redirect ID with list first; the rule must be on the site. A 404 on the delete itself is treated as already removed.",
      labels: ["live"],
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const before = await requireRedirect(
          args.siteId,
          args.redirectId,
          g,
        );
        const path = `${redirectsPath(args.siteId)}/${
          encodeURIComponent(args.redirectId)
        }`;
        const request = { method: "DELETE", path };
        if (args.dryRun) {
          context.logger.info(
            "DRY RUN: would remove redirect {id} ({fromUrl} -> {toUrl})",
            {
              id: args.redirectId,
              fromUrl: before.fromUrl,
              toUrl: before.toUrl,
            },
          );
          const handle = await recordChange(
            context,
            `delete-${args.redirectId}`,
            { action: "delete", dryRun: true, applied: false, request, before },
          );
          return { dataHandles: [handle] };
        }
        context.logger.info(
          "Removing redirect {id} ({fromUrl} -> {toUrl})",
          { id: args.redirectId, fromUrl: before.fromUrl, toUrl: before.toUrl },
        );
        let note: string | undefined;
        try {
          await webflowApi(path, g, { method: "DELETE" });
        } catch (err) {
          if (!isWebflowStatus(err, 404)) throw err;
          note = "Webflow answered 404: the rule was already removed";
        }
        const handle = await recordChange(
          context,
          `delete-${args.redirectId}`,
          {
            action: "delete",
            dryRun: false,
            applied: note === undefined,
            request,
            before,
            note,
          },
        );
        // Webflow no longer has it: drop the stored redirect so data.latest
        // does not keep returning a deleted object.
        await context.deleteResource?.(sanitizeId(args.redirectId));
        return { dataHandles: [handle] };
      },
    },
  },

  checks: {
    "webflow-redirect-token-valid": tokenCheck(
      "Verify the Webflow API token can reach the Data API before a redirect change.",
      ["create", "update", "delete"],
    ),
  },
};
