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
import { SELF_REVIEW_ERROR } from "../utils/reputation.ts";
import {
  createSecureSession,
  generateCSRFToken,
  MAX_DESCRIPTION_BYTES,
  MAX_TITLE_BYTES,
  utf8ByteLength,
  validateReviewContent,
} from "../utils/security.ts";

type Post = (req: Request) => Response | Promise<Response>;

interface EthosRecord {
  profileId: number | null;
  score?: number;
  userkeys: string[];
}

/** What the fake Ethos API knows, by X id or by username. */
type EthosDirectory = Record<string, EthosRecord>;

interface ContractCall {
  kind: "simulate" | "send";
  args: unknown[];
}

// utils/blockchain.ts is loaded inside withFakes, never at the top of this
// file: the libraries behind it read the environment as they load, which the
// test task does not allow until Deno.env.get has been replaced.
type Blockchain = typeof import("../utils/blockchain.ts");

interface World {
  calls: ContractCall[];
  lookups: string[];
  chain: Blockchain;
}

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
): Promise<T> {
  const real = {
    envGet: Deno.env.get,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
    log: console.log,
    error: console.error,
  };
  const env: Record<string, string> = {
    SESSION_SECRET: randomSecret(),
    // Never used to sign: reviewChain.connect is replaced below.
    MAINNET_PRIVATE_KEY: randomSecret(),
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
  const world: World = { calls: [], lookups: [], chain };
  console.log = () => {};
  console.error = () => {};
  // The CSRF and nonce stores schedule hour-long clean-ups; skip them.
  globalThis.setTimeout = (() => 0) as unknown as typeof setTimeout;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    world.lookups.push(url);
    if (url === "https://api.ethos.network/api/v2/users/by/x") {
      const [key] = JSON.parse(String(init?.body)).accountIdsOrUsernames;
      const record = directory[key];
      return Promise.resolve(Response.json(record ? [record] : []));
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
    return Promise.resolve();
  };
  reviewChain.connect = () =>
    ({ addReview, interface: { fragments: [] } }) as unknown as ReturnType<
      typeof realConnect
    >;

  try {
    return await fn(world);
  } finally {
    Deno.env.get = real.envGet;
    globalThis.fetch = real.fetch;
    globalThis.setTimeout = real.setTimeout;
    reviewChain.connect = realConnect;
    console.log = real.log;
    console.error = real.error;
  }
}

async function signedInRequest(
  path: string,
  reviewerXId: string,
  body: unknown,
): Promise<Request> {
  const cookie = await createSecureSession({
    user: { id: reviewerXId, name: "Reviewer", username: "reviewer_handle" },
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

async function postReview(reviewerXId: string, body: unknown) {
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
      profileId: 101,
      score: 1800,
      userkeys: [`service:x.com:${reviewerXId}`],
    },
    target_handle: {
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
      assertEquals(call.args[6], { gasLimit: world.chain.REVIEW_GAS_LIMIT });
    }
  });
});

Deno.test("a target with no Ethos profile can still be reviewed", async () => {
  const { reviewerXId, targetXId, directory } = people();
  directory.target_handle = {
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
    profileId: null,
    score: 1800,
    userkeys: [`service:x.com:${reviewerXId}`],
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

Deno.test("title or description that is not a string gets a 400 on the review route", async () => {
  for (const field of ["title", "description"]) {
    for (const [label, value] of NOT_TEXT) {
      const { reviewerXId, directory } = people();
      await withFakes(directory, async (world) => {
        const result = await postReview(
          reviewerXId,
          reviewBody({ [field]: value }),
        );
        assertEquals(result.status, 400, `${field} as ${label}`);
        assertEquals(world.calls, [], `${field} as ${label}`);
      });
    }
  }
});

Deno.test("title or description that is not a string gets a 400 on the slash route", async () => {
  for (const field of ["title", "description"]) {
    for (const [label, value] of NOT_TEXT) {
      const { reviewerXId, directory } = people();
      await withFakes(directory, async () => {
        const result = await postSlash(
          reviewerXId,
          reviewBody({ [field]: value }),
        );
        assertEquals(result.status, 400, `${field} as ${label}`);
        assertStringIncludes(result.body.error, "must be strings");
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
        { gasLimit: number },
      ];
      assertEquals(overrides, { gasLimit: REVIEW_GAS_LIMIT });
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
