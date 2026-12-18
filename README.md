# @dougschaefer/webflow

A [Swamp](https://swamp.club) extension that wraps the Webflow Data API v2 for
site publishing, CMS collection schema discovery and management, CMS item CRUD
with bulk publish, 301 redirects, robots.txt and well-known files, webhook
subscriptions, page metadata management including SEO and Open Graph fields,
localized page content, page custom code, and JSON-LD structured data. The
shared API client handles pagination automatically for large collections and
authenticates via an OAuth bearer token stored in your Swamp vault.

## Models

The extension ships eight models. Seven of them call the Data API v2 through the
shared REST client and split along Webflow's own resource boundaries (sites,
CMS collections and items, pages, redirects, site configuration and webhooks),
while the eighth, `webflow-designer`, reaches the page-building operations the
REST API does not expose through Webflow's hosted MCP server. Each section below
describes how a model behaves and what it stores, then lists its methods.

### `@dougschaefer/webflow-site`

Webflow sites with custom domains, locale configuration, and publishing status.
The `publish` method pushes a site live to its custom domains without touching
the Webflow UI. Webflow identifies custom domains by ID, not URL: pass
`domainIds` from the site's `customDomains`, or omit it to publish to every
custom domain. Set `publishToWebflowSubdomain` to include the webflow.io
subdomain. A site with no custom domains fails unless that flag is set. The
target is logged before the call, and the outcome is stored as a `publishResult`
record.

| Method    | Description                                                   | Arguments                                                                      |
| --------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `list`    | List all sites accessible to the authenticated token          | None                                                                           |
| `get`     | Get detailed site information                                 | `siteId`                                                                       |
| `publish` | Publish a site to custom domains (by ID) and/or the subdomain | `siteId`, `domainIds` (optional array), `publishToWebflowSubdomain` (optional) |

### `@dougschaefer/webflow-collection`

CMS collection schemas with full field definitions. Useful for discovery before
creating items, as the field schema tells you exactly which fields exist, which
are required, and what types they expect. The same model can also create and
evolve the schema, so a content pipeline can set up the collection it then fills
through `webflow-cms-item`.

Stored `collection` resources are named `<slug>-<collectionId>`, so two sites
that both have a `blog` collection never overwrite each other. Records written
by versions before 2026.12.14.1 used the bare slug and are not migrated; re-run
`list` to repopulate.

| Method        | Description                                                                         | Arguments                                                                                 |
| ------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `list`        | List all CMS collections for a site, each stored with its full field schema         | `siteId`                                                                                  |
| `get`         | Get a collection with its full field schema                                         | `collectionId`                                                                            |
| `create`      | Create a collection with optional custom fields; returns an existing one by name    | `siteId`, `displayName`, `singularName`, `slug` (optional), `fields` (optional), `dryRun` |
| `update`      | Change displayName, singularName, slug or field groups (`fieldGroups` replaces all) | `collectionId`, any of `displayName`, `singularName`, `slug`, `fieldGroups`, `dryRun`     |
| `createField` | Add one custom field; skips it if a field with the same displayName exists          | `collectionId`, `field`, `dryRun`                                                         |
| `updateField` | Change a field's displayName, helpText or isRequired                                | `collectionId`, `fieldId`, any of `displayName`, `helpText`, `isRequired`, `dryRun`       |

**Schema writes are dry runs by default.** `create`, `update`, `createField` and
`updateField` read the current collection, then store the request they would
send as a `change` record together with the state they read, and send nothing.
Pass `dryRun: false` to apply; the applied write is stored as a `change` record
too, and the collection is re-read and stored. A `field` takes one of Webflow's
three shapes: a static field (`Color`, `DateTime`, `Email`, `File`, `Image`,
`Link`, `MultiImage`, `Number`, `Phone`, `PlainText`, `RichText`, `Switch`,
`VideoLink`), an `Option` field with `metadata.options` (`[{name}]`), or a
`Reference` / `MultiReference` field with `metadata.collectionId`. Webflow does
not accept field validations through the API, and I left out collection and
field deletion on purpose; delete those in the Webflow UI.

### `@dougschaefer/webflow-cms-item`

Full CRUD on CMS collection items with bulk publish support. This is where
automated content pipelines land, as you can create items, update field data
with partial patches, publish batches live, and remove items that have been
verified for deletion.

The staged methods (`list`, `get`, `create`, `update`, `bulkUpdate`,
`bulkCreate`, `sync`) work on the staged copy of each item and store it as the
`item` resource. The live methods (`listLive`, `getLive`, `createLive`,
`updateLive`) work on the published copy through Webflow's `/items/live`
endpoints and store it as a separate `liveItem` resource, so the staged and live
state of the same slug never overwrite each other. `updateLive` edits published
content without a site publish. `unpublish` takes the listed items off the live
site but keeps the staged items; use `delete` or `batchDelete` to remove them
entirely. `delete`, `batchDelete`, `publish` and `unpublish` store a record of
what they did as the `deleteResult`, `publishResult` and `unpublishResult`
resources. `bulkUpdate` fails, after recording the items Webflow did return, if
any requested item is missing from the response. `publish` likewise fails, after
storing its `publishResult`, when Webflow's response lists per-item `errors` or
leaves a requested ID out of `publishedItemIds`.

`create`, `createLive`, `batchCreate` and `bulkCreate` look up each slug first
and return the existing item instead of creating a duplicate, so a retry is
safe. Only a 404 from that lookup counts as "no existing item"; any other
failure stops the method. `delete` reads the item first and records a missing
item as already deleted; `batchDelete` lists the collection once, deletes only
the IDs it holds and records the rest as `notFoundIds`. Both remove the stored
`item` records of what they deleted.

Stored `item` and `liveItem` resources are named `<collectionId>-<slug>` (plus
the locale IDs when Webflow returns them), so two collections with the same slug
never overwrite each other. Records written by versions before 2026.12.14.1 used
the bare slug; re-run `list` or `sync` to repopulate under the new names.

| Method        | Description                                                                                                                   | Arguments                                                                                                              |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `list`        | List all staged items in a collection                                                                                         | `collectionId`                                                                                                         |
| `get`         | Get a specific staged item by ID                                                                                              | `collectionId`, `itemId`                                                                                               |
| `create`      | Create a staged item (does not publish; use `publish` or `createLive`); returns the existing item if the slug is taken        | `collectionId`, `fieldData`, `isDraft` (optional)                                                                      |
| `update`      | Partial update on staged item field data                                                                                      | `collectionId`, `itemId`, `fieldData`                                                                                  |
| `delete`      | Delete an item (verify IDs first)                                                                                             | `collectionId`, `itemId`                                                                                               |
| `batchCreate` | Create up to 100 items in one request                                                                                         | `collectionId`, `items` (array of `{fieldData, isDraft}`)                                                              |
| `batchDelete` | Delete up to 100 items in one request, primary locale only (verify IDs first)                                                 | `collectionId`, `itemIds` (array)                                                                                      |
| `bulkUpdate`  | Partial update of up to 100 staged items in one request                                                                       | `collectionId`, `items` (array of `{id, fieldData, isDraft?, isArchived?, cmsLocaleId?}`)                              |
| `bulkCreate`  | Create one or more items, optionally across several locales, via `/items/bulk`                                                | `collectionId`, `items` (array of fieldData), `cmsLocaleIds` (optional), `isDraft` (optional), `isArchived` (optional) |
| `publish`     | Publish up to 100 items live; fails if Webflow reports per-item errors                                                        | `collectionId`, `itemIds` (array)                                                                                      |
| `listLive`    | List all published items in a collection                                                                                      | `collectionId`                                                                                                         |
| `getLive`     | Get the published copy of an item                                                                                             | `collectionId`, `itemId`                                                                                               |
| `createLive`  | Create an item and publish it immediately; skips the create if the slug already exists                                        | `collectionId`, `fieldData`                                                                                            |
| `updateLive`  | Partial update of a published item without re-publishing                                                                      | `collectionId`, `itemId`, `fieldData`                                                                                  |
| `unpublish`   | Unpublish up to 100 items in the primary locale only; the staged items are kept and become `isDraft: true` (verify IDs first) | `collectionId`, `itemIds` (array)                                                                                      |
| `sync`        | Re-list staged items and refresh stored resources                                                                             | `collectionId`                                                                                                         |

### `@dougschaefer/webflow-page`

Page-level operations covering metadata retrieval, SEO title and description
management, Open Graph tag configuration, static DOM content read and localized
write, page custom code, and JSON-LD structured data.

| Method             | Description                                                                                      | Arguments                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `list`             | List all pages for a site                                                                        | `siteId`                                                                                                   |
| `get`              | Get page metadata                                                                                | `pageId`, `localeId` (optional), `translatableLocaleId` (optional)                                         |
| `updateSettings`   | Update title, slug, SEO metadata, and Open Graph fields                                          | `pageId`, plus optional `title`, `slug`, `seoTitle`, `seoDescription`, `ogTitle`, `ogDescription`          |
| `getContent`       | Retrieve all static DOM nodes for a page (pages through 100 at a time) and store the `content`   | `pageId`, `localeId` (optional), `translatableLocaleId` (optional)                                         |
| `updateContent`    | Write node content for a secondary locale (max 1000 nodes); fails if Webflow reports any errors  | `pageId`, `localeId` (required, secondary), `nodes` (array)                                                |
| `getCustomCode`    | Read the registered scripts applied to a page                                                    | `pageId`                                                                                                   |
| `applyCustomCode`  | Merge scripts into the page's script list by id (or replace the whole list with `replace: true`) | `pageId`, `scripts` (array of `{id, version, location, attributes?}`), `replace` (optional, default false) |
| `deleteCustomCode` | Remove all custom code from a page (verify the page ID and run `getCustomCode` first)            | `pageId`                                                                                                   |
| `addJsonLd`        | Register JSON-LD as an inline site script and merge it onto the page                             | `siteId`, `pageId`, `jsonLd`, `displayName`, `version`, `location` (optional), `canCopy` (optional)        |

**Locales and `translatableLocaleId`.** `get` and `getContent` pass
`translatableLocaleId` as Webflow's `translatable` query parameter. It takes the
ID of a secondary locale, not a boolean, and returns only the content that can
be translated into that locale. The usual call reads the primary locale with
`localeId` and names the target secondary locale in `translatableLocaleId`.
Webflow returns HTTP 400 when it is the primary locale's ID or any other value,
and HTTP 403 unless translation exclusions are enabled on the site. When a
locale argument is set, the stored resource name gets the locale IDs as a suffix
so the primary copy is not overwritten.

Stored `page` resources are named `<siteId>-<slug>`, so two sites read through
one definition never overwrite each other's `about` or `contact` page. Records
written by versions before 2026.12.14.1 used the bare slug; re-run `list` to
repopulate. `addJsonLd` first looks for a script already registered on the site
with the same `displayName` and `version` and reuses it, so re-running after a
failed custom-code merge does not register the script again. If Webflow reports
more registered scripts than it returned, `addJsonLd` refuses to register rather
than risk a duplicate.

**DOM writes.** `updateContent` sends `POST /pages/{id}/dom?localeId=...` with
`{ nodes }`. Only secondary locales can be written, so `localeId` is required.
Each node must match one of Webflow's write shapes exactly, with no extra
fields: text `{nodeId, text}`, component instance
`{nodeId, propertyOverrides: [{propertyId, text}]}`, select
`{nodeId, choices: [{value, text}]}`, text input `{nodeId, placeholder}`, submit
button `{nodeId, value?, waitingText?}` (at least one of the two) and search
button `{nodeId, value}`. Webflow answers with `{ errors: [] }`. The method
stores a `contentUpdate` record either way, then fails if the errors list is not
empty.

**Custom code is merged by default.** `PUT /pages/{id}/custom_code` replaces the
page's entire script list. `applyCustomCode` therefore reads the current list,
adds or replaces scripts by id, writes the merged list, and reads it back to
confirm. It fails if a requested script is missing from the read-back. It logs
the script count before and after, and stores the result as the `customCode`
resource with the previous list included. Use `replace: true` only to replace
the whole list on purpose. `deleteCustomCode` removes every script from the
page, and stores the removed scripts in a `customCodeDelete` record.

**JSON-LD.** The page settings endpoint has no JSON-LD field, and a registered
inline script is JavaScript that Webflow wraps in its own `<script>` element, so
an HTML `<script type="application/ld+json">` string cannot go there. Instead,
`addJsonLd` registers a short script that creates the `application/ld+json`
element and appends it to `<head>`; Google reads JSON-LD added this way. Every
`<` in the JSON is escaped, so the generated code contains none and no value can
close Webflow's tag. It rejects the script if it is longer than Webflow's
2000-character limit for inline scripts, and `displayName` must be 1–50 letters,
digits or spaces with at least one letter or digit. It then registers the script
with `POST /sites/{id}/registered_scripts/inline` (stored as `registeredScript`)
and merges `{id, version, location}` into the page's custom code, with the same
read-back check as above. If Webflow's registration response has no `id` or
`version`, the method fails before it stores or applies anything. Register a new
`version` when the JSON-LD changes.

### `@dougschaefer/webflow-redirect`

A site's 301 redirect rules, the usual companion to a slug change made with
`webflow-page.updateSettings`. `list` stores each rule as a `redirect` resource
and fails if Webflow reports more rules than it returned. `create` returns the
existing rule when `fromUrl` already redirects to the same `toUrl`, and fails
when it redirects somewhere else, so use `update` for that. `update` and
`delete` look the rule ID up in the site's list first and fail if it is not
there. `fromUrl` must be a path starting with `/`; `toUrl` may be a path or an
absolute http(s) URL. Once a `delete` goes through, the stored `redirect` is
removed as well, and only the `change` record of the deletion is kept.

| Method   | Description                                          | Arguments                                                  |
| -------- | ---------------------------------------------------- | ---------------------------------------------------------- |
| `list`   | List every redirect rule on a site                   | `siteId`                                                   |
| `create` | Add a redirect                                       | `siteId`, `fromUrl`, `toUrl`, `dryRun`                     |
| `update` | Change a redirect's source and/or destination        | `siteId`, `redirectId`, `fromUrl` and/or `toUrl`, `dryRun` |
| `delete` | Destructive: remove a redirect (verify the ID first) | `siteId`, `redirectId`, `dryRun`                           |

### `@dougschaefer/webflow-site-config`

A site's `robots.txt` rules and its `/.well-known/` files. `getRobotsTxt` stores
the rules and sitemap URL as a `robotsTxt` resource. A rule group is
`{userAgent, allows?, disallows?}`. `replaceRobotsTxt` replaces the whole
configuration, so any user agent left out is removed; `updateRobotsTxt` changes
only the groups given. `deleteRobotsTxt` removes rules by user agent, and a
group with no `allows` or `disallows` removes that agent's entry entirely.
Well-known files must be under 100 KB, with no extension or a `.txt`, `.json` or
`.noext` extension (`.noext` is dropped on upload, so
`apple-app-site-association.noext.txt` becomes `apple-app-site-association`),
and a site can hold fewer than 30. The API has no endpoint that lists or reads
well-known files, so check the names before `deleteWellKnown`. When
`contentType` is omitted, `setWellKnown` sends `application/json` for a `.json`
name and `text/plain` for anything else.

| Method             | Description                                         | Arguments                                                            |
| ------------------ | --------------------------------------------------- | -------------------------------------------------------------------- |
| `getRobotsTxt`     | Read the robots.txt rules                           | `siteId`                                                             |
| `replaceRobotsTxt` | Replace the whole robots.txt configuration          | `siteId`, `rules` and/or `sitemap`, `dryRun`                         |
| `updateRobotsTxt`  | Update rule groups and/or the sitemap URL           | `siteId`, `rules` and/or `sitemap`, `dryRun`                         |
| `deleteRobotsTxt`  | Destructive: remove rules for the given user agents | `siteId`, `rules`, `dryRun`                                          |
| `setWellKnown`     | Upload or overwrite a well-known file               | `siteId`, `fileName`, `fileData`, `contentType` (optional), `dryRun` |
| `deleteWellKnown`  | Destructive: delete well-known files by name        | `siteId`, `fileNames`, `dryRun`                                      |

**Enterprise only.** Webflow serves the redirect, robots.txt and well-known
endpoints to Enterprise workspaces only. On any other plan every method of these
two models, including the reads, fails with Webflow's error.

### `@dougschaefer/webflow-webhook`

Webhook subscriptions, so a pipeline can react to form submissions, CMS item
changes, page changes, e-commerce orders, comments or a site publish instead of
polling. `create` returns the existing registration when the same `triggerType`,
`url` and form filter are already registered, and `remove` reads the webhook
first so a wrong ID fails before anything is deleted. A completed `remove` also
drops the stored `webhook` resource. `url` must be https. `filter` (`{name}`)
applies only to `form_submission`. Webflow lists only webhooks that an app
created, allows 75 registrations per trigger type per site, and accepts `create`
only from a Data Client App bearer token.

| Method   | Description                                | Arguments                                          |
| -------- | ------------------------------------------ | -------------------------------------------------- |
| `list`   | List the app-created webhooks on a site    | `siteId`                                           |
| `get`    | Get one webhook registration               | `webhookId`                                        |
| `create` | Register a webhook for a trigger type      | `siteId`, `triggerType`, `url`, `filter`, `dryRun` |
| `remove` | Destructive: delete a webhook registration | `webhookId`, `dryRun`                              |

Trigger types: `form_submission`, `site_publish`, `page_created`,
`page_metadata_updated`, `page_deleted`, `ecomm_new_order`,
`ecomm_order_changed`, `ecomm_inventory_changed`, `collection_item_created`,
`collection_item_changed`, `collection_item_deleted`,
`collection_item_published`, `collection_item_unpublished`, `comment_created`.

**Writes in these three models are dry runs by default.** Every create, update,
delete and remove method stores the request it would send as a `change` record,
and sends nothing until you pass `dryRun: false`. Where the API can read the
current state (a redirect rule, the robots.txt rules, the webhook being
removed), the record also holds that state as `before`. The well-known methods
and webhook `create` have nothing to read back, so their records hold only the
request. Webhook receiver URLs often carry a secret, so `url` is a sensitive
argument and the full URL is never stored: `webhook` resources and `change`
records keep only `urlHost` and `urlDigest` (the first 16 hex characters of the
URL's SHA-256), and logs show the host only. Compare a digest against a known
URL to confirm which receiver a registration points at. The digest is an
unsalted SHA-256 cut to 64 bits, so it hides a long random secret but not a
short or guessable one: anyone who can read the datastore and knows the host
could brute-force a low-entropy token. Use long random receiver secrets.

Redirect `list` and the pre-reads behind redirect `create`, `update` and
`delete`, and webhook `list` and `create`, page through the site's list 100 at a
time, so a site with more than 100 redirect rules is read in full. If Webflow
still reports more than it returned, the method refuses to act on the incomplete
list. Webhook `get` and `remove` read the one webhook by ID.

### `@dougschaefer/webflow-designer`

Page structure and design: building elements, writing styles, binding elements
to CMS fields, and creating pages. The Data API v2 has no endpoints for any of
these. Webflow exposes them headlessly only through its hosted MCP server, so
this model talks to `https://mcp.webflow.com/mcp` over MCP JSON-RPC rather than
calling the REST API. No Designer tab needs to be open. Because it depends on
Webflow's MCP tool contract, which changes faster than the REST API, `listTools`
records the server version and fails if any tool this model calls has
disappeared. Run it after Webflow announces MCP changes, or on a schedule.

| Method               | Description                                                                 | Arguments                                                                                           |
| -------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `login`              | One-time browser sign-in; stores the client ID and refresh token in a vault | `timeoutSeconds`, `reuseClient`                                                                     |
| `listTools`          | Contract check: server version, tool list, missing required tools           | None                                                                                                |
| `getPageTree`        | Read a page's element tree                                                  | `pageId`, `depth`, `scopeComponentId`                                                               |
| `queryElements`      | Find elements by type, text, style, tag, attribute or component             | `pageId`, `queries`                                                                                 |
| `getElementSettings` | Read an element's settings and bindings                                     | `pageId`, `elementId`, `mode`                                                                       |
| `getBindableSources` | List the CMS, page and prop fields an element can bind to                   | `pageId`, `elementId`, `settingKey`, `limit`                                                        |
| `getStyles`          | Query site styles with properties and breakpoints                           | `pageId`, `nameContains`, `breakpoints`, `limit`                                                    |
| `createPage`         | Create a page, optionally duplicating one; a draft unless `draft` is false  | `title`, `slug`, `draft`, `duplicateOf`, `parentFolderId`, `seoTitle`, `seoDescription`             |
| `buildElements`      | Create elements, including RichText and Collection Lists, with children     | `pageId`, `actions`                                                                                 |
| `insertHtml`         | Insert elements from an HTML fragment and CSS rules (up to 5 per call)      | `pageId`, `actions`                                                                                 |
| `setElementSettings` | Write settings, including CMS field bindings and a Collection List's source | `pageId`, `operations`                                                                              |
| `editElements`       | Move elements, set text, styles, links, images, headings and attributes     | `pageId`, `actions`                                                                                 |
| `removeElement`      | Remove one element and its children (not reversible through the API)        | `pageId`, `elementId`, `scopeComponentId`                                                           |
| `createStyle`        | Create a class or combo class                                               | `pageId`, `name`, `parentStyleNames`, `properties`                                                  |
| `updateStyle`        | Set or remove style properties at a breakpoint and pseudo state             | `pageId`, `styleName`, `parentStyleNames`, `breakpoint`, `pseudo`, `properties`, `removeProperties` |

Reads are stored as `lookup` records. A `lookup` has `truncated: true` when
Webflow matched more items than `limit` returned. Every write is stored as a
`change` record holding Webflow's per-action results before the method checks
them, because Webflow runs a call's actions in order and does not roll back.
When an action fails, the record shows which earlier actions already landed, and
the method then fails. `editElements` refuses `remove_element` so that a
destructive action cannot hide inside a batch of edits. The methods that create
things (`createPage`, `buildElements`, `insertHtml`, `createStyle`) are not
idempotent. Running one again creates a second copy, so guard them in a
workflow.

The array arguments (`queries`, `element_schema`, `settings`, `editElements`
actions) are passed through to Webflow without per-field validation here.
Webflow validates them, and rejects anything malformed with an error that the
`change` record captures. This keeps the model usable when Webflow adds fields.

**Building a CMS-driven section.** Create a Collection List with `buildElements`
(`element_schema: {type: "CMSCollection"}`). Webflow adds the list, item and
empty-state children itself. Point the list at a collection with
`setElementSettings` using key `source` and
`static_json: {value: "{\"collectionId\":\"<id>\"}"}`. Then build elements
inside the item and bind them with
`binding: {source_type: "cms", collection_id, field_id}`. Get the field IDs from
`getBindableSources` on an element inside the item.

**Writing CSS for `insertHtml`.** Webflow turns the CSS into native styles, with
these rules:

- **Media queries** must be one of Webflow's breakpoints, written exactly:
  `@media screen and (max-width: 991px)`, `(max-width: 767px)`,
  `(max-width: 479px)`, `(min-width: 1280px)`, `(min-width: 1440px)` or
  `(min-width: 1920px)`, each after `screen and`. Anything else, including a
  bare `@media (max-width: 991px)`, makes Webflow reject the fragment. A batch
  is not transactional, so the other fragments would still land. Before sending,
  `insertHtml` rewrites harmless variants of these six queries (uppercase,
  `@media(` with no space, different spacing) to the exact form. It fails
  without sending anything if a query matches none of them. Commented-out rules
  are removed and never checked.
- **Fonts** must already be loaded on the site. A `font-family` that names a
  font the site does not load still inserts, but Webflow reports a
  `missing_font` warning and the text renders in the browser's default (usually
  serif) fallback. Use the site's own fonts.
- **Class names** are sometimes saved with a leading underscore (`.hero` becomes
  `_hero`) and sometimes not. Look the name up with `getStyles` before calling
  `updateStyle`.

**Warnings.** A write that Webflow completes with caveats returns
`partial_success`. The method still succeeds, but each warning is logged and
stored in the `change` record's `warnings` field, so problems such as a missing
font are visible.

**Transient errors.** Webflow occasionally answers a write with "Socket
disconnected before receiving commit acknowledgment". The write may or may not
have applied. Read the page with `getPageTree` before retrying.

**Deleting pages.** No Webflow API can delete or archive a static page. The REST
API, the Designer API and every MCP tool were checked, and Webflow's own
assistant confirms it. Delete test pages in the Designer: open the Pages panel,
open the page's settings, click the trash icon, then confirm. Build test pages
as drafts (the `createPage` default) so a site publish never exposes them in the
meantime.

## Installation

Install the extension from the swamp registry:

```bash
swamp extension pull @dougschaefer/webflow
```

## Setup

The extension authenticates with a Webflow OAuth bearer token. You can generate
a site-scoped API token from **Site Settings > Apps & Integrations** in the
Webflow dashboard, though site-scoped tokens have limited permission coverage.
For full Data API v2 access, register a Webflow App at
[developers.webflow.com](https://developers.webflow.com) and run the OAuth flow
with these scopes:

```
sites:read sites:write cms:read cms:write pages:read pages:write custom_code:read custom_code:write site_config:read site_config:write
```

The `custom_code` scopes are needed only for `getCustomCode`, `applyCustomCode`,
`deleteCustomCode` and `addJsonLd`, and the `site_config` scopes only for the
`webflow-site-config` model. `webflow-redirect` and `webflow-webhook` use
`sites:read` and `sites:write` (Webflow's reference lists `sites:read` for
webhook removal).

Store the token in a Swamp vault:

```bash
swamp vault create my-vault
swamp vault put my-vault webflow-token   # prompts for the token
```

Then create model instances that reference the vault. Site operations require
the Webflow site ID, which you can find under **Site Settings > General > Site
ID** in the Webflow dashboard.

```bash
swamp model create @dougschaefer/webflow-site my-site \
  --global-arg 'token=${{ vault.get(my-vault, webflow-token) }}'

swamp model create @dougschaefer/webflow-collection my-collections \
  --global-arg 'token=${{ vault.get(my-vault, webflow-token) }}'

swamp model create @dougschaefer/webflow-cms-item my-cms \
  --global-arg 'token=${{ vault.get(my-vault, webflow-token) }}'

swamp model create @dougschaefer/webflow-page my-pages \
  --global-arg 'token=${{ vault.get(my-vault, webflow-token) }}'

swamp model create @dougschaefer/webflow-redirect my-redirects \
  --global-arg 'token=${{ vault.get(my-vault, webflow-token) }}'

swamp model create @dougschaefer/webflow-site-config my-site-config \
  --global-arg 'token=${{ vault.get(my-vault, webflow-token) }}'

swamp model create @dougschaefer/webflow-webhook my-webhooks \
  --global-arg 'token=${{ vault.get(my-vault, webflow-token) }}'
```

The `baseUrl` defaults to `https://api.webflow.com/v2` and should not need to be
changed.

### Designer model setup

The designer model does not use the REST token. It signs in once through
Webflow's OAuth flow, registering its own public client with PKCE, and keeps the
refresh token in a vault. Webflow rotates the refresh token on every use; each
method writes the new one back by piping it to `swamp vault put` over stdin, so
the token never appears in a process argument list. The vault must be writable
wherever the model runs.

Create the definition with your site ID, then set `credentialVault` in its
`globalArguments` to the name of the vault that will hold the client ID and
refresh token (`my-vault` here). It is a vault name, not a secret.

```bash
swamp model create @dougschaefer/webflow-designer my-designer \
  --global-arg siteId=<site-id>
```

```yaml
globalArguments:
  siteId: <site-id>
  credentialVault: my-vault
```

```bash
# Prints a sign-in URL and waits for the browser callback on 127.0.0.1:53682
swamp behavior run @dougschaefer/webflow-designer login my-designer
```

After `login`, point the credentials at the vault keys it wrote:

```yaml
globalArguments:
  clientId: "${{ vault.get(my-vault, webflow-mcp-client-id) }}"
  refreshToken: "${{ vault.get(my-vault, webflow-mcp-refresh-token) }}"
```

The vault write is tried up to three times in total. If the last attempt fails,
the method finishes its work with the access token it already holds, then fails
with an instruction to run `login` again, because the stored token is now stale.

**One definition per vault key, and never in parallel.** Each refresh spends the
stored token. swamp's per-model lock serializes runs of one definition. Two
definitions sharing `refreshTokenKey`, or parallel workflow steps against
different definitions with the same key, would both spend the same token, and
the second would be rejected. Give each definition its own key, and run designer
steps one after another.

`mcpUrl` must be https. The discovered OAuth endpoints must be https in the same
domain as `mcpUrl`, so tampered metadata cannot send tokens elsewhere. The child
`swamp vault put` runs with `SWAMP_SERVE_URL` and `SWAMP_SERVER_URL` removed, so
it always writes to the local repository's vault.

`swampBinary` (default `swamp`) names the executable that performs that vault
write, and it receives the rotated refresh token on stdin. Whoever authors the
definition therefore decides which program sees the token: point it only at a
trusted swamp binary.

## API Compatibility

The site, collection, cms-item, page, redirect, site-config and webhook models
target Webflow Data API v2. The designer model targets Webflow's hosted MCP
server for the element, style, binding and page-creation operations that the
Data API does not expose.

The pagination client follows Webflow's offset-based pagination with a page size
of 100, fetching all pages automatically so method callers always receive
complete result sets; an empty page ends the walk.

Every REST request has a 60-second timeout. GET requests, single reads and pages
alike, are tried up to three times in total: an HTTP 429 waits for `Retry-After`
(capped at 30 seconds, 5 seconds when absent), and 502, 503 and 504 back off for
1 then 2 seconds unless `Retry-After` says otherwise. Writes are never retried.

## License

MIT. See [LICENSE.txt](LICENSE.txt).
