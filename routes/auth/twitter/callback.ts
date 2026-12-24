import { Handlers } from "$fresh/server.ts";

// Twitter OAuth 2.0 configuration
const TWITTER_CLIENT_ID = Deno.env.get("TWITTER_CLIENT_ID") || "";
const TWITTER_CLIENT_SECRET = Deno.env.get("TWITTER_CLIENT_SECRET") || "";
const REDIRECT_URI = Deno.env.get("TWITTER_REDIRECT_URI") || "http://localhost:8000/auth/twitter/callback";

interface TwitterTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  scope: string;
}

interface TwitterUser {
  id: string;
  name: string;
  username: string;
  profile_image_url?: string;
}

export const handler: Handlers = {
  async GET(req) {
    const url = new URL(req.url);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    
    console.log("🔄 Twitter callback received:", { code: !!code, state: !!state });
    
    // Get the state from cookie for verification
    const cookies = req.headers.get("cookie") || "";
    const stateCookie = cookies.split(";").find(c => c.trim().startsWith("twitter_oauth_state="));
    const expectedState = stateCookie?.split("=")[1];

    const stateMatches = !!state && !!expectedState && state === expectedState;
    console.log("🍪 State verification:", { stateMatches });

    if (!code || !state || state !== expectedState) {
      console.error("❌ Invalid OAuth callback:", { code: !!code, stateMatches });
      return new Response("Invalid OAuth callback", { status: 400 });
    }

    // The PKCE verifier /auth/twitter made for this sign-in: 32 random bytes
    // as 43 base64url characters. Missing or malformed gets the same 400,
    // before any call to X. Never log its value.
    const verifierCookie = cookies.split(";").map(c => c.trim()).find(c => c.startsWith("twitter_oauth_verifier="));
    const codeVerifier = verifierCookie?.slice("twitter_oauth_verifier=".length) ?? "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(codeVerifier)) {
      console.error("❌ Invalid OAuth callback:", { code: !!code, stateMatches, verifierValid: false });
      return new Response("Invalid OAuth callback", { status: 400 });
    }

    try {
      console.log("🔄 Exchanging code for token...");
      
      // Exchange code for access token
      const tokenResponse = await fetch("https://api.twitter.com/2/oauth2/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Authorization": `Basic ${btoa(`${TWITTER_CLIENT_ID}:${TWITTER_CLIENT_SECRET}`)}`,
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT_URI,
          code_verifier: codeVerifier,
        }),
      });

      if (!tokenResponse.ok) {
        const errorText = await tokenResponse.text();
        console.error("❌ Token exchange failed:", tokenResponse.status, errorText);
        throw new Error(`Token exchange failed: ${tokenResponse.status}`);
      }

      const tokenData: TwitterTokenResponse = await tokenResponse.json();
      console.log("✅ Token received, fetching user data...");

      // Get user information
      const userResponse = await fetch("https://api.twitter.com/2/users/me?user.fields=profile_image_url", {
        headers: {
          "Authorization": `Bearer ${tokenData.access_token}`,
        },
      });

      if (!userResponse.ok) {
        const errorText = await userResponse.text();
        console.error("❌ User fetch failed:", userResponse.status, errorText);
        throw new Error(`User fetch failed: ${userResponse.status}`);
      }

      const userData = await userResponse.json();
      const user: TwitterUser = userData.data;
      
      console.log("✅ User data received:", { hasId: !!user?.id, hasUsername: !!user?.username });

      // Create secure session cookie with user data. The X access token is used
      // above and then dropped: nothing reads it later, so it is not stored.
      const sessionData = {
        user: {
          id: user.id,
          name: user.name,
          username: user.username,
          profileImageUrl: user.profile_image_url,
        },
        expiresAt: Date.now() + (tokenData.expires_in * 1000),
      };

      // Import security utilities
      const { createSecureSession } = await import("../../../utils/security.ts");
      let secureSessionData: string;
      try {
        secureSessionData = await createSecureSession(sessionData);
      } catch (error) {
        // Thrown when SESSION_SECRET is missing or too weak to sign with.
        // Log the reason only: the page must not show it, or a stack.
        console.error("❌ Could not sign in:", error instanceof Error ? error.message : "unknown error");
        return new Response("Sign-in is unavailable right now. Please try again later.", {
          status: 500,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      console.log("🔍 URL details:", { hostname: url.hostname, protocol: url.protocol });
      // Secure whenever the request came over HTTPS, so the browser never sends
      // the session in the clear; local development on http:// still works.
      const isHttps = url.protocol === "https:";
      const cookieFlags = isHttps ? "HttpOnly; Secure; SameSite=Lax" : "HttpOnly; SameSite=Lax";

      console.log("🍪 Setting secure session cookie...", { isHttps, cookieFlags });

      const sessionCookie = `twitter_session=${secureSessionData}; Path=/; ${cookieFlags}; Max-Age=${tokenData.expires_in}`;
      const clearStateCookie = `twitter_oauth_state=; Path=/; ${cookieFlags}; Max-Age=0`;
      const clearVerifierCookie = `twitter_oauth_verifier=; Path=/; ${cookieFlags}; Max-Age=0`;
      
      console.log("🍪 Cookies prepared:", { sessionSet: true, stateCleared: true, verifierCleared: true, maxAge: tokenData.expires_in });

      const headers = new Headers();
      headers.set("Location", "/");
      headers.append("Set-Cookie", sessionCookie);
      headers.append("Set-Cookie", clearStateCookie); // Clear state cookie
      headers.append("Set-Cookie", clearVerifierCookie); // Clear PKCE verifier cookie

      const response = new Response(null, {
        status: 302,
        headers,
      });

      console.log("✅ Authentication successful, redirecting to home");
      return response;
    } catch (error) {
      console.error("❌ Twitter OAuth error:", error);
      return new Response("Authentication failed", { status: 500 });
    }
  },
}; 