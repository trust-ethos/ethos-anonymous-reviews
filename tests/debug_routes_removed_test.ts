// The app once served two debug routes under /api/debug in production. Any
// signed-in person could use them to look up any handle through this server,
// with no score check and no rate limit, and they answered with raw upstream
// text and stack traces. No page called them. They were deleted; this keeps
// every route at or under that path out of the Fresh route manifest.
//
// Runs under a bare `deno test` with no permissions: the manifest is imported
// as text, as tests/discord_test_route_removed_test.ts does. With read access
// (`deno task test`) a second test also looks for the folder itself.
import { assert, assertEquals } from "$std/assert/mod.ts";
import { fromFileUrl } from "$std/path/mod.ts";
import manifestSource from "../fresh.gen.ts" with { type: "text" };

// Joined at run time so that a search of the repo for the old path finds
// nothing, this file included.
const REMOVED_PATH = ["", "api", "debug"].join("/");

/** URL paths of every route file the manifest lists, without extension. */
function manifestRoutes(source: string): string[] {
  return [...source.matchAll(/"\.\/routes(\/[^"]+?)\.tsx?"\s*:/g)]
    .map(([, path]) => path);
}

/** The routes Fresh would serve at or under the removed path. */
function debugRoutes(routes: string[]): string[] {
  return routes.filter((route) => {
    // A route group, "(name)", is a folder that adds nothing to the URL.
    const url = route.replace(/\/\([^/)]+\)/g, "");
    return url === REMOVED_PATH || url.startsWith(REMOVED_PATH + "/");
  });
}

/** A manifest with `files` (paths under routes/) listed as Fresh lists them. */
function manifestWith(files: string[]): string {
  const entries = ["index.tsx", ...files].map((file, i) =>
    `    "./routes/${file}": $route${i},`
  );
  return `const manifest = {\n  routes: {\n${entries.join("\n")}\n  },\n};\n`;
}

Deno.test("the route manifest has no route at or under the debug path", () => {
  const routes = manifestRoutes(manifestSource);
  assert(routes.includes("/index"), "no routes were read from fresh.gen.ts");
  assertEquals(debugRoutes(routes), []);
  assert(
    !manifestSource.includes(REMOVED_PATH + "/") &&
      !manifestSource.includes(REMOVED_PATH + "."),
    "fresh.gen.ts still mentions the removed path",
  );
});

Deno.test("the check catches a debug route that is put back", () => {
  const under = REMOVED_PATH.slice(1); // "api/…" as a path under routes/
  // The two routes that were removed, and every other way to serve the path.
  const putBack = [
    `${under}/reputation.ts`,
    `${under}/x-account-resolution.ts`,
    `${under}.ts`,
    `${under}/index.tsx`,
    `${under}/[name].ts`,
    `${under}/deeper/still.ts`,
    `api/(internal)/debug/lookup.ts`,
  ];
  for (const file of putBack) {
    const found = debugRoutes(manifestRoutes(manifestWith([file])));
    assertEquals(found.length, 1, `${file} was not caught`);
  }

  // Routes that only look alike are left alone.
  const others = ["api/debugger.ts", "api/auth/me.ts", "debug.tsx"];
  assertEquals(debugRoutes(manifestRoutes(manifestWith(others))), []);
});

const ROOT = new URL("../", import.meta.url);
const canRead =
  (await Deno.permissions.query({ name: "read", path: fromFileUrl(ROOT) }))
    .state === "granted";

Deno.test({
  name:
    "there is no debug route file or folder under routes/ (needs --allow-read: `deno task test`)",
  ignore: !canRead,
  async fn() {
    const routesDir = fromFileUrl(new URL("routes", ROOT));
    for (const name of ["", ".ts", ".tsx"]) {
      const path = routesDir + REMOVED_PATH + name;
      const found = await Deno.stat(path).then(() => true, (error) => {
        if (error instanceof Deno.errors.NotFound) return false;
        throw error;
      });
      assert(!found, `routes${REMOVED_PATH}${name} is back`);
    }
  },
});
