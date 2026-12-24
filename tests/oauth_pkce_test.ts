// PKCE on the X sign-in: every GET /auth/twitter makes a new random verifier
// and sends X only its SHA-256 (S256); the verifier travels in its own
// HttpOnly cookie and nowhere else, and the callback sends that cookie's
// value to the token endpoint, or answers 400 without calling X when the
// cookie is missing or malformed.
//
// Runs under a bare `deno test` with no permissions: the environment, the
// logs and the two calls to the X API are replaced for the length of a test.
// Nothing here reaches X.
import { assert, assertEquals, assertFalse } from "$std/assert/mod.ts";

type Get = (req: Request) => Response | Promise<Response>;

interface Sandbox {
  /** Every call the handlers made to fetch, in order. */
  calls: { url: string; init?: RequestInit }[];
  /** Every console line the handlers wrote, objects included. */
  logged: string[];
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(48));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

/** Runs `fn` with a strong SESSION_SECRET, a stubbed X API and captured logs. */
async function sandboxed<T>(fn: (box: Sandbox) => Promise<T>): Promise<T> {
  const realGet = Deno.env.get;
  const realFetch = globalThis.fetch;
  const levels = ["log", "info", "warn", "error", "debug"] as const;
  const realConsole = levels.map((level) => console[level]);
  const secret = randomSecret();
  const box: Sandbox = { calls: [], logged: [] };

  Deno.env.get = (key: string) => key === "SESSION_SECRET" ? secret : undefined;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    box.calls.push({ url, init });
    const body = url.includes("/oauth2/token")
      ? { access_token: "test-access-token", expires_in: 7200 }
      : {
        data: { id: "1234567890", name: "Test User", username: "test_user" },
      };
    return Promise.resolve(Response.json(body));
  };
  for (const level of levels) {
    console[level] = (...args: unknown[]) => {
      box.logged.push(
        args.map((arg) => typeof arg === "string" ? arg : Deno.inspect(arg))
          .join(" "),
      );
    };
  }

  try {
    return await fn(box);
  } finally {
    Deno.env.get = realGet;
    globalThis.fetch = realFetch;
    levels.forEach((level, i) => console[level] = realConsole[i]);
  }
}

async function startSignIn(origin: string): Promise<Response> {
  const { handler } = await import("../routes/auth/twitter.ts");
  return await (handler as { GET: Get }).GET(
    new Request(`${origin}/auth/twitter`),
  );
}

async function finishSignIn(
  origin: string,
  query: string,
  cookie: string,
): Promise<Response> {
  const { handler } = await import("../routes/auth/twitter/callback.ts");
  return await (handler as { GET: Get }).GET(
    new Request(`${origin}/auth/twitter/callback?${query}`, {
      headers: { cookie },
    }),
  );
}

/** The whole Set-Cookie header for `name`; fails when it was not sent. */
function cookieNamed(response: Response, name: string): string {
  const cookie = response.headers.getSetCookie().find((c) =>
    c.startsWith(`${name}=`)
  );
  assert(cookie, `${name} cookie is set`);
  return cookie;
}

function cookieValue(response: Response, name: string): string {
  return cookieNamed(response, name).split(";")[0].slice(name.length + 1);
}

/** The attributes of one Set-Cookie header, e.g. ["HttpOnly", "Secure"]. */
function attributes(cookie: string): string[] {
  return cookie.split(";").slice(1).map((part) => part.trim()).sort();
}

/** base64url(SHA-256(text)) without padding, worked out apart from the app. */
async function s256(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return btoa(String.fromCharCode(...digest))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** A well-formed verifier that no sign-in made: 32 random bytes, base64url. */
function someVerifier(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

const VERIFIER_SHAPE = /^[A-Za-z0-9_-]{43}$/;

// (a)
Deno.test("the redirect's code_challenge is the S256 of the verifier cookie", async () => {
  await sandboxed(async () => {
    const response = await startSignIn("https://anon.ethos.network");
    assertEquals(response.status, 302);

    const verifier = cookieValue(response, "twitter_oauth_verifier");
    assert(
      VERIFIER_SHAPE.test(verifier),
      "the verifier is 32 bytes as 43 base64url characters, no padding",
    );

    const location = new URL(response.headers.get("location")!);
    assertEquals(location.searchParams.get("code_challenge_method"), "S256");
    assertEquals(
      location.searchParams.get("code_challenge"),
      await s256(verifier),
    );
  });
});

// (b)
Deno.test("two sign-ins get different verifiers and challenges", async () => {
  await sandboxed(async () => {
    const first = await startSignIn("https://anon.ethos.network");
    const second = await startSignIn("https://anon.ethos.network");

    const verifiers = [first, second].map((r) =>
      cookieValue(r, "twitter_oauth_verifier")
    );
    const challenges = [first, second].map((r) =>
      new URL(r.headers.get("location")!).searchParams.get("code_challenge")
    );

    assert(verifiers[0] !== verifiers[1], "the verifiers differ");
    assert(challenges[0] !== challenges[1], "the challenges differ");
    for (const challenge of challenges) {
      assert(challenge !== "challenge", "not the old fixed value");
    }
  });
});

// (c)
Deno.test("the callback sends the cookie's verifier as code_verifier", async () => {
  await sandboxed(async (box) => {
    const started = await startSignIn("https://anon.ethos.network");
    const state = cookieValue(started, "twitter_oauth_state");
    const verifier = cookieValue(started, "twitter_oauth_verifier");

    const response = await finishSignIn(
      "https://anon.ethos.network",
      `code=test-code&state=${state}`,
      `twitter_oauth_state=${state}; twitter_oauth_verifier=${verifier}`,
    );
    assertEquals(response.status, 302);

    const token = box.calls.find((c) => c.url.includes("/oauth2/token"));
    assert(token, "the token endpoint was called");
    assertEquals(token.url, "https://api.twitter.com/2/oauth2/token");
    const sent = token.init?.body as URLSearchParams;
    assertEquals(sent.get("code_verifier"), verifier);
    // The rest of the exchange is as it was.
    assertEquals(sent.get("grant_type"), "authorization_code");
    assertEquals(sent.get("code"), "test-code");
    assertEquals(
      sent.get("redirect_uri"),
      "http://localhost:8000/auth/twitter/callback",
    );
  });
});

// (d)
Deno.test("a missing or malformed verifier cookie gets 400 before any call to X", async () => {
  const good = someVerifier();
  const cases: Record<string, string> = {
    "no verifier cookie": "twitter_oauth_state=abc",
    "an empty verifier": "twitter_oauth_state=abc; twitter_oauth_verifier=",
    "the old fixed value":
      "twitter_oauth_state=abc; twitter_oauth_verifier=challenge",
    "42 characters": `twitter_oauth_state=abc; twitter_oauth_verifier=${
      good.slice(0, 42)
    }`,
    "44 characters": `twitter_oauth_state=abc; twitter_oauth_verifier=${good}A`,
    "padding": `twitter_oauth_state=abc; twitter_oauth_verifier=${
      good.slice(0, 42)
    }=`,
    "a character outside base64url":
      `twitter_oauth_state=abc; twitter_oauth_verifier=${good.slice(0, 42)}+`,
    "a cookie whose name only ends the same":
      `twitter_oauth_state=abc; not_twitter_oauth_verifier=${good}`,
  };

  for (const [name, cookie] of Object.entries(cases)) {
    await sandboxed(async (box) => {
      const response = await finishSignIn(
        "https://anon.ethos.network",
        "code=test-code&state=abc",
        cookie,
      );
      assertEquals(response.status, 400, name);
      assertEquals(await response.text(), "Invalid OAuth callback", name);
      assertEquals(box.calls.length, 0, `${name}: X was not called`);
      assertEquals(
        response.headers.getSetCookie(),
        [],
        `${name}: no session is issued`,
      );
    });
  }
});

// (e)
Deno.test("a wrong state still gets 400 before any call to X", async () => {
  const verifier = someVerifier();
  const cases: Record<string, [query: string, cookie: string]> = {
    "state differs from the cookie": [
      "code=test-code&state=theirs",
      `twitter_oauth_state=mine; twitter_oauth_verifier=${verifier}`,
    ],
    "no state cookie": [
      "code=test-code&state=abc",
      `twitter_oauth_verifier=${verifier}`,
    ],
    "no state in the URL": [
      "code=test-code",
      `twitter_oauth_state=abc; twitter_oauth_verifier=${verifier}`,
    ],
    "no code": [
      "state=abc",
      `twitter_oauth_state=abc; twitter_oauth_verifier=${verifier}`,
    ],
  };

  for (const [name, [query, cookie]] of Object.entries(cases)) {
    await sandboxed(async (box) => {
      const response = await finishSignIn(
        "https://anon.ethos.network",
        query,
        cookie,
      );
      assertEquals(response.status, 400, name);
      assertEquals(await response.text(), "Invalid OAuth callback", name);
      assertEquals(box.calls.length, 0, `${name}: X was not called`);
    });
  }
});

// (f)
for (
  const [origin, flags] of [
    ["https://anon.ethos.network", ["HttpOnly", "SameSite=Lax", "Secure"]],
    ["http://localhost:8000", ["HttpOnly", "SameSite=Lax"]],
  ] as const
) {
  const scheme = new URL(origin).protocol.replace(":", "");

  Deno.test(`both sign-in cookies reach the browser with the right flags on ${scheme}`, async () => {
    await sandboxed(async () => {
      const response = await startSignIn(origin);
      assertEquals(response.status, 302);
      assertEquals(
        response.headers.getSetCookie().length,
        2,
        "two separate Set-Cookie headers",
      );

      for (const name of ["twitter_oauth_state", "twitter_oauth_verifier"]) {
        assert(cookieValue(response, name).length > 0, `${name} has a value`);
        assertEquals(
          attributes(cookieNamed(response, name)),
          [...flags, "Max-Age=600", "Path=/"].sort(),
          name,
        );
      }
    });
  });

  Deno.test(`both sign-in cookies are cleared after a sign-in on ${scheme}`, async () => {
    await sandboxed(async () => {
      const started = await startSignIn(origin);
      const state = cookieValue(started, "twitter_oauth_state");
      const verifier = cookieValue(started, "twitter_oauth_verifier");

      const response = await finishSignIn(
        origin,
        `code=test-code&state=${state}`,
        `twitter_oauth_state=${state}; twitter_oauth_verifier=${verifier}`,
      );
      assertEquals(response.status, 302);
      assertEquals(response.headers.get("location"), "/");
      assert(
        cookieValue(response, "twitter_session").length > 0,
        "the session cookie is still issued",
      );

      for (const name of ["twitter_oauth_state", "twitter_oauth_verifier"]) {
        assertEquals(cookieValue(response, name), "", `${name} is emptied`);
        assertEquals(
          attributes(cookieNamed(response, name)),
          [...flags, "Max-Age=0", "Path=/"].sort(),
          name,
        );
      }
    });
  });
}

// (g)
Deno.test("the verifier is in no log line and not in the redirect URL", async () => {
  await sandboxed(async (box) => {
    const started = await startSignIn("https://anon.ethos.network");
    const state = cookieValue(started, "twitter_oauth_state");
    const verifier = cookieValue(started, "twitter_oauth_verifier");
    assert(VERIFIER_SHAPE.test(verifier), "a real verifier was made");

    const location = started.headers.get("location")!;
    assertFalse(location.includes(verifier), "not in the redirect URL");
    for (const [key, value] of new URL(location).searchParams) {
      assert(value !== verifier, `not the value of ${key}`);
    }

    const cookie =
      `twitter_oauth_state=${state}; twitter_oauth_verifier=${verifier}`;
    const origin = "https://anon.ethos.network";

    // A sign-in that works, one refused for its state, and one X turns down.
    const done = await finishSignIn(
      origin,
      `code=test-code&state=${state}`,
      cookie,
    );
    assertEquals(done.status, 302);
    assertFalse(
      (done.headers.get("location") ?? "").includes(verifier),
      "not in the callback's redirect either",
    );

    const refused = await finishSignIn(
      origin,
      "code=test-code&state=x",
      cookie,
    );
    assertEquals(refused.status, 400);

    globalThis.fetch = () =>
      Promise.resolve(new Response("invalid_grant", { status: 400 }));
    const failed = await finishSignIn(
      origin,
      `code=test-code&state=${state}`,
      cookie,
    );
    assertEquals(failed.status, 500);
    assertFalse((await failed.text()).includes(verifier), "not on the page");

    assert(box.logged.length > 0, "the handlers did log something");
    for (const line of box.logged) {
      assertFalse(line.includes(verifier), "the verifier is not logged");
    }
  });
});

Deno.test("scopes, client and redirect URI of the sign-in are unchanged", async () => {
  await sandboxed(async () => {
    const response = await startSignIn("https://anon.ethos.network");
    const location = new URL(response.headers.get("location")!);
    const state = cookieValue(response, "twitter_oauth_state");

    assertEquals(
      location.origin + location.pathname,
      "https://twitter.com/i/oauth2/authorize",
    );
    assertEquals(location.searchParams.get("response_type"), "code");
    assertEquals(location.searchParams.get("scope"), "tweet.read users.read");
    assertEquals(location.searchParams.get("state"), state);
    assertEquals(
      location.searchParams.get("redirect_uri"),
      "http://localhost:8000/auth/twitter/callback",
    );
  });
});
