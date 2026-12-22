// The live check of the daily review count (scripts/prove_review_count.ts):
// its pass/fail decision, its comparison with Blockscout, and its search for
// the app wallet's address, run through a real ethers JsonRpcProvider against
// a fake node (tests/fake_node.ts). Nothing here leaves the process, and
// nothing is signed or sent.
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "$std/assert/mod.ts";
import { answerRpc, type FakeChain, STRANGER } from "./fake_node.ts";

type Script = typeof import("../scripts/prove_review_count.ts");
type Ethers = typeof import("ethers").ethers;

/** A made-up wallet address. Nothing is ever signed for it. */
const WALLET = "0x" + "ab".repeat(20);
/** A wallet the app used before, also made up. */
const OLD_WALLET = "0x" + "ef".repeat(20);

// The script and ethers are loaded here, never at the top of this file: the
// libraries behind them read the environment as they load, which the test
// task does not allow (see tests/review_caps_test.ts).
async function load(): Promise<{ script: Script; ethers: Ethers }> {
  const envGet = Deno.env.get;
  Deno.env.get = () => undefined;
  try {
    const script = await import("../scripts/prove_review_count.ts");
    const { ethers } = await import("ethers");
    return { script, ethers };
  } finally {
    Deno.env.get = envGet;
  }
}

function chainWith(
  newestId: bigint,
  anon: Array<[bigint, string]> = [],
): FakeChain {
  return {
    head: { number: 1000, timestamp: 1_800_000_000 },
    newestId,
    anon: new Map(anon),
    nonce: 40,
    calls: 0,
  };
}

/** A real JsonRpcProvider whose every request is answered by the fake node. */
async function withNode<T>(
  chain: FakeChain,
  body: (provider: import("ethers").JsonRpcProvider, script: Script) => Promise<T>,
): Promise<T> {
  const { script, ethers } = await load();
  const request = new ethers.FetchRequest("http://fake-node.invalid");
  request.getUrlFunc = async (sent) => {
    const payload = JSON.parse(ethers.toUtf8String(sent.body ?? "0x"));
    return {
      statusCode: 200,
      statusMessage: "OK",
      headers: { "content-type": "application/json" },
      body: ethers.toUtf8Bytes(JSON.stringify(await answerRpc(chain, payload))),
    };
  };
  const provider = new ethers.JsonRpcProvider(request);
  try {
    return await body(provider, script);
  } finally {
    provider.destroy();
  }
}

const GOOD = {
  walletFound: true,
  runs: 20,
  succeeded: 20,
  reviewsRead: 3,
  explorer: { agreed: 3, disagreed: 0 },
};

Deno.test("the decision: 19 of 20 runs counted passes", async () => {
  const { script } = await load();
  assertEquals(script.decide(GOOD), { pass: true, failures: [], notes: [] });
  assertEquals(script.decide({ ...GOOD, succeeded: 19 }).pass, true);
  assertEquals(script.runsNeeded(20), 19);
});

Deno.test("the decision: 18 of 20 runs counted fails", async () => {
  const { script } = await load();
  const verdict = script.decide({ ...GOOD, succeeded: 18 });
  assertEquals(verdict.pass, false);
  assertStringIncludes(verdict.failures.join(), "only 18 of 20 runs counted");
  // A check asked to make one run, or none, cannot pass on zero.
  assertEquals(script.decide({ ...GOOD, runs: 1, succeeded: 0 }).pass, false);
  assertEquals(script.decide({ ...GOOD, runs: 0, succeeded: 0 }).pass, false);
  assertEquals(script.decide({ ...GOOD, runs: NaN, succeeded: 0 }).pass, false);
});

Deno.test("the decision: no wallet address fails", async () => {
  const { script } = await load();
  const verdict = script.decide({
    walletFound: false,
    runs: 20,
    succeeded: 0,
    reviewsRead: 0,
    explorer: null,
  });
  assertEquals(verdict.pass, false);
  assertEquals(verdict.failures, ["the wallet's address could not be found"]);
});

Deno.test("the decision: no review read fails, however many runs counted", async () => {
  const { script } = await load();
  const verdict = script.decide({
    ...GOOD,
    reviewsRead: 0,
    explorer: { agreed: 0, disagreed: 0 },
  });
  assertEquals(verdict.pass, false);
  assertStringIncludes(verdict.failures.join(), "no run read any");
});

Deno.test("the decision: a Blockscout mismatch fails", async () => {
  const { script } = await load();
  const verdict = script.decide({
    ...GOOD,
    explorer: { agreed: 2, disagreed: 1 },
  });
  assertEquals(verdict.pass, false);
  assertStringIncludes(verdict.failures.join(), "Blockscout disagrees with 1");
});

Deno.test("the decision: Blockscout out of reach is said, and does not fail", async () => {
  const { script } = await load();
  const unreachable = script.decide({ ...GOOD, explorer: null });
  assertEquals(unreachable.pass, true);
  assertEquals(unreachable.failures, []);
  assertStringIncludes(unreachable.notes.join(), "not matched");
  // Nor does a page that reaches none of the reviews read.
  const nothingToCompare = script.decide({
    ...GOOD,
    explorer: { agreed: 0, disagreed: 0 },
  });
  assertEquals(nothingToCompare.pass, true);
  assertStringIncludes(nothingToCompare.notes.join(), "not matched");
  // But it does not excuse anything else.
  assertEquals(
    script.decide({ ...GOOD, succeeded: 18, explorer: null }).pass,
    false,
  );
});

Deno.test("a review is matched with Blockscout by id and time", async () => {
  const { script } = await load();
  const page = {
    rows: [
      { hash: "0xaa", createdAt: 5000, id: "77" },
      { hash: "0xbb", createdAt: 4000 },
    ],
    oldest: 3000,
    newest: 5000,
  };
  const match = (id: string, createdAt: number, on: typeof page | null = page) =>
    script.matchReview({ id, createdAt }, on).match;
  assertEquals(match("77", 5000), "yes");
  assertEquals(match("70", 4000), "yes"); // no id from Blockscout: by time
  assertEquals(match("77", 5001), "NO"); // same id, another time
  assertEquals(match("78", 5000), "NO"); // same time, another id
  assertEquals(match("60", 3500), "NO"); // the page covers it and has none
  assertEquals(match("50", 2000), "not matched"); // older than the page
  assertEquals(match("90", 6000), "not matched"); // newer than Blockscout has
  assertEquals(match("77", 5000, null), "not matched"); // Blockscout not read
});

Deno.test("the wallet search finds the newest review id, wherever the list ends", async () => {
  for (
    const newestId of [
      1n,
      2n,
      63n,
      64n,
      65n,
      4095n,
      4096n,
      123_457n,
      (1n << 34n) + 1n,
      (1n << 40n) - 1n,
    ]
  ) {
    const chain = chainWith(newestId);
    const found = await withNode(
      chain,
      (provider, script) => script.newestReviewId(provider),
    );
    assertEquals(found, newestId);
    assert(chain.calls <= 8, `${chain.calls} reads for ${newestId}`);
  }
  // A contract with no review at all has no newest id, and so no wallet.
  const empty = chainWith(0n);
  assertEquals(
    await withNode(empty, (provider, script) => script.newestReviewId(provider)),
    0n,
  );
  await assertRejects(
    () => withNode(empty, (provider, script) => script.findWallet(provider)),
    Error,
    "no review at all",
  );
});

Deno.test("the wallet search returns the author of the newest anonymous review", async () => {
  // The newest anonymous review is 250 reviews back, behind strangers'
  // reviews; an older one was posted by a wallet the app no longer uses.
  const chain = chainWith(123_457n, [
    [100_000n, OLD_WALLET],
    [123_207n, WALLET],
  ]);
  const lines: string[] = [];
  const wallet = await withNode(
    chain,
    (provider, script) => script.findWallet(provider, (line) => lines.push(line)),
  );
  assertEquals(wallet.toLowerCase(), WALLET);
  assertStringIncludes(lines.join("\n"), "newest review id onchain: 123457");
  assertStringIncludes(lines.join("\n"), "author of review 123207");
  // The very first review ever posted is still found.
  const first = chainWith(150n, [[1n, WALLET]]);
  assertEquals(
    (await withNode(first, (provider, script) => script.findWallet(provider)))
      .toLowerCase(),
    WALLET,
  );
});

Deno.test("the wallet search gives up, never guesses, when no review is anonymous", async () => {
  const chain = chainWith(450n);
  await assertRejects(
    () => withNode(chain, (provider, script) => script.findWallet(provider)),
    Error,
    "no anon.ethos.network review in the newest 450 reviews",
  );
  assert(STRANGER.toLowerCase() !== WALLET);
});

Deno.test("the wallet search fails on an RPC error partway, in either half", async () => {
  // Calls 1 to 7 find the newest id; the ones after read the reviews.
  for (const failing of [1, 3, 7, 8, 10]) {
    const chain = chainWith(123_457n, [[123_207n, WALLET]]);
    chain.failCall = (n) => n === failing;
    await assertRejects(
      () => withNode(chain, (provider, script) => script.findWallet(provider)),
      Error,
    );
    assertEquals(chain.calls, failing, "it stopped at the failed read");
  }
});
