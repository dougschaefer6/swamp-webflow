import { z } from "npm:zod@4.3.6";
import {
  isWebflowStatus,
  sanitizeId,
  webflowApi,
  WebflowGlobalArgsSchema,
  webflowPaginated,
} from "./_client.ts";
import type {
  CheckContext,
  MethodContext,
  WebflowGlobalArgs,
} from "./_client.ts";

const CmsItemSchema = z.object({
  id: z.string(),
  cmsLocaleId: z.string().optional(),
  lastPublished: z.string().nullable(),
  lastUpdated: z.string(),
  createdOn: z.string(),
  isArchived: z.boolean(),
  isDraft: z.boolean(),
  cmsLocaleIds: z.array(z.string()).optional(),
  // fieldData is the collection's own field map, so its keys vary per
  // collection and are kept as a record.
  fieldData: z.record(z.string(), z.unknown()),
});

/** Keys of {@link CmsItemSchema}; anything else Webflow returns is dropped. */
const ITEM_KEYS = [
  "id",
  "cmsLocaleId",
  "lastPublished",
  "lastUpdated",
  "createdOn",
  "isArchived",
  "isDraft",
  "cmsLocaleIds",
  "fieldData",
] as const;

/** Reduce a Webflow item to the declared fields before it is stored. */
export function toItem(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ITEM_KEYS) {
    if (item[k] !== undefined) out[k] = item[k];
  }
  return out;
}

/**
 * Live (published) item. `isDraft` and `isArchived` are not required in the
 * `/items/live` responses, so they are optional here: a validation failure
 * must never surface after the item has already gone public.
 */
const LiveCmsItemSchema = CmsItemSchema.extend({
  isArchived: z.boolean().optional(),
  isDraft: z.boolean().optional(),
});

const DeleteResultSchema = z.object({
  collectionId: z.string(),
  itemIds: z.array(z.string()),
  notFoundIds: z.array(z.string()).describe(
    "Requested ids Webflow did not have, so nothing was deleted for them",
  ),
  deletedAt: z.string(),
});

const PublishResultSchema = z.object({
  collectionId: z.string(),
  requestedIds: z.array(z.string()),
  publishedItemIds: z.array(z.string()),
  errors: z.array(z.unknown()),
  publishedAt: z.string(),
});

const UnpublishResultSchema = z.object({
  collectionId: z.string(),
  unpublishedIds: z.array(z.string()),
  unpublishedAt: z.string(),
});

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Instance name for a stored item: `<collectionId>-<slug>`, the slug
 * falling back to the item id, then to `fallback`. The collection id keeps
 * two collections that share a slug from overwriting each other. When the
 * item carries `cmsLocaleIds` (as `/items/bulk` responses do) the locale ids
 * are appended so the same slug created in different locales never
 * overwrites another locale's record.
 */
export function itemInstanceName(
  item: Record<string, unknown>,
  collectionId: string,
  fallback?: string,
): string {
  const fieldData = item.fieldData as Record<string, unknown> ?? {};
  const base = nonEmptyString(fieldData.slug) ?? nonEmptyString(item.id) ??
    nonEmptyString(fallback);
  if (!base) {
    throw new Error(
      "Webflow item has no slug or id to name its stored resource",
    );
  }
  const locales = Array.isArray(item.cmsLocaleIds)
    ? item.cmsLocaleIds.filter((l): l is string =>
      nonEmptyString(l) !== undefined
    )
    : [];
  const suffix = locales.length > 0 ? `-${locales.join("-")}` : "";
  return sanitizeId(`${collectionId}-${base}${suffix}`);
}

/**
 * Normalise a write response that is either a single item or `{ items }`
 * (the documented shapes of `PATCH /items` and `POST /items/bulk`).
 */
function itemsFromResponse(
  result: Record<string, unknown>,
): Record<string, unknown>[] {
  if (Array.isArray(result.items)) {
    return result.items as Record<string, unknown>[];
  }
  return result.id ? [result] : [];
}

/**
 * Find existing staged items by slug, keyed by slug. One slug uses the
 * `slug` query filter; several list the collection once and match locally.
 * Only a 404 is read as "none found"; any other failure (401, 403, 429
 * after retries, 5xx) is thrown, because silently skipping the lookup
 * would disable the duplicate guard.
 */
async function findItemsBySlug(
  collectionId: string,
  slugs: string[],
  context: MethodContext,
): Promise<Map<string, Record<string, unknown>>> {
  const found = new Map<string, Record<string, unknown>>();
  if (slugs.length === 0) return found;
  const wanted = new Set(slugs);
  try {
    const items = await webflowPaginated(
      `/collections/${encodeURIComponent(collectionId)}/items`,
      context.globalArgs,
      "items",
      slugs.length === 1 ? { slug: slugs[0] } : undefined,
    ) as Record<string, unknown>[];
    for (const i of items) {
      const slug = (i.fieldData as Record<string, unknown> ?? {}).slug;
      if (typeof slug === "string" && wanted.has(slug) && !found.has(slug)) {
        found.set(slug, i);
      }
    }
  } catch (err) {
    if (!isWebflowStatus(err, 404)) throw err;
    context.logger.info(
      "Slug lookup in collection {collectionId} returned 404; treating as no existing items",
      { collectionId },
    );
  }
  return found;
}

// Method argument schemas, hoisted so each execute is typed from its schema
// and the registry can read every method from this file.

const ListArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
});

const GetArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  itemId: z.string().describe("Webflow item ID"),
});

const CreateArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  fieldData: z.record(z.string(), z.unknown()).describe(
    "Field data for the new item",
  ),
  isDraft: z.boolean().optional().default(false).describe(
    "Create as draft",
  ),
});

const UpdateArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  itemId: z.string().describe("Webflow item ID"),
  fieldData: z.record(z.string(), z.unknown()).describe(
    "Fields to update (partial)",
  ),
});

const DeleteArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  itemId: z.string().describe("Webflow item ID"),
});

const BatchCreateArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  items: z.array(
    z.object({
      fieldData: z.record(z.string(), z.unknown()),
      isDraft: z.boolean().optional().default(false),
    }),
  ).min(1).max(100).describe("Array of items to create (max 100)"),
});

const BatchDeleteArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  itemIds: z.array(z.string()).min(1).max(100).describe(
    "Array of item IDs to delete (max 100)",
  ),
});

const PublishArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  itemIds: z.array(z.string()).min(1).max(100).describe(
    "Array of item IDs to publish (max 100)",
  ),
});

const ListLiveArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
});

const GetLiveArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  itemId: z.string().describe("Webflow item ID"),
});

const CreateLiveArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  fieldData: z.record(z.string(), z.unknown()).describe(
    "Field data for the new item",
  ),
});

const UpdateLiveArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  itemId: z.string().describe("Webflow item ID"),
  fieldData: z.record(z.string(), z.unknown()).describe(
    "Fields to update (partial)",
  ),
});

const UnpublishArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  itemIds: z.array(z.string()).min(1).max(100).describe(
    "Array of item IDs to unpublish (max 100)",
  ),
});

const BulkUpdateArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  items: z.array(
    z.object({
      id: z.string().describe("Webflow item ID"),
      fieldData: z.record(z.string(), z.unknown()).describe(
        "Fields to update (partial)",
      ),
      isDraft: z.boolean().optional(),
      isArchived: z.boolean().optional(),
      cmsLocaleId: z.string().optional(),
    }),
  ).min(1).max(100).describe("Array of item updates (max 100)"),
});

const BulkCreateArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  items: z.array(z.record(z.string(), z.unknown())).min(1).max(100)
    .describe(
      "Array of fieldData objects, one per item to create (max 100)",
    ),
  cmsLocaleIds: z.array(z.string()).optional().describe(
    "Locale IDs to create the items in (defaults to the primary locale)",
  ),
  isDraft: z.boolean().optional().default(false).describe(
    "Create as draft",
  ),
  isArchived: z.boolean().optional().default(false).describe(
    "Create as archived",
  ),
});

const SyncArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
});

/**
 * `@dougschaefer/webflow-cms-item` model — CMS item CRUD against
 * Webflow's Data API v2. List enumerates items within a collection.
 * Get returns a single item by id. Create posts a new staged item with
 * field data matching the collection's schema (use webflow-collection
 * to discover that schema first); create, createLive, batchCreate and
 * bulkCreate skip any slug that already exists. Update patches an
 * existing item's fieldData. Delete reads the item first and treats a
 * missing item as already deleted; batchDelete lists the collection and
 * deletes only the ids it holds. Staged items go live through publish
 * (or a site publish). Stored items are named `<collectionId>-<slug>`.
 *
 * The *Live methods target the published copy of an item through the
 * /items/live endpoints and store results as the separate `liveItem`
 * resource, so staged and live state never overwrite each other.
 * Unpublish removes the live copy but keeps the staged item.
 * bulkUpdate and bulkCreate operate on arrays of items in one request.
 */
export const model = {
  type: "@dougschaefer/webflow-cms-item",
  version: "2026.12.14.2",
  globalArguments: WebflowGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.10.07.1",
      description:
        "Added live-item methods (listLive, getLive, createLive, updateLive, unpublish), bulkUpdate, bulkCreate, the liveItem resource and the deleteResult/publishResult/unpublishResult records; globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.08.1",
      description:
        "Version aligned with the webflow-page JSON-LD, custom code and DOM write release; globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.1",
      description:
        "Version aligned with the webflow-designer (MCP-backed page building) release; globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.2",
      description:
        "Version aligned with the webflow-designer warnings and media-query check release; globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.1",
      description:
        "Stored item and liveItem instances are renamed from <slug> to <collectionId>-<slug> so collections sharing a slug no longer overwrite each other (re-run list or sync to repopulate; records under the old names are not migrated). Stored items keep only the declared fields. publish now fails when Webflow reports per-item errors, and accepts at most 100 ids. batchCreate skips slugs that already exist. The slug lookup no longer swallows non-404 errors. delete and batchDelete remove the stored item records. globalArguments unchanged",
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
    item: {
      description: "Webflow CMS collection item with field data",
      schema: CmsItemSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    liveItem: {
      description:
        "Published (live) copy of a Webflow CMS collection item with field data",
      schema: LiveCmsItemSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    deleteResult: {
      description:
        "Record of a delete or batchDelete: the item ids removed and any already gone",
      schema: DeleteResultSchema,
      lifetime: "90d",
      garbageCollection: 20,
    },
    publishResult: {
      description:
        "Record of an item publish: requested ids and Webflow's published ids and errors",
      schema: PublishResultSchema,
      lifetime: "90d",
      garbageCollection: 20,
    },
    unpublishResult: {
      description:
        "Record of an unpublish: the item ids taken off the live site (primary locale)",
      schema: UnpublishResultSchema,
      lifetime: "90d",
      garbageCollection: 20,
    },
  },
  methods: {
    list: {
      description: "List all items in a CMS collection.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const items = await webflowPaginated(
          `/collections/${encodeURIComponent(args.collectionId)}/items`,
          g,
          "items",
        ) as Record<string, unknown>[];

        context.logger.info(
          "Found {count} items in collection {collectionId}",
          {
            count: items.length,
            collectionId: args.collectionId,
          },
        );

        const handles = [];
        for (const item of items) {
          const handle = await context.writeResource(
            "item",
            itemInstanceName(item, args.collectionId),
            toItem(item),
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a specific CMS item by ID.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const item = await webflowApi(
          `/collections/${encodeURIComponent(args.collectionId)}/items/${
            encodeURIComponent(args.itemId)
          }`,
          g,
        ) as Record<string, unknown>;

        const name = itemInstanceName(item, args.collectionId, args.itemId);
        const handle = await context.writeResource("item", name, toItem(item));

        context.logger.info("Retrieved item {name}", { name });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a new CMS item in a collection. Idempotent: if an item with the same slug already exists it is returned rather than duplicated.",
      labels: ["live"],
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;

        // Idempotency: if fieldData includes a slug, check whether an item with
        // that slug already exists in the collection and return it without
        // creating a duplicate.
        const desiredSlug = nonEmptyString(args.fieldData.slug);
        if (desiredSlug) {
          const match = (await findItemsBySlug(
            args.collectionId,
            [desiredSlug],
            context,
          )).get(desiredSlug);
          if (match) {
            const handle = await context.writeResource(
              "item",
              itemInstanceName(match, args.collectionId),
              toItem(match),
            );
            context.logger.info(
              "Item with slug {slug} already exists in collection {collectionId} — skipping create",
              { slug: desiredSlug, collectionId: args.collectionId },
            );
            return { dataHandles: [handle] };
          }
        }

        context.logger.info(
          "Creating item with slug {slug} in collection {collectionId}",
          { slug: desiredSlug ?? "(none)", collectionId: args.collectionId },
        );
        const item = await webflowApi(
          `/collections/${encodeURIComponent(args.collectionId)}/items`,
          g,
          {
            method: "POST",
            body: {
              fieldData: args.fieldData,
              isDraft: args.isDraft,
            },
          },
        ) as Record<string, unknown>;

        const name = itemInstanceName(item, args.collectionId);
        const handle = await context.writeResource("item", name, toItem(item));

        context.logger.info(
          "Created item {name} in collection {collectionId}",
          { name, collectionId: args.collectionId },
        );
        return { dataHandles: [handle] };
      },
    },

    update: {
      description: "Update an existing CMS item's field data.",
      labels: ["live"],
      arguments: UpdateArgs,
      execute: async (
        args: z.infer<typeof UpdateArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        context.logger.info(
          "Updating item {itemId} in collection {collectionId}",
          { itemId: args.itemId, collectionId: args.collectionId },
        );
        const item = await webflowApi(
          `/collections/${encodeURIComponent(args.collectionId)}/items/${
            encodeURIComponent(args.itemId)
          }`,
          g,
          {
            method: "PATCH",
            body: { fieldData: args.fieldData },
          },
        ) as Record<string, unknown>;

        const name = itemInstanceName(item, args.collectionId, args.itemId);
        const handle = await context.writeResource("item", name, toItem(item));

        context.logger.info("Updated item {name}", { name });
        return { dataHandles: [handle] };
      },
    },

    delete: {
      description:
        "Delete a CMS item. Verify the item ID before calling. Reads the item first; a missing item is recorded as already deleted. Removes the stored item record.",
      labels: ["live"],
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const path = `/collections/${
          encodeURIComponent(args.collectionId)
        }/items/${encodeURIComponent(args.itemId)}`;
        context.logger.info(
          "Deleting item {itemId} from collection {collectionId}",
          { itemId: args.itemId, collectionId: args.collectionId },
        );
        // Read first so the stored record's name (collection + slug) is
        // known; a 404 here means the item is already gone.
        let current: Record<string, unknown> | undefined;
        try {
          current = await webflowApi(path, g) as Record<string, unknown>;
        } catch (err) {
          if (!isWebflowStatus(err, 404)) throw err;
        }
        let notFound = current === undefined;
        if (current) {
          try {
            await webflowApi(path, g, { method: "DELETE" });
          } catch (err) {
            // An HTTP 404 means it's already gone — treat as success
            if (!isWebflowStatus(err, 404)) throw err;
            notFound = true;
          }
        }

        if (notFound) {
          context.logger.info(
            "Item {itemId} not found in collection {collectionId} — already deleted",
            { itemId: args.itemId, collectionId: args.collectionId },
          );
        } else {
          context.logger.info(
            "Deleted item {itemId} from collection {collectionId}",
            { itemId: args.itemId, collectionId: args.collectionId },
          );
        }
        // Webflow no longer has it: drop the stored item so data.latest
        // does not keep returning a deleted object.
        if (current) {
          await context.deleteResource?.(
            itemInstanceName(current, args.collectionId, args.itemId),
          );
        }

        const handle = await context.writeResource(
          "deleteResult",
          `delete-${sanitizeId(args.itemId)}`,
          {
            collectionId: args.collectionId,
            itemIds: [args.itemId],
            notFoundIds: notFound ? [args.itemId] : [],
            deletedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    batchCreate: {
      description:
        "Create multiple CMS items in a single request. More efficient than looping individual creates. Items whose slug already exists are recorded and skipped, so a retry does not duplicate them.",
      labels: ["live"],
      arguments: BatchCreateArgs,
      execute: async (
        args: z.infer<typeof BatchCreateArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const handles = [];
        context.logger.info(
          "Batch creating {count} items in collection {collectionId}",
          { count: args.items.length, collectionId: args.collectionId },
        );

        // Duplicate guard, shared with create and bulkCreate.
        const slugs = args.items.map((i) => nonEmptyString(i.fieldData.slug))
          .filter((s): s is string => s !== undefined);
        const existing = await findItemsBySlug(
          args.collectionId,
          slugs,
          context,
        );
        const toCreate: typeof args.items = [];
        const queued = new Set<string>();
        for (const i of args.items) {
          const slug = nonEmptyString(i.fieldData.slug);
          const match = slug ? existing.get(slug) : undefined;
          if (!match) {
            // The same slug twice in one input would create a duplicate (or
            // be rejected by Webflow); keep the first.
            if (slug !== undefined && queued.has(slug)) {
              context.logger.info(
                "Slug {slug} appears more than once in this batch — creating only the first",
                { slug },
              );
              continue;
            }
            if (slug !== undefined) queued.add(slug);
            toCreate.push(i);
            continue;
          }
          context.logger.info(
            "Item with slug {slug} already exists in collection {collectionId} — skipping create",
            { slug, collectionId: args.collectionId },
          );
          handles.push(
            await context.writeResource(
              "item",
              itemInstanceName(match, args.collectionId),
              toItem(match),
            ),
          );
        }
        if (toCreate.length === 0) return { dataHandles: handles };

        const result = await webflowApi(
          `/collections/${encodeURIComponent(args.collectionId)}/items`,
          g,
          {
            method: "POST",
            body: { items: toCreate },
          },
        ) as Record<string, unknown>;

        const created = itemsFromResponse(result);
        context.logger.info(
          "Batch created {count} items in collection {collectionId}",
          { count: created.length, collectionId: args.collectionId },
        );

        for (const item of created) {
          const handle = await context.writeResource(
            "item",
            itemInstanceName(item, args.collectionId),
            toItem(item),
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    batchDelete: {
      description:
        "Delete multiple CMS items in a single request. Verify item IDs before calling. Lists the collection first and deletes only the ids it holds; the rest are recorded as notFoundIds. Removes the stored item records.",
      labels: ["live"],
      arguments: BatchDeleteArgs,
      execute: async (
        args: z.infer<typeof BatchDeleteArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const itemsPath = `/collections/${
          encodeURIComponent(args.collectionId)
        }/items`;
        context.logger.info(
          "Batch deleting items {itemIds} from collection {collectionId}",
          { itemIds: args.itemIds.join(", "), collectionId: args.collectionId },
        );
        // One listing tells which ids exist (and their slugs, which name
        // the stored records) without a GET per item.
        const listed = await webflowPaginated(itemsPath, g, "items") as Record<
          string,
          unknown
        >[];
        const byId = new Map(listed.map((i) => [String(i.id), i]));
        const requested = [...new Set(args.itemIds)];
        const present = requested.filter((id) => byId.has(id));
        const notFoundIds = requested.filter((id) => !byId.has(id));

        if (present.length > 0) {
          // DELETE /collections/{id}/items takes { items: [{ id, cmsLocaleIds? }] };
          // without cmsLocaleIds only the primary locale is deleted.
          await webflowApi(itemsPath, g, {
            method: "DELETE",
            body: { items: present.map((id) => ({ id })) },
          });
        }

        context.logger.info(
          "Batch deleted {count} items from collection {collectionId}; {missing} not found",
          {
            count: present.length,
            missing: notFoundIds.length,
            collectionId: args.collectionId,
          },
        );
        for (const id of present) {
          await context.deleteResource?.(
            itemInstanceName(byId.get(id)!, args.collectionId, id),
          );
        }

        const handle = await context.writeResource(
          "deleteResult",
          `batch-delete-${sanitizeId(args.collectionId)}`,
          {
            collectionId: args.collectionId,
            itemIds: present,
            notFoundIds,
            deletedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    publish: {
      description:
        "Publish up to 100 CMS items to make them live. Fails, after recording the result, when Webflow reports per-item errors or publishes fewer items than requested.",
      labels: ["live"],
      arguments: PublishArgs,
      execute: async (
        args: z.infer<typeof PublishArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        context.logger.info(
          "Publishing items {itemIds} in collection {collectionId}",
          { itemIds: args.itemIds.join(", "), collectionId: args.collectionId },
        );
        const result = await webflowApi(
          `/collections/${encodeURIComponent(args.collectionId)}/items/publish`,
          g,
          {
            method: "POST",
            body: { itemIds: args.itemIds },
          },
        ) as Record<string, unknown>;

        const publishedItemIds = Array.isArray(result.publishedItemIds)
          ? result.publishedItemIds as string[]
          : [];
        const errors = Array.isArray(result.errors) ? result.errors : [];
        const requested = new Set(args.itemIds);
        context.logger.info(
          "Published {count} of {requested} items in collection {collectionId}",
          {
            count: publishedItemIds.length,
            requested: requested.size,
            collectionId: args.collectionId,
          },
        );

        const handle = await context.writeResource(
          "publishResult",
          `publish-${sanitizeId(args.collectionId)}`,
          {
            collectionId: args.collectionId,
            requestedIds: args.itemIds,
            publishedItemIds,
            errors,
            publishedAt: new Date().toISOString(),
          },
        );

        // Webflow answers 202 even when some items could not be published;
        // the result is recorded above, then the method fails.
        // Only judge completeness when Webflow returned the id list.
        const published = new Set(publishedItemIds);
        const missing = Array.isArray(result.publishedItemIds)
          ? [...requested].filter((id) => !published.has(id))
          : [];
        if (errors.length > 0 || missing.length > 0) {
          throw new Error(
            `Webflow published ${published.size} of ${requested.size} items in collection ${args.collectionId}` +
              (missing.length > 0
                ? `; not published: ${missing.join(", ")}`
                : "") +
              (errors.length > 0 ? `; errors: ${JSON.stringify(errors)}` : "") +
              ". The publishResult record holds the details.",
          );
        }
        return { dataHandles: [handle] };
      },
    },

    listLive: {
      description: "List all published (live) items in a CMS collection.",
      arguments: ListLiveArgs,
      execute: async (
        args: z.infer<typeof ListLiveArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const items = await webflowPaginated(
          `/collections/${encodeURIComponent(args.collectionId)}/items/live`,
          g,
          "items",
        ) as Record<string, unknown>[];

        context.logger.info(
          "Found {count} live items in collection {collectionId}",
          { count: items.length, collectionId: args.collectionId },
        );

        const handles = [];
        for (const item of items) {
          const handle = await context.writeResource(
            "liveItem",
            itemInstanceName(item, args.collectionId),
            toItem(item),
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getLive: {
      description: "Get the published (live) copy of a CMS item by ID.",
      arguments: GetLiveArgs,
      execute: async (
        args: z.infer<typeof GetLiveArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const item = await webflowApi(
          `/collections/${encodeURIComponent(args.collectionId)}/items/${
            encodeURIComponent(args.itemId)
          }/live`,
          g,
        ) as Record<string, unknown>;

        const name = itemInstanceName(item, args.collectionId, args.itemId);
        const handle = await context.writeResource(
          "liveItem",
          name,
          toItem(item),
        );

        context.logger.info("Retrieved live item {name}", { name });
        return { dataHandles: [handle] };
      },
    },

    createLive: {
      description:
        "Create a CMS item and publish it immediately, without a separate publish step.",
      labels: ["live"],
      arguments: CreateLiveArgs,
      execute: async (
        args: z.infer<typeof CreateLiveArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;

        // Duplicate guard, shared with create: a retry after a create that
        // landed must not publish a second item with the same slug.
        const desiredSlug = nonEmptyString(args.fieldData.slug);
        if (desiredSlug) {
          const match = (await findItemsBySlug(
            args.collectionId,
            [desiredSlug],
            context,
          )).get(desiredSlug);
          if (match) {
            const handle = await context.writeResource(
              "item",
              itemInstanceName(match, args.collectionId),
              toItem(match),
            );
            context.logger.info(
              "Item with slug {slug} already exists in collection {collectionId} — skipping createLive; it was not re-published (run publish if it should be live)",
              { slug: desiredSlug, collectionId: args.collectionId },
            );
            return { dataHandles: [handle] };
          }
        }

        context.logger.info(
          "Creating and publishing item with slug {slug} in collection {collectionId}",
          { slug: desiredSlug ?? "(none)", collectionId: args.collectionId },
        );
        const item = await webflowApi(
          `/collections/${encodeURIComponent(args.collectionId)}/items/live`,
          g,
          {
            method: "POST",
            body: { fieldData: args.fieldData, isDraft: false },
          },
        ) as Record<string, unknown>;

        const name = itemInstanceName(item, args.collectionId);
        const handle = await context.writeResource(
          "liveItem",
          name,
          toItem(item),
        );

        context.logger.info(
          "Created live item {name} in collection {collectionId}",
          { name, collectionId: args.collectionId },
        );
        return { dataHandles: [handle] };
      },
    },

    updateLive: {
      description:
        "Update a published (live) CMS item's field data directly, without re-publishing.",
      labels: ["live"],
      arguments: UpdateLiveArgs,
      execute: async (
        args: z.infer<typeof UpdateLiveArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        context.logger.info(
          "Updating live item {itemId} in collection {collectionId}",
          { itemId: args.itemId, collectionId: args.collectionId },
        );
        const item = await webflowApi(
          `/collections/${encodeURIComponent(args.collectionId)}/items/${
            encodeURIComponent(args.itemId)
          }/live`,
          g,
          {
            method: "PATCH",
            body: { fieldData: args.fieldData },
          },
        ) as Record<string, unknown>;

        const name = itemInstanceName(item, args.collectionId, args.itemId);
        const handle = await context.writeResource(
          "liveItem",
          name,
          toItem(item),
        );

        context.logger.info("Updated live item {name}", { name });
        return { dataHandles: [handle] };
      },
    },

    unpublish: {
      description:
        "Unpublish one or more live CMS items. The staged items are kept (this is not a delete). Verify item IDs before calling.",
      labels: ["live"],
      arguments: UnpublishArgs,
      execute: async (
        args: z.infer<typeof UnpublishArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        context.logger.info(
          "Unpublishing items {itemIds} in collection {collectionId}",
          { itemIds: args.itemIds.join(", "), collectionId: args.collectionId },
        );
        await webflowApi(
          `/collections/${encodeURIComponent(args.collectionId)}/items/live`,
          g,
          {
            method: "DELETE",
            body: { items: args.itemIds.map((id) => ({ id })) },
          },
        );

        context.logger.info(
          "Unpublished {count} items in collection {collectionId}",
          { count: args.itemIds.length, collectionId: args.collectionId },
        );

        const handle = await context.writeResource(
          "unpublishResult",
          `unpublish-${sanitizeId(args.collectionId)}`,
          {
            collectionId: args.collectionId,
            unpublishedIds: args.itemIds,
            unpublishedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    bulkUpdate: {
      description:
        "Update the staged field data of multiple CMS items in a single request.",
      labels: ["live"],
      arguments: BulkUpdateArgs,
      execute: async (
        args: z.infer<typeof BulkUpdateArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const requestedIds = [...new Set(args.items.map((i) => i.id))];
        context.logger.info(
          "Bulk updating items {itemIds} in collection {collectionId}",
          { itemIds: requestedIds.join(", "), collectionId: args.collectionId },
        );
        const result = await webflowApi(
          `/collections/${encodeURIComponent(args.collectionId)}/items`,
          g,
          {
            method: "PATCH",
            body: { items: args.items },
          },
        ) as Record<string, unknown>;

        // The 200 response is a single item or { items }; record whatever
        // came back before judging completeness.
        const updated = itemsFromResponse(result);
        const handles = [];
        for (const item of updated) {
          const handle = await context.writeResource(
            "item",
            itemInstanceName(item, args.collectionId),
            toItem(item),
          );
          handles.push(handle);
        }

        const returnedIds = new Set(updated.map((i) => i.id));
        const missing = requestedIds.filter((id) => !returnedIds.has(id));
        const appliedCount = requestedIds.length - missing.length;
        if (missing.length > 0) {
          throw new Error(
            `Webflow bulkUpdate returned ${appliedCount} of ${requestedIds.length} requested items in collection ${args.collectionId}; missing ids: ${
              missing.join(", ")
            }. The ${appliedCount} returned items were recorded.`,
          );
        }

        context.logger.info(
          "Bulk updated {count} items in collection {collectionId}",
          { count: appliedCount, collectionId: args.collectionId },
        );
        return { dataHandles: handles };
      },
    },

    bulkCreate: {
      description:
        "Create one or more CMS items, optionally across several locales, in a single request via /items/bulk.",
      labels: ["live"],
      arguments: BulkCreateArgs,
      execute: async (
        args: z.infer<typeof BulkCreateArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const handles = [];

        // Duplicate guard, shared with create: items whose slug already
        // exists are recorded and skipped rather than created again.
        const slugs = args.items.map((fd) => nonEmptyString(fd.slug)).filter(
          (s): s is string => s !== undefined,
        );
        const existing = await findItemsBySlug(
          args.collectionId,
          slugs,
          context,
        );
        const toCreate: Record<string, unknown>[] = [];
        const queued = new Set<string>();
        for (const fd of args.items) {
          const slug = nonEmptyString(fd.slug);
          const match = slug ? existing.get(slug) : undefined;
          if (!match) {
            // The same slug twice in one input would create a duplicate (or
            // be rejected by Webflow); keep the first.
            if (slug !== undefined && queued.has(slug)) {
              context.logger.info(
                "Slug {slug} appears more than once in this batch — creating only the first",
                { slug },
              );
              continue;
            }
            if (slug !== undefined) queued.add(slug);
            toCreate.push(fd);
            continue;
          }
          context.logger.info(
            "Item with slug {slug} already exists in collection {collectionId} — skipping create",
            { slug, collectionId: args.collectionId },
          );
          handles.push(
            await context.writeResource(
              "item",
              itemInstanceName(match, args.collectionId),
              toItem(match),
            ),
          );
        }
        if (toCreate.length === 0) return { dataHandles: handles };

        const body: Record<string, unknown> = {
          isDraft: args.isDraft,
          isArchived: args.isArchived,
          fieldData: toCreate.length === 1 ? toCreate[0] : toCreate,
        };
        if (args.cmsLocaleIds?.length) body.cmsLocaleIds = args.cmsLocaleIds;

        context.logger.info(
          "Bulk creating {count} items in collection {collectionId}",
          { count: toCreate.length, collectionId: args.collectionId },
        );
        const result = await webflowApi(
          `/collections/${encodeURIComponent(args.collectionId)}/items/bulk`,
          g,
          { method: "POST", body },
        ) as Record<string, unknown>;

        // The endpoint returns { items: [...] } for multiple fieldData
        // objects and a single item when one fieldData object was sent.
        const created = itemsFromResponse(result);

        context.logger.info(
          "Bulk created {count} items in collection {collectionId}",
          { count: created.length, collectionId: args.collectionId },
        );

        for (const item of created) {
          const handle = await context.writeResource(
            "item",
            itemInstanceName(item, args.collectionId),
            toItem(item),
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    sync: {
      description:
        "Re-list all items in a collection and refresh stored resources. Run after a create/update/delete cycle to bring CEL-readable state current.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const items = await webflowPaginated(
          `/collections/${encodeURIComponent(args.collectionId)}/items`,
          g,
          "items",
        ) as Record<string, unknown>[];

        context.logger.info(
          "Synced {count} items for collection {collectionId}",
          { count: items.length, collectionId: args.collectionId },
        );

        const handles = [];
        for (const item of items) {
          const handle = await context.writeResource(
            "item",
            itemInstanceName(item, args.collectionId),
            toItem(item),
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },
  },

  checks: {
    "webflow-token-valid": {
      description:
        "Verify the Webflow API token can reach the sites endpoint before mutating CMS content.",
      labels: ["live"],
      appliesTo: [
        "create",
        "update",
        "delete",
        "batchCreate",
        "batchDelete",
        "publish",
        "createLive",
        "updateLive",
        "unpublish",
        "bulkUpdate",
        "bulkCreate",
      ],
      execute: async (context: CheckContext) => {
        try {
          const g = context.globalArgs as WebflowGlobalArgs;
          const result = await webflowApi("/sites", g) as {
            sites?: unknown[];
          };
          if (!Array.isArray(result.sites)) {
            return {
              pass: false,
              errors: [
                "Webflow API returned unexpected response from /sites — token may lack Sites scope",
              ],
            };
          }
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [`Webflow API token check failed: ${String(err)}`],
          };
        }
      },
    },
  },
};
