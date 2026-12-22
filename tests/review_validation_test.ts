// Server-side validation of what the review and slash routes accept and of
// what the app wallet is asked to sign.
//
// Nothing here leaves the process: the environment, fetch (the Ethos API) and
// the review contract are all replaced for the length of each test, so no
// transaction is ever built, signed or sent.
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "$std/assert/mod.ts";
import type { ReviewData } from "../utils/blockchain.ts";
import {
  sendReviewNotification,
  sendSimpleDiscordNotification,
  sendSlashNotification,
} from "../utils/discord.ts";
import {
  isSelfReview,
  type ReviewParty,
  SELF_REVIEW_ERROR,
} from "../utils/reputation.ts";
import {
  createSecureSession,
  generateCSRFToken,
  MAX_DESCRIPTION_BYTES,
  MAX_TITLE_BYTES,
  storedDescriptionBytes,
  utf8ByteLength,
  validateReviewContent,
} from "../utils/security.ts";
import { answerAggregate3, type CallRequest } from "./fake_multicall.ts";

/** The head of the empty fake chain the daily caps count from here. */
const EMPTY_CHAIN_HEAD = { number: 100, timestamp: 1_700_000_000 };

type Post = (req: Request) => Response | Promise<Response>;

interface EthosRecord {
  id?: number;
  profileId: number | null;
  score?: number;
  userkeys: string[];
}

/**
 * What the fake Ethos API knows, by X id or by username. "down" answers that
 * lookup with an HTTP 500.
 */
type EthosDirectory = Record<string, EthosRecord | "down">;

interface ContractCall {
  kind: "simulate" | "send";
  args: unknown[];
}

/** Stands in for the Discord webhook. Nothing is ever sent to it. */
const FAKE_WEBHOOK = "https://discord.invalid/api/webhooks/1/fake";

interface DiscordPayload {
  content?: string;
  embeds?: unknown[];
  allowed_mentions?: unknown;
}

// utils/blockchain.ts is loaded inside withFakes, never at the top of this
// file: the libraries behind it read the environment as they load, which the
// test task does not allow until Deno.env.get has been replaced.
type Blockchain = typeof import("../utils/blockchain.ts");

interface World {
  calls: ContractCall[];
  lookups: string[];
  /** Every console line the code under test wrote, as text. */
  logs: string[];
  /** Every payload posted to the fake Discord webhook. */
  discord: DiscordPayload[];
  /** Set to make the simulated addReview call fail with this error. */
  simulationError?: Error;
  chain: Blockchain;
}

/** X ids the fake /api/twitter/user fallback knows, by username. */
type TwitterUsers = Record<string, string | number>;

function randomDigits(): string {
  return String(crypto.getRandomValues(new Uint32Array(2)).join(""));
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(48));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

/**
 * Runs `fn` with the environment, fetch, timers and the review contract
 * replaced. `calls` lists every time the fake contract was reached.
 */
async function withFakes<T>(
  directory: EthosDirectory,
  fn: (world: World) => Promise<T>,
  twitterUsers: TwitterUsers = {},
): Promise<T> {
  const real = {
    envGet: Deno.env.get,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
    log: console.log,
    error: console.error,
    warn: console.warn,
    info: console.info,
    debug: console.debug,
  };
  const env: Record<string, string> = {
    SESSION_SECRET: randomSecret(),
    // Never used to sign: reviewChain.connect is replaced below.
    MAINNET_PRIVATE_KEY: randomSecret(),
    DISCORD_WEBHOOK_URL: FAKE_WEBHOOK,
    ENABLE_DISCORD_NOTIFICATIONS: "true",
  };

  Deno.env.get = (key: string) => env[key];
  let chain: Blockchain;
  try {
    chain = await import("../utils/blockchain.ts");
  } catch (error) {
    Deno.env.get = real.envGet;
    throw error;
  }
  const { reviewChain } = chain;
  const realConnect = reviewChain.connect;
  const world: World = { calls: [], lookups: [], logs: [], discord: [], chain };
  const capture = (...args: unknown[]) => {
    world.logs.push(
      args.map((arg) => typeof arg === "string" ? arg : Deno.inspect(arg))
        .join(" "),
    );
  };
  console.log = capture;
  console.error = capture;
  console.warn = capture;
  console.info = capture;
  console.debug = capture;
  // The CSRF and nonce stores schedule hour-long clean-ups; skip them.
  globalThis.setTimeout = (() => 0) as unknown as typeof setTimeout;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    world.lookups.push(url);
    if (url === "https://api.ethos.network/api/v2/users/by/x") {
      const [key] = JSON.parse(String(init?.body)).accountIdsOrUsernames;
      const record = directory[key];
      if (record === "down") {
        return Promise.resolve(new Response("down", { status: 500 }));
      }
      return Promise.resolve(Response.json(record ? [record] : []));
    }
    if (url.startsWith("https://api.ethos.network/api/twitter/user?")) {
      const id = twitterUsers[new URL(url).searchParams.get("username") ?? ""];
      return Promise.resolve(
        id === undefined
          ? Response.json({ ok: false }, { status: 404 })
          : Response.json({ ok: true, data: { id } }),
      );
    }
    if (url === FAKE_WEBHOOK) {
      world.discord.push(JSON.parse(String(init?.body)));
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.reject(new Error(`unexpected request to ${url}`));
  }) as typeof fetch;

  const addReview = (...args: unknown[]) => {
    world.calls.push({ kind: "send", args });
    return Promise.resolve({
      hash: "0xfake",
      wait: () =>
        Promise.resolve({ confirmations: 3, hash: "0xfake", logs: [] }),
    });
  };
  addReview.staticCall = (...args: unknown[]) => {
    world.calls.push({ kind: "simulate", args });
    return world.simulationError
      ? Promise.reject(world.simulationError)
      : Promise.resolve();
  };
  // A chain with no past reviews and nothing pending, so the daily caps
  // (tests/review_caps_test.ts) never get in the way here.
  const runner = {
    getAddress: () => Promise.resolve("0x" + "ab".repeat(20)),
    provider: {
      // An empty chain: every block has the head's time and no reviews.
      getBlock: (tag: number | "latest") =>
        Promise.resolve(
          tag === "latest"
            ? EMPTY_CHAIN_HEAD
            : { ...EMPTY_CHAIN_HEAD, number: tag },
        ),
      getTransactionCount: () => Promise.resolve(0),
      call: (tx: CallRequest) =>
        answerAggregate3(
          tx,
          { ...EMPTY_CHAIN_HEAD, number: tx.blockTag },
          () => null,
        ),
    },
  };
  reviewChain.connect = () =>
    ({ addReview, runner, interface: { fragments: [] } }) as unknown as
      ReturnType<typeof realConnect>;

  try {
    return await fn(world);
  } finally {
    Deno.env.get = real.envGet;
    globalThis.fetch = real.fetch;
    globalThis.setTimeout = real.setTimeout;
    reviewChain.connect = realConnect;
    console.log = real.log;
    console.error = real.error;
    console.warn = real.warn;
    console.info = real.info;
    console.debug = real.debug;
  }
}

// reviewerXId is a string in every real session. A number is accepted here
// to show the self-review check does not depend on that.
async function signedInRequest(
  path: string,
  reviewerXId: string | number,
  body: unknown,
): Promise<Request> {
  const cookie = await createSecureSession({
    user: {
      id: reviewerXId as string,
      name: "Signed In Name",
      username: "reviewer_handle",
    },
    expiresAt: Date.now() + 60_000,
  });
  return new Request(`http://localhost:8000${path}`, {
    method: "POST",
    headers: {
      origin: "http://localhost:8000",
      cookie: `twitter_session=${cookie}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function reviewBody(overrides: Record<string, unknown> = {}) {
  return {
    profileId: 1,
    profileUsername: "target_handle",
    title: "A fair title",
    description: "A fair description.",
    sentiment: "positive",
    csrfToken: generateCSRFToken(),
    requestNonce: crypto.randomUUID(),
    ...overrides,
  };
}

async function postReview(reviewerXId: string | number, body: unknown) {
  const { handler } = await import("../routes/api/reviews/submit.ts");
  const response = await (handler as { POST: Post }).POST(
    await signedInRequest("/api/reviews/submit", reviewerXId, body),
  );
  return { status: response.status, body: await response.json() };
}

async function postSlash(reviewerXId: string, body: unknown) {
  const { handler } = await import("../routes/api/slash/submit.ts");
  const response = await (handler as { POST: Post }).POST(
    await signedInRequest("/api/slash/submit", reviewerXId, body),
  );
  return { status: response.status, body: await response.json() };
}

/** A reviewer in good standing and a different person to review. */
function people() {
  const reviewerXId = randomDigits();
  const targetXId = randomDigits();
  const directory: EthosDirectory = {
    [reviewerXId]: {
      id: 11,
      profileId: 101,
      score: 1800,
      userkeys: [`service:x.com:${reviewerXId}`],
    },
    target_handle: {
      id: 22,
      profileId: 202,
      score: 1500,
      userkeys: [`service:x.com:${targetXId}`],
    },
  };
  return { reviewerXId, targetXId, directory };
}

Deno.test("a review of the reviewer's own X account gets a 403 and never reaches the wallet", async () => {
  const { reviewerXId, directory } = people();
  directory.target_handle = directory[reviewerXId];

  await withFakes(directory, async (world) => {
    const result = await postReview(reviewerXId, reviewBody());
    assertEquals(result.status, 403);
    assertEquals(result.body, { error: SELF_REVIEW_ERROR });
    assertEquals(world.calls, []);
  });
});

Deno.test("a review of another X account on the reviewer's own profile gets a 403", async () => {
  const { reviewerXId, directory } = people();
  // A second X account: its own id, the reviewer's Ethos profile.
  directory.target_handle = {
    id: 22,
    profileId: 101,
    score: 1800,
    userkeys: [`service:x.com:${randomDigits()}`],
  };

  await withFakes(directory, async (world) => {
    const result = await postReview(reviewerXId, reviewBody());
    assertEquals(result.status, 403);
    assertEquals(result.body, { error: SELF_REVIEW_ERROR });
    assertEquals(world.calls, []);
  });
});

Deno.test("a target record that lists the reviewer's X id gets a 403 even without a profile id", async () => {
  const { reviewerXId, directory } = people();
  directory.target_handle = {
    id: 22,
    profileId: null,
    userkeys: [
      `service:x.com:${randomDigits()}`,
      `service:x.com:${reviewerXId}`,
    ],
  };

  await withFakes(directory, async (world) => {
    const result = await postReview(reviewerXId, reviewBody());
    assertEquals(result.status, 403);
    assertEquals(world.calls, []);
  });
});

Deno.test("a profile id in the request body changes nothing", async () => {
  const { reviewerXId, targetXId, directory } = people();

  // Own profile, body claims someone else's: still refused.
  const own = { ...directory, target_handle: directory[reviewerXId] };
  await withFakes(own, async (world) => {
    const result = await postReview(
      reviewerXId,
      reviewBody({ profileId: 202 }),
    );
    assertEquals(result.status, 403);
    assertEquals(world.calls, []);
  });

  // Someone else, body claims the reviewer's own profile: still accepted.
  await withFakes(directory, async (world) => {
    const result = await postReview(
      reviewerXId,
      reviewBody({ profileId: 101 }),
    );
    assertEquals(result.status, 200);
    const sent = world.calls.filter((call) => call.kind === "send");
    assertEquals(sent.length, 1);
    assertEquals(sent[0].args[5], { account: targetXId, service: "x.com" });
  });
});

Deno.test("a review of someone else goes through with the explicit gas limit", async () => {
  const { reviewerXId, targetXId, directory } = people();

  await withFakes(directory, async (world) => {
    const result = await postReview(reviewerXId, reviewBody());
    assertEquals(result.status, 200);
    assertEquals(result.body.success, true);

    // Simulated first, then sent once, both with the same bounded limit.
    assertEquals(world.calls.map((call) => call.kind), ["simulate", "send"]);
    for (const call of world.calls) {
      assertEquals(call.args.length, 7);
      assertEquals(call.args[3], "A fair title");
      assertEquals(call.args[5], { account: targetXId, service: "x.com" });
      // The send also carries the wallet's nonce from the daily-cap count.
      assertEquals(
        call.args[6],
        call.kind === "send"
          ? { gasLimit: world.chain.REVIEW_GAS_LIMIT, nonce: 0 }
          : { gasLimit: world.chain.REVIEW_GAS_LIMIT },
      );
    }
  });
});

Deno.test("a review whose simulation fails is never sent", async () => {
  const { reviewerXId, directory } = people();

  await withFakes(directory, async (world) => {
    world.simulationError = new Error("execution reverted");
    const result = await postReview(reviewerXId, reviewBody());
    assertEquals(result.status, 500);
    assert(!result.body.success);

    // The simulation ran, with the limit, and nothing was sent after it.
    assertEquals(world.calls.map((call) => call.kind), ["simulate"]);
    assertEquals(world.calls[0].args[6], {
      gasLimit: world.chain.REVIEW_GAS_LIMIT,
    });
    assertEquals(world.discord, []);

    // The same holds when submitReview is called directly.
    world.calls.length = 0;
    // What it throws says where it failed and nothing of the error itself.
    const thrown = await assertRejects(
      () => world.chain.submitReview(reviewData()),
      Error,
      "Your review was not posted.",
    );
    assertEquals((thrown as { stage?: string }).stage, "simulate");
    assert(!String(thrown.message).includes("execution reverted"));
    assertEquals(world.calls.map((call) => call.kind), ["simulate"]);
  });
});

Deno.test("a target with no Ethos profile can still be reviewed", async () => {
  const { reviewerXId, targetXId, directory } = people();
  directory.target_handle = {
    id: 22,
    profileId: null,
    userkeys: [`service:x.com:${targetXId}`],
  };

  await withFakes(directory, async (world) => {
    const result = await postReview(reviewerXId, reviewBody());
    assertEquals(result.status, 200);
    assertEquals(world.calls.length, 2);
  });

  // Neither side has a profile id: two missing ids are not a match.
  directory[reviewerXId] = {
    id: 11,
    profileId: null,
    score: 1800,
    userkeys: [`service:x.com:${reviewerXId}`],
  };
  await withFakes(directory, async (world) => {
    const result = await postReview(reviewerXId, reviewBody());
    assertEquals(result.status, 200);
    assertEquals(world.calls.length, 2);
  });

  // Nor is a target record with no Ethos user id at all.
  directory.target_handle = {
    profileId: null,
    userkeys: [`service:x.com:${targetXId}`],
  };
  await withFakes(directory, async (world) => {
    const result = await postReview(reviewerXId, reviewBody());
    assertEquals(result.status, 200);
    assertEquals(world.calls.length, 2);
  });
});

const NOT_TEXT: [string, unknown][] = [
  ["an array", ["a", "b"]],
  ["an object", { length: 1 }],
  ["a number", 12345],
];

const TEXT_FIELDS = [
  "title",
  "description",
  "profileUsername",
  "csrfToken",
  "requestNonce",
];

Deno.test("a text field that is not a string gets a 400 on the review route", async () => {
  for (const field of TEXT_FIELDS) {
    for (const [label, value] of NOT_TEXT) {
      const { reviewerXId, directory } = people();
      await withFakes(directory, async (world) => {
        const result = await postReview(
          reviewerXId,
          reviewBody({ [field]: value }),
        );
        assertEquals(result.status, 400, `${field} as ${label}`);
        assertStringIncludes(result.body.error, "must be strings");
        assertEquals(world.calls, [], `${field} as ${label}`);
      });
    }
  }
});

Deno.test("a text field that is not a string gets a 400 on the slash route", async () => {
  for (const field of TEXT_FIELDS) {
    for (const [label, value] of NOT_TEXT) {
      const { reviewerXId, directory } = people();
      await withFakes(directory, async (world) => {
        const result = await postSlash(
          reviewerXId,
          reviewBody({ [field]: value }),
        );
        assertEquals(result.status, 400, `${field} as ${label}`);
        assertStringIncludes(result.body.error, "must be strings");
        assertEquals(world.discord, [], `${field} as ${label}`);
      });
    }
  }
});

Deno.test("other text fields and the body itself must be the right type too", async () => {
  const { reviewerXId, directory } = people();
  await withFakes(directory, async (world) => {
    for (
      const body of [
        reviewBody({ profileUsername: ["target_handle"] }),
        reviewBody({ requestNonce: { id: 1 } }),
        ["not", "an", "object"],
      ]
    ) {
      assertEquals((await postSlash(reviewerXId, body)).status, 400);
    }
    assertEquals(
      (await postReview(reviewerXId, reviewBody({ sentiment: ["positive"] })))
        .status,
      400,
    );
    assertEquals(world.calls, []);
  });
});

Deno.test("an ordinary slash request still goes through", async () => {
  const { reviewerXId, directory } = people();
  await withFakes(directory, async () => {
    const result = await postSlash(reviewerXId, reviewBody());
    assertEquals(result.status, 200);
    assertEquals(result.body.success, true);
  });
});

function reviewData(overrides: Record<string, unknown> = {}) {
  return {
    score: 2,
    subjectAddress: "0x0000000000000000000000000000000000000000",
    comment: "A fair title",
    description: "A fair description.",
    reviewerUsername: "reviewer_handle",
    subjectXAccountId: randomDigits(),
    ...overrides,
  } as ReviewData;
}

Deno.test("submitReview refuses non-string or oversized input before signing", async () => {
  const refused: [string, Record<string, unknown>][] = [
    ["array title", { comment: ["a"] }],
    ["object description", { description: { length: 1 } }],
    ["number description", { description: 7 }],
    ["title over 200 characters", { comment: "a".repeat(201) }],
    ["description over 2000 characters", { description: "a".repeat(2001) }],
    // Within 2000 characters, but far larger once stored.
    ["description over the byte cap", { description: "\u0001".repeat(2000) }],
    // 2000 characters of 3-byte text, one of which is stored as 6 bytes.
    ["multi-byte description over the byte cap", {
      description: "评".repeat(1999) + "\u0001",
    }],
    ["multi-byte title over the cap", { comment: "评".repeat(201) }],
    ["unpaired surrogate", { comment: "\ud83d" }],
    ["number account id", { subjectXAccountId: 12345 }],
    ["oversized account id", { subjectXAccountId: "1".repeat(65) }],
  ];

  await withFakes({}, async (world) => {
    const { reviewChain, submitReview } = world.chain;
    let connected = 0;
    const connect = reviewChain.connect;
    reviewChain.connect = (config) => {
      connected++;
      return connect(config);
    };
    for (const [label, overrides] of refused) {
      await assertRejects(() => submitReview(reviewData(overrides)), label);
    }
    assertEquals(connected, 0, "the wallet is never built");
    assertEquals(world.calls, []);
  });
});

Deno.test("a 2000-character review in non-Latin text or emoji is accepted and fits the gas limit", async () => {
  const fullLength: [string, string, string][] = [
    ["Chinese", "评".repeat(200), "这是一条很长的评价。".repeat(200)],
    ["Arabic", "م".repeat(200), "مراجعة ".repeat(285) + "نعم!!"],
    ["Hindi", "स".repeat(200), "समीक्षा ".repeat(250)],
    ["emoji", "👍".repeat(100), "🎉".repeat(1000)],
    [
      "quotes and line breaks",
      '"'.repeat(200),
      '"line"\n'.repeat(285) + "12345",
    ],
  ];

  for (const [label, comment, description] of fullLength) {
    assertEquals(comment.length, 200, label);
    assertEquals(description.length, 2000, label);
    assertEquals(validateReviewContent(comment, description), { valid: true });

    await withFakes({}, async (world) => {
      const {
        estimateReviewGas,
        MAX_METADATA_BYTES,
        REVIEW_GAS_LIMIT,
        submitReview,
      } = world.chain;
      const subjectXAccountId = randomDigits();
      await submitReview(
        reviewData({ comment, description, subjectXAccountId }),
      );

      const sent = world.calls.find((call) => call.kind === "send");
      assert(sent, `${label} is sent`);
      const [, , , sentComment, metadata, , overrides] = sent.args as [
        number,
        string,
        string,
        string,
        string,
        unknown,
        { gasLimit: number; nonce: number },
      ];
      assertEquals(overrides, { gasLimit: REVIEW_GAS_LIMIT, nonce: 0 });
      assertEquals(sentComment, comment);
      assert(JSON.parse(metadata).description.endsWith(description), label);

      const commentBytes = utf8ByteLength(sentComment);
      const metadataBytes = utf8ByteLength(metadata);
      assert(commentBytes <= MAX_TITLE_BYTES, label);
      assert(metadataBytes <= MAX_METADATA_BYTES, label);
      // The cost of this review, with a quarter to spare, is within the limit.
      const gas = estimateReviewGas(
        commentBytes,
        metadataBytes,
        utf8ByteLength(subjectXAccountId),
      );
      assert(gas * 1.25 <= REVIEW_GAS_LIMIT, `${label}: ${gas} gas`);
    });
  }
});

Deno.test("the gas limit is the largest review allowed plus headroom", async () => {
  // 2000 characters of 3 bytes each, the most a description can be.
  assertEquals(MAX_DESCRIPTION_BYTES, 6000);
  assertEquals(MAX_TITLE_BYTES, 600);
  await withFakes({}, ({ chain }) => {
    const largest = chain.estimateReviewGas(
      MAX_TITLE_BYTES,
      chain.MAX_METADATA_BYTES,
      chain.MAX_ACCOUNT_BYTES,
    );
    assertEquals(chain.REVIEW_GAS_LIMIT, 6_800_000);
    assert(largest * 1.25 <= chain.REVIEW_GAS_LIMIT);
    assert(chain.REVIEW_GAS_LIMIT < largest * 1.3, "bounded, not open-ended");
    return Promise.resolve();
  });
});

// ---------------------------------------------------------------------------
// Ways around the self-review check
// ---------------------------------------------------------------------------

/** One way of reviewing yourself, and the Ethos records that make it so. */
interface SelfReviewCase {
  name: string;
  reviewerXId: string | number;
  directory: EthosDirectory;
  twitterUsers?: TwitterUsers;
}

function selfReviewCases(): SelfReviewCase[] {
  const cases: SelfReviewCase[] = [];

  {
    // The session carries the X id as a number, the target's record as text.
    const xId = 4815162342;
    cases.push({
      name: "same X id, number against string",
      reviewerXId: xId,
      directory: {
        [String(xId)]: { id: 11, profileId: null, score: 1800, userkeys: [] },
        target_handle: {
          id: 22,
          profileId: null,
          userkeys: [`service:x.com:${xId}`],
        },
      },
    });
  }

  {
    // One Ethos record with two X accounts. Signed in with the second; the
    // target resolves to the first, so the two X ids differ.
    const first = randomDigits();
    const second = randomDigits();
    const record: EthosRecord = {
      id: 11,
      profileId: null,
      score: 1800,
      userkeys: [`service:x.com:${first}`, `service:x.com:${second}`],
    };
    cases.push({
      name: "a second linked X account",
      reviewerXId: second,
      directory: { [second]: record, target_handle: record },
    });
  }

  {
    // Nothing in common but the Ethos user id.
    const reviewerXId = randomDigits();
    cases.push({
      name: "same Ethos user id",
      reviewerXId,
      directory: {
        [reviewerXId]: {
          id: 11,
          profileId: null,
          score: 1800,
          userkeys: [`service:x.com:${reviewerXId}`],
        },
        target_handle: {
          id: 11,
          profileId: null,
          userkeys: [`service:x.com:${randomDigits()}`],
        },
      },
    });
  }

  {
    // Nothing in common but the Ethos profile id.
    const reviewerXId = randomDigits();
    cases.push({
      name: "same profileId",
      reviewerXId,
      directory: {
        [reviewerXId]: {
          id: 11,
          profileId: 101,
          score: 1800,
          userkeys: [`service:x.com:${reviewerXId}`],
        },
        target_handle: {
          id: 22,
          profileId: 101,
          userkeys: [`service:x.com:${randomDigits()}`],
        },
      },
    });
  }

  {
    // The target's record lists no X account, so its X id comes from
    // /api/twitter/user, here as a JSON number. It is the reviewer's own.
    const xId = 3141592653;
    cases.push({
      name: "the /api/twitter/user fallback, same X id",
      reviewerXId: String(xId),
      directory: {
        [String(xId)]: { id: 11, profileId: null, score: 1800, userkeys: [] },
        target_handle: { id: 22, profileId: null, userkeys: ["address:0xabc"] },
      },
      twitterUsers: { target_handle: xId },
    });
  }

  {
    // Same fallback, a different X id, but the same Ethos user.
    const reviewerXId = randomDigits();
    cases.push({
      name: "the /api/twitter/user fallback, same Ethos user id",
      reviewerXId,
      directory: {
        [reviewerXId]: {
          id: 11,
          profileId: null,
          score: 1800,
          userkeys: [`service:x.com:${reviewerXId}`],
        },
        target_handle: { id: 11, profileId: null, userkeys: ["address:0xabc"] },
      },
      twitterUsers: { target_handle: randomDigits() },
    });
  }

  return cases;
}

Deno.test("every way of reviewing yourself gets a 403 and never reaches the wallet", async () => {
  for (
    const { name, reviewerXId, directory, twitterUsers } of selfReviewCases()
  ) {
    await withFakes(directory, async (world) => {
      const result = await postReview(reviewerXId, reviewBody());
      assertEquals(result.status, 403, name);
      assertEquals(result.body, { error: SELF_REVIEW_ERROR }, name);
      assertEquals(world.calls, [], name);
      assertEquals(world.discord, [], name);
    }, twitterUsers);
  }
});

Deno.test("the /api/twitter/user fallback still reviews someone else", async () => {
  const { reviewerXId, directory } = people();
  const targetXId = 2718281828;
  directory.target_handle = {
    id: 22,
    profileId: null,
    userkeys: ["address:0xabc"],
  };

  await withFakes(directory, async (world) => {
    const result = await postReview(reviewerXId, reviewBody());
    assertEquals(result.status, 200);
    assertEquals(world.calls.length, 2);
    assertEquals(world.calls[0].args[5], {
      account: String(targetXId),
      service: "x.com",
    });
  }, { target_handle: targetXId });
});

Deno.test("isSelfReview compares X ids as text and never matches two missing ids", () => {
  const party = (overrides: Partial<ReviewParty> = {}): ReviewParty => ({
    xAccountId: "",
    userId: null,
    profileId: null,
    xAccountIds: [],
    ...overrides,
  });
  const asNumber = (id: number) => id as unknown as string;

  assert(
    isSelfReview(
      party({ xAccountId: asNumber(123) }),
      party({ xAccountId: "123" }),
    ),
  );
  assert(
    isSelfReview(
      party({ xAccountId: "123" }),
      party({ xAccountId: asNumber(123) }),
    ),
  );
  assert(
    isSelfReview(
      party({ xAccountId: asNumber(123) }),
      party({ xAccountId: "9", xAccountIds: ["8", "123"] }),
    ),
  );
  assert(
    isSelfReview(
      party({ xAccountId: "1", userId: 5 }),
      party({ xAccountId: "2", userId: 5 }),
    ),
  );
  assert(
    isSelfReview(
      party({ xAccountId: "1", profileId: 5 }),
      party({ xAccountId: "2", profileId: 5 }),
    ),
  );

  // Missing ids on both sides are not the same person.
  assert(!isSelfReview(party({ xAccountId: "1" }), party({ xAccountId: "2" })));
  assert(!isSelfReview(party(), party()));
  // A user id is not a profile id.
  assert(
    !isSelfReview(
      party({ xAccountId: "1", userId: 5 }),
      party({ xAccountId: "2", profileId: 5 }),
    ),
  );
});

Deno.test("a reviewer whose identity cannot be established is refused before the target is looked up", async () => {
  const xId = () => randomDigits();
  const unknown: [string, (id: string) => EthosDirectory][] = [
    ["the Ethos lookup fails", (id) => ({ [id]: "down" })],
    ["Ethos has no record", () => ({})],
    ["the record has no Ethos user id", (id) => ({
      [id]: { profileId: 101, score: 1800, userkeys: [`service:x.com:${id}`] },
    })],
  ];

  for (const [label, reviewerRecord] of unknown) {
    const reviewerXId = xId();
    const directory: EthosDirectory = {
      ...people().directory,
      ...reviewerRecord(reviewerXId),
    };
    await withFakes(directory, async (world) => {
      const review = await postReview(reviewerXId, reviewBody());
      assertEquals(review.status, 403, label);
      assertEquals(review.body, { error: "Reputation requirement not met" });
      const slash = await postSlash(reviewerXId, reviewBody());
      assertEquals(slash.status, 403, label);
      assertEquals(world.calls, [], label);
      assertEquals(world.discord, [], label);
      // One lookup each, for the reviewer. The target is never looked up.
      assertEquals(world.lookups.length, 2, label);
    });
  }
});

// ---------------------------------------------------------------------------
// A self-review refusal leaves nothing in the logs
// ---------------------------------------------------------------------------

/** Log lines with every id blanked, to compare two requests line by line. */
function shape(lines: string[]): string[] {
  return lines.map((line) => line.replace(/\d{3,}/g, "#"));
}

Deno.test("a self-review refusal writes no log line of its own and none naming the reviewer", async () => {
  // What an ordinary review of the same handle logs, for comparison. The
  // target's record has two X accounts so both requests log the same shapes.
  const ordinary = people();
  ordinary.directory.target_handle = {
    id: 22,
    profileId: 202,
    userkeys: [
      `service:x.com:${ordinary.targetXId}`,
      `service:x.com:${randomDigits()}`,
    ],
  };
  const ordinaryLogs = await withFakes(ordinary.directory, async (world) => {
    assertEquals(
      (await postReview(ordinary.reviewerXId, reviewBody())).status,
      200,
    );
    return shape(world.logs);
  });

  // Signed in with the second of two linked X accounts, reviewing the first.
  const first = randomDigits();
  const second = randomDigits();
  const record: EthosRecord = {
    id: 7770001,
    profileId: 8880002,
    score: 1800,
    userkeys: [`service:x.com:${first}`, `service:x.com:${second}`],
  };
  await withFakes(
    { [second]: record, target_handle: record },
    async (world) => {
      const result = await postReview(second, reviewBody());
      assertEquals(result.status, 403);
      assertEquals(result.body, { error: SELF_REVIEW_ERROR });

      // The request logged exactly what an ordinary review logs up to the
      // check, then stopped: the refusal added no line.
      const logged = shape(world.logs);
      assert(logged.length > 0 && logged.length < ordinaryLogs.length);
      assertEquals(logged, ordinaryLogs.slice(0, logged.length));

      // And no line names the signed-in person or carries one of their ids.
      const reviewer = [
        second,
        "reviewer_handle",
        "Signed In Name",
        String(record.id),
        String(record.profileId),
      ];
      for (const line of world.logs) {
        for (const secret of reviewer) {
          assert(!line.includes(secret), `a log line contains ${secret}`);
        }
        assert(
          !/self|yourself|own (x|ethos|profile|account)/i.test(line),
          line,
        );
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Size limits in bytes
// ---------------------------------------------------------------------------

Deno.test("validateReviewContent refuses multi-byte text over the byte cap and accepts text at it", () => {
  // Exactly at the caps: 200 and 2000 characters of 3 bytes each.
  const title = "评".repeat(200);
  const description = "评".repeat(2000);
  assertEquals(utf8ByteLength(title), MAX_TITLE_BYTES);
  assertEquals(storedDescriptionBytes(description), MAX_DESCRIPTION_BYTES);
  assertEquals(validateReviewContent(title, description), { valid: true });

  // Still 2000 characters, but 3 bytes over once stored.
  const over = "评".repeat(1999) + "\u0001";
  assertEquals(over.length, 2000);
  assertEquals(storedDescriptionBytes(over), MAX_DESCRIPTION_BYTES + 3);
  assertEquals(validateReviewContent(title, over).valid, false);

  assertEquals(validateReviewContent("评".repeat(201), "fine").valid, false);
});

// ---------------------------------------------------------------------------
// Slash requests and Discord
// ---------------------------------------------------------------------------

const NOT_A_HANDLE: [string, string][] = [
  ["spaces", "two words"],
  ["a newline", "handle\nNew line of text"],
  ["a link", "https://example.com/free"],
  ["a bare domain", "example.com"],
  ["@everyone", "@everyone"],
  ["@here after a handle", "handle @here"],
  ["a role mention", "<@&123456>"],
  ["a leading @", "@target_handle"],
  ["more than 20 characters", "a".repeat(21)],
  ["markdown", "**bold**"],
];

// Ethos stores usernames of up to 20 characters, five more than X states.
const HANDLE_OF_20 = "x_20_characters_long";

Deno.test("a 20-character handle is accepted on the review route", async () => {
  assertEquals(HANDLE_OF_20.length, 20);
  const { reviewerXId, targetXId, directory } = people();
  directory[HANDLE_OF_20] = directory.target_handle;

  await withFakes(directory, async (world) => {
    const result = await postReview(
      reviewerXId,
      reviewBody({ profileUsername: HANDLE_OF_20 }),
    );
    assertEquals(result.status, 200);
    assertEquals(world.calls.map((call) => call.kind), ["simulate", "send"]);
    assertEquals(world.calls[1].args[5], {
      account: targetXId,
      service: "x.com",
    });
  });
});

Deno.test("a target that is not an X handle gets a 400 on the review route", async () => {
  for (const [label, profileUsername] of NOT_A_HANDLE) {
    const { reviewerXId, directory } = people();
    await withFakes(directory, async (world) => {
      const result = await postReview(
        reviewerXId,
        reviewBody({ profileUsername }),
      );
      assertEquals(result.status, 400, label);
      assertEquals(result.body, { error: "Invalid profile username" }, label);
      assertEquals(world.calls, [], label);
      // Only the reviewer's own lookup: the text is never sent anywhere.
      assertEquals(world.lookups.length, 1, label);
      for (const line of world.logs) {
        assert(!line.includes(profileUsername), `${label} is not logged`);
      }
    });
  }
});

Deno.test("a target that is not an X handle gets a 400 on the slash route and nothing goes to Discord", async () => {
  for (const [label, profileUsername] of NOT_A_HANDLE) {
    const { reviewerXId, directory } = people();
    await withFakes(directory, async (world) => {
      const result = await postSlash(
        reviewerXId,
        reviewBody({ profileUsername }),
      );
      assertEquals(result.status, 400, label);
      assertEquals(result.body, { error: "Invalid profile username" }, label);
      assertEquals(world.discord, [], label);
      assertEquals(world.lookups, [], label);
    });
  }
});

Deno.test("a slash request for a normal handle reaches Discord and pings nobody", async () => {
  for (
    const handle of [
      "target_handle",
      "VitalikButerin",
      "a",
      "x_15_chars_long",
      HANDLE_OF_20,
    ]
  ) {
    const { reviewerXId, directory } = people();
    await withFakes(directory, async (world) => {
      const result = await postSlash(
        reviewerXId,
        reviewBody({
          profileUsername: handle,
          title: "@everyone look",
          description: "Details for <@&123456> and @here.",
        }),
      );
      assertEquals(result.status, 200, handle);
      assertEquals(world.discord.length, 1, handle);
      const [payload] = world.discord;
      assertEquals(payload.allowed_mentions, { parse: [] });
      assertEquals(
        payload.content,
        `🔥 **New Slash Request for @${handle}**\n\nhttps://app.ethos.network/profile/x/${handle}`,
      );
    });
  }
});

Deno.test("every Discord webhook message carries allowed_mentions with an empty parse list", async () => {
  await withFakes({}, async (world) => {
    await sendSimpleDiscordNotification(
      "https://app.ethos.network/activity/review/1",
    );
    await sendReviewNotification({
      sentiment: "positive",
      title: "A fair title",
      description: "A fair description.",
      reviewerReputationLevel: "reputable",
      targetUsername: "target_handle",
      transactionHash: "0xfake",
    });
    await sendSlashNotification({
      title: "A fair title",
      description: "A fair description.",
      reviewerReputationLevel: "reputable",
      targetUsername: "target_handle",
    });
    assertEquals(world.discord.length, 3);
    for (const payload of world.discord) {
      assertEquals(payload.allowed_mentions, { parse: [] });
    }

    // Called directly with text that is not a handle, nothing is sent.
    const sent = await sendSlashNotification({
      title: "A fair title",
      description: "A fair description.",
      reviewerReputationLevel: "reputable",
      targetUsername: "@everyone https://example.com",
    });
    assertEquals(sent, false);
    assertEquals(world.discord.length, 3);
  });
});
