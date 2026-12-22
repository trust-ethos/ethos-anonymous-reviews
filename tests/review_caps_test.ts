// The daily caps on what the app wallet posts: per review target and in
// total, counted from the review contract's own list of the wallet's reviews
// and the time each was created.
//
// Nothing here leaves the process. The environment, fetch (the Ethos API) and
// the chain are replaced for the length of each test: the fake chain below
// keeps a nonce, a head block, a block time and the contract's public
// reviews, answers the same questions the real contract does (through a fake
// Multicall3, tests/fake_multicall.ts), and takes a "transaction" only when
// it carries the wallet's current nonce, as the real chain does. No
// transaction is ever built, signed or sent.
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "$std/assert/mod.ts";
import type { ReviewData } from "../utils/blockchain.ts";
import { createSecureSession, generateCSRFToken } from "../utils/security.ts";
import {
  answerAggregate3,
  type CallRequest,
  MULTICALL3,
  reverted,
} from "./fake_multicall.ts";

// utils/blockchain.ts and utils/review_caps.ts are loaded inside withWorld,
// never at the top of this file: the libraries behind them read the
// environment as they load, which the test task does not allow until
// Deno.env.get has been replaced.
type Blockchain = typeof import("../utils/blockchain.ts");
type Caps = typeof import("../utils/review_caps.ts");
type Ethers = typeof import("ethers").ethers;

type Post = (req: Request) => Response | Promise<Response>;

/** A made-up wallet address. Nothing is ever signed for it. */
const WALLET = "0x" + "ab".repeat(20);
/** Someone else who posts reviews on the same contract. */
const STRANGER = "0x" + "cd".repeat(20);
/** The review contract's public address on Base (utils/blockchain.ts). */
const REVIEW_CONTRACT = "0x6D3A8Fd5cF89f9a429BFaDFd970968F646AFF325";
/** The two public getters the count reads, from EthosReview.sol. */
const REVIEW_GETTERS = [
  "function reviewIdsByAuthorAddress(address, uint256) view returns (uint256)",
  "function reviews(uint256) view returns (bool archived, uint8 score, address author, address subject, uint256 reviewId, uint256 createdAt, string comment, string metadata, tuple(string account, string service) attestationDetails)",
];

const MINUTE = 60;
const HOUR = 60 * MINUTE;

// The harness below replaces setTimeout; the fake chain keeps the real one so
// its answers take a moment to arrive, as a network's do. Without that, one
// submission would run from start to finish before the next one began.
const realSetTimeout = globalThis.setTimeout;
function networkDelay(): Promise<void> {
  return new Promise((resolve) => realSetTimeout(resolve, 5));
}

interface FakeReview {
  block: number;
  author: string;
  account: string;
  archived: boolean;
}

/** The public chain, as far as the caps can see it. */
class FakeChain {
  head = 60_000_000;
  headTimeMs = Math.floor(Date.now() / 1000) * 1000;
  /** Base today: a block every 200 ms. Tests also run it at 2 seconds. */
  blockMs = 200;
  nonce = 93;
  /** Transactions from the wallet that are sent but not yet in a block. */
  pending = 0;
  /** Every review on the contract, the wallet's and other people's. */
  reviews: FakeReview[] = [];
  headUnreadable = false;
  nonceUnreadable = false;
  /**
   * How many blocks the node that answers every numbered read is behind the
   * one that answers "latest": it has no block newer than head - lag.
   */
  lag = 0;
  /** True when the lagging node answers the pending nonce as well. */
  pendingFromLaggingNode = false;
  /**
   * How many more blocks are made straight after a review is posted. Enough
   * by default for the next count's pinned block to hold the review, as it
   * does two seconds later: most tests that post twice are about the count,
   * not about those two seconds. The tests that are set it to 0.
   */
  blocksAfterPost = 10;
  /**
   * Set to make the nonce read at a numbered block fail; `read` counts those
   * reads from 1.
   */
  breakNonce?: (read: number) => Error | undefined;
  /** How many nonces have been asked for at a numbered block. */
  nonceReads = 0;
  /**
   * Set to make an eth_call fail or lie. `read` counts the count's eth_calls
   * from 1; `honest` is what the chain would have answered.
   */
  breakCall?: (
    read: number,
    honest: string,
    tx: CallRequest,
  ) => unknown;
  /** Set to change a review as the contract returns it. */
  tamper?: (review: unknown[]) => void;

  /** Everything any code asked of the chain or sent to it. */
  requests: unknown[] = [];
  /** How many eth_calls have been made. */
  calls = 0;
  /** How many times the id list was asked for a place past its end. */
  pastTheEnd = 0;
  /** How many reviews were read in full. */
  reviewsRead = 0;
  /** "counted", "simulated", "posted" and "refused", in the order they happened. */
  events: string[] = [];
  posted: Array<{ args: unknown[]; nonce: unknown }> = [];

  constructor(private readonly ethers: Ethers) {}

  /** The Unix time of a block, in whole seconds as the chain has it. */
  timeOf(block: number): number {
    return Math.floor(
      (this.headTimeMs - (this.head - block) * this.blockMs) / 1000,
    );
  }

  /** Adds `count` past reviews of an X account, `secondsAgo` before the head. */
  seed(
    account: string,
    count: number,
    secondsAgo: number,
    options: { author?: string; archived?: boolean } = {},
  ) {
    for (let i = 0; i < count; i++) {
      this.reviews.push({
        block: this.head - Math.round(secondsAgo * 1000 / this.blockMs),
        author: options.author ?? WALLET,
        account,
        archived: options.archived ?? false,
      });
    }
  }

  reviewsOf(account: string): number {
    return this.reviews.filter((review) =>
      review.author === WALLET && review.account === account
    ).length;
  }

  /** The wallet's nonce as of `block`: each review it posted since took one. */
  nonceAt(block: number): number {
    return this.nonce -
      this.reviews.filter((review) =>
        review.author === WALLET && review.block > block
      ).length;
  }

  /** Lets `blocks` more blocks be made, with nothing of the wallet's in them. */
  pass(blocks: number) {
    this.head += blocks;
    this.headTimeMs += blocks * this.blockMs;
  }

  /** The contract's reviews as of `block`, oldest first, with their ids. */
  private at(block: number) {
    return this.reviews
      .filter((review) => review.block <= block)
      .sort((a, b) => a.block - b.block)
      .map((review, i) => ({ ...review, id: 600_000n + BigInt(i) }));
  }

  /** What the review contract answers at `block`; null is a revert. */
  private answer(block: number, target: string, callData: string) {
    if (target.toLowerCase() !== REVIEW_CONTRACT.toLowerCase()) return null;
    const getters = new this.ethers.Interface(REVIEW_GETTERS);
    const call = getters.parseTransaction({ data: callData });
    const reviews = this.at(block);
    if (call?.name === "reviewIdsByAuthorAddress") {
      const mine = reviews.filter((review) =>
        review.author.toLowerCase() === String(call.args[0]).toLowerCase()
      );
      const place = Number(call.args[1]);
      if (place >= mine.length) {
        this.pastTheEnd++;
        return null;
      }
      return getters.encodeFunctionResult(call.name, [mine[place].id]);
    }
    if (call?.name === "reviews") {
      this.reviewsRead++;
      const review = reviews.find((r) => r.id === call.args[0]);
      const row: unknown[] = review
        ? [
          review.archived,
          2,
          review.author,
          this.ethers.ZeroAddress,
          review.id,
          this.timeOf(review.block),
          "An earlier title",
          JSON.stringify({ description: "An earlier description." }),
          [review.account, "x.com"],
        ]
        // A mapping answers zeros for an id it does not have.
        : [
          false,
          0,
          this.ethers.ZeroAddress,
          this.ethers.ZeroAddress,
          0,
          0,
          "",
          "",
          ["", ""],
        ];
      this.tamper?.(row);
      return getters.encodeFunctionResult(call.name, row);
    }
    return null;
  }

  reader() {
    return {
      getBlock: (tag: number | "latest") => {
        this.requests.push(["getBlock", tag]);
        if (this.headUnreadable) {
          // Words a node could use; a failed read of "latest" is never
          // taken to mean a block is missing.
          return Promise.reject(new Error("rpc is down: block not found"));
        }
        // The newest block comes from a node that has it. A node asked for
        // a block number it does not have answers null.
        const number = tag === "latest" ? this.head : tag;
        if (tag !== "latest" && tag > this.head - this.lag) {
          return Promise.resolve(null);
        }
        return Promise.resolve({ number, timestamp: this.timeOf(number) });
      },
      getTransactionCount: (address: string, tag: number | "pending") => {
        this.requests.push(["getTransactionCount", address, tag]);
        if (this.nonceUnreadable) {
          return Promise.reject(new Error("rpc is down"));
        }
        if (tag === "pending") {
          return Promise.resolve(
            this.pendingFromLaggingNode
              ? this.nonceAt(this.head - this.lag)
              : this.nonce + this.pending,
          );
        }
        const broken = this.breakNonce?.(++this.nonceReads);
        if (broken) return Promise.reject(broken);
        if (tag > this.head - this.lag) {
          return Promise.reject(new Error(`block not found: 0x${tag.toString(16)}`));
        }
        this.events.push("counted");
        return Promise.resolve(this.nonceAt(tag));
      },
      call: async (tx: CallRequest) => {
        this.requests.push(["call", tx]);
        const read = ++this.calls;
        // Answered from the chain as it was at the block that was asked for,
        // whatever has been posted since.
        const block = {
          number: tx.blockTag,
          timestamp: this.timeOf(tx.blockTag),
        };
        await networkDelay();
        if (tx.blockTag > this.head - this.lag) throw new Error("unknown block");
        const honest = await answerAggregate3(
          tx,
          block,
          (target, callData) => this.answer(tx.blockTag, target, callData),
        );
        const broken = this.breakCall?.(read, honest, tx);
        if (broken instanceof Error) throw broken;
        return (broken ?? honest) as string;
      },
    };
  }

  /** The requests the count made: everything before the simulation. */
  countReads(): unknown[] {
    const end = this.requests.findIndex((request) =>
      (request as unknown[])[0] === "simulate"
    );
    return end === -1 ? this.requests : this.requests.slice(0, end);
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
      this.headTimeMs += this.blockMs;
      this.reviews.push({
        block: this.head,
        author: WALLET,
        account: target.account,
        archived: false,
      });
      this.posted.push({ args, nonce });
      this.events.push("posted");
      this.pass(this.blocksAfterPost);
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
  let ethers: Ethers;
  try {
    chain = await import("../utils/blockchain.ts");
    caps = await import("../utils/review_caps.ts");
    ethers = (await import("ethers")).ethers;
  } catch (error) {
    Deno.env.get = real.envGet;
    throw error;
  }
  const realConnect = chain.reviewChain.connect;
  const fake = new FakeChain(ethers);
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
  // The CSRF and nonce stores schedule hour-long clean-ups; skip them. The
  // count's short pause before it tries again is left to run.
  globalThis.setTimeout =
    ((...args: Parameters<typeof setTimeout>) =>
      Number(args[1]) >= MINUTE * 1000
        ? 0
        : real.setTimeout(...args)) as unknown as typeof setTimeout;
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

const UNAVAILABLE = {
  error:
    "Anonymous reviews are temporarily unavailable. Please try again later.",
};

// Base makes a block every 200 ms today and made one every 2 seconds before.
const BLOCK_TIMES_MS = [200, 2_000];

Deno.test("under both caps a review is posted with the wallet's nonce, at 200 ms blocks and at 2-second blocks, in 6 reads", async () => {
  for (const blockMs of BLOCK_TIMES_MS) {
    await withWorld(async (world) => {
      const { fake, caps } = world;
      fake.blockMs = blockMs;
      const targetXId = world.addTarget("target_handle");
      // One short of each cap, most of them many hours back: 20 hours is
      // 360,000 blocks at 200 ms.
      fake.seed(targetXId, caps.MAX_REVIEWS_PER_TARGET_PER_DAY - 1, 20 * HOUR);
      fake.seed(
        randomDigits(),
        caps.MAX_REVIEWS_PER_DAY - caps.MAX_REVIEWS_PER_TARGET_PER_DAY,
        11 * HOUR,
      );
      // Older reviews, as the wallet really has: 84 in all, 93 transactions.
      fake.seed(randomDigits(), 60, 40 * 24 * HOUR);
      // Other people's reviews in between are not the wallet's to count.
      fake.seed(targetXId, 40, 5 * HOUR, { author: STRANGER });
      const pinned = fake.head - caps.PINNED_BLOCKS_BEHIND;

      const result = await postReview(world);
      assertEquals(result.status, 200, `${blockMs} ms blocks`);
      assertEquals(result.body.success, true);

      assertEquals(fake.events, ["counted", "simulated", "posted"]);
      assertEquals(fake.posted.length, 1);
      assertEquals(fake.posted[0].nonce, 93);
      assertEquals(fake.posted[0].args[5], {
        account: targetXId,
        service: "x.com",
      });

      // The whole count: the latest block, the pinned block, the nonce twice,
      // one read to find the end of the wallet's list and one for the
      // reviews. Every contract read is at the pinned block the nonce was
      // read at, ten behind the latest.
      const reads = fake.countReads() as Array<[string, ...unknown[]]>;
      assertEquals(reads.map(([kind]) => kind), [
        "getBlock",
        "getBlock",
        "getTransactionCount",
        "getTransactionCount",
        "call",
        "call",
      ]);
      assert(reads.length <= caps.MAX_READS_PER_ATTEMPT);
      for (const [kind, tx] of reads) {
        if (kind !== "call") continue;
        assertEquals((tx as CallRequest).to, MULTICALL3);
        assertEquals((tx as CallRequest).blockTag, pinned);
      }
      assertEquals(reads[0][1], "latest");
      assertEquals(reads[1][1], pinned);
      assertEquals(reads[2][2], pinned);
      assertEquals(reads[3][2], "pending");
      // Never more reviews than the wallet's cap, and none of the stranger's.
      assert(fake.reviewsRead <= caps.MAX_REVIEWS_PER_DAY);

      await assertNothingAboutTheReviewer(world, [result]);
    });
  }
});

Deno.test("the 4th review of one target in 24 hours gets a 429 while another target still works", async () => {
  for (const blockMs of BLOCK_TIMES_MS) {
    await withWorld(async (world) => {
      const { fake, caps } = world;
      fake.blockMs = blockMs;
      const targetXId = world.addTarget("target_handle");
      const otherXId = world.addTarget("other_handle");
      fake.seed(targetXId, caps.MAX_REVIEWS_PER_TARGET_PER_DAY, 16 * HOUR);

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
  }
});

Deno.test("the 26th review from the wallet in 24 hours gets a 429 for every target", async () => {
  await withWorld(async (world) => {
    const { fake, caps } = world;
    world.addTarget("target_handle");
    world.addTarget("other_handle");
    // Every past review is of a different account: no target is at its cap.
    for (let i = 0; i < caps.MAX_REVIEWS_PER_DAY; i++) {
      fake.seed(randomDigits(), 1, 10 * MINUTE + i * 50 * MINUTE);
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
    assert(fake.countReads().length <= 2 * caps.MAX_READS_PER_ATTEMPT);
  });

  // One fewer and the 25th goes through.
  await withWorld(async (world) => {
    const { fake, caps } = world;
    world.addTarget("target_handle");
    for (let i = 0; i < caps.MAX_REVIEWS_PER_DAY - 1; i++) {
      fake.seed(randomDigits(), 1, 10 * MINUTE + i * 50 * MINUTE);
    }
    assertEquals((await postReview(world)).status, 200);
    assertEquals(fake.posted.length, 1);
  });
});

Deno.test("a review 23 h 59 min old counts and one just over 24 hours old doesn't, by the pinned block's clock", async () => {
  for (const blockMs of BLOCK_TIMES_MS) {
    // The seeds are placed from the latest block; the day is measured from
    // the pinned block, which is this many seconds older.
    const behind = 10 * blockMs / 1000;
    // Just over 24 hours: enough of them to break both caps, none counts.
    await withWorld(async (world) => {
      const { fake, caps } = world;
      fake.blockMs = blockMs;
      const targetXId = world.addTarget("target_handle");
      fake.seed(randomDigits(), caps.MAX_REVIEWS_PER_DAY, 3 * 24 * HOUR);
      fake.seed(
        targetXId,
        caps.MAX_REVIEWS_PER_TARGET_PER_DAY,
        24 * HOUR + 2 + behind,
      );

      const result = await postReview(world);
      assertEquals(result.status, 200, `${blockMs} ms blocks`);
      assertEquals(fake.posted.length, 1);
      // The walk back stopped there: only the newest 25 were ever read.
      assertEquals(fake.reviewsRead, caps.MAX_REVIEWS_PER_DAY);
    });

    // 23 hours 59 minutes: every one of them counts.
    await withWorld(async (world) => {
      const { fake, caps } = world;
      fake.blockMs = blockMs;
      const targetXId = world.addTarget("target_handle");
      fake.seed(
        targetXId,
        caps.MAX_REVIEWS_PER_TARGET_PER_DAY,
        23 * HOUR + 59 * MINUTE + behind,
      );

      const result = await postReview(world);
      assertEquals(result.status, 429, `${blockMs} ms blocks`);
      assertEquals(fake.posted, []);
    });

    // More than 24 hours before the latest block, less than 24 hours before
    // the pinned one: they count. The day ends at the pinned block's own
    // timestamp, not the latest block's and not a number of blocks back.
    await withWorld(async (world) => {
      const { fake, caps } = world;
      fake.blockMs = blockMs;
      assertEquals(caps.PINNED_BLOCKS_BEHIND * blockMs / 1000, behind);
      const targetXId = world.addTarget("target_handle");
      fake.seed(targetXId, caps.MAX_REVIEWS_PER_TARGET_PER_DAY, 24 * HOUR + 1);
      const seeded = fake.reviews[0].block;
      const pinned = fake.head - caps.PINNED_BLOCKS_BEHIND;
      assert(fake.timeOf(fake.head) - fake.timeOf(seeded) > 24 * HOUR);
      assert(fake.timeOf(pinned) - fake.timeOf(seeded) < 24 * HOUR);

      const result = await postReview(world);
      assertEquals(result.status, 429, `${blockMs} ms blocks`);
      assertEquals(fake.posted, []);
    });

    // Two inside the day and one outside: under the cap of three.
    await withWorld(async (world) => {
      const { fake } = world;
      fake.blockMs = blockMs;
      const targetXId = world.addTarget("target_handle");
      fake.seed(targetXId, 1, 24 * HOUR + 2 + behind);
      fake.seed(targetXId, 2, 23 * HOUR + 59 * MINUTE + behind);

      assertEquals((await postReview(world)).status, 200);
    });
  }
});

Deno.test("an archived review still counts", async () => {
  await withWorld(async (world) => {
    const { fake, caps } = world;
    const targetXId = world.addTarget("target_handle");
    fake.seed(targetXId, caps.MAX_REVIEWS_PER_TARGET_PER_DAY - 1, 2 * HOUR);
    fake.seed(targetXId, 1, HOUR, { archived: true });

    assertEquals((await postReview(world)).status, 429);
    assertEquals(fake.posted, []);
  });
});

Deno.test("a wallet with no earlier reviews can post", async () => {
  // A wallet that has never sent anything, and one that has sent
  // transactions but no review.
  for (const nonce of [0, 7]) {
    await withWorld(async (world) => {
      const { fake } = world;
      fake.nonce = nonce;
      world.addTarget("target_handle");
      fake.seed(randomDigits(), 30, HOUR, { author: STRANGER });

      const result = await postReview(world);
      assertEquals(result.status, 200);
      assertEquals(fake.posted.length, 1);
      assertEquals(fake.posted[0].nonce, nonce);
      // Latest block, pinned block, nonce twice, and one read that found the
      // list empty.
      assertEquals(fake.countReads().length, 5);
      assertEquals(fake.reviewsRead, 0);
      assert(fake.pastTheEnd > 0);
    });
  }
});

Deno.test("an index past the end of the wallet's list is the end of the list, not a failure", async () => {
  await withWorld(async (world) => {
    const { fake, caps } = world;
    const targetXId = world.addTarget("target_handle");
    // 90 reviews over the wallet's life, 93 transactions: the three places
    // above the last review revert when asked for.
    fake.seed(randomDigits(), 88, 30 * 24 * HOUR);
    fake.seed(targetXId, caps.MAX_REVIEWS_PER_TARGET_PER_DAY - 1, HOUR);

    const result = await postReview(world);
    assertEquals(result.status, 200);
    assertEquals(fake.pastTheEnd, 4);
    assertEquals(fake.reviewsRead, caps.MAX_REVIEWS_PER_DAY);
    assertEquals(fake.countReads().length, 6);

    // And the count it led to was exact: the next one is the 4th.
    const next = await postReview(world);
    assertEquals(next.status, 429);
  });
});

Deno.test("the count never makes more than MAX_READS_PER_ATTEMPT requests in one attempt, however long the wallet's history", async () => {
  // The wallet's nonce is far above its number of reviews, so the end of the
  // list has to be searched for.
  for (const [nonce, reviews] of [[150, 40], [1_000, 3], [30_000, 290]]) {
    await withWorld(async (world) => {
      const { fake, caps } = world;
      fake.nonce = nonce;
      const targetXId = world.addTarget("target_handle");
      fake.seed(randomDigits(), reviews - 2, 9 * 24 * HOUR);
      fake.seed(targetXId, 2, HOUR);

      const result = await postReview(world);
      assertEquals(result.status, 200, `nonce ${nonce}`);
      const reads = fake.countReads().length;
      assert(reads > 5, `nonce ${nonce}: ${reads} reads`);
      assert(
        reads <= caps.MAX_READS_PER_ATTEMPT,
        `nonce ${nonce}: ${reads} reads`,
      );
      assert(fake.reviewsRead <= caps.MAX_REVIEWS_PER_DAY);

      // The count was right: one more of this target is the 4th.
      assertEquals((await postReview(world)).status, 429);
    });
  }

  // Too long a history to search within the limit: refused, not guessed.
  await withWorld(async (world) => {
    const { fake, caps } = world;
    fake.nonce = 5_000_000;
    world.addTarget("target_handle");
    fake.seed(randomDigits(), 10, HOUR);

    const result = await postReview(world);
    assertEquals(result.status, 503);
    assertEquals(result.body, UNAVAILABLE);
    assertEquals(fake.posted, []);
    assert(fake.countReads().length <= caps.MAX_READS_PER_ATTEMPT);
  });
});

Deno.test("an RPC error, a rate-limit answer or a malformed answer at any read gives a 503 and sends nothing", async () => {
  // What ethers throws for an HTTP 429, and for a JSON-RPC error answered to
  // an eth_call: the second is reported as a revert with no data.
  const http429 = () =>
    Object.assign(new Error("server response 429"), { code: "SERVER_ERROR" });
  const rpcRateLimit = () =>
    Object.assign(new Error("missing revert data"), {
      code: "CALL_EXCEPTION",
      data: null,
      info: { error: { code: -32016, message: "over rate limit" } },
    });

  const breakages: Record<string, (fake: FakeChain) => void> = {
    "the latest block cannot be read": (fake) => {
      fake.headUnreadable = true;
    },
    "the nonce cannot be read": (fake) => {
      fake.nonceUnreadable = true;
    },
    "the wallet has more reviews than transactions": (fake) => {
      fake.nonce = 2;
    },
    "a review comes back with another author": (fake) => {
      fake.tamper = (review) => review[2] = STRANGER;
    },
    "a review comes back with another id": (fake) => {
      fake.tamper = (review) => review[4] = 1n;
    },
    "a review comes back with no creation time": (fake) => {
      fake.tamper = (review) => review[5] = 0;
    },
    "a review comes back dated after the head block": (fake) => {
      fake.tamper = (review) => review[5] = fake.timeOf(fake.head) + 60;
    },
  };
  // The two contract reads: finding the end of the list, then the reviews.
  for (const read of [1, 2]) {
    const at = (answer: (honest: string) => unknown) => (fake: FakeChain) => {
      fake.breakCall = (n, honest) => n === read ? answer(honest) : undefined;
    };
    Object.assign(breakages, {
      [`read ${read} times out`]: at(() => new Error("rpc timeout")),
      [`read ${read} gets an HTTP 429`]: at(http429),
      [`read ${read} gets a JSON-RPC rate-limit error`]: at(rpcRateLimit),
      // A revert that arrives as an error is a failure too: only a revert
      // reported inside a successful answer is the end of the list.
      [`read ${read} is reverted as a whole`]: at(reverted),
      [`read ${read} answers nothing`]: at(() => "0x"),
      [`read ${read} answers something that is not data`]: at(() => ({
        error: "limit",
      })),
      [`read ${read} answers half an answer`]: at((honest) =>
        honest.slice(0, 2 + (honest.length - 2) / 2)
      ),
      [`read ${read} answers zeros`]: at(() => "0x" + "00".repeat(64)),
    });
  }
  Object.assign(breakages, {
    "the reviews are answered from another block": (fake: FakeChain) => {
      fake.breakCall = (n, _honest, tx) =>
        n === 2
          ? answerAggregate3(
            tx,
            { number: tx.blockTag - 1, timestamp: fake.timeOf(tx.blockTag) },
            () => null,
          )
          : undefined;
    },
    "the list is answered with a gap in it": (fake: FakeChain) => {
      // Every other place reverts, as if those reads had failed.
      let asked = 0;
      fake.breakCall = (n, _honest, tx) =>
        n === 1
          ? answerAggregate3(
            tx,
            { number: tx.blockTag, timestamp: fake.timeOf(tx.blockTag) },
            () => asked++ % 2 ? null : "0x" + "00".repeat(31) + "07",
          )
          : undefined;
    },
  });

  for (const [label, breakIt] of Object.entries(breakages)) {
    await withWorld(async (world) => {
      const targetXId = world.addTarget("target_handle");
      world.fake.nonce = 5;
      world.fake.seed(targetXId, 1, 2 * HOUR);
      world.fake.seed(randomDigits(), 2, HOUR);
      breakIt(world.fake);

      const result = await postReview(world);
      assertEquals(result.status, 503, label);
      assertEquals(result.body, UNAVAILABLE, label);
      assertEquals(world.fake.posted, [], label);
      assert(!world.fake.events.includes("simulated"), label);
      assert(
        world.fake.countReads().length <= world.caps.MAX_READS_PER_ATTEMPT,
        label,
      );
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

// What ethers 6.13.2 makes of a node's "block not found": for a nonce read,
// UNKNOWN_ERROR with the node's words in error.error; for an eth_call, a
// revert with no data and the node's words in error.info.error.
const noBlockForNonce = () =>
  Object.assign(new Error("could not coalesce error"), {
    code: "UNKNOWN_ERROR",
    error: { code: -32000, message: "block not found: 0x4674a2c" },
  });
const noBlockForCall = (words = "block not found: 0x4674a2c") =>
  Object.assign(new Error("missing revert data"), {
    code: "CALL_EXCEPTION",
    data: null,
    info: { error: { code: -32000, message: words } },
  });

Deno.test("a node that doesn't have the block yet: the count is taken again and the review is posted", async () => {
  const lags: Record<string, (fake: FakeChain) => void> = {
    "the nonce read": (fake) => {
      fake.breakNonce = (read) => read === 1 ? noBlockForNonce() : undefined;
    },
    "the first contract read": (fake) => {
      fake.breakCall = (read) => read === 1 ? noBlockForCall() : undefined;
    },
    "the reviews read ('header not found')": (fake) => {
      fake.breakCall = (read) =>
        read === 2 ? noBlockForCall("header not found") : undefined;
    },
    "two reads in a row": (fake) => {
      fake.breakNonce = (read) => read === 1 ? noBlockForNonce() : undefined;
      fake.breakCall = (read) =>
        read === 1 ? noBlockForCall("unknown block") : undefined;
    },
  };
  for (const [label, lag] of Object.entries(lags)) {
    await withWorld(async (world) => {
      const { fake, caps } = world;
      const targetXId = world.addTarget("target_handle");
      fake.nonce = 5;
      fake.seed(targetXId, 2, 2 * HOUR);
      lag(fake);

      const result = await postReview(world);
      assertEquals(result.status, 200, label);
      assertEquals(fake.posted.length, 1, label);
      assertEquals(fake.posted[0].nonce, 5, label);
      assertEquals(fake.reviewsOf(targetXId), 3, label);
      assertEquals(sends(world), 1, label);
      assert(fake.countReads().length <= caps.MAX_COUNT_READS, label);
      // Nothing was logged as unavailable, and nothing about the reviewer.
      assert(
        !world.logs.some((line) => line.includes("count unavailable")),
        label,
      );
      await assertNothingAboutTheReviewer(world, [result]);

      // The same count again finds the review just posted: at the cap.
      fake.breakNonce = undefined;
      fake.breakCall = undefined;
      assertEquals((await postReview(world)).status, 429, label);
    });
  }
});

Deno.test("a node that never has the block: 503 after 3 attempts, nothing simulated or sent", async () => {
  const lags: Record<string, (fake: FakeChain) => void> = {
    "the nonce read": (fake) => {
      fake.breakNonce = noBlockForNonce;
    },
    "every contract read": (fake) => {
      fake.breakCall = () => noBlockForCall();
    },
  };
  for (const [label, lag] of Object.entries(lags)) {
    await withWorld(async (world) => {
      const { fake, caps } = world;
      const targetXId = world.addTarget("target_handle");
      fake.nonce = 5;
      fake.seed(targetXId, 1, 2 * HOUR);
      lag(fake);

      const started = performance.now();
      const result = await postReview(world);
      assertEquals(result.status, 503, label);
      assertEquals(result.body, UNAVAILABLE, label);
      assert(performance.now() - started < 2000, label);
      assertEquals(
        fake.requests.filter((request) =>
          (request as unknown[])[0] === "getBlock" &&
          (request as unknown[])[1] === "latest"
        ).length,
        caps.MAX_COUNT_ATTEMPTS,
        label,
      );
      assert(fake.requests.length <= caps.MAX_COUNT_READS, label);
      assertEquals(fake.posted, [], label);
      assertEquals(sends(world), 0, label);
      assert(!fake.events.includes("simulated"), label);
      // One log line, with the step and the error's code only.
      const lines = world.logs.filter((line) =>
        line.includes("Review cap count unavailable")
      );
      assertEquals(lines.length, 1, label);
      assert(
        !world.logs.some((line) => line.includes("block not found")),
        label,
      );
      await assertNothingAboutTheReviewer(world, [result]);
    });
  }
});

Deno.test("a review that lands while the count waits to try again is counted, and one still on its way answers busy", async () => {
  // The node lacks the block for the first attempt's reviews read. Before
  // the second attempt, another server's review of the same target lands.
  // `blocksAfter` more blocks are made before the second attempt begins.
  const landsBetween = (
    fake: FakeChain,
    targetXId: string,
    blocksAfter: number,
  ) => {
    fake.breakCall = (read) => {
      if (read !== 2) return undefined;
      fake.nonce++;
      fake.pass(1);
      fake.reviews.push({
        block: fake.head,
        author: WALLET,
        account: targetXId,
        archived: false,
      });
      fake.pass(blocksAfter);
      return noBlockForCall();
    };
  };

  // The second attempt's pinned block is older than the review that landed:
  // its count would be one short. The pending nonce is ahead of the pinned
  // block's, so the answer is busy, whether or not the review would have
  // been within the cap. Nothing is simulated or sent.
  for (const earlier of [1, 2]) {
    await withWorld(async (world) => {
      const { fake, caps } = world;
      const targetXId = world.addTarget("target_handle");
      fake.nonce = 5;
      fake.seed(targetXId, earlier, 2 * HOUR);
      landsBetween(fake, targetXId, caps.PINNED_BLOCKS_BEHIND - 2);
      const first = fake.head - caps.PINNED_BLOCKS_BEHIND;

      const result = await postReview(world);
      assertEquals(result.status, 503);
      assertStringIncludes(
        JSON.stringify(result.body),
        "Another review is being posted right now",
      );
      assertEquals(fake.posted, []);
      assertEquals(sends(world), 0);
      assert(!fake.events.includes("simulated"));
      // The second attempt stopped at its nonces: no contract read.
      const blocks = fake.requests.filter((request) =>
        (request as unknown[])[0] === "call"
      ).map((request) => (request as [string, CallRequest])[1].blockTag);
      assertEquals(blocks, [first, first]);
    });
  }

  // It was the target's third of the day: the second attempt sees it at its
  // own block and refuses. Nothing of the first attempt is used.
  await withWorld(async (world) => {
    const { fake } = world;
    const targetXId = world.addTarget("target_handle");
    fake.nonce = 5;
    fake.seed(targetXId, 2, 2 * HOUR);
    landsBetween(fake, targetXId, world.caps.PINNED_BLOCKS_BEHIND);
    const first = fake.head - world.caps.PINNED_BLOCKS_BEHIND;

    const result = await postReview(world);
    assertEquals(result.status, 429);
    assertEquals(fake.posted, []);
    assert(!fake.events.includes("simulated"));
    const blocks = fake.requests.filter((request) =>
      (request as unknown[])[0] === "call"
    ).map((request) => (request as [string, CallRequest])[1].blockTag);
    const second = first + 1 + world.caps.PINNED_BLOCKS_BEHIND;
    assertEquals(blocks, [first, first, second, second]);
  });

  // Under the cap, the review is sent with the nonce of the second attempt's
  // block (6), never the first attempt's (5).
  await withWorld(async (world) => {
    const { fake } = world;
    const targetXId = world.addTarget("target_handle");
    fake.nonce = 5;
    fake.seed(targetXId, 1, 2 * HOUR);
    landsBetween(fake, targetXId, world.caps.PINNED_BLOCKS_BEHIND);

    const result = await postReview(world);
    assertEquals(result.status, 200);
    assertEquals(fake.posted.length, 1);
    assertEquals(fake.posted[0].nonce, 6);
    assertEquals(fake.reviewsOf(targetXId), 3);
  });

  // A transaction sent after the pinned block and not yet in one: busy.
  await withWorld(async (world) => {
    const { fake } = world;
    const targetXId = world.addTarget("target_handle");
    fake.nonce = 5;
    fake.seed(targetXId, 1, 2 * HOUR);
    fake.breakCall = (read) => {
      if (read !== 2) return undefined;
      fake.pending = 1;
      return noBlockForCall();
    };

    const result = await postReview(world);
    assertEquals(result.status, 503);
    assertStringIncludes(result.body.error, "try again in a moment");
    assertEquals(fake.posted, []);
    assert(!fake.events.includes("simulated"));
  });
});

Deno.test("only a missing block is taken again: a rate limit, a revert, a bad answer, a cap and 'busy' are answered at once", async () => {
  const attempts = (fake: FakeChain) =>
    fake.requests.filter((request) =>
      (request as unknown[])[0] === "getBlock" &&
      (request as unknown[])[1] === "latest"
    ).length;
  const once: Record<string, [(fake: FakeChain) => void, number]> = {
    "a rate limit in the JSON body of the nonce read": [(fake) => {
      fake.breakNonce = () =>
        Object.assign(new Error("could not coalesce error"), {
          code: "UNKNOWN_ERROR",
          error: { code: -32016, message: "over rate limit" },
        });
    }, 503],
    "a rate limit in the JSON body of a contract read": [(fake) => {
      fake.breakCall = () =>
        Object.assign(new Error("missing revert data"), {
          code: "CALL_EXCEPTION",
          data: null,
          info: { error: { code: -32016, message: "over rate limit" } },
        });
    }, 503],
    "an HTTP 429": [(fake) => {
      fake.breakCall = () =>
        Object.assign(new Error("server response 429"), {
          code: "SERVER_ERROR",
        });
    }, 503],
    "a read reverted as a whole": [(fake) => {
      fake.breakCall = reverted;
    }, 503],
    // The contract's own words, however they read, are not the node's.
    "a revert whose reason is 'block not found'": [(fake) => {
      fake.breakCall = () =>
        Object.assign(new Error('execution reverted: "block not found"'), {
          code: "CALL_EXCEPTION",
          data: "0x08c379a0",
          reason: "block not found",
          info: { error: { code: 3, message: "block not found" } },
        });
    }, 503],
    "the latest block itself cannot be read ('block not found')": [(fake) => {
      fake.headUnreadable = true;
    }, 503],
    "an answer taken at another block": [(fake) => {
      fake.breakCall = (_read, _honest, tx) =>
        answerAggregate3(
          tx,
          { number: tx.blockTag - 1, timestamp: fake.timeOf(tx.blockTag) },
          () => null,
        );
    }, 503],
    "a review that is not the wallet's ('unknown block' as its account)": [
      (fake) => {
        fake.tamper = (review) => {
          review[2] = STRANGER;
          review[8] = ["unknown block", "x.com"];
        };
      },
      503,
    ],
    "a pending transaction (busy)": [(fake) => {
      fake.pending = 1;
    }, 503],
    "the target's cap": [(fake) => {
      fake.seed(fake.reviews[0].account, 2, HOUR);
    }, 429],
  };
  for (const [label, [breakIt, status]] of Object.entries(once)) {
    await withWorld(async (world) => {
      const { fake } = world;
      const targetXId = world.addTarget("target_handle");
      fake.nonce = 5;
      fake.seed(targetXId, 1, 2 * HOUR);
      breakIt(fake);

      const result = await postReview(world);
      assertEquals(result.status, status, label);
      assertEquals(attempts(fake), 1, label);
      assertEquals(fake.posted, [], label);
      assert(!fake.events.includes("simulated"), label);
    });
  }

  await withWorld(({ caps }) => {
    for (
      const words of [
        "block not found: 0x4674a2c",
        "header not found",
        "unknown block",
        "header for hash not found",
        "could not find block 73878060",
      ]
    ) {
      assert(caps.missingBlock(noBlockForCall(words)), words);
      assert(caps.missingBlock({ error: { message: words } }), words);
    }
    for (
      const words of [
        "over rate limit",
        "execution reverted",
        "request timed out",
        "nonce too low",
        "already known",
        "method not found",
        "transaction not found",
        "resource not found",
        "blocked",
      ]
    ) {
      assert(!caps.missingBlock(noBlockForCall(words)), words);
    }
    assert(!caps.missingBlock(null));
    assert(!caps.missingBlock(undefined));
    return Promise.resolve();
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
    fake.seed(targetXId, caps.MAX_REVIEWS_PER_TARGET_PER_DAY - 1, 10 * HOUR);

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
    fake.seed(targetXId, caps.MAX_REVIEWS_PER_TARGET_PER_DAY - 1, 10 * HOUR);
    // One short of the wallet's cap too, so both caps are on the line.
    fake.seed(
      randomDigits(),
      caps.MAX_REVIEWS_PER_DAY - caps.MAX_REVIEWS_PER_TARGET_PER_DAY,
      5 * HOUR,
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
    assertEquals(fake.reviews.length, caps.MAX_REVIEWS_PER_DAY);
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

// What a send that the node answers "already known" rejects with. The first
// two are what ethers 6.13.2 really builds (UNKNOWN_ERROR, "could not coalesce
// error"): once with the node's words copied into the message, as ethers
// does, and once with them only inside the error, as an RPC that wraps the
// node's answer leaves them.
const ALREADY_KNOWN: Record<string, () => Error> = {
  "in the error's message": () =>
    Object.assign(
      new Error(
        'could not coalesce error (error={ "code": -32000, "message": "already known" }, payload={ "id": 9, "jsonrpc": "2.0", "method": "eth_sendRawTransaction", "params": [ "0x02f8" ] }, code=UNKNOWN_ERROR, version=6.13.2)',
      ),
      { code: "UNKNOWN_ERROR", shortMessage: "could not coalesce error" },
    ),
  "nested in the error, not in its message": () =>
    Object.assign(new Error("could not coalesce error"), {
      code: "UNKNOWN_ERROR",
      shortMessage: "could not coalesce error",
      error: {
        code: -32603,
        message: "Internal error",
        data: { code: -32000, message: "already known" },
      },
    }),
  "nested in the error's info": () =>
    Object.assign(new Error("processing response error"), {
      code: "SERVER_ERROR",
      info: { error: { code: -32000, message: "ALREADY KNOWN" } },
    }),
};

/** Makes the fake contract's send reject with `error`; the count is real. */
function sendRejectsWith(world: World, error: () => Error) {
  const { fake } = world;
  world.chain.reviewChain.connect = () => {
    const contract = fake.contract();
    const addReview = Object.assign(
      (...args: unknown[]) => {
        fake.requests.push(["addReview", args]);
        // The node holds the transaction: it is on its way, not in a block.
        fake.pending = 1;
        return Promise.reject(error());
      },
      { staticCall: contract.addReview.staticCall },
    );
    return { ...contract, addReview } as unknown as ReturnType<
      typeof world.chain.reviewChain.connect
    >;
  };
}

function sends(world: World): number {
  return world.fake.requests.filter((request) =>
    (request as unknown[])[0] === "addReview"
  ).length;
}

Deno.test("'already known' is never answered as not posted, and nothing is sent again", async () => {
  for (const [where, error] of Object.entries(ALREADY_KNOWN)) {
    await withWorld(async (world) => {
      world.addTarget("target_handle");
      sendRejectsWith(world, error);

      const result = await postReview(world);
      assertEquals(result.status, 409, where);
      assertEquals(result.body, {
        error:
          "Your review may already have been sent. Please check the profile on Ethos before trying again.",
        maybeSent: true,
      }, where);
      // Not a failure, not "busy", no invitation to try again straight away,
      // and none of the error's own text (it carries the signed transaction).
      const said = JSON.stringify(result.body);
      for (
        const wrong of [
          /not posted/i,
          /fail/i,
          /another review/i,
          /in a moment/i,
          /later/i,
          /coalesce|0x02f8/i,
        ]
      ) {
        assert(!wrong.test(said), `${where}: says ${wrong}`);
      }
      // One send, and no second one behind the person's back.
      assertEquals(sends(world), 1, where);
      assertEquals(world.fake.posted, []);
      assert(!world.logs.some((line) => line.includes("Review not posted")));

      // Trying again at once sends nothing either: the known transaction is
      // still on its way, which the count sees as the wallet being busy.
      const retry = await postReview(
        world,
        "target_handle",
        world.addReviewer(),
      );
      assertEquals(retry.status, 503);
      assertEquals(sends(world), 1, where);
      await assertNothingAboutTheReviewer(world, [result, retry]);
    });
  }
});

Deno.test("'already known' is not a lost nonce race, wherever the words are", async () => {
  await withWorld((world) => {
    const { caps } = world;
    for (const [where, error] of Object.entries(ALREADY_KNOWN)) {
      assert(caps.alreadyKnown(error()), where);
      assert(!caps.lostNonceRace(error()), where);
    }
    assert(caps.alreadyKnown("already known"));
    for (
      const other of [
        new Error("nonce too low"),
        new Error("replacement transaction underpriced"),
        new Error("rpc is down"),
        Object.assign(new Error("x"), { info: { error: { message: "y" } } }),
        null,
        undefined,
        42,
      ]
    ) {
      assert(!caps.alreadyKnown(other));
    }
    // An error that points at itself is searched without going round forever.
    const loop: Record<string, unknown> = { message: "x" };
    loop.cause = loop;
    assert(!caps.alreadyKnown(loop));
    return Promise.resolve();
  });
});

Deno.test("'nonce too low' and 'replacement transaction underpriced' still answer busy", async () => {
  const races: Array<() => Error> = [
    // As a node words them.
    () => new Error("nonce too low: next nonce 94, tx nonce 93"),
    () => new Error("replacement transaction underpriced"),
    // As ethers 6.13.2 reports them.
    () =>
      Object.assign(new Error("nonce has already been used"), {
        code: "NONCE_EXPIRED",
        info: { error: { code: -32000, message: "nonce too low" } },
      }),
    () =>
      Object.assign(new Error("replacement fee too low"), {
        code: "REPLACEMENT_UNDERPRICED",
        info: {
          error: {
            code: -32000,
            message: "replacement transaction underpriced",
          },
        },
      }),
  ];
  for (const error of races) {
    await withWorld(async (world) => {
      world.addTarget("target_handle");
      sendRejectsWith(world, error);

      assert(world.caps.lostNonceRace(error()));
      assert(!world.caps.alreadyKnown(error()));
      const result = await postReview(world);
      assertEquals(result.status, 503);
      assertEquals(result.body, {
        error:
          "Another review is being posted right now. Please try again in a moment.",
      });
      assertEquals(sends(world), 1);
    });
  }
});

Deno.test("the caps are named constants in one place and the existing per-reviewer limit is untouched", async () => {
  await withWorld(async (world) => {
    assertEquals(world.caps.MAX_REVIEWS_PER_TARGET_PER_DAY, 3);
    assertEquals(world.caps.MAX_REVIEWS_PER_DAY, 25);
    assertEquals(world.caps.CAP_WINDOW_SECONDS, 86_400);
    assertEquals(world.caps.MAX_COUNT_ATTEMPTS, 3);
    assertEquals(world.caps.MAX_READS_PER_ATTEMPT, 10);
    assertEquals(world.caps.MAX_COUNT_READS, 30);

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

Deno.test("a node that lacks the newest blocks but has the pinned one counts on the first attempt", async () => {
  await withWorld(async (world) => {
    const { fake, caps } = world;
    const targetXId = world.addTarget("target_handle");
    fake.seed(targetXId, 2, 2 * HOUR);
    // Every numbered read is answered by a node 9 blocks behind the latest.
    fake.lag = caps.PINNED_BLOCKS_BEHIND - 1;

    const result = await postReview(world);
    assertEquals(result.status, 200);
    assertEquals(fake.posted.length, 1);
    assertEquals(fake.posted[0].nonce, 93);
    // One attempt: the latest block was asked for once.
    assertEquals(
      fake.requests.filter((request) =>
        (request as unknown[])[0] === "getBlock" &&
        (request as unknown[])[1] === "latest"
      ).length,
      1,
    );
    assertEquals(fake.events, ["counted", "simulated", "posted"]);
    assert(!world.logs.some((line) => line.includes("count unavailable")));
  });

  // A node further behind than the margin lacks the pinned block: three
  // attempts, then 503, and nothing is simulated or sent.
  await withWorld(async (world) => {
    const { fake, caps } = world;
    world.addTarget("target_handle");
    fake.lag = caps.PINNED_BLOCKS_BEHIND + 1;

    const result = await postReview(world);
    assertEquals(result.status, 503);
    assertEquals(result.body, UNAVAILABLE);
    assertEquals(
      fake.requests.filter((request) =>
        (request as unknown[])[0] === "getBlock" &&
        (request as unknown[])[1] === "latest"
      ).length,
      caps.MAX_COUNT_ATTEMPTS,
    );
    assert(fake.requests.length <= caps.MAX_COUNT_READS);
    assertEquals(fake.posted, []);
    assertEquals(sends(world), 0);
    assert(!fake.events.includes("simulated"));
  });
});

Deno.test("a review that landed between the pinned block and the latest block: busy and nothing sent, or the old nonce and a lost send", async () => {
  // Three blocks after a review lands, the pinned block is still older than
  // it: the count there is one short, and the target is in fact at its cap.
  const landed = async (world: World) => {
    const { fake } = world;
    const targetXId = world.addTarget("target_handle");
    fake.seed(targetXId, world.caps.MAX_REVIEWS_PER_TARGET_PER_DAY - 1, HOUR);
    fake.blocksAfterPost = 0;
    assertEquals((await postReview(world)).status, 200);
    fake.pass(3);
    assertEquals(fake.nonce, 94);
    assertEquals(fake.nonceAt(fake.head - world.caps.PINNED_BLOCKS_BEHIND), 93);
    fake.events.length = 0;
    return targetXId;
  };

  // The pending nonce (94) is ahead of the pinned block's (93): busy.
  await withWorld(async (world) => {
    const { fake } = world;
    const targetXId = await landed(world);
    const sent = sends(world);

    const result = await postReview(world, "target_handle", world.addReviewer());
    assertEquals(result.status, 503);
    assertStringIncludes(
      JSON.stringify(result.body),
      "Another review is being posted right now",
    );
    assertEquals(fake.events, ["counted"]);
    assertEquals(sends(world), sent);
    assertEquals(fake.posted.length, 1);
    assertEquals(fake.reviewsOf(targetXId), 3);

    // Once the pinned block holds the review, the count is exact: the cap.
    fake.pass(world.caps.PINNED_BLOCKS_BEHIND);
    assertEquals(
      (await postReview(world, "target_handle", world.addReviewer())).status,
      429,
    );
  });

  // The pending nonce comes from a node that has not seen the review either
  // (93). The count is one short, and returns the pinned block's nonce, 93:
  // the send carries it, the chain has already used it, and nothing posts.
  await withWorld(async (world) => {
    const { fake } = world;
    const targetXId = await landed(world);
    fake.lag = 5;
    fake.pendingFromLaggingNode = true;

    const result = await postReview(world, "target_handle", world.addReviewer());
    assertEquals(result.status, 503);
    assertEquals(fake.events, ["counted", "simulated", "refused"]);
    const send = fake.requests.findLast((request) =>
      (request as unknown[])[0] === "addReview"
    ) as [string, unknown[]];
    assertEquals((send[1][6] as { nonce: number }).nonce, 93);
    assertEquals(fake.posted.length, 1);
    assertEquals(fake.reviewsOf(targetXId), 3);
  });
});

Deno.test("a chain shorter than the margin is counted at its first block, never a negative one", async () => {
  await withWorld(async (world) => {
    const { fake, caps } = world;
    world.addTarget("target_handle");
    fake.head = caps.PINNED_BLOCKS_BEHIND - 6;
    fake.nonce = 0;

    const result = await postReview(world);
    assertEquals(result.status, 200);
    assertEquals(fake.posted[0].nonce, 0);
    const reads = fake.countReads() as Array<[string, ...unknown[]]>;
    assertEquals(reads.slice(0, 4), [
      ["getBlock", "latest"],
      ["getBlock", 0],
      ["getTransactionCount", WALLET, 0],
      ["getTransactionCount", WALLET, "pending"],
    ]);
    for (const [kind, tx] of reads) {
      if (kind === "call") assertEquals((tx as CallRequest).blockTag, 0);
    }
  });
});
