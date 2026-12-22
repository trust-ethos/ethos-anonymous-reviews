// The daily review count when the node it reaches does not have the block
// yet (utils/review_caps.ts), run through a real ethers JsonRpcProvider
// against the fake node (tests/fake_node.ts), so the errors are exactly the
// ones ethers 6.13.2 makes of a node's "block not found". Nothing here
// leaves the process, and nothing is signed or sent: the fake node has no
// eth_sendRawTransaction.
//
// The same cases through the submit route, where "nothing simulated or sent"
// can be seen, are in tests/review_caps_test.ts.
import { assert, assertEquals, assertRejects } from "$std/assert/mod.ts";
import { answerRpc, type FakeChain } from "./fake_node.ts";

type Caps = typeof import("../utils/review_caps.ts");

/** A made-up wallet address. Nothing is ever signed for it. */
const WALLET = "0x" + "ab".repeat(20);
const CONTRACT = "0x6D3A8Fd5cF89f9a429BFaDFd970968F646AFF325";
/** What the fake node's reviews are all of, and something they are not of. */
const REVIEWED = { service: "x.com", account: "1234" };
const OTHER = { service: "x.com", account: "0" };

/** Three reviews by the wallet in the last day: `REVIEWED` is at its cap. */
function chain(): FakeChain {
  return {
    head: { number: 73_878_060, timestamp: 1_800_000_000 },
    newestId: 5000n,
    anon: new Map([[4998n, WALLET], [4999n, WALLET], [5000n, WALLET]]),
    nonce: 94,
    calls: 0,
    nonceReads: 0,
    askedAt: [],
  };
}

interface Run {
  caps: Caps;
  count: (target: { service: string; account: string }) => Promise<number>;
  /** Every error a read rejected with, as ethers made it. */
  errors: Array<Record<string, any>>;
  /** Every line the count logged. */
  logs: string[];
}

/** Runs `body` with the count reading the fake node through real ethers. */
async function withNode<T>(
  node: FakeChain,
  body: (run: Run) => Promise<T>,
): Promise<T> {
  // The libraries read the environment as they load, which the test task
  // does not allow (see tests/review_caps_test.ts).
  const envGet = Deno.env.get;
  const error = console.error;
  Deno.env.get = () => undefined;
  const logs: string[] = [];
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    const caps = await import("../utils/review_caps.ts");
    const { ethers } = await import("ethers");
    const request = new ethers.FetchRequest("http://fake-node.invalid");
    request.getUrlFunc = async (sent) => ({
      statusCode: 200,
      statusMessage: "OK",
      headers: { "content-type": "application/json" },
      body: ethers.toUtf8Bytes(JSON.stringify(
        await answerRpc(
          node,
          JSON.parse(ethers.toUtf8String(sent.body ?? "0x")),
        ),
      )),
    });
    // Built as utils/blockchain.ts builds it, on the fake node.
    const provider = new ethers.JsonRpcProvider(request);
    const errors: Run["errors"] = [];
    const noted = <R>(read: Promise<R>) =>
      read.catch((error) => {
        errors.push(error);
        throw error;
      });
    const reader: import("../utils/review_caps.ts").ChainReader = {
      getBlock: (tag) => noted(provider.getBlock(tag)),
      getTransactionCount: (address, tag) =>
        noted(provider.getTransactionCount(address, tag)),
      call: (tx) => noted(provider.call(tx)),
    };
    try {
      return await body({
        caps,
        count: (target) =>
          caps.reserveReviewSlot(reader, WALLET, CONTRACT, target),
        errors,
        logs,
      });
    } finally {
      provider.destroy();
    }
  } finally {
    Deno.env.get = envGet;
    console.error = error;
  }
}

const hex = (n: number) => "0x" + n.toString(16);

/** The words real nodes use for a block number they do not have. */
const MISSING = [
  "block not found: 0x4674a2c",
  "header not found",
  "unknown block",
];

Deno.test("'block not found' once on the nonce read, then the right nonce and the right count", async () => {
  for (const target of [OTHER, REVIEWED]) {
    const node = chain();
    node.failWords = "block not found: 0x4674a2c";
    node.failNonce = (n) => n === 1;
    await withNode(node, async ({ caps, count, errors, logs }) => {
      if (target === OTHER) {
        assertEquals(await count(target), 94);
      } else {
        // The three reviews were all read: this target is at its cap.
        const refused = await assertRejects(
          () => count(target),
          caps.ReviewCapError,
        );
        assertEquals(refused.reason, "target-cap");
      }
      // ethers has no code for it: the node's words are inside the error.
      assertEquals(errors.length, 1);
      assertEquals(errors[0].code, "UNKNOWN_ERROR");
      assertEquals(errors[0].error.message, "block not found: 0x4674a2c");
      assertEquals(node.nonceReads, 2);
      assertEquals(logs, []);
    });
  }
});

Deno.test("a Multicall3 read the node has no block for, reported by ethers as CALL_EXCEPTION, is taken again and counts", async () => {
  // The three contract reads of this count: the end of the id list in two,
  // then the reviews. The middle one is in the middle of the count.
  for (const read of [1, 2, 3]) {
    for (const words of MISSING) {
      const node = chain();
      node.failWords = words;
      node.failCall = (n) => n === read;
      await withNode(node, async ({ caps, count, errors, logs }) => {
        const refused = await assertRejects(
          () => count(REVIEWED),
          caps.ReviewCapError,
          undefined,
          `read ${read}, ${words}`,
        );
        assertEquals(refused.reason, "target-cap");
        // An eth_call's RPC error is made a revert with no data; the node's
        // words are only in error.info.error.
        assertEquals(errors.length, 1);
        assertEquals(errors[0].code, "CALL_EXCEPTION");
        assertEquals(errors[0].data, null);
        assertEquals(errors[0].info.error.message, words);
        assert(caps.missingBlock(errors[0]));
        assertEquals(node.calls, read + 3);
        assertEquals(logs, []);
      });
    }
  }
  const node = chain();
  node.failCall = (n) => n === 2;
  await withNode(
    node,
    async ({ count }) => assertEquals(await count(OTHER), 94),
  );
  assertEquals(node.calls, 5);
});

Deno.test("every read of the attempt that succeeds is at one numbered block, and none is at 'latest'", async () => {
  const node = chain();
  const first = node.head.number;
  // The nonce read fails, then the second contract read of the second
  // attempt; a block passes each time, so the three attempts are at three
  // blocks.
  const pass = () => {
    node.head = {
      number: node.head.number + 1,
      timestamp: node.head.timestamp + 2,
    };
    return true;
  };
  node.failNonce = (n) => n === 1 && pass();
  node.failCall = (n) => n === 2 && pass();
  await withNode(node, async ({ count }) => {
    assertEquals(await count(OTHER), 94);
  });
  assertEquals(node.head.number, first + 2);
  // Each attempt is pinned ten blocks behind its own latest block.
  const asked = node.askedAt!;
  const pinned = asked.filter((tag) => tag !== "pending");
  const [one, two, three] = [first - 10, first - 9, first - 8].map(hex);
  assertEquals(pinned.toSorted(), [
    // The pinned block's header and the nonce read that failed.
    ...[one, one],
    // The header, the nonce and two contract reads, the second refused.
    ...[two, two, two, two],
    // The attempt that counted: the header, the nonce, three contract reads.
    ...[three, three, three, three, three],
  ]);
  // Each attempt asked for the pending nonce again, next to its own block.
  assertEquals(asked.filter((tag) => tag === "pending").length, 3);
  assert(!asked.includes("latest"));
});

Deno.test("a node that never has the block is refused after 3 attempts, in under 2 seconds, with one log line", async () => {
  for (const where of ["nonce", "reviews"]) {
    const node = chain();
    node.failWords = "block not found: 0x4674a2c";
    if (where === "nonce") node.failNonce = () => true;
    else node.failCall = () => true;
    await withNode(node, async ({ caps, count, logs }) => {
      const started = performance.now();
      const refused = await assertRejects(
        () => count(OTHER),
        caps.ReviewCapError,
      );
      assertEquals(refused.reason, "count-unavailable");
      assertEquals(refused.status, 503);
      assert(performance.now() - started < 2000);
      assertEquals(caps.MAX_COUNT_ATTEMPTS, 3);
      assertEquals(where === "nonce" ? node.nonceReads : node.calls, 3);
      // The step and the error's code, as before; never the node's words.
      assertEquals(logs, [
        where === "nonce"
          ? "⛔ Review cap count unavailable: reading the latest block and nonce failed UNKNOWN_ERROR"
          : "⛔ Review cap count unavailable: reading the wallet's reviews failed CALL_EXCEPTION",
      ]);
    });
  }
});

Deno.test("a rate limit in the JSON body is not a missing block: one attempt, then refused", async () => {
  for (const where of ["nonce", "reviews"]) {
    const node = chain();
    node.failWords = "over rate limit";
    if (where === "nonce") node.failNonce = () => true;
    else node.failCall = () => true;
    await withNode(node, async ({ caps, count, errors }) => {
      const refused = await assertRejects(
        () => count(OTHER),
        caps.ReviewCapError,
      );
      assertEquals(refused.reason, "count-unavailable");
      assertEquals(where === "nonce" ? node.nonceReads : node.calls, 1);
      assert(!caps.missingBlock(errors[0]));
    });
  }
});
