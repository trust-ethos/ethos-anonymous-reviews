// The daily caps on what the app wallet posts: per review target and in
// total, counted from the wallet's own public ReviewCreated events.
//
// Nothing here leaves the process. The environment, fetch (the Ethos API) and
// the chain are replaced for the length of each test: the fake chain below
// keeps a nonce, a head block and a list of public review events, and takes a
// "transaction" only when it carries the wallet's current nonce, as the real
// chain does. No transaction is ever built, signed or sent.
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "$std/assert/mod.ts";
import type { ReviewData } from "../utils/blockchain.ts";
import { createSecureSession, generateCSRFToken } from "../utils/security.ts";

// utils/blockchain.ts and utils/review_caps.ts are loaded inside withWorld,
// never at the top of this file: the libraries behind them read the
// environment as they load, which the test task does not allow until
// Deno.env.get has been replaced.
type Blockchain = typeof import("../utils/blockchain.ts");
type Caps = typeof import("../utils/review_caps.ts");

type Post = (req: Request) => Response | Promise<Response>;

// Public 32-byte chain values are written in two halves and joined here, so
// no line of this file looks like a key to a secret scanner. None is secret.
function bytes32(firstHalf: string, secondHalf: string): string {
  return "0x" + firstHalf + secondHalf;
}

/** keccak256 of the ReviewCreated event signature: public, from the ABI. */
const REVIEW_CREATED_TOPIC = bytes32(
  "bcba601f87e317f5f2e5d40544c705eb",
  "73096974a8f4836ca5c4cd8f012451d9",
);
const ZERO_TOPIC = "0x" + "0".repeat(64);
/** A made-up wallet address. Nothing is ever signed for it. */
const WALLET = "0x" + "ab".repeat(20);
const WALLET_TOPIC = "0x" + "0".repeat(24) + "ab".repeat(20);

// The harness below replaces setTimeout; the fake chain keeps the real one so
// its answers take a moment to arrive, as a network's do. Without that, one
// submission would run from start to finish before the next one began.
const realSetTimeout = globalThis.setTimeout;
function networkDelay(): Promise<void> {
  return new Promise((resolve) => realSetTimeout(resolve, 5));
}

interface FakeLog {
  blockNumber: number;
  topics: string[];
  removed?: boolean;
}

interface LogFilter {
  address: string;
  topics: string[];
  fromBlock: number;
  toBlock: number;
}

/** The public chain, as far as the caps can see it. */
class FakeChain {
  head = 60_000_000;
  headTime = Math.floor(Date.now() / 1000);
  blockSeconds = 2;
  nonce = 93;
  /** Transactions from the wallet that are sent but not yet in a block. */
  pending = 0;
  logs: FakeLog[] = [];
  /** Like a real provider: a wider eth_getLogs range is refused. */
  maxLogRange = 10_000;
  /** Set to make matching eth_getLogs slices fail or lie. */
  breakLogs?: (filter: LogFilter) => FakeLog[] | Error | undefined;
  headUnreadable = false;

  /** Everything any code asked of the chain or sent to it. */
  requests: unknown[] = [];
  logFilters: LogFilter[] = [];
  /** "counted", "simulated", "posted" and "refused", in the order they happened. */
  events: string[] = [];
  posted: Array<{ args: unknown[]; nonce: unknown }> = [];

  constructor(private readonly caps: Caps) {}

  /** Adds `count` past reviews of an X account, `blocksAgo` blocks back. */
  seed(account: string, count: number, blocksAgo: number) {
    for (let i = 0; i < count; i++) {
      this.logs.push({
        blockNumber: this.head - blocksAgo,
        topics: [
          REVIEW_CREATED_TOPIC,
          WALLET_TOPIC,
          this.caps.attestationHash("x.com", account),
          ZERO_TOPIC,
        ],
      });
    }
  }

  reviewsOf(account: string): number {
    const hash = this.caps.attestationHash("x.com", account);
    return this.logs.filter((log) => log.topics[2] === hash).length;
  }

  reader() {
    return {
      getBlock: (tag: number | "latest") => {
        this.requests.push(["getBlock", tag]);
        if (this.headUnreadable) {
          return Promise.reject(new Error("rpc is down"));
        }
        const number = tag === "latest" ? this.head : tag;
        return Promise.resolve({
          number,
          timestamp: this.headTime - (this.head - number) * this.blockSeconds,
        });
      },
      getTransactionCount: (address: string, tag: number | "pending") => {
        this.requests.push(["getTransactionCount", address, tag]);
        if (tag !== "pending") this.events.push("counted");
        return Promise.resolve(
          tag === "pending" ? this.nonce + this.pending : this.nonce,
        );
      },
      getLogs: async (filter: LogFilter) => {
        this.requests.push(["getLogs", filter]);
        this.logFilters.push(filter);
        // Answered from the chain as it was when the question was asked.
        const logs = this.logs.filter((log) =>
          log.blockNumber >= filter.fromBlock &&
          log.blockNumber <= filter.toBlock &&
          log.topics[0] === filter.topics[0] &&
          log.topics[1] === filter.topics[1]
        );
        await networkDelay();
        if (filter.toBlock - filter.fromBlock + 1 > this.maxLogRange) {
          throw new Error("eth_getLogs is limited to a 10,000 range");
        }
        const broken = this.breakLogs?.(filter);
        if (broken instanceof Error) throw broken;
        return broken ?? logs;
      },
    };
  }

  /** Stands in for the review contract bound to the app wallet. */
  contract() {
    const addReview = (...args: unknown[]) => {
      this.requests.push(["addReview", args]);
      const { nonce } = args[6] as { nonce?: number };
      const target = args[5] as { account: string; service: string };
      if (nonce !== this.nonce) {
        this.events.push("refused");
        return Promise.reject(
          Object.assign(new Error("nonce too low"), { code: "NONCE_EXPIRED" }),
        );
      }
      this.nonce++;
      this.head++;
      this.headTime += this.blockSeconds;
      this.logs.push({
        blockNumber: this.head,
        topics: [
          REVIEW_CREATED_TOPIC,
          WALLET_TOPIC,
          this.caps.attestationHash(target.service, target.account),
          ZERO_TOPIC,
        ],
      });
      this.posted.push({ args, nonce });
      this.events.push("posted");
      const hash = `0xfake${nonce}`;
      return Promise.resolve({
        hash,
        wait: () => Promise.resolve({ confirmations: 3, hash, logs: [] }),
      });
    };
    addReview.staticCall = (...args: unknown[]) => {
      this.requests.push(["simulate", args]);
      this.events.push("simulated");
      return Promise.resolve();
    };
    return {
      addReview,
      interface: { fragments: [] },
      runner: {
        provider: this.reader(),
        getAddress: () => Promise.resolve(WALLET),
      },
    };
  }
}

interface EthosRecord {
  id: number;
  profileId: number;
  score: number;
  userkeys: string[];
}

interface World {
  chain: Blockchain;
  caps: Caps;
  fake: FakeChain;
  /** Every console line the code under test wrote, as text. */
  logs: string[];
  /** Adds a handle the fake Ethos API knows and returns its X id. */
  addTarget(handle: string): string;
  /** Adds another reviewer in good standing and returns their X id. */
  addReviewer(): string;
  reviewerXId: string;
}

function randomDigits(): string {
  return String(crypto.getRandomValues(new Uint32Array(2)).join(""));
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(48));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

/**
 * Runs `fn` with the environment, fetch, timers, console and the review
 * contract replaced, a reviewer in good standing and one target,
 * "target_handle".
 */
async function withWorld<T>(fn: (world: World) => Promise<T>): Promise<T> {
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
  };
  Deno.env.get = (key: string) => env[key];

  let chain: Blockchain;
  let caps: Caps;
  try {
    chain = await import("../utils/blockchain.ts");
    caps = await import("../utils/review_caps.ts");
  } catch (error) {
    Deno.env.get = real.envGet;
    throw error;
  }
  const realConnect = chain.reviewChain.connect;
  const fake = new FakeChain(caps);
  chain.reviewChain.connect = () =>
    fake.contract() as unknown as ReturnType<typeof realConnect>;

  const reviewerXId = randomDigits();
  const directory: Record<string, EthosRecord> = {
    [reviewerXId]: {
      id: 11,
      profileId: 101,
      score: 1800,
      userkeys: [`service:x.com:${reviewerXId}`],
    },
  };
  const logs: string[] = [];
  const capture = (...args: unknown[]) => {
    logs.push(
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
    if (url === "https://api.ethos.network/api/v2/users/by/x") {
      const [key] = JSON.parse(String(init?.body)).accountIdsOrUsernames;
      const record = directory[key];
      return Promise.resolve(Response.json(record ? [record] : []));
    }
    return Promise.reject(new Error(`unexpected request to ${url}`));
  }) as typeof fetch;

  const world: World = {
    chain,
    caps,
    fake,
    logs,
    reviewerXId,
    addReviewer() {
      const xId = randomDigits();
      directory[xId] = {
        id: 1000 + Object.keys(directory).length,
        profileId: 2000 + Object.keys(directory).length,
        score: 1800,
        userkeys: [`service:x.com:${xId}`],
      };
      return xId;
    },
    addTarget(handle: string) {
      const xId = randomDigits();
      directory[handle] = {
        id: 1000 + Object.keys(directory).length,
        profileId: 2000 + Object.keys(directory).length,
        score: 1500,
        userkeys: [`service:x.com:${xId}`],
      };
      return xId;
    },
  };

  try {
    return await fn(world);
  } finally {
    Deno.env.get = real.envGet;
    globalThis.fetch = real.fetch;
    globalThis.setTimeout = real.setTimeout;
    chain.reviewChain.connect = realConnect;
    console.log = real.log;
    console.error = real.error;
    console.warn = real.warn;
    console.info = real.info;
    console.debug = real.debug;
  }
}

/**
 * Posts a review of `handle` through the real route. Each call signs in as a
 * different person unless told otherwise, so the existing per-reviewer limit
 * (3 every 5 minutes, in memory) never gets in the way of these tests.
 */
async function postReview(
  world: World,
  handle = "target_handle",
  reviewerXId = world.reviewerXId,
) {
  const cookie = await createSecureSession({
    user: {
      id: reviewerXId,
      name: "Signed In Name",
      username: "reviewer_handle",
    },
    expiresAt: Date.now() + 60_000,
  });
  const { handler } = await import("../routes/api/reviews/submit.ts");
  const response = await (handler as { POST: Post }).POST(
    new Request("http://localhost:8000/api/reviews/submit", {
      method: "POST",
      headers: {
        origin: "http://localhost:8000",
        cookie: `twitter_session=${cookie}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        profileId: 1,
        profileUsername: handle,
        title: "A fair title",
        description: "A fair description.",
        sentiment: "positive",
        csrfToken: generateCSRFToken(),
        requestNonce: crypto.randomUUID(),
      }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

function reviewData(subjectXAccountId: string): ReviewData {
  return {
    score: 2,
    subjectAddress: "0x0000000000000000000000000000000000000000",
    comment: "A fair title",
    description: "A fair description.",
    reviewerUsername: "reviewer_handle",
    subjectXAccountId,
  };
}

/**
 * Fails if anything the caps read, sent, logged or answered names the
 * reviewer: the X id, the handle, the display name, or a hash of them.
 */
async function assertNothingAboutTheReviewer(
  world: World,
  answers: unknown[],
) {
  const { ethers } = await import("ethers");
  const haystack = JSON.stringify([
    world.fake.requests,
    world.fake.posted,
    world.logs,
    answers,
  ]).toLowerCase();
  for (
    const value of [world.reviewerXId, "reviewer_handle", "Signed In Name"]
  ) {
    const bytes = ethers.toUtf8Bytes(value);
    for (
      const needle of [value, ethers.keccak256(bytes), ethers.sha256(bytes)]
    ) {
      assert(
        !haystack.includes(needle.toLowerCase()),
        `nothing about the reviewer is read, sent, logged or answered`,
      );
      // The same hash without its 0x prefix.
      assert(!haystack.includes(needle.toLowerCase().replace(/^0x/, "")));
    }
  }
}

Deno.test("the target's hash is computed the way the contract computed it for a real review", async () => {
  // Review 600554, posted by the app wallet on Base in block 39822310. Its
  // transaction hash, in two halves: 0xaccd8a71bb5beedcfc30ff6101db3846 then
  // 879d88e706384cd166d3bdd8979ca589. These are the topics of its
  // ReviewCreated event, as the chain has them: the event, the author (the
  // app wallet's public address), the attestation hash and the subject.
  const realTopics = [
    bytes32(
      "bcba601f87e317f5f2e5d40544c705eb",
      "73096974a8f4836ca5c4cd8f012451d9",
    ),
    "0x" + "0".repeat(24) + "a5e60b3bcd4e9f1fe0f2d36027802dae184689f8",
    bytes32(
      "075c96a6c498401e48e24b0a6d49fb1f",
      "7a8ba98f470c3359581335adc5e79272",
    ),
    ZERO_TOPIC,
  ];
  await withWorld((world) => {
    assertEquals(
      world.caps.attestationHash("x.com", "1501997405755088900"),
      realTopics[2],
    );
    assertEquals(REVIEW_CREATED_TOPIC, realTopics[0]);
    return Promise.resolve();
  });
});

Deno.test("under both caps a review is posted, with the wallet's nonce, after reading a full day in slices", async () => {
  await withWorld(async (world) => {
    const { fake, caps } = world;
    const targetXId = world.addTarget("target_handle");
    // One short of each cap.
    fake.seed(targetXId, caps.MAX_REVIEWS_PER_TARGET_PER_DAY - 1, 10);
    fake.seed(
      randomDigits(),
      caps.MAX_REVIEWS_PER_DAY - caps.MAX_REVIEWS_PER_TARGET_PER_DAY,
      20_000,
    );
    const head = fake.head;

    const result = await postReview(world);
    assertEquals(result.status, 200);
    assertEquals(result.body.success, true);

    assertEquals(fake.events, ["counted", "simulated", "posted"]);
    assertEquals(fake.posted.length, 1);
    assertEquals(fake.posted[0].nonce, 93);
    assertEquals(fake.posted[0].args[5], {
      account: targetXId,
      service: "x.com",
    });

    // The slices cover the last 24 hours of blocks exactly once, each within
    // what a provider allows, and ask only for the wallet's own reviews.
    const slices = [...fake.logFilters].sort((a, b) =>
      a.fromBlock - b.fromBlock
    );
    assertEquals(slices[0].fromBlock, head - caps.CAP_WINDOW_BLOCKS + 1);
    assertEquals(slices.at(-1)?.toBlock, head);
    for (let i = 0; i < slices.length; i++) {
      assert(
        slices[i].toBlock - slices[i].fromBlock + 1 <= caps.LOG_CHUNK_BLOCKS,
      );
      if (i > 0) {
        assertEquals(slices[i].fromBlock, slices[i - 1].toBlock + 1);
      }
      assertEquals(slices[i].topics, [REVIEW_CREATED_TOPIC, WALLET_TOPIC]);
    }
    assert(slices.length > 1);

    await assertNothingAboutTheReviewer(world, [result]);
  });
});

Deno.test("at the per-target cap a review gets a 429 while another target still works", async () => {
  await withWorld(async (world) => {
    const { fake, caps } = world;
    const targetXId = world.addTarget("target_handle");
    const otherXId = world.addTarget("other_handle");
    fake.seed(targetXId, caps.MAX_REVIEWS_PER_TARGET_PER_DAY, 30_000);

    const refused = await postReview(world);
    assertEquals(refused.status, 429);
    assertEquals(refused.body, {
      error:
        "This profile has reached its limit of anonymous reviews for today. Please try again tomorrow.",
    });
    // Counted, then nothing: not simulated, not sent.
    assertEquals(fake.events, ["counted"]);
    assertEquals(fake.posted, []);

    const allowed = await postReview(world, "other_handle");
    assertEquals(allowed.status, 200);
    assertEquals(fake.posted.length, 1);
    assertEquals(fake.reviewsOf(otherXId), 1);
    assertEquals(
      fake.reviewsOf(targetXId),
      caps.MAX_REVIEWS_PER_TARGET_PER_DAY,
    );

    await assertNothingAboutTheReviewer(world, [refused, allowed]);
  });
});

Deno.test("at the wallet's daily cap every target gets a 429", async () => {
  await withWorld(async (world) => {
    const { fake, caps } = world;
    world.addTarget("target_handle");
    world.addTarget("other_handle");
    // Every past review is of a different account: no target is at its cap.
    for (let i = 0; i < caps.MAX_REVIEWS_PER_DAY; i++) {
      fake.seed(randomDigits(), 1, 1_000 + i * 1_500);
    }

    for (const handle of ["target_handle", "other_handle"]) {
      const result = await postReview(world, handle);
      assertEquals(result.status, 429);
      assertEquals(result.body, {
        error:
          "Anonymous reviews have reached today's limit. Please try again tomorrow.",
      });
    }
    assertEquals(fake.posted, []);
    assert(!fake.events.includes("simulated"));
  });
});

Deno.test("reviews older than 24 hours don't count", async () => {
  await withWorld(async (world) => {
    const { fake, caps } = world;
    const targetXId = world.addTarget("target_handle");
    // One block outside the window: enough of them to break both caps.
    fake.seed(
      targetXId,
      caps.MAX_REVIEWS_PER_TARGET_PER_DAY,
      caps.CAP_WINDOW_BLOCKS,
    );
    fake.seed(randomDigits(), caps.MAX_REVIEWS_PER_DAY, 3 * 43_200);

    const result = await postReview(world);
    assertEquals(result.status, 200);
    assertEquals(fake.posted.length, 1);
  });

  // The oldest block inside the window still counts.
  await withWorld(async (world) => {
    const { fake, caps } = world;
    const targetXId = world.addTarget("target_handle");
    fake.seed(
      targetXId,
      caps.MAX_REVIEWS_PER_TARGET_PER_DAY,
      caps.CAP_WINDOW_BLOCKS - 1,
    );

    const result = await postReview(world);
    assertEquals(result.status, 429);
    assertEquals(fake.posted, []);
  });
});

Deno.test("a count that fails or comes back partial gives a 503 and sends nothing", async () => {
  const UNAVAILABLE = {
    error:
      "Anonymous reviews are temporarily unavailable. Please try again later.",
  };
  const breakages: Record<string, (fake: FakeChain) => void> = {
    "one slice of the day fails": (fake) => {
      fake.breakLogs = (filter) =>
        filter.toBlock === fake.head ? new Error("rpc timeout") : undefined;
    },
    "the provider refuses the block range": (fake) => {
      fake.maxLogRange = 1_000;
    },
    "a slice answers with a log from outside it": (fake) => {
      fake.breakLogs = (filter) =>
        filter.toBlock === fake.head
          ? [{
            blockNumber: filter.fromBlock - 1,
            topics: [
              REVIEW_CREATED_TOPIC,
              WALLET_TOPIC,
              ZERO_TOPIC,
              ZERO_TOPIC,
            ],
          }]
          : undefined;
    },
    "a slice answers with another author's review": (fake) => {
      fake.breakLogs = (filter) =>
        filter.toBlock === fake.head
          ? [{
            blockNumber: filter.toBlock,
            topics: [REVIEW_CREATED_TOPIC, ZERO_TOPIC, ZERO_TOPIC, ZERO_TOPIC],
          }]
          : undefined;
    },
    "a slice answers with something that is not a list": (fake) => {
      fake.breakLogs = (filter) =>
        filter.toBlock === fake.head
          ? ({ error: "limit" } as unknown as FakeLog[])
          : undefined;
    },
    "the latest block cannot be read": (fake) => {
      fake.headUnreadable = true;
    },
    "blocks come faster than the window assumes, so it would not span a day": (
      fake,
    ) => {
      fake.blockSeconds = 1;
    },
  };

  for (const [label, breakIt] of Object.entries(breakages)) {
    await withWorld(async (world) => {
      world.addTarget("target_handle");
      breakIt(world.fake);

      const result = await postReview(world);
      assertEquals(result.status, 503, label);
      assertEquals(result.body, UNAVAILABLE, label);
      assertEquals(world.fake.posted, [], label);
      assert(!world.fake.events.includes("simulated"), label);
      await assertNothingAboutTheReviewer(world, [result]);
    });
  }

  // A contract with no provider to count from is refused the same way.
  await withWorld(async (world) => {
    const targetXId = world.addTarget("target_handle");
    const contract = world.fake.contract();
    world.chain.reviewChain.connect = () =>
      ({ ...contract, runner: null }) as unknown as ReturnType<
        typeof world.chain.reviewChain.connect
      >;
    const error = await assertRejects(
      () => world.chain.submitReview(reviewData(targetXId)),
      world.caps.ReviewCapError,
    );
    assertEquals(error.status, 503);
    assertEquals(world.fake.posted, []);
  });
});

Deno.test("a wallet transaction that is still pending gives a 503 and sends nothing", async () => {
  await withWorld(async (world) => {
    world.addTarget("target_handle");
    world.fake.pending = 1;

    const result = await postReview(world);
    assertEquals(result.status, 503);
    assertStringIncludes(result.body.error, "try again in a moment");
    assertEquals(world.fake.posted, []);
    assert(!world.fake.events.includes("simulated"));
  });
});

Deno.test("two simultaneous submissions for the last slot produce one post", async () => {
  await withWorld(async (world) => {
    const { fake, caps } = world;
    const targetXId = world.addTarget("target_handle");
    fake.seed(targetXId, caps.MAX_REVIEWS_PER_TARGET_PER_DAY - 1, 10);

    // Two different people, at the same moment.
    const results = await Promise.all([
      postReview(world, "target_handle", world.reviewerXId),
      postReview(world, "target_handle", world.addReviewer()),
    ]);

    // Both counted before either sent: this really was a race.
    assertEquals(fake.events.slice(0, 2), ["counted", "counted"]);
    assertEquals(fake.events.filter((e) => e === "posted").length, 1);
    assertEquals(fake.events.filter((e) => e === "refused").length, 1);

    assertEquals(results.map((r) => r.status).sort(), [200, 503]);
    const loser = results.find((r) => r.status === 503);
    assertEquals(loser?.body, {
      error:
        "Another review is being posted right now. Please try again in a moment.",
    });
    assertEquals(
      fake.reviewsOf(targetXId),
      caps.MAX_REVIEWS_PER_TARGET_PER_DAY,
    );

    // The loser tries again: the count now includes the winner's review.
    const retry = await postReview(world);
    assertEquals(retry.status, 429);
    assertEquals(
      fake.reviewsOf(targetXId),
      caps.MAX_REVIEWS_PER_TARGET_PER_DAY,
    );
    await assertNothingAboutTheReviewer(world, [results, retry]);
  });
});

Deno.test("two server instances that share no memory cannot both take the last slot", async () => {
  await withWorld(async (world) => {
    const { fake, caps } = world;
    const targetXId = randomDigits();
    fake.seed(targetXId, caps.MAX_REVIEWS_PER_TARGET_PER_DAY - 1, 10);
    // One short of the wallet's cap too, so both caps are on the line.
    fake.seed(
      randomDigits(),
      caps.MAX_REVIEWS_PER_DAY - caps.MAX_REVIEWS_PER_TARGET_PER_DAY,
      5_000,
    );

    // Two separately loaded copies of the module that posts: each has its
    // own state and its own connection. All they share is the public chain.
    const instances: Blockchain[] = [];
    for (const name of ["a", "b"]) {
      const specifier = `../utils/blockchain.ts?instance=${name}`;
      const instance: Blockchain = await import(specifier);
      instance.reviewChain.connect = () =>
        fake.contract() as unknown as ReturnType<
          typeof instance.reviewChain.connect
        >;
      instances.push(instance);
    }
    assert(instances[0] !== instances[1]);
    assert(instances[0].reviewChain !== instances[1].reviewChain);
    assert(instances[0].reviewChain !== world.chain.reviewChain);

    const outcomes = await Promise.allSettled(
      instances.map((instance) => instance.submitReview(reviewData(targetXId))),
    );

    assertEquals(fake.events.slice(0, 2), ["counted", "counted"]);
    assertEquals(outcomes.map((o) => o.status).sort(), [
      "fulfilled",
      "rejected",
    ]);
    const lost = outcomes.find((o) => o.status === "rejected") as
      | PromiseRejectedResult
      | undefined;
    assert(lost?.reason instanceof caps.ReviewCapError);
    assertEquals(lost.reason.reason, "busy");
    assertEquals(lost.reason.status, 503);
    assertEquals(fake.posted.length, 1);
    assertEquals(
      fake.reviewsOf(targetXId),
      caps.MAX_REVIEWS_PER_TARGET_PER_DAY,
    );

    // Whichever instance tries next recounts from the chain and is refused.
    for (const instance of instances) {
      const error = await assertRejects(
        () => instance.submitReview(reviewData(targetXId)),
        caps.ReviewCapError,
      );
      assertEquals(error.status, 429);
    }
    assertEquals(fake.posted.length, 1);
    assertEquals(fake.logs.length, caps.MAX_REVIEWS_PER_DAY);
  });
});

Deno.test("a transaction replaced while waiting for confirmation is reported as not posted", async () => {
  await withWorld(async (world) => {
    const targetXId = randomDigits();
    const contract = world.fake.contract();
    const addReview = Object.assign(
      (..._args: unknown[]) =>
        Promise.resolve({
          hash: "0xfake",
          wait: () =>
            Promise.reject(
              Object.assign(new Error("transaction was replaced"), {
                code: "TRANSACTION_REPLACED",
              }),
            ),
        }),
      { staticCall: contract.addReview.staticCall },
    );
    world.chain.reviewChain.connect = () =>
      ({ ...contract, addReview }) as unknown as ReturnType<
        typeof world.chain.reviewChain.connect
      >;

    const error = await assertRejects(
      () => world.chain.submitReview(reviewData(targetXId)),
      world.caps.ReviewCapError,
    );
    assertEquals(error.reason, "busy");
  });
});

Deno.test("the caps are named constants in one place and the existing per-reviewer limit is untouched", async () => {
  await withWorld(async (world) => {
    assertEquals(world.caps.MAX_REVIEWS_PER_TARGET_PER_DAY, 3);
    assertEquals(world.caps.MAX_REVIEWS_PER_DAY, 25);
    assertEquals(world.caps.CAP_WINDOW_SECONDS, 86_400);

    // The same person's fourth submission in five minutes is still refused
    // by the in-memory limit, before anything is asked of the chain.
    world.addTarget("target_handle");
    const sameReviewer = randomDigits();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      // Not in the fake Ethos directory: stopped at the reputation check.
      statuses.push(
        (await postReview(world, "target_handle", sameReviewer)).status,
      );
    }
    assertEquals(statuses, [403, 403, 403, 429]);
    assertEquals(world.fake.requests, []);
  });
});
