import { z } from "npm:zod@4.3.6";
import {
  changeResource,
  declaredOnly,
  DryRunArg,
  recordChange,
  sanitizeId,
  tokenCheck,
  webflowApi,
  WebflowGlobalArgsSchema,
  webflowPaginated,
} from "./_client.ts";
import type { MethodContext } from "./_client.ts";

const FieldSchema = z.object({
  id: z.string(),
  isEditable: z.boolean(),
  isRequired: z.boolean(),
  type: z.string(),
  slug: z.string(),
  displayName: z.string(),
  helpText: z.string().nullable().optional(),
  // Validations differ per field type (options for Option, the target
  // collection for Reference, limits for Number...), so they are kept as a
  // record rather than one fixed shape.
  validations: z.record(z.string(), z.unknown()).nullable().optional(),
});

const CollectionSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  singularName: z.string(),
  slug: z.string(),
  createdOn: z.string(),
  lastUpdated: z.string(),
  fields: z.array(FieldSchema),
});

/** Field types Webflow accepts as a plain (static) custom field. */
export const STATIC_FIELD_TYPES = [
  "Color",
  "DateTime",
  "Email",
  "File",
  "Image",
  "Link",
  "MultiImage",
  "Number",
  "Phone",
  "PlainText",
  "RichText",
  "Switch",
  "VideoLink",
] as const;

const fieldBase = {
  displayName: z.string().min(1).describe("Field display name"),
  isRequired: z.boolean().optional().describe(
    "Whether items must set this field",
  ),
  helpText: z.string().optional().describe("Help text shown to editors"),
};

/**
 * A custom field to create, in one of the three shapes of Webflow's
 * create-field and create-collection requests: a static field, an Option
 * field with its choices, or a Reference/MultiReference to another
 * collection. Field validations cannot be set through the API.
 */
export const FieldDefinitionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.enum(STATIC_FIELD_TYPES),
    ...fieldBase,
  }).strict(),
  z.object({
    type: z.literal("Option"),
    ...fieldBase,
    metadata: z.object({
      options: z.array(
        z.object({
          name: z.string().min(1),
          id: z.string().optional(),
        }).strict(),
      ).min(1),
    }).strict(),
  }).strict(),
  z.object({
    type: z.enum(["Reference", "MultiReference"]),
    ...fieldBase,
    metadata: z.object({
      collectionId: z.string().min(1).describe("Referenced collection ID"),
    }).strict(),
  }).strict(),
]);

const FieldGroupSchema = z.object({
  displayName: z.string().min(1).max(64),
  fieldIds: z.array(z.string()),
  description: z.string().max(256).optional(),
}).strict();

function collectionPath(collectionId: string): string {
  return `/collections/${encodeURIComponent(collectionId)}`;
}

/** Fetch a collection; used for dry-run previews and post-write refresh. */
async function getCollection(
  collectionId: string,
  g: Parameters<typeof webflowApi>[1],
): Promise<Record<string, unknown>> {
  return await webflowApi(collectionPath(collectionId), g) as Record<
    string,
    unknown
  >;
}

/** Find a field in a collection by id; throws when it is not there. */
function findField(
  collection: Record<string, unknown>,
  fieldId: string,
): Record<string, unknown> {
  const fields = Array.isArray(collection.fields)
    ? collection.fields as Record<string, unknown>[]
    : [];
  const field = fields.find((f) => f.id === fieldId);
  if (!field) {
    throw new Error(
      `Field ${fieldId} is not in collection ${String(collection.id)}`,
    );
  }
  return field;
}

/**
 * Stored instance name for a collection: `<slug>-<collectionId>`, so two
 * sites that each have a `blog` collection never overwrite each other. With
 * no slug the id alone is used; with no id, `fallback`.
 */
export function collectionInstance(
  coll: Record<string, unknown>,
  fallback: string,
): string {
  const id = typeof coll.id === "string" && coll.id !== "" ? coll.id : fallback;
  return sanitizeId(
    typeof coll.slug === "string" && coll.slug !== ""
      ? `${coll.slug}-${id}`
      : id,
  );
}

// Method argument schemas, hoisted so each execute is typed from its schema
// and the registry can read every method from this file.

const ListArgs = z.object({
  siteId: z.string().describe("Webflow site ID"),
});

const GetArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
});

const CreateArgs = z.object({
  siteId: z.string().describe("Webflow site ID"),
  displayName: z.string().min(1).describe(
    "Collection name, unique within the site",
  ),
  singularName: z.string().min(1).describe("Name of one item"),
  slug: z.string().min(1).optional().describe("Collection URL slug"),
  fields: z.array(FieldDefinitionSchema).optional().describe(
    "Custom fields to add; name and slug fields are created automatically",
  ),
  dryRun: DryRunArg,
});

const UpdateArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  displayName: z.string().min(1).optional(),
  singularName: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  fieldGroups: z.array(FieldGroupSchema).max(50).optional().describe(
    "Field groups; replaces every existing group",
  ),
  dryRun: DryRunArg,
}).refine(
  (a) =>
    a.displayName !== undefined || a.singularName !== undefined ||
    a.slug !== undefined || a.fieldGroups !== undefined,
  "Give at least one of displayName, singularName, slug or fieldGroups",
);

const CreateFieldArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  field: FieldDefinitionSchema.describe("The field to create"),
  dryRun: DryRunArg,
});

const UpdateFieldArgs = z.object({
  collectionId: z.string().describe("Webflow collection ID"),
  fieldId: z.string().describe("Field ID (from get)"),
  displayName: z.string().min(1).optional(),
  helpText: z.string().optional(),
  isRequired: z.boolean().optional(),
  dryRun: DryRunArg,
}).refine(
  (a) =>
    a.displayName !== undefined || a.helpText !== undefined ||
    a.isRequired !== undefined,
  "Give at least one of displayName, helpText or isRequired",
);

/**
 * `@dougschaefer/webflow-collection` model — discovers and inspects
 * Webflow CMS collection schemas. List enumerates collections within
 * a site. Get returns a collection's full field schema including
 * field types, reference relations, validation, and required flags
 * — the entry point for any workflow that needs to know what
 * fieldData shape webflow-cms-item.create or .update expects.
 *
 * Create, update, createField and updateField change the schema. All four
 * default to a dry run that reads the current collection and stores the
 * request it would send as a `change` record; pass `dryRun: false` to apply.
 * Collection and field deletion are deliberately not offered.
 */
export const model = {
  type: "@dougschaefer/webflow-collection",
  version: "2026.12.14.2",
  upgrades: [
    {
      toVersion: "2026.10.07.1",
      description:
        "Version aligned with the webflow-cms-item live/bulk method release; globalArguments unchanged",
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
        "Added create, update, createField and updateField (dry run by default) and the change record resource. Stored collections keep only the declared fields (fields keep helpText and validations); stored collection instances are renamed from <slug> to <slug>-<collectionId> so two sites with the same collection slug no longer overwrite each other (re-run list to repopulate; records under the old names are not migrated), and list and get use the same naming helper as the write methods; globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: WebflowGlobalArgsSchema,
  resources: {
    collection: {
      description: "Webflow CMS collection with field definitions",
      schema: CollectionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    change: changeResource,
  },
  methods: {
    list: {
      description: "List all CMS collections for a site.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const collections = await webflowPaginated(
          `/sites/${encodeURIComponent(args.siteId)}/collections`,
          g,
          "collections",
        ) as Record<string, unknown>[];

        context.logger.info("Found {count} collections for site {siteId}", {
          count: collections.length,
          siteId: args.siteId,
        });

        // List entries carry no fields. Store each collection's full
        // detail so list never overwrites what get stored with a
        // field-less copy under the same instance name.
        const handles = [];
        for (const entry of collections) {
          const coll = await getCollection(String(entry.id), g);
          const handle = await context.writeResource(
            "collection",
            collectionInstance(coll, String(entry.id)),
            declaredOnly(CollectionSchema, coll),
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a specific collection with its field schema.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const coll = await webflowApi(
          `/collections/${encodeURIComponent(args.collectionId)}`,
          g,
        ) as Record<string, unknown>;

        const handle = await context.writeResource(
          "collection",
          collectionInstance(coll, args.collectionId),
          declaredOnly(CollectionSchema, coll),
        );

        context.logger.info("Retrieved collection {name}", {
          name: coll.displayName,
        });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a CMS collection with optional custom fields. Dry run by default. Returns the existing collection instead when one with the same displayName or slug exists.",
      labels: ["live"],
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const path = `/sites/${encodeURIComponent(args.siteId)}/collections`;
        const body: Record<string, unknown> = {
          displayName: args.displayName,
          singularName: args.singularName,
        };
        if (args.slug !== undefined) body.slug = args.slug;
        if (args.fields !== undefined) body.fields = args.fields;

        const existing =
          (await webflowPaginated(path, g, "collections") as Record<
            string,
            unknown
          >[]).find((c) =>
            c.displayName === args.displayName ||
            (args.slug !== undefined && c.slug === args.slug)
          );
        if (existing) {
          // List entries carry no fields; store the full collection.
          const full = await getCollection(String(existing.id), g);
          context.logger.info(
            "Collection {name} already exists as {id}; not creating it",
            { name: args.displayName, id: existing.id },
          );
          const changeHandle = await recordChange(
            context,
            `create-${args.siteId}-${args.displayName}`,
            {
              action: "create",
              dryRun: args.dryRun,
              applied: false,
              request: { method: "POST", path, body },
              before: full,
              note: "A collection with this displayName or slug already exists",
            },
          );
          const handle = await context.writeResource(
            "collection",
            collectionInstance(full, args.displayName),
            declaredOnly(CollectionSchema, full),
          );
          return { dataHandles: [handle, changeHandle] };
        }

        if (args.dryRun) {
          context.logger.info(
            "DRY RUN: would create collection {name} with {count} custom fields on site {siteId}",
            {
              name: args.displayName,
              count: args.fields?.length ?? 0,
              siteId: args.siteId,
            },
          );
          const handle = await recordChange(
            context,
            `create-${args.siteId}-${args.displayName}`,
            {
              action: "create",
              dryRun: true,
              applied: false,
              request: { method: "POST", path, body },
            },
          );
          return { dataHandles: [handle] };
        }

        context.logger.info("Creating collection {name} on site {siteId}", {
          name: args.displayName,
          siteId: args.siteId,
        });
        const created = await webflowApi(path, g, {
          method: "POST",
          body,
        }) as Record<string, unknown>;
        const changeHandle = await recordChange(
          context,
          `create-${args.siteId}-${args.displayName}`,
          {
            action: "create",
            dryRun: false,
            applied: true,
            request: { method: "POST", path, body },
            after: created,
          },
        );
        const handle = await context.writeResource(
          "collection",
          collectionInstance(created, args.displayName),
          declaredOnly(CollectionSchema, created),
        );
        return { dataHandles: [handle, changeHandle] };
      },
    },

    update: {
      description:
        "Update a collection's displayName, singularName, slug or field groups (fieldGroups replaces the whole list). Dry run by default.",
      labels: ["live"],
      arguments: UpdateArgs,
      execute: async (
        args: z.infer<typeof UpdateArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const path = collectionPath(args.collectionId);
        const body: Record<string, unknown> = {};
        for (
          const k of [
            "displayName",
            "singularName",
            "slug",
            "fieldGroups",
          ] as const
        ) {
          if (args[k] !== undefined) body[k] = args[k];
        }
        const before = await getCollection(args.collectionId, g);
        if (args.dryRun) {
          context.logger.info(
            "DRY RUN: would update collection {id} ({name}): {keys}",
            {
              id: args.collectionId,
              name: before.displayName,
              keys: Object.keys(body).join(", "),
            },
          );
          const handle = await recordChange(
            context,
            `update-${args.collectionId}`,
            {
              action: "update",
              dryRun: true,
              applied: false,
              request: { method: "PATCH", path, body },
              before,
            },
          );
          return { dataHandles: [handle] };
        }
        context.logger.info("Updating collection {id} ({name}): {keys}", {
          id: args.collectionId,
          name: before.displayName,
          keys: Object.keys(body).join(", "),
        });
        const updated = await webflowApi(path, g, {
          method: "PATCH",
          body,
        }) as Record<string, unknown>;
        const changeHandle = await recordChange(
          context,
          `update-${args.collectionId}`,
          {
            action: "update",
            dryRun: false,
            applied: true,
            request: { method: "PATCH", path, body },
            before,
            after: updated,
          },
        );
        const handle = await context.writeResource(
          "collection",
          collectionInstance(updated, args.collectionId),
          declaredOnly(CollectionSchema, updated),
        );
        return { dataHandles: [handle, changeHandle] };
      },
    },

    createField: {
      description:
        "Add one custom field to a collection (static, Option, or Reference/MultiReference). Dry run by default. Skips the create when a field with the same displayName exists.",
      labels: ["live"],
      arguments: CreateFieldArgs,
      execute: async (
        args: z.infer<typeof CreateFieldArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const path = `${collectionPath(args.collectionId)}/fields`;
        const before = await getCollection(args.collectionId, g);
        const fields = Array.isArray(before.fields)
          ? before.fields as Record<string, unknown>[]
          : [];
        const clash = fields.find((f) =>
          f.displayName === args.field.displayName
        );
        const request = { method: "POST", path, body: args.field };
        if (clash) {
          context.logger.info(
            "Field {name} already exists in collection {id} as {fieldId}; not creating it",
            {
              name: args.field.displayName,
              id: args.collectionId,
              fieldId: clash.id,
            },
          );
          const handle = await recordChange(
            context,
            `create-field-${args.collectionId}-${args.field.displayName}`,
            {
              action: "createField",
              dryRun: args.dryRun,
              applied: false,
              request,
              before: clash,
              note: "A field with this displayName already exists",
            },
          );
          return { dataHandles: [handle] };
        }
        if (args.dryRun) {
          context.logger.info(
            "DRY RUN: would add {type} field {name} to collection {id}",
            {
              type: args.field.type,
              name: args.field.displayName,
              id: args.collectionId,
            },
          );
          const handle = await recordChange(
            context,
            `create-field-${args.collectionId}-${args.field.displayName}`,
            { action: "createField", dryRun: true, applied: false, request },
          );
          return { dataHandles: [handle] };
        }
        context.logger.info("Adding {type} field {name} to collection {id}", {
          type: args.field.type,
          name: args.field.displayName,
          id: args.collectionId,
        });
        const created = await webflowApi(path, g, {
          method: "POST",
          body: args.field,
        });
        const changeHandle = await recordChange(
          context,
          `create-field-${args.collectionId}-${args.field.displayName}`,
          {
            action: "createField",
            dryRun: false,
            applied: true,
            request,
            after: created,
          },
        );
        const refreshed = await getCollection(args.collectionId, g);
        const handle = await context.writeResource(
          "collection",
          collectionInstance(refreshed, args.collectionId),
          declaredOnly(CollectionSchema, refreshed),
        );
        return { dataHandles: [handle, changeHandle] };
      },
    },

    updateField: {
      description:
        "Update a custom field's displayName, helpText or isRequired. Dry run by default. Fails if the field is not in the collection.",
      labels: ["live"],
      arguments: UpdateFieldArgs,
      execute: async (
        args: z.infer<typeof UpdateFieldArgs>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const path = `${collectionPath(args.collectionId)}/fields/${
          encodeURIComponent(args.fieldId)
        }`;
        const body: Record<string, unknown> = {};
        for (const k of ["displayName", "helpText", "isRequired"] as const) {
          if (args[k] !== undefined) body[k] = args[k];
        }
        const collection = await getCollection(args.collectionId, g);
        const before = findField(collection, args.fieldId);
        const request = { method: "PATCH", path, body };
        if (args.dryRun) {
          context.logger.info(
            "DRY RUN: would update field {fieldId} ({name}) in collection {id}",
            {
              fieldId: args.fieldId,
              name: before.displayName,
              id: args.collectionId,
            },
          );
          const handle = await recordChange(
            context,
            `update-field-${args.collectionId}-${args.fieldId}`,
            {
              action: "updateField",
              dryRun: true,
              applied: false,
              request,
              before,
            },
          );
          return { dataHandles: [handle] };
        }
        context.logger.info(
          "Updating field {fieldId} ({name}) in collection {id}",
          {
            fieldId: args.fieldId,
            name: before.displayName,
            id: args.collectionId,
          },
        );
        const updated = await webflowApi(path, g, { method: "PATCH", body });
        const changeHandle = await recordChange(
          context,
          `update-field-${args.collectionId}-${args.fieldId}`,
          {
            action: "updateField",
            dryRun: false,
            applied: true,
            request,
            before,
            after: updated,
          },
        );
        const refreshed = await getCollection(args.collectionId, g);
        const handle = await context.writeResource(
          "collection",
          collectionInstance(refreshed, args.collectionId),
          declaredOnly(CollectionSchema, refreshed),
        );
        return { dataHandles: [handle, changeHandle] };
      },
    },
  },

  checks: {
    "webflow-collection-token-valid": tokenCheck(
      "Verify the Webflow API token can reach the Data API before a collection or field schema change.",
      ["create", "update", "createField", "updateField"],
    ),
  },
};
