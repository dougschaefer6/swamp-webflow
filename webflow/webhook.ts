import { z } from "npm:zod@4.3.6";
import {
  changeResource,
  DryRunArg,
  isWebflowStatus,
  recordChange,
  sanitizeId,
  tokenCheck,
  urlDigest,
  urlHost,
  webflowApi,
  WebflowGlobalArgsSchema,
  webflowPaginatedResult,
} from "./_client.ts";
import type { MethodContext, WebflowGlobalArgs } from "./_client.ts";

/** Trigger types the Data API v2 create-webhook endpoint accepts. */
export const TRIGGER_TYPES = [
  "form_submission",
  "site_publish",
  "page_created",
  "page_metadata_updated",
  "page_deleted",
  "ecomm_new_order",
  "ecomm_order_changed",
  "ecomm_inventory_changed",
  "collection_item_created",
  "collection_item_changed",
  "collection_item_deleted",
  "collection_item_published",
  "collection_item_unpublished",
  "comment_created",
] as const;

/**
 * A stored webhook registration. The receiver URL often carries a secret
 * (a token in the path or query), so only its host and a SHA-256 digest are
 * kept; the full URL is never written to data.
 */
const WebhookSchema = z.object({
  id: z.string(),
  triggerType: z.string(),
  urlHost: z.string().describe("Host of the receiver URL"),
  urlDigest: z.string().describe(
    "First 16 hex characters of the SHA-256 of the receiver URL",
  ),
  siteId: z.string().optional(),
  workspaceId: z.string().optional(),
  filter: z.record(z.string(), z.unknown()).nullable().optional(),
  lastTriggered: z.string().nullable().optional(),
  createdOn: z.string().optional(),
});

type StoredWebhook = z.infer<typeof WebhookSchema>;

/** Reduce a Webflow webhook to the declared fields, replacing url with host + digest. */
export async function toWebhook(
  w: Record<string, unknown>,
): Promise<StoredWebhook> {
  const out: StoredWebhook = {
    id: String(w.id),
    triggerType: String(w.triggerType ?? ""),
    urlHost: urlHost(w.url),
    urlDigest: await urlDigest(String(w.url ?? "")),
  };
  if (typeof w.siteId === "string") out.siteId = w.siteId;
  if (typeof w.workspaceId === "string") out.workspaceId = w.workspaceId;
  if (w.filter === null || (typeof w.filter === "object" && w.filter)) {
    out.filter = w.filter as Record<string, unknown> | null;
  }
  if (w.lastTriggered === null || typeof w.lastTriggered === "string") {
    out.lastTriggered = w.lastTriggered as string | null;
  }
  if (typeof w.createdOn === "string") out.createdOn = w.createdOn;
  return out;
}

/** A request body for a change record, with url replaced by host + digest. */
async function redactBody(
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { url, ...rest } = body;
  return {
    ...rest,
    urlHost: urlHost(url),
    urlDigest: await urlDigest(String(url ?? "")),
  };
}

/**
 * Read the site's app-created webhooks, paging with offset/limit (100 per
 * page) and de-duplicating by id, so an endpoint that ignores offset ends
 * the walk; `truncated` is true when Webflow's pagination total says more
 * exist than were collected.
 */
export async function readWebhooks(
  siteId: string,
  g: WebflowGlobalArgs,
): Promise<{ webhooks: Record<string, unknown>[]; truncated: boolean }> {
  const { items, total, truncated } = await webflowPaginatedResult(
    `/sites/${encodeURIComponent(siteId)}/webhooks`,
    g,
    "webhooks",
    undefined,
    { idKey: "id" },
  );
  const webhooks = items as Record<string, unknown>[];
  return {
    webhooks,
    truncated: truncated || (total !== undefined && total > webhooks.length),
  };
}

// Method argument schemas, hoisted so each execute is typed from its schema
// and the registry can read every method from this file.

const ListArgs = z.object({
  siteId: z.string().describe("Webflow site ID"),
});

const GetArgs = z.object({
  webhookId: z.string().describe("Webflow webhook ID"),
});

const CreateArgs = z.object({
  siteId: z.string().describe("Webflow site ID"),
  triggerType: z.enum(TRIGGER_TYPES).describe("Event to subscribe to"),
  url: z.string().url().refine(
    (u) => u.startsWith("https://"),
    "url must be https",
  ).meta({ sensitive: true }).describe(
    "HTTPS endpoint that receives the payload. Treated as a secret: only its host and a digest are stored.",
  ),
  filter: z.object({
    name: z.string().min(1).describe("Form name to filter on"),
  }).strict().optional().describe(
    "Only for form_submission: limit to one form by name",
  ),
  dryRun: DryRunArg,
}).refine(
  (a) => a.filter === undefined || a.triggerType === "form_submission",
  "filter is only supported for the form_submission trigger type",
);

const RemoveArgs = z.object({
  webhookId: z.string().describe("Webflow webhook ID (from list)"),
  dryRun: DryRunArg,
});

/**
 * `@dougschaefer/webflow-webhook` model — subscribes to Webflow events
 * (form submissions, CMS item changes, site publish and the rest of the
 * Data API v2 trigger types) so pipelines can react instead of polling.
 * List and get store each registration as a `webhook` resource. Create and
 * remove default to a dry run that stores the request as a `change`
 * record. Create returns the existing registration when the same
 * triggerType and url are already registered, and remove reads the webhook
 * first so the ID is verified before anything is deleted. Webflow lists
 * only app-created webhooks, allows 75 per trigger type per site, and
 * accepts creates only from a Data Client App bearer token.
 */
export const model = {
  type: "@dougschaefer/webflow-webhook",
  version: "2026.12.14.2",
  globalArguments: WebflowGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Initial release of the webflow-webhook model; no earlier version exists",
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
    webhook: {
      description: "Webflow webhook registration (trigger type and target URL)",
      schema: WebhookSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    change: changeResource,
  },
  methods: {
    list: {
      description:
        "List the app-created webhooks registered on a site and store each as a webhook resource.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: MethodContext,
      ) => {
        const { webhooks, truncated } = await readWebhooks(
          args.siteId,
          context.globalArgs,
        );
        context.logger.info("Found {count} webhooks on site {siteId}", {
          count: webhooks.length,
          siteId: args.siteId,
        });
        if (truncated) {
          throw new Error(
            `Webflow returned ${webhooks.length} webhooks but reports more; the list is incomplete`,
          );
        }
        const handles = [];
        for (const w of webhooks) {
          handles.push(
            await context.writeResource(
              "webhook",
              sanitizeId(String(w.id)),
              await toWebhook(w),
            ),
          );
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get one webhook registration by ID.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: MethodContext,
      ) => {
        const w = await webflowApi(
          `/webhooks/${encodeURIComponent(args.webhookId)}`,
          context.globalArgs,
        ) as Record<string, unknown>;
        context.logger.info("Webhook {id}: {triggerType} -> {urlHost}", {
          id: args.webhookId,
          triggerType: w.triggerType,
          urlHost: urlHost(w.url),
        });
        const handle = await context.writeResource(
          "webhook",
          sanitizeId(args.webhookId),
          await toWebhook(w),
        );
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Register a webhook for a trigger type. Dry run by default. Returns the existing registration when the same triggerType and url (and filter) already exist. Needs a Data Client App token with sites:write.",
      labels: ["live"],
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const path = `/sites/${encodeURIComponent(args.siteId)}/webhooks`;
        const body: Record<string, unknown> = {
          triggerType: args.triggerType,
          url: args.url,
        };
        if (args.filter) body.filter = args.filter;
        // The receiver URL may carry a secret: records keep host + digest only.
        const request = { method: "POST", path, body: await redactBody(body) };
        const instance =
          `create-${args.siteId}-${args.triggerType}-${await urlDigest(
            args.url,
          )}`;

        const { webhooks, truncated } = await readWebhooks(args.siteId, g);
        if (truncated) {
          throw new Error(
            `Webflow reports more webhooks on site ${args.siteId} than it returned; refusing to create against an incomplete list`,
          );
        }
        const wantedFilter = args.filter?.name;
        const existing = webhooks.find((w) =>
          w.triggerType === args.triggerType && w.url === args.url &&
          ((w.filter as { name?: string } | null | undefined)?.name ??
              undefined) === wantedFilter
        );
        if (existing) {
          context.logger.info(
            "Webhook {triggerType} -> {urlHost} already registered as {id}",
            {
              triggerType: args.triggerType,
              urlHost: urlHost(args.url),
              id: existing.id,
            },
          );
          const changeHandle = await recordChange(context, instance, {
            action: "create",
            dryRun: args.dryRun,
            applied: false,
            request,
            before: await toWebhook(existing),
            note: "The same webhook is already registered",
          });
          const handle = await context.writeResource(
            "webhook",
            sanitizeId(String(existing.id)),
            await toWebhook(existing),
          );
          return { dataHandles: [handle, changeHandle] };
        }
        if (args.dryRun) {
          context.logger.info(
            "DRY RUN: would register webhook {triggerType} -> {urlHost} on site {siteId}",
            {
              triggerType: args.triggerType,
              urlHost: urlHost(args.url),
              siteId: args.siteId,
            },
          );
          const handle = await recordChange(context, instance, {
            action: "create",
            dryRun: true,
            applied: false,
            request,
          });
          return { dataHandles: [handle] };
        }
        context.logger.info(
          "Registering webhook {triggerType} -> {urlHost} on site {siteId}",
          {
            triggerType: args.triggerType,
            urlHost: urlHost(args.url),
            siteId: args.siteId,
          },
        );
        const created = await webflowApi(path, g, {
          method: "POST",
          body,
        }) as Record<string, unknown>;
        const changeHandle = await recordChange(context, instance, {
          action: "create",
          dryRun: false,
          applied: true,
          request,
          after: await toWebhook(created),
        });
        if (typeof created.id !== "string" || created.id === "") {
          throw new Error(
            "Webflow accepted the webhook but returned no id; run list to confirm it",
          );
        }
        const handle = await context.writeResource(
          "webhook",
          sanitizeId(created.id),
          await toWebhook(created),
        );
        return { dataHandles: [handle, changeHandle] };
      },
    },

    remove: {
      description:
        "Destructive: delete a webhook registration. Dry run by default. Reads the webhook first so the ID is verified; a 404 on that read fails, a 404 on the delete itself counts as already removed.",
      labels: ["live"],
      arguments: RemoveArgs,
      execute: async (
        args: z.infer<typeof RemoveArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const path = `/webhooks/${encodeURIComponent(args.webhookId)}`;
        const live = await webflowApi(path, g) as Record<string, unknown>;
        const before = await toWebhook(live);
        const request = { method: "DELETE", path };
        const instance = `remove-${args.webhookId}`;
        if (args.dryRun) {
          context.logger.info(
            "DRY RUN: would remove webhook {id} ({triggerType} -> {urlHost})",
            {
              id: args.webhookId,
              triggerType: before.triggerType,
              urlHost: before.urlHost,
            },
          );
          const handle = await recordChange(context, instance, {
            action: "remove",
            dryRun: true,
            applied: false,
            request,
            before,
          });
          return { dataHandles: [handle] };
        }
        context.logger.info(
          "Removing webhook {id} ({triggerType} -> {urlHost})",
          {
            id: args.webhookId,
            triggerType: before.triggerType,
            urlHost: before.urlHost,
          },
        );
        let note: string | undefined;
        try {
          await webflowApi(path, g, { method: "DELETE" });
        } catch (err) {
          if (!isWebflowStatus(err, 404)) throw err;
          note = "Webflow answered 404: the webhook was already removed";
        }
        const handle = await recordChange(context, instance, {
          action: "remove",
          dryRun: false,
          applied: note === undefined,
          request,
          before,
          note,
        });
        // Webflow no longer has it: drop the stored webhook so data.latest
        // does not keep returning a deleted object.
        await context.deleteResource?.(sanitizeId(args.webhookId));
        return { dataHandles: [handle] };
      },
    },
  },

  checks: {
    "webflow-webhook-token-valid": tokenCheck(
      "Verify the Webflow API token can reach the Data API before a webhook is created or removed.",
      ["create", "remove"],
    ),
  },
};
