import { Handlers } from "$fresh/server.ts";

// Twitter OAuth 2.0 configuration
const TWITTER_CLIENT_ID = Deno.env.get("TWITTER_CLIENT_ID") || "";
const TWITTER_CLIENT_SECRET = Deno.env.get("TWITTER_CLIENT_SECRET") || "";
const REDIRECT_URI = Deno.env.get("TWITTER_REDIRECT_URI") || "http://localhost:8000/auth/twitter/callback";

/** Bytes as base64url without padding (RFC 4648 §5), as PKCE asks (RFC 7636). */
function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export const handler: Handlers = {
  async GET(req) {
    const url = new URL(req.url);
    
    console.log("🔄 Starting Twitter OAuth flow...");
    
    // Generate a random state parameter for security
    const state = crypto.randomUUID();

    // PKCE (S256): a new random verifier for every sign-in. Only its SHA-256
    // goes to X in the URL; the verifier itself stays in an HttpOnly cookie
    // until the callback sends it to the token endpoint. Never log it.
    const codeVerifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const codeChallenge = base64url(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier))),
    );
    
    console.log("🔍 URL details:", { hostname: url.hostname, protocol: url.protocol, href: url.href });
    // Secure whenever the request came over HTTPS, so the browser never sends
    // the cookie in the clear; local development on http:// still works.
    const isHttps = url.protocol === "https:";
    const cookieFlags = isHttps ? "HttpOnly; Secure; SameSite=Lax" : "HttpOnly; SameSite=Lax";
    
    console.log("🍪 Setting state cookie...", { hasState: !!state, isHttps, cookieFlags });
    
    // Store state and the PKCE verifier in cookies for the callback. Two
    // Set-Cookie headers: append, so neither replaces the other.
    const response = new Response(null, { status: 302 });
    response.headers.append("Set-Cookie", `twitter_oauth_state=${state}; Path=/; ${cookieFlags}; Max-Age=600`);
    response.headers.append("Set-Cookie", `twitter_oauth_verifier=${codeVerifier}; Path=/; ${cookieFlags}; Max-Age=600`);

    // Twitter OAuth 2.0 authorization URL
    const authUrl = new URL("https://twitter.com/i/oauth2/authorize");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", TWITTER_CLIENT_ID);
    authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
    authUrl.searchParams.set("scope", "tweet.read users.read");
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    console.log("🔗 Redirecting to Twitter authorize endpoint", { host: authUrl.host });
    
    response.headers.set("Location", authUrl.toString());
    return response;
  },
}; 