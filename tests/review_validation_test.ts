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

/** The review contract's address when the environment names none. */
const REVIEW_CONTRACT = "0x6D3A8Fd5cF89f9a429BFaDFd970968F646AFF325";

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
  /**
   * How many values the code under test put in a store for an hour: the CSRF
   * token and nonce stores each schedule one hour-long clean-up per value.
   */
  stored: number;
  /** Set to make the simulated addReview call fail with this error. */
  simulationError?: Error;
  /**
   * Set to make the fake Discord webhook fail: an Error is thrown by fetch, a
   * status and body are answered. Unset, it answers 204 as Discord does.
   */
  webhookFailure?: Error | { status: number; body: string };
  /** Set to make the confirmed receipt carry a ReviewCreated event. */
  reviewId?: number;
  /** The fake environment; change it to take a setting away. */
  env: Record<string, string>;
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
  const world: World = {
    calls: [],
    lookups: [],
    logs: [],
    discord: [],
    stored: 0,
    env,
    chain,
  };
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
  // The CSRF and nonce stores schedule hour-long clean-ups; skip them, and
  // count them: each one is a value that was just stored.
  globalThis.setTimeout = ((_fn: unknown, ms?: number) => {
    if (ms === 3600000) world.stored++;
    return 0;
  }) as unknown as typeof setTimeout;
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
      const failure = world.webhookFailure;
      if (failure instanceof Error) return Promise.reject(failure);
      return Promise.resolve(
        failure
          ? new Response(failure.body, { status: failure.status })
          : new Response(null, { status: 204 }),
      );
    }
    return Promise.reject(new Error(`unexpected request to ${url}`));
  }) as typeof fetch;

  const addReview = (...args: unknown[]) => {
    world.calls.push({ kind: "send", args });
    return Promise.resolve({
      hash: "0xfake",
      wait: () =>
        Promise.resolve({
          confirmations: 3,
          hash: "0xfake",
          logs: world.reviewId === undefined
            ? []
            : [{ address: REVIEW_CONTRACT, topics: [], data: "0x" }],
        }),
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
  // Reads the one fake log above as the review's ReviewCreated event.
  const parseLog = () => ({
    name: "ReviewCreated",
    signature: "ReviewCreated",
    args: {
      reviewId: world.reviewId,
      author: "0x" + "ab".repeat(20),
      attestationHash: "0x",
      subject: "0x" + "00".repeat(20),
      score: 2,
      profileId: 0,
    },
  });
  reviewChain.connect = () =>
    ({ addReview, runner, interface: { fragments: [], parseLog } }) as unknown as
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

// A slash request is one Discord message and is stored nowhere else, so the
// route may only say it went through when Discord took it.

const SLASH_SUCCESS = {
  success: true,
  message:
    "Slash request submitted successfully! We will review and process your request manually.",
  profileUsername: "target_handle",
};

/** What Discord's error body and a fetch error can carry; never to be logged. */
const DISCORD_ERROR_BODY = '{"message":"Unknown Webhook","code":10015}';

/** As Deno's fetch fails: the message names the address it was sent to. */
function webhookFetchError(): Error {
  return new TypeError(
    `error sending request for url (${FAKE_WEBHOOK}): connection reset`,
  );
}

type SlashResult = Awaited<ReturnType<typeof postSlash>>;

/** A 5xx with a plain error and nothing that reads as success. */
function assertSlashNotConfirmed(result: SlashResult, what: string) {
  assert(result.status >= 500 && result.status < 600, `${what}: status`);
  assertEquals(Object.keys(result.body), ["error"], what);
  assertStringIncludes(result.body.error, "couldn't confirm", what);
  assertStringIncludes(result.body.error, "try again later", what);
}

const SAID_SENT = /notification sent|sent successfully|processed successfully/i;

Deno.test("a slash request Discord answers with an error is not reported as sent", async () => {
  const { reviewerXId, directory } = people();
  await withFakes(directory, async (world) => {
    world.webhookFailure = { status: 500, body: DISCORD_ERROR_BODY };
    const result = await postSlash(reviewerXId, reviewBody());
    assertSlashNotConfirmed(result, "webhook answers 500");
    // It was tried once and not sent again.
    assertEquals(world.discord.length, 1);
  });
});

Deno.test("a slash request whose webhook call throws is not reported as sent", async () => {
  const { reviewerXId, directory } = people();
  await withFakes(directory, async (world) => {
    world.webhookFailure = webhookFetchError();
    const result = await postSlash(reviewerXId, reviewBody());
    assertSlashNotConfirmed(result, "webhook fetch throws");
    assertEquals(world.discord.length, 1);
  });
});

Deno.test("a slash request is not reported as sent when Discord is not set up or is turned off", async () => {
  for (
    const [what, change] of [
      ["no webhook address", (env) => delete env.DISCORD_WEBHOOK_URL],
      [
        "notifications off",
        (env) => env.ENABLE_DISCORD_NOTIFICATIONS = "false",
      ],
    ] as [string, (env: Record<string, string>) => void][]
  ) {
    const { reviewerXId, directory } = people();
    await withFakes(directory, async (world) => {
      change(world.env);
      const result = await postSlash(reviewerXId, reviewBody());
      assertSlashNotConfirmed(result, what);
      assertEquals(world.discord, [], what);
      assert(!world.logs.some((line) => SAID_SENT.test(line)), what);
    });
  }
});

Deno.test("a slash request Discord accepts still answers 200 with one message", async () => {
  const { reviewerXId, directory } = people();
  await withFakes(directory, async (world) => {
    const result = await postSlash(reviewerXId, reviewBody());
    assertEquals(result.status, 200);
    assertEquals(result.body, SLASH_SUCCESS);
    assertEquals(world.discord.length, 1);
    assert(world.logs.some((line) => SAID_SENT.test(line)));
  });
});

Deno.test("a failed slash send logs no webhook address, no reviewer and no success", async () => {
  for (
    const [what, failure] of [
      ["webhook answers 500", { status: 500, body: DISCORD_ERROR_BODY }],
      ["webhook fetch throws", webhookFetchError()],
    ] as [string, World["webhookFailure"]][]
  ) {
    const { reviewerXId, directory } = people();
    await withFakes(directory, async (world) => {
      world.webhookFailure = failure;
      await postSlash(reviewerXId, reviewBody());
      assert(world.logs.length > 0, what);
      for (const line of world.logs) {
        assert(!line.includes(FAKE_WEBHOOK), `${what}: webhook address`);
        assert(!line.includes("discord.invalid"), `${what}: webhook host`);
        assert(!line.includes(reviewerXId), `${what}: reviewer's X id`);
        assert(!line.includes("reviewer_handle"), `${what}: reviewer's handle`);
        assert(!line.includes("Unknown Webhook"), `${what}: Discord's answer`);
        assert(!line.includes("connection reset"), `${what}: fetch error`);
        assert(!SAID_SENT.test(line), `${what}: says it was sent: ${line}`);
      }
      // The failure itself is still logged, by status or by error code.
      assert(
        world.logs.some((line) =>
          /slash/i.test(line) && /status: 500|code: "TypeError"/.test(line)
        ),
        what,
      );
    });
  }
});

Deno.test("a failed slash send still counts towards the 3 an hour limit", async () => {
  const { reviewerXId, directory } = people();
  await withFakes(directory, async (world) => {
    world.webhookFailure = { status: 500, body: DISCORD_ERROR_BODY };
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = await postSlash(reviewerXId, reviewBody());
      assertSlashNotConfirmed(result, `attempt ${attempt}`);
    }
    const fourth = await postSlash(reviewerXId, reviewBody());
    assertEquals(fourth.status, 429);
    assertEquals(world.discord.length, 3);
  });
});

Deno.test("a review whose Discord notice fails is still a posted review", async () => {
  for (
    const [what, failure] of [
      ["webhook answers 500", { status: 500, body: DISCORD_ERROR_BODY }],
      ["webhook fetch throws", webhookFetchError()],
      ["webhook answers 204", undefined],
    ] as [string, World["webhookFailure"]][]
  ) {
    const { reviewerXId, directory } = people();
    await withFakes(directory, async (world) => {
      world.webhookFailure = failure;
      world.reviewId = 4242;
      const result = await postReview(reviewerXId, reviewBody());
      // The notice is not awaited by the route; let it finish.
      await new Promise((resolve) => queueMicrotask(() => resolve(null)));
      assertEquals(result.status, 200, what);
      assertEquals(result.body, {
        success: true,
        transactionHash: "0xfake",
        reviewId: 4242,
        message: "Review submitted and confirmed! You can view it on Ethos.",
        links: {
          basescan: "https://basescan.org/tx/0xfake",
          ethosReview: "https://app.ethos.network/activity/review/4242",
        },
      }, what);
      assertEquals(world.calls.map((call) => call.kind), ["simulate", "send"]);
      assertEquals(world.discord, [{
        content: "https://app.ethos.network/activity/review/4242",
        allowed_mentions: { parse: [] },
      }], what);
    });
  }
});

// A Discord webhook address is itself the credential: whoever has it can post
// to the channel. Deno's fetch error names the address it was sent to, so a
// failed notice may log a status or a safe code and nothing else.

/** A recognisable answer from Discord that is not ours to log. */
const DISCORD_404_BODY = '{"message":"Unknown Webhook 7f3a-marker","code":10015}';

/** The real timer: withFakes turns setTimeout off while it runs. */
const realSetTimeout = globalThis.setTimeout;

/** Lets a promise nobody awaits settle, and an unhandled rejection be raised. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => realSetTimeout(() => resolve(), 0));
}

/**
 * Everything a logged or thrown value could show, as text: a string as it is,
 * and an object inspected in depth along with every own property, and an
 * error's message, stack and cause, however deep they sit.
 */
function everythingIn(value: unknown, seen = new Set<unknown>()): string {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return String(value);
  if (seen.has(value)) return "";
  seen.add(value);
  const parts = [Deno.inspect(value, { depth: 12, showHidden: true })];
  if (value instanceof Error) {
    parts.push(value.name, value.message, String(value.stack));
    parts.push(everythingIn(value.cause, seen));
  }
  for (const key of Reflect.ownKeys(value)) {
    parts.push(everythingIn(Reflect.get(value, key), seen));
  }
  return parts.join("\n");
}

/**
 * Replaces every console method (not only the five withFakes captures) for
 * the length of `fn` and returns what each call was given, as text.
 */
async function watchingConsole(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const target = console as unknown as Record<string, unknown>;
  const replaced = new Map<string, unknown>();
  for (const name of Object.keys(target)) {
    if (typeof target[name] !== "function") continue;
    replaced.set(name, target[name]);
    target[name] = (...args: unknown[]) => {
      lines.push(args.map((arg) => everythingIn(arg)).join(" "));
    };
  }
  try {
    await fn();
  } finally {
    for (const [name, method] of replaced) target[name] = method;
  }
  return lines;
}

function assertNoWebhookAddress(texts: string[], what: string) {
  for (const text of texts) {
    assert(!text.includes(FAKE_WEBHOOK), `${what}: webhook address`);
    assert(!text.includes("discord.invalid"), `${what}: webhook host`);
    assert(!text.includes("/api/webhooks/"), `${what}: webhook path`);
    assert(!text.includes("connection reset"), `${what}: fetch error text`);
    assert(!text.includes("7f3a-marker"), `${what}: Discord's answer`);
  }
}

const REVIEW_NOTICE = {
  sentiment: "positive" as const,
  title: "A fair title",
  description: "A fair description.",
  reviewerReputationLevel: "reputable",
  targetUsername: "target_handle",
  transactionHash: "0xfake",
  reviewId: "4242",
};

const SLASH_NOTICE = {
  title: "A fair title",
  description: "A fair description.",
  reviewerReputationLevel: "reputable",
  targetUsername: "target_handle",
};

/**
 * The three functions that call the webhook. Each resolves to what the
 * sender returned, or to the error it rejected with.
 */
const WEBHOOK_SENDERS: [string, () => Promise<unknown>][] = [
  [
    "sendSimpleDiscordNotification",
    () =>
      sendSimpleDiscordNotification(
        "https://app.ethos.network/activity/review/4242",
      ).then(() => "sent", (error) => error),
  ],
  ["sendReviewNotification", () => sendReviewNotification(REVIEW_NOTICE)],
  ["sendSlashNotification", () => sendSlashNotification(SLASH_NOTICE)],
];

for (const [name, send] of WEBHOOK_SENDERS) {
  Deno.test(`${name}: a fetch error that names the webhook address logs a safe code and no address`, async () => {
    await withFakes({}, async (world) => {
      world.webhookFailure = webhookFetchError();
      let outcome: unknown;
      const lines = await watchingConsole(async () => {
        outcome = await send();
      });
      assertEquals(world.discord.length, 1);
      assertNoWebhookAddress(lines, name);
      assert(
        lines.some((line) => /code: "TypeError"/.test(line)),
        `${name}: no safe code logged`,
      );
      // It failed as before: false, or a rejection for the live sender, and
      // what it rejects with holds nothing of the fetch error either.
      if (name === "sendSimpleDiscordNotification") {
        assert(outcome instanceof Error, `${name}: did not reject`);
        assertNoWebhookAddress([everythingIn(outcome)], `${name} rejection`);
        assertEquals(outcome.cause, undefined);
      } else {
        assertEquals(outcome, false);
      }
    });
  });

  Deno.test(`${name}: a 404 from Discord logs the status and not Discord's answer`, async () => {
    await withFakes({}, async (world) => {
      world.webhookFailure = { status: 404, body: DISCORD_404_BODY };
      let outcome: unknown;
      const lines = await watchingConsole(async () => {
        outcome = await send();
      });
      assertEquals(world.discord.length, 1);
      assertNoWebhookAddress(lines, name);
      assert(
        lines.some((line) => /status: 404/.test(line)),
        `${name}: status not logged`,
      );
      assert(!lines.some((line) => /sent successfully/.test(line)), name);
      if (name === "sendSimpleDiscordNotification") {
        assert(outcome instanceof Error, `${name}: did not reject`);
        assertNoWebhookAddress([everythingIn(outcome)], `${name} rejection`);
      } else {
        assertEquals(outcome, false);
      }
    });
  });
}

Deno.test("a review whose Discord notice fails is answered as when it succeeds, with no webhook address logged", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (event: PromiseRejectionEvent) => {
    event.preventDefault();
    unhandled.push(event.reason);
  };
  globalThis.addEventListener("unhandledrejection", onUnhandled);
  try {
    const answers: Record<string, unknown> = {};
    for (
      const [what, failure, logged] of [
        ["webhook answers 204", undefined, /sent successfully/],
        ["webhook fetch throws", webhookFetchError(), /code: "TypeError"/],
        [
          "webhook answers 404",
          { status: 404, body: DISCORD_404_BODY },
          /status: 404/,
        ],
      ] as [string, World["webhookFailure"], RegExp][]
    ) {
      const { reviewerXId, directory } = people();
      await withFakes(directory, async (world) => {
        world.webhookFailure = failure;
        world.reviewId = 4242;
        let result: Awaited<ReturnType<typeof postReview>> | undefined;
        const lines = await watchingConsole(async () => {
          result = await postReview(reviewerXId, reviewBody());
          // The notice is not awaited by the route; let it finish.
          await nextTask();
          await nextTask();
        });
        assertEquals(result?.status, 200, what);
        answers[what] = result?.body;
        assertNoWebhookAddress([...lines, JSON.stringify(result)], what);
        assert(lines.some((line) => logged.test(line)), `${what}: log`);
        if (failure) {
          assert(!lines.some((line) => /sent successfully/.test(line)), what);
          // The route's own line is there too, with a code.
          assert(
            lines.some((line) =>
              /notification failed \(non-critical\): \{ code: "\w+" \}/
                .test(line)
            ),
            `${what}: route log`,
          );
        }
        // Sent once, never again.
        assertEquals(world.discord.length, 1, what);
        assertEquals(unhandled, [], `${what}: unhandled rejection`);
      });
    }
    assertEquals(answers["webhook answers 204"], {
      success: true,
      transactionHash: "0xfake",
      reviewId: 4242,
      message: "Review submitted and confirmed! You can view it on Ethos.",
      links: {
        basescan: "https://basescan.org/tx/0xfake",
        ethosReview: "https://app.ethos.network/activity/review/4242",
      },
    });
    assertEquals(answers["webhook answers 404"], answers["webhook answers 204"]);
    assertEquals(answers["webhook fetch throws"], answers["webhook answers 204"]);
  } finally {
    globalThis.removeEventListener("unhandledrejection", onUnhandled);
  }
});

Deno.test("a notice Discord accepts still carries the same message from each sender", async () => {
  await withFakes({}, async (world) => {
    await sendSimpleDiscordNotification(
      "https://app.ethos.network/activity/review/4242",
    );
    assertEquals(await sendReviewNotification(REVIEW_NOTICE), true);
    assertEquals(await sendSlashNotification(SLASH_NOTICE), true);
    assertEquals(world.lookups, [FAKE_WEBHOOK, FAKE_WEBHOOK, FAKE_WEBHOOK]);

    // The embeds are stamped with the time they were made.
    const timestamps: unknown[] = [];
    const sent = world.discord.map((payload) => ({
      ...payload,
      embeds: (payload.embeds as Record<string, unknown>[] | undefined)?.map(
        ({ timestamp, ...embed }) => {
          timestamps.push(timestamp);
          return embed;
        },
      ),
    }));
    assertEquals(timestamps.length, 2);
    for (const timestamp of timestamps) {
      assertEquals(new Date(String(timestamp)).toISOString(), timestamp);
    }

    assertEquals(sent, [
      {
        content: "https://app.ethos.network/activity/review/4242",
        allowed_mentions: { parse: [] },
        embeds: undefined,
      },
      {
        content:
          "📋 **New Anonymous Review for @target_handle**\n\nhttps://app.ethos.network/profile/x/target_handle",
        embeds: [{
          title: "New Positive Anonymous Review",
          description:
            "A **Reputable+** user left an anonymous review for **@target_handle**",
          color: 0x22c55e,
          fields: [
            { name: "Reviewer Level", value: "Reputable+", inline: true },
            { name: "Sentiment", value: "Positive", inline: true },
            { name: "Review Title", value: "A fair title", inline: false },
            {
              name: "Review Description",
              value: "A fair description.",
              inline: false,
            },
            {
              name: "Blockchain Transaction",
              value: "[View on BaseScan](https://basescan.org/tx/0xfake)",
              inline: true,
            },
            {
              name: "Ethos Review",
              value:
                "[View on Ethos](https://app.ethos.network/activity/review/4242)",
              inline: true,
            },
          ],
          footer: { text: "Ethos Anonymous Reviews" },
        }],
        allowed_mentions: { parse: [] },
      },
      {
        content:
          "🔥 **New Slash Request for @target_handle**\n\nhttps://app.ethos.network/profile/x/target_handle",
        embeds: [{
          title: "🔥 New Slash Request",
          description:
            "**Slash Description** (the requester's own words):\nA fair description.",
          color: 0xef4444,
          fields: [
            { name: "Requester Level", value: "Reputable+", inline: true },
            { name: "Target User", value: "@target_handle", inline: true },
            { name: "Slash Title", value: "A fair title", inline: false },
            {
              name: "Action Required",
              value: "This slash request needs manual review and processing.",
              inline: false,
            },
          ],
          footer: { text: "Ethos Anonymous Reviews - Slash Request" },
        }],
        allowed_mentions: { parse: [] },
      },
    ]);
  });
});

// A slash request is one Discord message and is stored nowhere else, so the
// message has to carry the whole description: every character the route
// accepts, in one message, inside the limits Discord publishes for an embed
// (https://docs.discord.com/developers/resources/message, "Embed Limits").

/** What the app writes above the requester's text in the embed. */
const SLASH_DESCRIPTION_LABEL =
  "**Slash Description** (the requester's own words):\n";

const DISCORD_EMBED_LIMITS = {
  title: 256,
  description: 4096,
  fields: 25,
  fieldName: 256,
  fieldValue: 1024,
  footerText: 2048,
  total: 6000,
};

interface SentEmbed {
  title: string;
  description: string;
  color: number;
  fields: { name: string; value: string; inline: boolean }[];
  timestamp: string;
  footer: { text: string };
}

/** The one embed of the one message a slash request sent. */
function onlySlashEmbed(world: World): SentEmbed {
  assertEquals(world.discord.length, 1, "one message");
  const [payload] = world.discord;
  assertEquals(payload.embeds?.length, 1, "one embed");
  return payload.embeds![0] as SentEmbed;
}

/** `length` characters as the route counts them, built from `unit`. */
function textOf(length: number, unit: string): string {
  const whole = unit.repeat(Math.floor(length / unit.length));
  const text = whole + "x".repeat(length - whole.length);
  assertEquals(text.length, length);
  assert(text.isWellFormed());
  return text;
}

const LONG_PLAIN = textOf(
  2000,
  "On the 3rd they promised refunds and never paid. ",
);
// Emoji, Japanese, Russian, Arabic, and both kinds of line break.
const LONG_MIXED = textOf(
  2000,
  "証拠はこちら 🔥🧵\nДоказательства здесь.\r\nالدليل هنا ✅\n\n",
);

/** Posts a slash request and answers the embed Discord was sent. */
async function slashEmbedFor(
  overrides: Record<string, unknown>,
  check: (embed: SentEmbed, world: World, reviewerXId: string) => void,
) {
  const { reviewerXId, directory } = people();
  directory[HANDLE_OF_20] = directory.target_handle;
  await withFakes(directory, async (world) => {
    const result = await postSlash(reviewerXId, reviewBody(overrides));
    assertEquals(result.status, 200);
    check(onlySlashEmbed(world), world, reviewerXId);
  });
}

Deno.test("a 2,000-character slash description reaches Discord complete and unchanged", async () => {
  await slashEmbedFor({ description: LONG_PLAIN }, (embed, world) => {
    assertEquals(embed.description, SLASH_DESCRIPTION_LABEL + LONG_PLAIN);
    // Once, and nowhere cut short.
    const sent = JSON.stringify(world.discord);
    assertEquals(sent.split(JSON.stringify(LONG_PLAIN).slice(1, -1)).length, 2);
    for (const field of embed.fields) {
      assert(!field.value.endsWith("..."), field.name);
    }
    // The description is the person's own: it is never logged.
    for (const line of world.logs) {
      assert(!line.includes(LONG_PLAIN.slice(0, 40)), "description logged");
    }
  });
});

Deno.test("a 2,000-character slash description with emoji, other scripts and line breaks reaches Discord complete and unchanged", async () => {
  for (const sample of ["🔥", "証拠", "Доказательства", "الدليل", "\r\n", "\n\n"]) {
    assert(LONG_MIXED.includes(sample), sample);
  }
  await slashEmbedFor({ description: LONG_MIXED }, (embed) => {
    assertEquals(embed.description, SLASH_DESCRIPTION_LABEL + LONG_MIXED);
    assert(embed.description.isWellFormed());
  });
});

Deno.test("a short slash request still arrives with its title, target, level and the action line", async () => {
  await slashEmbedFor({}, ({ timestamp, ...embed }, world) => {
    assertEquals(new Date(timestamp).toISOString(), timestamp);
    assertEquals(embed, {
      title: "🔥 New Slash Request",
      description: SLASH_DESCRIPTION_LABEL + "A fair description.",
      color: 0xef4444,
      fields: [
        { name: "Requester Level", value: "Reputable+", inline: true },
        { name: "Target User", value: "@target_handle", inline: true },
        { name: "Slash Title", value: "A fair title", inline: false },
        {
          name: "Action Required",
          value: "This slash request needs manual review and processing.",
          inline: false,
        },
      ],
      footer: { text: "Ethos Anonymous Reviews - Slash Request" },
    });
    assertEquals(
      world.discord[0].content,
      "🔥 **New Slash Request for @target_handle**\n\nhttps://app.ethos.network/profile/x/target_handle",
    );
  });
});

Deno.test("the longest slash request the route accepts stays inside Discord's embed limits", async () => {
  for (
    const [what, description] of [
      ["plain", LONG_PLAIN],
      ["mixed scripts", LONG_MIXED],
    ]
  ) {
    const title = textOf(200, "Rug pull by the team. ");
    await slashEmbedFor(
      { profileUsername: HANDLE_OF_20, title, description },
      (embed) => {
        // Nothing was cut to fit.
        assertEquals(embed.description, SLASH_DESCRIPTION_LABEL + description);
        assertEquals(
          embed.fields.find((field) => field.name === "Slash Title")?.value,
          title,
        );
        // Counted in UTF-16 units, which is never fewer than Discord counts.
        const limits = DISCORD_EMBED_LIMITS;
        assert(embed.title.length <= limits.title, what);
        assert(embed.description.length <= limits.description, what);
        assert(embed.fields.length <= limits.fields, what);
        assert(embed.footer.text.length <= limits.footerText, what);
        let total = embed.title.length + embed.description.length +
          embed.footer.text.length;
        for (const field of embed.fields) {
          assert(field.name.length <= limits.fieldName, field.name);
          assert(field.value.length <= limits.fieldValue, field.name);
          total += field.name.length + field.value.length;
        }
        assert(total <= limits.total, `${what}: ${total} in total`);
      },
    );
  }
});

Deno.test("a full-length slash request pings nobody and says nothing of who asked", async () => {
  await slashEmbedFor(
    { description: "@everyone <@&123456> " + LONG_PLAIN.slice(21) },
    (embed, world, reviewerXId) => {
      const [payload] = world.discord;
      assertEquals(payload.allowed_mentions, { parse: [] });
      assertEquals(
        Object.keys(payload).sort(),
        ["allowed_mentions", "content", "embeds"],
      );
      const sent = JSON.stringify(payload);
      assert(!sent.includes(reviewerXId), "requester's X id");
      assert(!sent.includes("reviewer_handle"), "requester's handle");
      assert(!sent.includes("Signed In Name"), "requester's name");
      // Who asked is the level and nothing more.
      assertEquals(
        embed.fields.find((field) => field.name === "Requester Level")?.value,
        "Reputable+",
      );
    },
  );
});

Deno.test("review notices are as they were: the link alone, and the embed's description cut at 1,000", async () => {
  const { reviewerXId, directory } = people();
  await withFakes(directory, async (world) => {
    world.reviewId = 4242;
    const result = await postReview(
      reviewerXId,
      reviewBody({ description: LONG_PLAIN }),
    );
    assertEquals(result.status, 200);
    assertEquals(world.discord, [{
      content: "https://app.ethos.network/activity/review/4242",
      allowed_mentions: { parse: [] },
    }]);

    // The full review is onchain, so the embed still shortens it.
    world.discord.length = 0;
    assertEquals(
      await sendReviewNotification({
        ...REVIEW_NOTICE,
        description: LONG_PLAIN,
      }),
      true,
    );
    const [embed] = world.discord[0].embeds as SentEmbed[];
    assertEquals(
      embed.description,
      "A **Reputable+** user left an anonymous review for **@target_handle**",
    );
    assertEquals(
      embed.fields.find((field) => field.name === "Review Description")?.value,
      LONG_PLAIN.slice(0, 997) + "...",
    );
  });
});

// ---------------------------------------------------------------------------
// Only a verified session may add to the CSRF token, nonce or rate-limit
// stores, and a stored nonce is always a UUID.
// ---------------------------------------------------------------------------

type Get = (req: Request) => Response | Promise<Response>;

function sessionCookieFor(xId: string, expiresAt = Date.now() + 60_000) {
  return createSecureSession({
    user: { id: xId, name: "Signed In Name", username: "reviewer_handle" },
    expiresAt,
  });
}

/**
 * Cookies named twitter_session that no sign-in produced, or whose sign-in
 * is over. Each one claims to be `xId`.
 */
async function badSessionCookies(
  world: World,
  xId: string,
): Promise<[string, string][]> {
  const claimed = {
    user: { id: xId, name: "Signed In Name", username: "reviewer_handle" },
    expiresAt: Date.now() + 60_000,
    nonce: crypto.randomUUID(),
  };
  const realSecret = world.env.SESSION_SECRET;
  world.env.SESSION_SECRET = randomSecret();
  const signedWithAnotherKey = await sessionCookieFor(xId);
  world.env.SESSION_SECRET = realSecret;

  const someoneElse = JSON.parse(atob(await sessionCookieFor(randomDigits())));
  someoneElse.user.id = xId;

  return [
    ["any text at all", "anything"],
    [
      "a session with a made-up signature",
      btoa(JSON.stringify({ ...claimed, signature: "0".repeat(64) })),
    ],
    ["a session with no signature", btoa(JSON.stringify(claimed))],
    ["a session signed with another key", signedWithAnotherKey],
    [
      "a real session edited to name someone else",
      btoa(JSON.stringify(someoneElse)),
    ],
    [
      "a real session that has expired",
      await sessionCookieFor(xId, Date.now() - 1_000),
    ],
  ];
}

async function getCsrf(cookie: string | null) {
  const { handler } = await import("../routes/api/auth/csrf.ts");
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = `twitter_session=${cookie}`;
  const response = await (handler as { GET: Get }).GET(
    new Request("http://localhost:8000/api/auth/csrf", { headers }),
  );
  return { status: response.status, body: await response.json() };
}

/** A slash request carrying `cookie` as it is, with `body` sent as written. */
function slashRequest(cookie: string, body: string): Request {
  return new Request("http://localhost:8000/api/slash/submit", {
    method: "POST",
    headers: {
      origin: "http://localhost:8000",
      cookie: `twitter_session=${cookie}`,
      "content-type": "application/json",
    },
    body,
  });
}

async function slashHandler(): Promise<Post> {
  const { handler } = await import("../routes/api/slash/submit.ts");
  return (handler as { POST: Post }).POST;
}

Deno.test("a forged or expired session cookie gets a 401 from the CSRF route and no token is made", async () => {
  const { reviewerXId, directory } = people();
  await withFakes(directory, async (world) => {
    for (const [what, cookie] of await badSessionCookies(world, reviewerXId)) {
      const result = await getCsrf(cookie);
      assertEquals(result.status, 401, what);
      assertEquals(result.body, { error: "Not authenticated" }, what);
      assertEquals(world.stored, 0, `${what}: nothing is stored`);
    }
    const noCookie = await getCsrf(null);
    assertEquals(noCookie.status, 401);
    assertEquals(noCookie.body, { error: "Not authenticated" });
    assertEquals(world.stored, 0);

    // The same person, really signed in, gets a token, and it is the one
    // thing stored.
    const signedIn = await getCsrf(await sessionCookieFor(reviewerXId));
    assertEquals(signedIn.status, 200);
    assertEquals(typeof signedIn.body.csrfToken, "string");
    assertEquals(world.stored, 1);
  });
});

Deno.test("a forged session cookie gets a 401 from the slash route, and the same nonce still works for a signed-in person", async () => {
  // People are added as the test goes: each may send 3 slash requests an hour.
  const directory: EthosDirectory = {};
  await withFakes(directory, async (world) => {
    const claimedXId = randomDigits();
    for (const [what, cookie] of await badSessionCookies(world, claimedXId)) {
      const sender = people();
      Object.assign(directory, sender.directory);
      const body = reviewBody();
      const storedBefore = world.stored; // the token reviewBody() made
      const sentBefore = world.discord.length;
      const lookupsBefore = world.lookups.length;

      const response = await (await slashHandler())(
        slashRequest(cookie, JSON.stringify(body)),
      );
      assertEquals(response.status, 401, what);
      assertEquals(await response.json(), { error: "Invalid session" }, what);
      assertEquals(world.stored, storedBefore, `${what}: nothing is stored`);
      assertEquals(world.lookups.length, lookupsBefore, what);
      assertEquals(world.discord.length, sentBefore, what);

      // The nonce was not used up: the very same body is accepted from
      // someone who is signed in.
      const result = await postSlash(sender.reviewerXId, body);
      assertEquals(result.status, 200, what);
      assertEquals(result.body.success, true, what);
      assertEquals(world.discord.length, sentBefore + 1, what);
    }
  });
});

Deno.test("with a forged session cookie the slash route answers 401 without reading the body", async () => {
  const { reviewerXId, directory } = people();
  await withFakes(directory, async (world) => {
    const post = await slashHandler();
    for (const [what, cookie] of await badSessionCookies(world, reviewerXId)) {
      // A body the route would answer with a 400 if it read it, and a
      // stream that says whether anything asked for it.
      let pulled = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          controller.enqueue(new TextEncoder().encode("{ not json"));
          controller.close();
        },
      }, { highWaterMark: 0 });
      const request = new Request("http://localhost:8000/api/slash/submit", {
        method: "POST",
        headers: {
          origin: "http://localhost:8000",
          cookie: `twitter_session=${cookie}`,
          "content-type": "application/json",
        },
        body: stream,
      });

      const response = await post(request);
      assertEquals(response.status, 401, what);
      assertEquals(request.bodyUsed, false, `${what}: the body is not read`);
      assertEquals(pulled, 0, `${what}: the body is not read`);
      assertEquals(world.stored, 0, what);
    }

    // No cookie at all: the same, with the answer the route always gave.
    const request = new Request("http://localhost:8000/api/slash/submit", {
      method: "POST",
      headers: { origin: "http://localhost:8000" },
      body: "{ not json",
    });
    const response = await post(request);
    assertEquals(response.status, 401);
    assertEquals(await response.json(), { error: "Authentication required" });
    assertEquals(request.bodyUsed, false);

    // Signed in, the same body is read and refused as it always was.
    const signedIn = await post(
      slashRequest(await sessionCookieFor(reviewerXId), "{ not json"),
    );
    assertEquals(signedIn.status, 400);
    assertEquals(await signedIn.json(), {
      error: "Invalid JSON in request body",
    });
  });
});

/** What each submit route answers when it refuses a nonce. */
const NONCE_REFUSED = {
  review: { status: 403, body: { error: "Invalid request nonce" } },
  slash: { status: 400, body: { error: "Invalid or reused request" } },
};

/**
 * Posts `requestNonce` to both submit routes as a signed-in reviewer in good
 * standing and checks that each refuses it and keeps nothing.
 */
async function assertNonceRefused(what: string, requestNonce: string) {
  for (const route of ["review", "slash"] as const) {
    const { reviewerXId, directory } = people();
    await withFakes(directory, async (world) => {
      const body = reviewBody({ requestNonce });
      const storedBefore = world.stored; // the token reviewBody() made
      const result = route === "review"
        ? await postReview(reviewerXId, body)
        : await postSlash(reviewerXId, body);
      const label = `${what} on the ${route} route`;
      assertEquals(result.status, NONCE_REFUSED[route].status, label);
      assertEquals(result.body, NONCE_REFUSED[route].body, label);
      assertEquals(world.stored, storedBefore, `${label}: nothing is stored`);
      assertEquals(world.calls, [], label);
      assertEquals(world.discord, [], label);
    });
  }
}

Deno.test("a 100,000-character nonce is refused on both submit routes and is not stored", async () => {
  await assertNonceRefused("a long nonce", "a".repeat(100_000));
});

Deno.test("a nonce that is not a UUID is refused on both submit routes and is not stored", async () => {
  const uuid = crypto.randomUUID();
  for (
    const [what, nonce] of [
      ["one letter", "a"],
      ["36 letters", "z".repeat(36)],
      ["36 dashes", "-".repeat(36)],
      ["a UUID without its dashes", uuid.replaceAll("-", "")],
      ["a UUID with a space after it", `${uuid} `],
      ["a UUID with a line break after it", `${uuid}\n`],
      ["a UUID in braces", `{${uuid}}`],
      ["a UUID with one letter that is not hex", `g${uuid.slice(1)}`],
      [
        "a UUID with a dash moved",
        `${uuid.slice(0, 7)}-${uuid[7]}${uuid.slice(9)}`,
      ],
    ]
  ) {
    await assertNonceRefused(what, nonce);
  }
});

Deno.test("the same UUID in another letter case is refused as a replay on both submit routes", async () => {
  for (const route of ["review", "slash"] as const) {
    for (
      const [what, first, second] of [
        [
          "small letters then capitals",
          (id: string) => id,
          (id: string) => id.toUpperCase(),
        ],
        [
          "capitals then small letters",
          (id: string) => id.toUpperCase(),
          (id: string) => id,
        ],
      ] as const
    ) {
      const { reviewerXId, directory } = people();
      await withFakes(directory, async (world) => {
        // A UUID with letters in it, so the two cases differ.
        const uuid = `abcdef${crypto.randomUUID().slice(6)}`;
        const post = route === "review" ? postReview : postSlash;
        const label = `${what} on the ${route} route`;

        const accepted = await post(
          reviewerXId,
          reviewBody({ requestNonce: first(uuid) }),
        );
        assertEquals(accepted.status, 200, label);

        const replayed = await post(
          reviewerXId,
          reviewBody({ requestNonce: second(uuid) }),
        );
        assertEquals(replayed.status, NONCE_REFUSED[route].status, label);
        assertEquals(replayed.body, NONCE_REFUSED[route].body, label);

        // One review sent, or one slash request, never two.
        assertEquals(
          route === "review"
            ? world.calls.filter((call) => call.kind === "send").length
            : world.discord.length,
          1,
          label,
        );
      });
    }
  }
});

Deno.test("a rate-limited slash request does not use up its nonce", async () => {
  const limited = people();
  const other = people();
  await withFakes(
    { ...limited.directory, ...other.directory },
    async (world) => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const result = await postSlash(limited.reviewerXId, reviewBody());
        assertEquals(result.status, 200, `attempt ${attempt}`);
      }

      const requestNonce = crypto.randomUUID();
      const body = reviewBody({ requestNonce });
      const storedBefore = world.stored;
      const fourth = await postSlash(limited.reviewerXId, body);
      assertEquals(fourth.status, 429);
      assertEquals(world.stored, storedBefore, "the nonce is not stored");
      assertEquals(world.discord.length, 3);

      // Still unused: someone under the limit can send that same nonce.
      const result = await postSlash(
        other.reviewerXId,
        reviewBody({ requestNonce }),
      );
      assertEquals(result.status, 200);
      assertEquals(world.discord.length, 4);
    },
  );
});

Deno.test("the 31st CSRF request from one person within 5 minutes gets a 429 while another person still gets a token", async () => {
  const { reviewerXId, directory } = people();
  const otherXId = randomDigits();
  await withFakes(directory, async (world) => {
    const cookie = await sessionCookieFor(reviewerXId);
    const tokens = new Set<string>();
    for (let request = 1; request <= 30; request++) {
      const result = await getCsrf(cookie);
      assertEquals(result.status, 200, `request ${request}`);
      tokens.add(result.body.csrfToken);
    }
    assertEquals(tokens.size, 30);
    assertEquals(world.stored, 30);

    const over = await getCsrf(cookie);
    assertEquals(over.status, 429);
    assertEquals(over.body.csrfToken, undefined);
    assertEquals(typeof over.body.error, "string");
    assertEquals(world.stored, 30, "no token is made over the limit");

    // A new sign-in by the same person is still the same person.
    const again = await getCsrf(await sessionCookieFor(reviewerXId));
    assertEquals(again.status, 429);

    // Forged cookies naming someone else never count against them.
    for (const [what, forged] of await badSessionCookies(world, otherXId)) {
      for (let request = 1; request <= 10; request++) {
        assertEquals((await getCsrf(forged)).status, 401, what);
      }
    }
    const other = await getCsrf(await sessionCookieFor(otherXId));
    assertEquals(other.status, 200);
    assertEquals(typeof other.body.csrfToken, "string");
    assertEquals(world.stored, 31);

    // Nothing here names anyone in the logs.
    for (const line of world.logs) {
      assert(!line.includes(reviewerXId) && !line.includes(otherXId), line);
      assert(!line.includes("reviewer_handle"), line);
    }
  });
});

Deno.test("a token from the CSRF route lets a signed-in person post a review and a slash request", async () => {
  const { reviewerXId, targetXId, directory } = people();
  await withFakes(directory, async (world) => {
    const cookie = await sessionCookieFor(reviewerXId);

    const forReview = await getCsrf(cookie);
    assertEquals(forReview.status, 200);
    const review = await postReview(
      reviewerXId,
      reviewBody({ csrfToken: forReview.body.csrfToken }),
    );
    assertEquals(review.status, 200);
    assertEquals(review.body.success, true);
    assertEquals(world.calls.map((call) => call.kind), ["simulate", "send"]);
    assertEquals(world.calls[1].args[5], {
      account: targetXId,
      service: "x.com",
    });

    const forSlash = await getCsrf(cookie);
    assertEquals(forSlash.status, 200);
    const discordBefore = world.discord.length; // the review's own notice
    const slash = await postSlash(
      reviewerXId,
      reviewBody({ csrfToken: forSlash.body.csrfToken }),
    );
    assertEquals(slash.status, 200);
    assertEquals(slash.body.success, true);
    assertEquals(world.discord.length, discordBefore + 1);
  });
});
