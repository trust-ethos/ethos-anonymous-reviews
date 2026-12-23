// A failed review or slash submission must not hand anyone the error it
// failed with: an ethers send error carries the raw signed transaction in
// its message, its stack and its properties, and anyone holding a signed
// transaction can broadcast it. These tests drive the real routes with a
// fake chain whose send fails that way, capture the answer and every console
// method, and look for the transaction, the error's words and a stack.
//
// Nothing here leaves the process: the environment, fetch (the Ethos API),
// the console and the review contract are replaced for the length of each
// test. No transaction is built, signed or sent, and there is no real key:
// the "signed transaction" below is made-up hex.
import { assert, assertEquals, assertRejects } from "$std/assert/mod.ts";
import type { ReviewData } from "../utils/blockchain.ts";
import { createSecureSession, generateCSRFToken } from "../utils/security.ts";
import { answerAggregate3, type CallRequest } from "./fake_multicall.ts";

// utils/blockchain.ts is loaded inside withWorld, never at the top: ethers
// reads the environment as it loads, which the test task does not allow
// until Deno.env.get has been replaced.
type Blockchain = typeof import("../utils/blockchain.ts");
type Caps = typeof import("../utils/review_caps.ts");
type Post = (req: Request) => Response | Promise<Response>;

const WALLET = "0x" + "ab".repeat(20);

/** Recognisable, and not a transaction: nothing could broadcast it. */
const FAKE_SIGNED_TX = "0x02f8b3" + "5ea1ed".repeat(30) + "c0ffee";
const NODE_WORDS = "upstream refused the raw transaction";
const RPC_URL = "https://rpc.invalid/v2/FAKE-RPC-KEY-51aa";
const FAKE_STACK_FRAME = "at JsonRpcProvider.broadcastTransaction";

const MAYBE_SENT = {
  error:
    "Your review may already have been sent. Please check the profile on Ethos before trying again.",
  maybeSent: true,
};
const NOT_POSTED = {
  error:
    "Your review was not posted. Something went wrong on our side. Please try again later.",
};

/**
 * What ethers 6.13.2 rejects a send with when the node answers something it
 * has no code for (UNKNOWN_ERROR, "could not coalesce error"), with the raw
 * transaction everywhere ethers puts it: the message, the stack, `payload`,
 * `info.payload` and `transaction`.
 */
function leakyError(code = "UNKNOWN_ERROR", extra: object = {}): Error {
  const payload = {
    id: 9,
    jsonrpc: "2.0",
    method: "eth_sendRawTransaction",
    params: [FAKE_SIGNED_TX],
  };
  const nodeError = { code: -32000, message: NODE_WORDS };
  const error = new Error(
    `could not coalesce error (error=${JSON.stringify(nodeError)}, payload=${
      JSON.stringify(payload)
    }, code=${code}, version=6.13.2)`,
  );
  error.stack = `${error.stack}\n    ${FAKE_STACK_FRAME} (${RPC_URL})`;
  return Object.assign(error, {
    code,
    shortMessage: "could not coalesce error",
    error: nodeError,
    payload,
    info: {
      payload,
      error: nodeError,
      requestUrl: RPC_URL,
      transaction: { serialized: FAKE_SIGNED_TX },
    },
    transaction: { raw: FAKE_SIGNED_TX, from: WALLET },
    ...extra,
  });
}

/**
 * What ethers 6.13.2 rejects a send with when the node answers
 * eth_sendRawTransaction with "insufficient funds": INSUFFICIENT_FUNDS, with
 * the raw transaction in the message and in `transaction`. The same
 * made-up transaction is put everywhere else leakyError puts it too.
 */
function insufficientFunds(extra: object = {}): Error {
  const nodeError = {
    code: -32000,
    message:
      `insufficient funds for gas * price + value: ${NODE_WORDS} ${FAKE_SIGNED_TX}`,
  };
  const error = leakyError("INSUFFICIENT_FUNDS", {
    shortMessage: "insufficient funds for intrinsic transaction cost",
    error: nodeError,
    transaction: FAKE_SIGNED_TX,
    ...extra,
  });
  error.message =
    `insufficient funds for intrinsic transaction cost (transaction="${FAKE_SIGNED_TX}", info=${
      JSON.stringify({ error: nodeError })
    }, code=INSUFFICIENT_FUNDS, version=6.13.2)`;
  return error;
}

interface World {
  chain: Blockchain;
  caps: Caps;
  /** Every line any console method wrote, with objects printed in full. */
  logs: string[];
  /** The lines among them that console.error wrote. */
  errors: string[];
  /** What the code asked the fake contract to do, in order. */
  calls: string[];
  /** Set to make a step of the fake contract fail. */
  fail: {
    address?: () => Error;
    simulate?: () => Error;
    send?: () => Error;
    wait?: () => Error;
    /** Reading the confirmed receipt's logs fails. */
    receiptLogs?: () => Error;
  };
  env: Record<string, string>;
  reviewerXId: string;
  /** Called with each console line; may throw to break the code that logs. */
  onLog?: (line: string) => void;
}

/** Stands in for the Discord webhook. Nothing is ever sent to it. */
const FAKE_WEBHOOK = "https://discord.invalid/api/webhooks/1/fake";

function randomDigits(): string {
  return String(crypto.getRandomValues(new Uint32Array(2)).join(""));
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(48));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

/**
 * Runs `fn` with the environment, fetch, timers, every console method and
 * the review contract replaced: a wallet that has posted nothing, a reviewer
 * in good standing and one target, "target_handle".
 */
async function withWorld<T>(fn: (world: World) => Promise<T>): Promise<T> {
  const realEnvGet = Deno.env.get;
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const env: Record<string, string> = {
    SESSION_SECRET: randomSecret(),
    // Never used to sign: reviewChain.connect is replaced below.
    MAINNET_PRIVATE_KEY: randomSecret(),
    MAINNET_RPC_URL: RPC_URL,
  };
  Deno.env.get = (key: string) => env[key];

  let chain: Blockchain;
  let caps: Caps;
  try {
    chain = await import("../utils/blockchain.ts");
    caps = await import("../utils/review_caps.ts");
  } catch (error) {
    Deno.env.get = realEnvGet;
    throw error;
  }

  const reviewerXId = randomDigits();
  const world: World = {
    chain,
    caps,
    logs: [],
    errors: [],
    calls: [],
    fail: {},
    env,
    reviewerXId,
  };

  // Every method the console has, not only the usual five.
  const realConsole: Record<string, unknown> = {};
  const consoleMethods = console as unknown as Record<string, unknown>;
  for (const [name, method] of Object.entries(consoleMethods)) {
    if (typeof method !== "function") continue;
    realConsole[name] = method;
    consoleMethods[name] = (...args: unknown[]) => {
      const line = args.map((arg) =>
        typeof arg === "string" ? arg : Deno.inspect(arg, {
          depth: 12,
          strAbbreviateSize: Infinity,
          showHidden: true,
        })
      ).join(" ");
      world.logs.push(line);
      if (name === "error") world.errors.push(line);
      world.onLog?.(line);
    };
  }

  // The chain: block 60,000,000, a wallet at nonce 0 with no reviews.
  const head = { number: 60_000_000, timestamp: Math.floor(Date.now() / 1000) };
  const reader = {
    // An empty chain: every block has the head's time and no reviews.
    getBlock: (tag: number | "latest") =>
      Promise.resolve(tag === "latest" ? head : { ...head, number: tag }),
    getTransactionCount: () => Promise.resolve(0),
    call: (tx: CallRequest) =>
      answerAggregate3(tx, { ...head, number: tx.blockTag }, () => null),
  };
  const addReview = Object.assign(
    (..._args: unknown[]) => {
      world.calls.push("send");
      if (world.fail.send) return Promise.reject(world.fail.send());
      return Promise.resolve({
        hash: "0xfakehash",
        wait: () => {
          world.calls.push("wait");
          return world.fail.wait
            ? Promise.reject(world.fail.wait())
            : Promise.resolve({
              confirmations: 3,
              hash: "0xfakehash",
              get logs() {
                if (world.fail.receiptLogs) throw world.fail.receiptLogs();
                return [];
              },
            });
        },
      });
    },
    {
      staticCall: (..._args: unknown[]) => {
        world.calls.push("simulate");
        return world.fail.simulate
          ? Promise.reject(world.fail.simulate())
          : Promise.resolve();
      },
    },
  );
  const realConnect = chain.reviewChain.connect;
  chain.reviewChain.connect = () =>
    ({
      addReview,
      interface: { fragments: [] },
      runner: {
        provider: reader,
        getAddress: () =>
          world.fail.address
            ? Promise.reject(world.fail.address())
            : Promise.resolve(WALLET),
      },
    }) as unknown as ReturnType<typeof realConnect>;

  // The CSRF and nonce stores schedule hour-long clean-ups; skip them.
  globalThis.setTimeout =
    ((...args: Parameters<typeof setTimeout>) =>
      Number(args[1]) >= 60_000
        ? 0
        : realSetTimeout(...args)) as unknown as typeof setTimeout;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://api.ethos.network/api/v2/users/by/x") {
      const [key] = JSON.parse(String(init?.body)).accountIdsOrUsernames;
      const record = key === "target_handle"
        ? {
          id: 22,
          profileId: 202,
          score: 1500,
          userkeys: ["service:x.com:9000000000000000001"],
        }
        : {
          id: 11,
          profileId: 101,
          score: 1800,
          userkeys: [`service:x.com:${key}`],
        };
      return Promise.resolve(Response.json([record]));
    }
    // The fake Discord webhook, reached only by a test that sets its address.
    if (url === FAKE_WEBHOOK) {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.reject(new Error(`unexpected request to ${url}`));
  }) as typeof fetch;

  try {
    return await fn(world);
  } finally {
    Deno.env.get = realEnvGet;
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    chain.reviewChain.connect = realConnect;
    Object.assign(consoleMethods, realConsole);
  }
}

/**
 * Posts to one of the real routes as a signed-in reviewer in good standing.
 * Each call signs in as someone new, so the per-reviewer limits (in memory)
 * never get in the way. `breakRequest` makes reading the cookie fail, which
 * neither route expects.
 */
async function post(
  world: World,
  route: "reviews" | "slash",
  breakRequest?: () => Error,
) {
  world.reviewerXId = randomDigits();
  const cookie = await createSecureSession({
    user: {
      id: world.reviewerXId,
      name: "Signed In Name",
      username: "reviewer_handle",
    },
    expiresAt: Date.now() + 60_000,
  });
  const { handler } = route === "reviews"
    ? await import("../routes/api/reviews/submit.ts")
    : await import("../routes/api/slash/submit.ts");
  const request = new Request(`http://localhost:8000/api/${route}/submit`, {
    method: "POST",
    headers: {
      origin: "http://localhost:8000",
      cookie: `twitter_session=${cookie}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      profileId: 1,
      profileUsername: "target_handle",
      title: "A fair title",
      description: "A fair description.",
      sentiment: "positive",
      csrfToken: generateCSRFToken(),
      requestNonce: crypto.randomUUID(),
    }),
  });
  if (breakRequest) {
    const headers = request.headers;
    Object.defineProperty(request, "headers", {
      value: {
        get(name: string) {
          if (name === "cookie") throw breakRequest();
          return headers.get(name);
        },
      },
    });
  }
  const response = await (handler as { POST: Post }).POST(request);
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) };
}

/**
 * Fails if the answer or anything logged holds the transaction, any of the
 * failed error's own words, a stack, the RPC URL, the key, or the reviewer.
 */
function assertNothingLeaked(
  world: World,
  answers: Array<{ text: string }>,
  what: string,
) {
  const said = answers.map((answer) => answer.text).join("\n");
  const logged = world.logs.join("\n");
  const txBody = FAKE_SIGNED_TX.slice(2);
  const secrets: Array<[string, string | RegExp | undefined]> = [
    ["the signed transaction", new RegExp(txBody.slice(0, 24), "i")],
    ["the end of the signed transaction", /5ea1edc0ffee/i],
    ["the node's words", NODE_WORDS],
    ["the error's message", /coalesce|eth_sendRawTransaction|jsonrpc/i],
    ["the RPC URL", /rpc\.invalid|FAKE-RPC-KEY/i],
    ["a stack", FAKE_STACK_FRAME],
    ["a stack", /\n\s+at \S+|file:\/\/|\.ts:\d+:\d+/],
    ["the private key", world.env.MAINNET_PRIVATE_KEY],
    ["the session secret", world.env.SESSION_SECRET],
    ["the reviewer's X id", world.reviewerXId],
    ["the reviewer's handle", "reviewer_handle"],
    ["the reviewer's name", "Signed In Name"],
  ];
  for (const [name, secret] of secrets) {
    // A test may have taken the key out of the environment.
    if (secret === undefined) continue;
    const found = (text: string) =>
      typeof secret === "string" ? text.includes(secret) : secret.test(text);
    assert(!found(said), `${what}: the answer holds ${name}`);
    assert(!found(logged), `${what}: the log holds ${name}`);
  }
  for (const answer of answers) {
    const body = JSON.parse(answer.text);
    assert(!("details" in body), `${what}: the answer has details`);
    assert(!("stack" in body), `${what}: the answer has a stack`);
  }
}

/** The one line the route logged about the failure. */
function failureLine(world: World, start: string): string {
  const lines = world.logs.filter((line) => line.includes(start));
  assertEquals(lines.length, 1, `one "${start}" line in ${world.logs}`);
  return lines[0];
}

function reviewData(): ReviewData {
  return {
    score: 2,
    subjectAddress: "0x0000000000000000000000000000000000000000",
    comment: "A fair title",
    description: "A fair description.",
    reviewerUsername: "reviewer_handle",
    subjectXAccountId: "9000000000000000001",
  };
}

Deno.test("a send that fails with the signed transaction in its error: none of it is answered or logged", async () => {
  await withWorld(async (world) => {
    world.fail.send = () => leakyError();

    const result = await post(world, "reviews");
    assertNothingLeaked(world, [result], "failed send");
    // The send was attempted and nothing proves how it ended.
    assertEquals(result.status, 409);
    assertEquals(result.body, MAYBE_SENT);
    assertEquals(world.calls, ["simulate", "send"]);
    // The log says where and what kind, and nothing else.
    const line = failureLine(world, "Review may have been sent");
    assert(/stage: "send"/.test(line) && /code: "UNKNOWN_ERROR"/.test(line));
    assert(!world.logs.some((line) => /not posted/i.test(line)));

    // The same holds when submitReview is called directly: what it throws
    // carries nothing of the error it caught.
    world.logs.length = 0;
    const thrown = await assertRejects(
      () => world.chain.submitReview(reviewData()),
      world.caps.ReviewMaybeSentError,
    );
    const shown = [
      thrown.message,
      String(thrown.stack),
      Deno.inspect(thrown, { depth: 12, showHidden: true }),
      JSON.stringify(thrown, Object.getOwnPropertyNames(thrown)),
    ].join("\n");
    assert(!/5ea1ed|coalesce|rpc\.invalid/i.test(shown));
    assert(!shown.includes(NODE_WORDS) && !shown.includes(FAKE_STACK_FRAME));
    assertEquals((thrown as { cause?: unknown }).cause, undefined);
    assertNothingLeaked(world, [], "failed send, called directly");
  });
});

Deno.test("an unrecognised send failure is answered 'may have been sent', never 'not posted' or 'try again'", async () => {
  const failures: Record<string, () => Error> = {
    "an ethers error with no code of its own": () => leakyError(),
    "a server error": () => leakyError("SERVER_ERROR"),
    "a timeout": () => leakyError("TIMEOUT"),
    "a network error": () => leakyError("NETWORK_ERROR"),
    "a plain error": () => new Error(`socket hang up ${FAKE_SIGNED_TX}`),
    "an error with a made-up code": () =>
      leakyError(`MADE_UP ${FAKE_SIGNED_TX}`),
  };
  for (const [what, error] of Object.entries(failures)) {
    await withWorld(async (world) => {
      world.fail.send = error;
      const result = await post(world, "reviews");
      assertEquals(result.status, 409, what);
      assertEquals(result.body, MAYBE_SENT, what);
      for (const wrong of [/not posted/i, /fail/i, /later/i, /in a moment/i]) {
        assert(!wrong.test(result.text), `${what}: says ${wrong}`);
      }
      assertNothingLeaked(world, [result], what);
      const line = failureLine(world, "may have been sent");
      assert(/stage: "send"/.test(line));
      // A send that failed is an error line, and the only one.
      assertEquals(world.errors, [line], what);
    });
  }
  // A code that is not on the known list is never logged as it came.
  await withWorld(async (world) => {
    world.fail.send = failures["an error with a made-up code"];
    await post(world, "reviews");
    assert(/code: "OTHER"/.test(failureLine(world, "may have been sent")));
  });
});

Deno.test("a failure while waiting for confirmation is answered 'may have been sent'", async () => {
  const failures: Record<string, () => Error> = {
    "the wait times out": () => leakyError("TIMEOUT"),
    "the node stops answering": () => leakyError("SERVER_ERROR"),
    // CALL_EXCEPTION without a receipt proves nothing.
    "a call exception with no receipt": () => leakyError("CALL_EXCEPTION"),
    "a receipt that did not fail": () =>
      leakyError("CALL_EXCEPTION", { receipt: { status: 1 } }),
    // Out of funds is only proof of nothing sent when the send says it.
    "the wait says the wallet is out of funds": () => insufficientFunds(),
  };
  for (const [what, error] of Object.entries(failures)) {
    await withWorld(async (world) => {
      world.fail.wait = error;
      const result = await post(world, "reviews");
      assertEquals(result.status, 409, what);
      assertEquals(result.body, MAYBE_SENT, what);
      assertEquals(world.calls, ["simulate", "send", "wait"], what);
      assertNothingLeaked(world, [result], what);
      const line = failureLine(world, "may have been sent");
      assert(/stage: "confirm"/.test(line), what);
      assertEquals(world.errors, [line], what);
      assert(!world.logs.some((line) => /not posted/i.test(line)), what);
    });
  }
});

Deno.test("a send the node refuses because the wallet has no funds for gas is answered 'not posted'", async () => {
  await withWorld(async (world) => {
    world.fail.send = () => insufficientFunds();
    const result = await post(world, "reviews");
    assertEquals(result.status, 500);
    assertEquals(result.body, NOT_POSTED);
    assert(!("maybeSent" in result.body));
    // Sent once, never again, and never waited for.
    assertEquals(world.calls, ["simulate", "send"]);
    assertNothingLeaked(world, [result], "send refused for funds");
    const line = failureLine(world, "Review not posted");
    assert(/stage: "send"/.test(line) && /code: "INSUFFICIENT_FUNDS"/.test(line));
    assertEquals(world.errors, [line]);
    assert(!world.logs.some((line) => /may have been sent/i.test(line)));

    // Called directly, what submitReview throws carries nothing of the error.
    world.logs.length = 0;
    const thrown = await assertRejects(
      () => world.chain.submitReview(reviewData()),
      world.caps.ReviewNotPostedError,
    );
    assertEquals([thrown.stage, thrown.code], ["send", "INSUFFICIENT_FUNDS"]);
    const shown = [
      thrown.message,
      String(thrown.stack),
      Deno.inspect(thrown, { depth: 12, showHidden: true }),
      JSON.stringify(thrown, Object.getOwnPropertyNames(thrown)),
    ].join("\n");
    assert(!/5ea1ed|insufficient funds|rpc\.invalid/i.test(shown));
    assert(!shown.includes(NODE_WORDS) && !shown.includes(FAKE_STACK_FRAME));
    assertEquals((thrown as { cause?: unknown }).cause, undefined);
    assertNothingLeaked(world, [], "send refused for funds, called directly");
  });
});

Deno.test("'already known' is answered 'may have been sent' and is not logged as an error", async () => {
  const held: Record<string, () => Error> = {
    "the node already holds the transaction": () =>
      leakyError("UNKNOWN_ERROR", {
        error: { code: -32000, message: "already known" },
      }),
    // 'already known' is checked before the wallet's funds are.
    "the node holds it, in an error coded as out of funds": () =>
      insufficientFunds({
        error: { code: -32000, message: "already known" },
      }),
  };
  for (const [what, error] of Object.entries(held)) {
    await withWorld(async (world) => {
      world.fail.send = error;
      const result = await post(world, "reviews");
      assertEquals(result.status, 409, what);
      assertEquals(result.body, MAYBE_SENT, what);
      assertEquals(world.calls, ["simulate", "send"], what);
      assertNothingLeaked(world, [result], what);
      const line = failureLine(world, "may have been sent");
      assert(
        /stage: "send"/.test(line) && /code: "ALREADY_KNOWN"/.test(line),
        what,
      );
      assertEquals(world.errors, [], what);
      assert(!world.logs.some((line) => /not posted/i.test(line)), what);
    });
  }
});

Deno.test("a confirmed review whose receipt cannot be read is still answered as posted, with a clean log", async () => {
  await withWorld(async (world) => {
    world.fail.receiptLogs = () => leakyError();
    const result = await post(world, "reviews");
    assertEquals(result.status, 200);
    assertEquals(result.body.success, true);
    assertEquals(world.calls, ["simulate", "send", "wait"]);
    assertNothingLeaked(world, [result], "unreadable receipt");
    const line = failureLine(world, "Failed to parse review ID");
    assert(line.endsWith("UNKNOWN_ERROR"), line);
    assertEquals(world.errors, [line]);
  });
});

Deno.test("a confirmed onchain revert is answered 'not posted', not 'may have been sent'", async () => {
  await withWorld(async (world) => {
    // What ethers 6.13.2 rejects tx.wait() with for a receipt of status 0.
    world.fail.wait = () =>
      leakyError("CALL_EXCEPTION", {
        shortMessage: "transaction execution reverted",
        receipt: { status: 0, hash: "0xfakehash" },
      });
    const result = await post(world, "reviews");
    assertEquals(result.status, 500);
    assertEquals(result.body, NOT_POSTED);
    assert(!("maybeSent" in result.body));
    assertNothingLeaked(world, [result], "confirmed revert");
    const line = failureLine(world, "Review not posted");
    assert(/stage: "confirm"/.test(line) && /code: "REVERTED"/.test(line));
  });
});

Deno.test("a failure before the send gives one plain 500 that says the review was not posted", async () => {
  const before: Record<
    string,
    { arrange: (world: World) => void; calls: string[]; log: RegExp }
  > = {
    "the wallet's key is not configured": {
      arrange: (world) => delete world.env.MAINNET_PRIVATE_KEY,
      calls: [],
      log: /stage: "config", code: "PRIVATE_KEY_MISSING"/,
    },
    "the wallet cannot be read before the count": {
      arrange: (world) => world.fail.address = () => leakyError("SERVER_ERROR"),
      calls: [],
      log: /stage: "count", code: "SERVER_ERROR"/,
    },
    "the simulation fails": {
      arrange: (world) =>
        world.fail.simulate = () => leakyError("CALL_EXCEPTION"),
      calls: ["simulate"],
      log: /stage: "simulate", code: "CALL_EXCEPTION"/,
    },
  };
  for (const [what, { arrange, calls, log }] of Object.entries(before)) {
    await withWorld(async (world) => {
      arrange(world);
      const result = await post(world, "reviews");
      assertEquals(result.status, 500, what);
      assertEquals(result.body, NOT_POSTED, what);
      // Nothing was sent.
      assertEquals(world.calls, calls, what);
      assertNothingLeaked(world, [result], what);
      assert(log.test(failureLine(world, "Review not posted")), what);
    });
  }

  // Something the route itself did not expect, before submitReview.
  await withWorld(async (world) => {
    const result = await post(
      world,
      "reviews",
      () => new TypeError(`cannot read the cookie ${FAKE_SIGNED_TX}`),
    );
    assertEquals(result.status, 500);
    assertEquals(result.body, NOT_POSTED);
    assertEquals(world.calls, []);
    assertNothingLeaked(world, [result], "unexpected route failure");
    assert(
      /stage: "route", code: "TypeError"/.test(
        failureLine(world, "Review not posted"),
      ),
    );
  });
});

Deno.test("a failure after the review is confirmed never says it was not posted", async () => {
  await withWorld(async (world) => {
    world.onLog = (line) => {
      if (line.includes("Review confirmed on blockchain")) {
        throw new Error(`log sink is full ${FAKE_SIGNED_TX}`);
      }
    };
    const result = await post(world, "reviews");
    assertEquals(result.status, 409);
    assertEquals(result.body, MAYBE_SENT);
    assertEquals(world.calls, ["simulate", "send", "wait"]);
    assertNothingLeaked(world, [result], "failure after confirmation");
    assert(!world.logs.some((line) => /not posted/i.test(line)));
  });
});

Deno.test("the slash route's unexpected failure gives a plain 500 with no details and a clean log", async () => {
  await withWorld(async (world) => {
    const result = await post(world, "slash", () => leakyError());
    assertEquals(result.status, 500);
    assertEquals(result.body, {
      error: "Something went wrong on our side. Please try again later.",
    });
    assertNothingLeaked(world, [result], "slash failure");
    const line = failureLine(world, "Slash request failed");
    assert(/code: "UNKNOWN_ERROR"/.test(line));
  });
  // And the route still works when nothing fails: Discord takes the request.
  await withWorld(async (world) => {
    world.env.DISCORD_WEBHOOK_URL = FAKE_WEBHOOK;
    const result = await post(world, "slash");
    assertEquals(result.status, 200);
    assertEquals(result.body.success, true);
  });
});
