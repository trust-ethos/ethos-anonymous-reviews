import { Handlers } from "$fresh/server.ts";
import { safeErrorCode, verifySecureSession } from "../../../utils/security.ts";

const SESSION_COOKIE = "twitter_session=";

// Every refusal is this one answer: no cookie, a cookie nobody signed, an
// altered one and an expired one cannot be told apart from outside.
function notAuthenticated(): Response {
  return new Response(JSON.stringify({ authenticated: false }), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });
}

export const handler: Handlers = {
  async GET(req) {
    try {
      const cookies = req.headers.get("cookie") || "";
      const sessionCookie = cookies.split(";")
        .map((c) => c.trim())
        .find((c) => c.startsWith(SESSION_COOKIE));
      if (!sessionCookie) {
        return notAuthenticated();
      }

      // Only a session this server signed counts as signed in: the signature
      // covers the user and the expiry, so neither can be made up or edited.
      const session = await verifySecureSession(
        sessionCookie.slice(SESSION_COOKIE.length),
      );
      if (!session) {
        return notAuthenticated();
      }

      // The user only: the nonce, signature and expiry stay on the server.
      return new Response(
        JSON.stringify({ authenticated: true, user: session.user }),
        { headers: { "Content-Type": "application/json" } },
      );
    } catch (error) {
      // The error is never logged or answered, only a code from a known list.
      console.error("❌ Auth check error:", { code: safeErrorCode(error) });
      return notAuthenticated();
    }
  },
};
