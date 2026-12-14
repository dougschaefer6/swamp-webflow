import { z } from "npm:zod@4.3.6";
import {
  changeResource,
  DryRunArg,
  recordChange,
  sanitizeId,
  tokenCheck,
  webflowApi,
  WebflowGlobalArgsSchema,
} from "./_client.ts";
import type { MethodContext, WebflowGlobalArgs } from "./_client.ts";

/** One robots.txt rule group, as Webflow's robots_txt endpoints shape it. */
export const RobotsRuleSchema = z.object({
  userAgent: z.string().min(1).describe("User agent, e.g. * or Googlebot"),
  allows: z.array(z.string()).optional().describe("Allowed paths"),
  disallows: z.array(z.string()).optional().describe("Disallowed paths"),
}).strict();

const RobotsTxtSchema = z.object({
  siteId: z.string(),
  // Rule groups are kept as Webflow returns them (userAgent, allows,
  // disallows); a record keeps any rule field Webflow adds readable.
  rules: z.array(z.record(z.string(), z.unknown())),
  sitemap: z.string().optional(),
  retrievedAt: z.string(),
});

/** The stored robotsTxt record: declared fields only. */
function robotsRecord(
  siteId: string,
  robots: Record<string, unknown>,
): z.infer<typeof RobotsTxtSchema> {
  const out: z.infer<typeof RobotsTxtSchema> = {
    siteId,
    rules: Array.isArray(robots.rules)
      ? robots.rules as Record<string, unknown>[]
      : [],
    retrievedAt: new Date().toISOString(),
  };
  if (typeof robots.sitemap === "string") out.sitemap = robots.sitemap;
  return out;
}

/** Webflow's documented well-known file limits. */
export const WELL_KNOWN_MAX_BYTES = 100 * 1024;

/**
 * Well-known file name: no path separators, and either no extension or
 * one of `.txt`, `.json`, `.noext` (Webflow's allowed list; `.noext` is
 * stripped on upload, e.g. `apple-app-site-association.noext.txt`).
 */
export const WELL_KNOWN_NAME = /^(?!\.)[A-Za-z0-9._-]+$/;

/** Content type for a well-known file: JSON for `.json`, else plain text. */
export function wellKnownContentType(
  fileName: string,
): "application/json" | "text/plain" {
  return fileName.toLowerCase().endsWith(".json")
    ? "application/json"
    : "text/plain";
}

/** True when `name` has no extension or one Webflow accepts. */
export function wellKnownNameAllowed(name: string): boolean {
  if (!WELL_KNOWN_NAME.test(name)) return false;
  const dot = name.lastIndexOf(".");
  if (dot === -1) return true;
  return [".txt", ".json", ".noext"].includes(name.slice(dot).toLowerCase());
}

function robotsPath(siteId: string): string {
  return `/sites/${encodeURIComponent(siteId)}/robots_txt`;
}

function wellKnownPath(siteId: string): string {
  return `/sites/${encodeURIComponent(siteId)}/well_known`;
}

async function readRobots(
  siteId: string,
  g: WebflowGlobalArgs,
): Promise<Record<string, unknown>> {
  return await webflowApi(robotsPath(siteId), g) as Record<string, unknown>;
}

/** Body for a robots_txt write: only the keys the caller set. */
function robotsBody(
  rules: z.infer<typeof RobotsRuleSchema>[] | undefined,
  sitemap: string | undefined,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (rules !== undefined) body.rules = rules;
  if (sitemap !== undefined) body.sitemap = sitemap;
  return body;
}

const robotsWriteArgs = {
  siteId: z.string().describe("Webflow site ID"),
  rules: z.array(RobotsRuleSchema).optional().describe(
    "Rule groups by user agent",
  ),
  sitemap: z.string().url().optional().describe("Sitemap URL"),
  dryRun: DryRunArg,
};

// Method argument schemas, hoisted so each execute is typed from its schema
// and the registry can read every method from this file.

const GetRobotsTxtArgs = z.object({
  siteId: z.string().describe("Webflow site ID"),
});

const ReplaceRobotsTxtArgs = z.object(robotsWriteArgs).refine(
  (a) => a.rules !== undefined || a.sitemap !== undefined,
  "Give rules, sitemap or both",
);

const UpdateRobotsTxtArgs = z.object(robotsWriteArgs).refine(
  (a) => a.rules !== undefined || a.sitemap !== undefined,
  "Give rules, sitemap or both",
);

const DeleteRobotsTxtArgs = z.object({
  siteId: z.string().describe("Webflow site ID"),
  rules: z.array(RobotsRuleSchema).min(1).describe(
    "Rules to remove, by user agent",
  ),
  dryRun: DryRunArg,
});

const SetWellKnownArgs = z.object({
  siteId: z.string().describe("Webflow site ID"),
  fileName: z.string().min(1).refine(
    wellKnownNameAllowed,
    "fileName must be a bare name with no extension or a .txt, .json or .noext extension",
  ).describe("File name, e.g. security.txt"),
  fileData: z.string().min(1).refine(
    (d) => new TextEncoder().encode(d).length < WELL_KNOWN_MAX_BYTES,
    "fileData must be smaller than 100 KB",
  ).describe("File contents"),
  contentType: z.enum(["application/json", "text/plain"]).optional()
    .describe(
      "Content type; omitted, it is application/json for a .json name and text/plain otherwise",
    ),
  dryRun: DryRunArg,
});

const DeleteWellKnownArgs = z.object({
  siteId: z.string().describe("Webflow site ID"),
  fileNames: z.array(z.string().min(1)).min(1).describe(
    "File names to delete",
  ),
  dryRun: DryRunArg,
});

/**
 * `@dougschaefer/webflow-site-config` model — a site's robots.txt and
 * well-known files through the Data API v2 `site_config` endpoints.
 * getRobotsTxt stores the current robots.txt rules as a `robotsTxt`
 * resource. replaceRobotsTxt, updateRobotsTxt and deleteRobotsTxt change
 * those rules, and setWellKnown and deleteWellKnown upload or remove files
 * under `/.well-known/`. Every write defaults to a dry run that stores the
 * request (and, for robots.txt, the current rules) as a `change` record;
 * pass `dryRun: false` to apply. Webflow serves these endpoints to
 * Enterprise workspaces only and needs the `site_config:read` /
 * `site_config:write` scopes. The API has no well-known read endpoint.
 */
export const model = {
  type: "@dougschaefer/webflow-site-config",
  version: "2026.12.14.2",
  globalArguments: WebflowGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Initial release of the webflow-site-config model; no earlier version exists",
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
    robotsTxt: {
      description: "A site's robots.txt rules and sitemap URL",
      schema: RobotsTxtSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    change: changeResource,
  },
  methods: {
    getRobotsTxt: {
      description:
        "Read a site's robots.txt rules and store them as robotsTxt. Enterprise workspaces only.",
      arguments: GetRobotsTxtArgs,
      execute: async (
        args: z.infer<typeof GetRobotsTxtArgs>,
        context: MethodContext,
      ) => {
        const robots = await readRobots(args.siteId, context.globalArgs);
        const rules = Array.isArray(robots.rules) ? robots.rules : [];
        context.logger.info(
          "robots.txt on site {siteId} has {count} rule groups",
          { siteId: args.siteId, count: rules.length },
        );
        const handle = await context.writeResource(
          "robotsTxt",
          sanitizeId(`robots-${args.siteId}`),
          robotsRecord(args.siteId, robots),
        );
        return { dataHandles: [handle] };
      },
    },

    replaceRobotsTxt: {
      description:
        "Replace the whole robots.txt configuration (PUT). Rule groups not given are removed. Dry run by default.",
      labels: ["live"],
      arguments: ReplaceRobotsTxtArgs,
      execute: async (
        args: z.infer<typeof ReplaceRobotsTxtArgs>,
        context: MethodContext,
      ) => {
        return await robotsWrite(
          "replaceRobotsTxt",
          "PUT",
          args.siteId,
          robotsBody(args.rules, args.sitemap),
          args.dryRun,
          context,
        );
      },
    },

    updateRobotsTxt: {
      description:
        "Update robots.txt rule groups and/or the sitemap URL (PATCH). Dry run by default.",
      labels: ["live"],
      arguments: UpdateRobotsTxtArgs,
      execute: async (
        args: z.infer<typeof UpdateRobotsTxtArgs>,
        context: MethodContext,
      ) => {
        return await robotsWrite(
          "updateRobotsTxt",
          "PATCH",
          args.siteId,
          robotsBody(args.rules, args.sitemap),
          args.dryRun,
          context,
        );
      },
    },

    deleteRobotsTxt: {
      description:
        "Destructive: remove robots.txt rules for the given user agents; a rule group with no allows or disallows removes that agent's entry entirely. Dry run by default; run getRobotsTxt first.",
      labels: ["live"],
      arguments: DeleteRobotsTxtArgs,
      execute: async (
        args: z.infer<typeof DeleteRobotsTxtArgs>,
        context: MethodContext,
      ) => {
        return await robotsWrite(
          "deleteRobotsTxt",
          "DELETE",
          args.siteId,
          { rules: args.rules },
          args.dryRun,
          context,
        );
      },
    },

    setWellKnown: {
      description:
        "Upload a file under /.well-known/ (under 100 KB; no extension or .txt, .json, .noext). Dry run by default. Overwrites a file of the same name.",
      labels: ["live"],
      arguments: SetWellKnownArgs,
      execute: async (
        args: z.infer<typeof SetWellKnownArgs>,
        context: MethodContext,
      ) => {
        const path = wellKnownPath(args.siteId);
        const body = {
          fileName: args.fileName,
          fileData: args.fileData,
          contentType: args.contentType ??
            wellKnownContentType(args.fileName),
        };
        const request = { method: "PUT", path, body };
        const bytes = new TextEncoder().encode(args.fileData).length;
        const instance = `set-well-known-${args.siteId}-${args.fileName}`;
        if (args.dryRun) {
          context.logger.info(
            "DRY RUN: would upload /.well-known/{fileName} ({bytes} bytes, {contentType}) to site {siteId}",
            {
              fileName: args.fileName,
              bytes,
              contentType: body.contentType,
              siteId: args.siteId,
            },
          );
          const handle = await recordChange(context, instance, {
            action: "setWellKnown",
            dryRun: true,
            applied: false,
            request,
          });
          return { dataHandles: [handle] };
        }
        context.logger.info(
          "Uploading /.well-known/{fileName} ({bytes} bytes) to site {siteId}",
          { fileName: args.fileName, bytes, siteId: args.siteId },
        );
        const after = await webflowApi(path, context.globalArgs, {
          method: "PUT",
          body,
        });
        const handle = await recordChange(context, instance, {
          action: "setWellKnown",
          dryRun: false,
          applied: true,
          request,
          after,
        });
        return { dataHandles: [handle] };
      },
    },

    deleteWellKnown: {
      description:
        "Destructive: delete the named files from /.well-known/. Dry run by default; the API cannot list well-known files, so verify the names first.",
      labels: ["live"],
      arguments: DeleteWellKnownArgs,
      execute: async (
        args: z.infer<typeof DeleteWellKnownArgs>,
        context: MethodContext,
      ) => {
        const path = wellKnownPath(args.siteId);
        const body = { fileNames: args.fileNames };
        const request = { method: "DELETE", path, body };
        const instance = `delete-well-known-${args.siteId}`;
        if (args.dryRun) {
          context.logger.info(
            "DRY RUN: would delete /.well-known/ files {files} from site {siteId}",
            { files: args.fileNames.join(", "), siteId: args.siteId },
          );
          const handle = await recordChange(context, instance, {
            action: "deleteWellKnown",
            dryRun: true,
            applied: false,
            request,
          });
          return { dataHandles: [handle] };
        }
        context.logger.info(
          "Deleting /.well-known/ files {files} from site {siteId}",
          { files: args.fileNames.join(", "), siteId: args.siteId },
        );
        await webflowApi(path, context.globalArgs, { method: "DELETE", body });
        const handle = await recordChange(context, instance, {
          action: "deleteWellKnown",
          dryRun: false,
          applied: true,
          request,
        });
        return { dataHandles: [handle] };
      },
    },
  },

  checks: {
    "webflow-site-config-token-valid": tokenCheck(
      "Verify the Webflow API token can reach the Data API before a robots.txt or well-known change.",
      [
        "replaceRobotsTxt",
        "updateRobotsTxt",
        "deleteRobotsTxt",
        "setWellKnown",
        "deleteWellKnown",
      ],
    ),
  },
};

/**
 * Shared robots.txt write: reads the current rules first, so both a dry run
 * and a real write record the before state, then sends (or skips) the
 * write and refreshes the stored robotsTxt from Webflow's response.
 */
async function robotsWrite(
  action: string,
  method: "PUT" | "PATCH" | "DELETE",
  siteId: string,
  body: Record<string, unknown>,
  dryRun: boolean,
  context: MethodContext,
): Promise<{ dataHandles: unknown[] }> {
  const g = context.globalArgs;
  const path = robotsPath(siteId);
  const request = { method, path, body };
  const before = await readRobots(siteId, g);
  const instance = `${action}-${siteId}`;
  if (dryRun) {
    context.logger.info(
      "DRY RUN: would {method} robots.txt on site {siteId}",
      { method, siteId },
    );
    const handle = await recordChange(context, instance, {
      action,
      dryRun: true,
      applied: false,
      request,
      before,
    });
    return { dataHandles: [handle] };
  }
  context.logger.info("Sending {method} robots.txt on site {siteId}", {
    method,
    siteId,
  });
  const after = await webflowApi(path, g, { method, body }) as Record<
    string,
    unknown
  >;
  const changeHandle = await recordChange(context, instance, {
    action,
    dryRun: false,
    applied: true,
    request,
    before,
    after,
  });
  const handle = await context.writeResource(
    "robotsTxt",
    sanitizeId(`robots-${siteId}`),
    robotsRecord(siteId, after),
  );
  return { dataHandles: [handle, changeHandle] };
}
