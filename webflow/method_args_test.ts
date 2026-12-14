import { assertEquals } from "jsr:@std/assert@1";
import { model as site } from "./site.ts";
import { model as collection } from "./collection.ts";
import { model as cmsItem } from "./cms_item.ts";
import { model as page } from "./page.ts";
import { model as designer } from "./designer.ts";
import { model as redirect } from "./redirect.ts";
import { model as siteConfig } from "./site_config.ts";
import { model as webhook } from "./webhook.ts";

type Def = {
  _zod: { def: { catchall?: { _zod: { def: { type: string } } } } };
};

// swamp passes a definition's global arguments (token, baseUrl) to method
// argument validation along with the method inputs. A top-level .strict()
// rejects them ("Unrecognized keys"), so no method's argument object may be
// strict; swamp's own input check already refuses undeclared inputs.
Deno.test("no method argument object rejects swamp's global-argument keys", () => {
  const models = {
    site,
    collection,
    cmsItem,
    page,
    designer,
    redirect,
    siteConfig,
    webhook,
  };
  const strict: string[] = [];
  for (const [modelName, m] of Object.entries(models)) {
    for (const [name, method] of Object.entries(m.methods)) {
      const def = (method.arguments as unknown as Def)._zod.def;
      if (def.catchall?._zod.def.type === "never") {
        strict.push(`${modelName}.${name}`);
      }
    }
  }
  assertEquals(strict, []);
});
