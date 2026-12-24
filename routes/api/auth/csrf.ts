import { Handlers } from "$fresh/server.ts";
import { checkRateLimit, generateCSRFToken, safeErrorCode, verifySecureSession } from "../../../utils/security.ts";

export const handler: Handlers = {
  async GET(req) {
    try {
      // A token is stored for an hour, so only a verified session may ask for
      // one: a cookie that is merely named twitter_session gets nothing.
      const cookies = req.headers.get("cookie") || "";
      const sessionCookie = cookies.split(";").find(c => c.trim().startsWith("twitter_session="));
      const session = sessionCookie
        ? await verifySecureSession(sessionCookie.split("=")[1])
        : null;

      if (!session) {
        return new Response(JSON.stringify({ error: "Not authenticated" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Rate limiting (per user): the form asks for one token per submission
      const rateLimitKey = `csrf_${session.user.id}`;
      if (!checkRateLimit(rateLimitKey, 30, 300000)) { // 30 tokens per 5 minutes
        return new Response(JSON.stringify({ error: "Too many requests. Please wait a few minutes and try again." }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Generate CSRF token
      const csrfToken = generateCSRFToken();

      return new Response(JSON.stringify({
        csrfToken,
        timestamp: Date.now()
      }), {
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      // The error is never logged or answered, only a code from a known list.
      console.error("❌ CSRF token generation error:", { code: safeErrorCode(error) });
      return new Response(JSON.stringify({ error: "Failed to generate CSRF token" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  },
};
