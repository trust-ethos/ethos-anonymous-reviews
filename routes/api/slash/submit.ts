import { Handlers } from "$fresh/server.ts";
import { verifySecureSession, validateCSRFToken, validateAndConsumeNonce, checkRateLimit, validateOrigin, validateReviewContent, isXHandle, isJsonObject, nonTextField, safeErrorCode } from "../../../utils/security.ts";
import { sendSlashNotification } from "../../../utils/discord.ts";
import { getReviewerReputation } from "../../../utils/reputation.ts";

interface SubmitSlashRequest {
  profileId: number;
  profileUsername: string;
  title: string;
  description: string;
  csrfToken: string;
  requestNonce: string;
  reviewerReputationLevel?: string; // Ignored: the server looks up the reviewer's level itself
}

export const handler: Handlers = {
  async POST(req) {
    console.log("🔥 Slash request received");

    try {
      // 1. Validate request origin
      if (!validateOrigin(req)) {
        console.log("❌ Invalid request origin");
        return new Response(JSON.stringify({ error: "Invalid request origin" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }

      // 2. Get session from cookie, before the body is read: nothing below
      // runs, and nothing is stored, for a request that is not signed in.
      const cookies = req.headers.get("cookie") || "";
      const sessionCookie = cookies.split(";").find(c => c.trim().startsWith("twitter_session="));
      
      if (!sessionCookie) {
        console.log("❌ No session cookie found");
        return new Response(JSON.stringify({ error: "Authentication required" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }

      const sessionValue = sessionCookie.split("=")[1];
      const session = await verifySecureSession(sessionValue);
      
      if (!session) {
        console.log("❌ Invalid session");
        return new Response(JSON.stringify({ error: "Invalid session" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }

      console.log("✅ Session verified for anonymous user");

      // 3. Parse request body
      let body: SubmitSlashRequest;
      try {
        body = await req.json();
      } catch (error) {
        console.log("❌ Invalid JSON in request body:", error);
        return new Response(JSON.stringify({ error: "Invalid JSON in request body" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Every text field must be an actual string before anything reads it
      const wrongType = !isJsonObject(body) ||
        nonTextField(body, ["profileUsername", "title", "description", "csrfToken", "requestNonce"]);
      if (wrongType) {
        return new Response(JSON.stringify({ error: "Invalid request body: text fields must be strings" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      // The target goes into the Discord message: only an X handle may. The
      // profile search only ever supplies handles.
      if (body.profileUsername && !isXHandle(body.profileUsername)) {
        return new Response(JSON.stringify({ error: "Invalid profile username" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      console.log("📝 Slash request data:", {
        profileUsername: body.profileUsername,
        titleLength: body.title?.length || 0,
        hasDescription: !!body.description,
        hasCSRF: !!body.csrfToken,
        hasNonce: !!body.requestNonce
      });

      // 4. Validate required fields
      if (!body.profileId || !body.profileUsername || !body.title || !body.description || !body.csrfToken || !body.requestNonce) {
        return new Response(JSON.stringify({ error: "Missing required fields" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      // 5. Validate CSRF token
      if (!validateCSRFToken(body.csrfToken)) {
        console.log("❌ Invalid CSRF token");
        return new Response(JSON.stringify({ error: "Invalid CSRF token" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }

      // 6. Rate limiting (per user)
      const rateLimitKey = `slash_${session.user.id}`;
      if (!checkRateLimit(rateLimitKey, 3, 3600000)) { // 3 slash requests per hour
        console.log("❌ Rate limit exceeded for anonymous user");
        return new Response(JSON.stringify({ error: "Rate limit exceeded. Please wait before submitting another slash request." }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      }

      // 7. Validate and consume nonce (prevent replay attacks). After the
      // limit, so a rate-limited request leaves its nonce unused.
      if (!validateAndConsumeNonce(body.requestNonce)) {
        console.log("❌ Invalid or reused nonce");
        return new Response(JSON.stringify({ error: "Invalid or reused request" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      // 8. Server-side reputation gate (by X id, never username). Fails closed.
      const reputation = await getReviewerReputation(session.user.id);
      if (!reputation.ok) {
        console.log("❌ Reputation requirement not met:", reputation.reason);
        return new Response(JSON.stringify({ error: "Reputation requirement not met" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }

      // 9. Validate content
      const contentValidation = validateReviewContent(body.title, body.description);
      if (!contentValidation.valid) {
        console.log("❌ Content validation failed:", contentValidation.error);
        return new Response(JSON.stringify({ error: contentValidation.error }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      // 10. Send the slash request to Discord (level from the server lookup only).
      // That one message is the whole request: nothing else stores it, so the
      // answer is success only when Discord took it.
      const reviewerReputationLevel = reputation.level;

      let sent = false;
      try {
        sent = await sendSlashNotification({
          title: body.title,
          description: body.description,
          reviewerReputationLevel: reviewerReputationLevel,
          targetUsername: body.profileUsername,
          // REMOVED: requesterUsername - this was breaking anonymity!
        });
      } catch (discordError) {
        console.error("❌ Slash Discord notification failed:", { code: safeErrorCode(discordError) });
      }

      if (!sent) {
        // Not "it was not sent": a connection can drop after Discord took the
        // message. Never sent again from here, which could post it twice.
        console.error("❌ Slash request not confirmed as sent to Discord");
        return new Response(JSON.stringify({
          error: "We couldn't confirm your slash request was sent. Please try again later.",
        }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }

      console.log("✅ Slash Discord notification sent");
      console.log("✅ Slash request processed successfully");

      return new Response(JSON.stringify({
        success: true,
        message: "Slash request submitted successfully! We will review and process your request manually.",
        profileUsername: body.profileUsername,
      }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    } catch (error) {
      // The error is never logged or answered, only a code from a known list.
      console.error("❌ Slash request failed:", { code: safeErrorCode(error) });
      return new Response(JSON.stringify({ 
        error: "Something went wrong on our side. Please try again later."
      }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  },
}; 