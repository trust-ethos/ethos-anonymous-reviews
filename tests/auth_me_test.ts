// GET /api/auth/me says who is signed in, and the header trusts its answer.
// It once decoded the twitter_session cookie and looked only at expiresAt, so
// a cookie anyone typed by hand was answered as signed in. It now answers
// only a session this server signed; everything else gets one fixed 401.
//
// Runs under a bare `deno test` with no permissions: the environment and the
// console are replaced for the length of a test.
import { assert, assertEquals, assertFalse } from "$std/assert/mod.ts";
import { handler as meHandler } from "../routes/api/auth/me.ts";
import { handler as csrfHandler } from "../routes/api/auth/csrf.ts";
import { createSecureSession } from "../utils/security.ts";
import csrfSource from "../routes/api/auth/csrf.ts" with { type: "text" };

type Get = (req: Request) => Response | Promise<Response>;

/** The one answer every refusal gives, byte for byte. */
const REFUSED = '{"authenticated":false}';

const HOUR = 3_600_000;

/** A fresh random secret; never a fixed one. */
function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(48));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

interface World {
  /** Change SESSION_SECRET mid-test; undefined unsets it. */
  secret: string | undefined;
  /** Everything written to the console, one string per call. */
  logged: string[];
}

/** Runs `fn` with a strong SESSION_SECRET and the console recorded. */
async function withSecret<T>(fn: (world: World) => Promise<T>): Promise<T> {
  const realGet = Deno.env.get;
  const realConsole = {
    log: console.log,
    error: console.error,
    warn: console.warn,
    info: console.info,
    debug: console.debug,
  };
  const world: World = { secret: randomSecret(), logged: [] };
  const record = (...args: unknown[]) => {
    world.logged.push(
      args.map((arg) =>
        typeof arg === "string" ? arg : Deno.inspect(arg, { depth: 10 })
      ).join(" "),
    );
  };

  Deno.env.get = (key: string) =>
    key === "SESSION_SECRET" ? world.secret : undefined;
  Object.assign(console, {
    log: record,
    error: record,
    warn: record,
    info: record,
    debug: record,
  });

  try {
    return await fn(world);
  } finally {
    Deno.env.get = realGet;
    Object.assign(console, realConsole);
  }
}

/** base64 of the UTF-8 bytes of `value` as JSON, as the sign-in writes it. */
function encode(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return btoa(String.fromCharCode(...bytes));
}

/** What a cookie value holds, read the way the server reads it. */
function decode(cookie: string): Record<string, unknown> {
  const bytes = Uint8Array.from(atob(cookie), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** A person with a random X id and handle, so no test depends on a fixed one. */
function person(name = "Signed In Name") {
  const digits = crypto.getRandomValues(new Uint32Array(2)).join("");
  return { id: digits, name, username: `handle_${digits.slice(0, 12)}` };
}

async function get(handler: unknown, path: string, cookieHeader?: string) {
  const headers: Record<string, string> = {};
  if (cookieHeader !== undefined) headers.cookie = cookieHeader;
  const response = await (handler as { GET: Get }).GET(
    new Request(`http://localhost:8000${path}`, { headers }),
  );
  return { status: response.status, text: await response.text() };
}

function getMe(cookieHeader?: string) {
  return get(meHandler, "/api/auth/me", cookieHeader);
}

function assertRefused(result: { status: number; text: string }, what: string) {
  assertEquals(result.status, 401, what);
  assertEquals(result.text, REFUSED, what);
}

/** No line written to the console may hold any of `secrets`. */
function assertNotLogged(world: World, secrets: string[], what: string) {
  for (const line of world.logged) {
    for (const secret of secrets) {
      assertFalse(line.includes(secret), `${what}: a log line holds ${secret}`);
    }
  }
}

Deno.test("an unsigned cookie that expires in the future is not signed in", async () => {
  await withSecret(async (world) => {
    const user = person();
    // Exactly what the old route accepted: a user and a future expiresAt.
    const unsigned = encode({ user, expiresAt: Date.now() + HOUR });
    assertRefused(await getMe(`twitter_session=${unsigned}`), "no signature");

    // The same with the two fields a real session has, both made up.
    const madeUp = encode({
      user,
      expiresAt: Date.now() + HOUR,
      nonce: crypto.randomUUID(),
      signature: "0".repeat(64),
    });
    assertRefused(await getMe(`twitter_session=${madeUp}`), "made-up signature");

    assertNotLogged(world, [user.id, user.username, unsigned], "unsigned");
  });
});

Deno.test("a signed cookie whose user was changed afterwards is not signed in", async () => {
  await withSecret(async (world) => {
    const real = person();
    const someoneElse = person("Someone Else");
    const signed = await createSecureSession({
      user: real,
      expiresAt: Date.now() + HOUR,
    });
    assertEquals((await getMe(`twitter_session=${signed}`)).status, 200);

    for (const field of ["id", "username", "name"] as const) {
      const session = decode(signed);
      session.user = { ...real, [field]: someoneElse[field] };
      assertRefused(
        await getMe(`twitter_session=${encode(session)}`),
        `user.${field} changed after signing`,
      );
    }

    // A later expiresAt on a real session is a change too.
    const longer = decode(signed);
    longer.expiresAt = Date.now() + 365 * 24 * HOUR;
    assertRefused(
      await getMe(`twitter_session=${encode(longer)}`),
      "expiresAt changed after signing",
    );

    // A session signed with a key that is not this server's.
    const realSecret = world.secret;
    world.secret = randomSecret();
    const otherKey = await createSecureSession({
      user: real,
      expiresAt: Date.now() + HOUR,
    });
    world.secret = realSecret;
    assertRefused(
      await getMe(`twitter_session=${otherKey}`),
      "signed with another key",
    );

    assertNotLogged(
      world,
      [someoneElse.id, someoneElse.username, String(decode(signed).signature)],
      "altered",
    );
  });
});

Deno.test("missing, malformed and expired cookies all get the same 401", async () => {
  await withSecret(async (world) => {
    const user = person();
    const marker = `marker_${crypto.randomUUID()}`;
    const plainText = `zq${crypto.randomUUID().slice(0, 6)}`;
    const expired = await createSecureSession({
      user,
      expiresAt: Date.now() - 1_000,
    });

    const cases: [string, string | undefined][] = [
      ["no cookie header", undefined],
      ["an empty cookie header", ""],
      ["other cookies only", "theme=dark; oauth_state=abc"],
      ["a cookie whose name only ends the same", "not_twitter_session=abc"],
      ["an empty value", "twitter_session="],
      ["text that is not base64", `twitter_session=%%%${marker}%%%`],
      ["base64 that is not JSON", `twitter_session=${btoa(`{${marker}`)}`],
      // JSON.parse quotes the start of what it could not read in its error.
      ["base64 of plain text", `twitter_session=${btoa(plainText)}`],
      ["JSON null", `twitter_session=${encode(null)}`],
      ["a JSON number", `twitter_session=${encode(42)}`],
      ["a JSON string", `twitter_session=${encode(marker)}`],
      ["an empty object", `twitter_session=${encode({})}`],
      [
        "a user with no expiresAt",
        `twitter_session=${encode({ user })}`,
      ],
      [
        "expiresAt that is not a number",
        `twitter_session=${encode({ user, expiresAt: "never" })}`,
      ],
      [
        "an unsigned session that has expired",
        `twitter_session=${encode({ user, expiresAt: Date.now() - 1_000 })}`,
      ],
      ["a signed session that has expired", `twitter_session=${expired}`],
    ];
    for (const [what, cookieHeader] of cases) {
      assertRefused(await getMe(cookieHeader), what);
    }

    assertNotLogged(
      world,
      [marker, plainText, user.id, user.username, expired],
      "bad",
    );
  });
});

Deno.test("no cookie is signed in while SESSION_SECRET is not set", async () => {
  await withSecret(async (world) => {
    const signed = await createSecureSession({
      user: person(),
      expiresAt: Date.now() + HOUR,
    });
    world.secret = undefined;
    assertRefused(await getMe(`twitter_session=${signed}`), "no secret");
  });
});

Deno.test("a signed session gets 200 with the user and nothing else of the session", async () => {
  await withSecret(async (world) => {
    const people = [
      person(),
      // Display names are free text on X: accents, CJK, emoji.
      person("Zoë Müller 山田太郎 🦊"),
      { ...person("Has A Picture"), profileImageUrl: "https://pbs.invalid/a.jpg" },
    ];
    for (const user of people) {
      const signed = await createSecureSession({
        user,
        expiresAt: Date.now() + HOUR,
      });
      const session = decode(signed);

      // Sent as a browser sends it, among other cookies.
      const result = await getMe(`theme=dark; twitter_session=${signed}; a=b`);
      assertEquals(result.status, 200, user.name);
      const body = JSON.parse(result.text);
      assertEquals(body, { authenticated: true, user }, user.name);
      assertEquals(Object.keys(body).sort(), ["authenticated", "user"]);

      for (const secret of ["nonce", "signature", "expiresAt"]) {
        assertFalse(result.text.includes(secret), `${secret} is answered`);
        assertFalse(
          result.text.includes(String(session[secret])),
          `the value of ${secret} is answered`,
        );
      }
      assertNotLogged(
        world,
        [user.id, user.username, user.name, signed, String(session.signature)],
        "signed in",
      );
    }
  });
});

Deno.test("the CSRF route refuses an unsigned session and verifies it in one place", async () => {
  await withSecret(async () => {
    const unsigned = encode({ user: person(), expiresAt: Date.now() + HOUR });
    const result = await get(
      csrfHandler,
      "/api/auth/csrf",
      `twitter_session=${unsigned}`,
    );
    assertEquals(result.status, 401);
    assertEquals(JSON.parse(result.text), { error: "Not authenticated" });
  });

  const calls = csrfSource.match(/\bverifySecureSession\s*\(/g) ?? [];
  assertEquals(calls.length, 1, "csrf.ts verifies the session exactly once");
  assert(
    !/\batob\s*\(|JSON\.parse\s*\(/.test(csrfSource),
    "csrf.ts reads the session itself instead of verifying it",
  );
});
