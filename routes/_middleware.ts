import type { FreshContext } from "$fresh/server.ts";

// One year. Tells browsers to reach this site over HTTPS only, so a session
// cookie is never sent over plain HTTP after the first visit.
const HSTS_HEADER = "Strict-Transport-Security";
const HSTS_VALUE = "max-age=31536000";

// Added unless the route set its own value for that header.
const DEFAULT_HEADERS: ReadonlyArray<readonly [string, string]> = [
  // No other site may show this app, which has a sign-in and a form, in a
  // frame. frame-ancestors is the only directive on purpose: a script or style
  // policy could break Fresh's own scripts.
  ["Content-Security-Policy", "frame-ancestors 'none'"],
  // The same, for browsers that do not know frame-ancestors.
  ["X-Frame-Options", "DENY"],
  // The browser keeps to the Content-Type it was sent and does not guess.
  ["X-Content-Type-Options", "nosniff"],
  // Other sites are told only the origin a visitor came from, not the page.
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
];

/** Throws when the headers are read-only, before changing any of them. */
function addSecurityHeaders(headers: Headers): void {
  headers.set(HSTS_HEADER, HSTS_VALUE);
  for (const [name, value] of DEFAULT_HEADERS) {
    if (!headers.has(name)) headers.set(name, value);
  }
}

/**
 * Adds the security headers to every response: pages, API routes and static
 * files. HSTS is always set; the others keep a value the route set itself.
 */
export async function handler(
  _req: Request,
  ctx: Pick<FreshContext, "next">,
): Promise<Response> {
  const response = await ctx.next();
  try {
    addSecurityHeaders(response.headers);
    return response;
  } catch {
    // Some responses (Response.redirect(), a passed-through fetch) have
    // read-only headers: copy the response so the headers can still be set.
    const copy = new Response(response.body, response);
    addSecurityHeaders(copy.headers);
    return copy;
  }
}
