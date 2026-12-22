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
import {
  answerRpc,
  APP_METADATA,
  createdAt,
  type FakeChain,
  STRANGER,
} from "./fake_node.ts";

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
  body: (
    provider: import("ethers").JsonRpcProvider,
    script: Script,
  ) => Promise<T>,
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
  const match = (
    id: string,
    createdAt: number,
    on: typeof page | null = page,
  ) => script.matchReview({ id, createdAt }, on).match;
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
    await withNode(
      empty,
      (provider, script) => script.newestReviewId(provider),
    ),
    0n,
  );
  const none = await withNode(
    empty,
    (provider, script) => script.findWallet(provider),
  );
  assertEquals(none.wallet, null);
  assertStringIncludes(none.reason ?? "", "no review at all");
});

/** A stranger's review with these words as its metadata. */
const post = (
  id: bigint,
  metadata: string,
): [bigint, { author: string; metadata: string }] => [
  id,
  { author: STRANGER, metadata },
];
const search = (chain: FakeChain, options: Record<string, unknown> = {}) =>
  withNode(chain, (provider, script) => script.findWallet(provider, options));

Deno.test("only metadata exactly as the app writes it counts as the app's", async () => {
  const { script } = await load();
  const disclaimer = script.APP_DISCLAIMERS[0];
  // Today's disclaimer is the one the app writes (utils/blockchain.ts).
  const app = await Deno.readTextFile(
    new URL("../utils/blockchain.ts", import.meta.url),
  );
  assertStringIncludes(app, JSON.stringify(disclaimer));
  const json = (value: unknown) => JSON.stringify(value);
  assert(script.isAppReview(APP_METADATA));
  assert(
    script.isAppReview(
      json({ source: "anon.ethos.network", description: disclaimer }),
    ),
  );
  // The two older wordings, exactly, and no other level.
  for (
    const [level, counts] of [["reputable", true], ["exemplary", true], [
      "revered",
      false,
    ]]
  ) {
    const description =
      `_This review was left anonymously by a **${level}** Ethos user via anon.ethos.network_\n\nx`;
    assertEquals(
      script.isAppReview(json({ source: "anon.ethos.network", description })),
      counts,
    );
  }
  // Only a mention, the wrong source, the disclaimer not first or elsewhere.
  for (
    const metadata of [
      json({ description: "posted via anon.ethos.network" }),
      json({ description: disclaimer + "x" }),
      json({
        description: disclaimer + "x",
        source: "https://anon.ethos.network",
      }),
      json({ description: disclaimer + "x", source: "anon.ethos.network " }),
      json({ description: "x " + disclaimer, source: "anon.ethos.network" }),
      json({
        description: "x",
        comment: disclaimer,
        source: "anon.ethos.network",
      }),
      json({ description: 7, source: "anon.ethos.network" }),
      json([disclaimer, "anon.ethos.network"]),
      json(null),
      json("anon.ethos.network"),
      // Malformed: skipped, never thrown.
      "",
      "{",
      `{"source":"anon.ethos.network","description":"${disclaimer}`,
      "anon.ethos.network",
    ]
  ) assertEquals(script.isAppReview(metadata), false, metadata);
});

Deno.test("the wallet search: one stranger's newer copy does not become the wallet", async () => {
  const chain = chainWith(900n, [[300n, WALLET], [420n, WALLET], [
    610n,
    WALLET,
  ]]);
  chain.posts = new Map([
    post(880n, APP_METADATA), // copied source and disclaimer, and newer
    post(870n, JSON.stringify({ description: "see anon.ethos.network" })),
    post(860n, "anon.ethos.network {not json"),
    post(850n, "{"),
  ]);
  const lines: string[] = [];
  const found = await search(chain, {
    log: (line: string) => lines.push(line),
  });
  assertEquals(found.wallet?.toLowerCase(), WALLET);
  assertEquals(found.reason, null);
  assertEquals(found.complete, true);
  assertEquals(found.scanned, { from: 1n, to: 900n });
  // Both are named, with their counts and newest review; the mention and
  // the malformed ones are nobody's.
  assertEquals(
    found.candidates.map((
      c,
    ) => [c.author.toLowerCase(), c.matches, c.newestId, c.newestAt]),
    [
      [WALLET, 3, 610n, createdAt(chain, 610n)],
      [STRANGER, 1, 880n, createdAt(chain, 880n)],
    ],
  );
  assertStringIncludes(lines.join("\n"), "newest review id onchain: 900");
  const { script } = await load();
  const report = script.searchReport(found).join("\n");
  assertStringIncludes(
    report,
    "review ids read: 1 to 900 (900 reviews; complete)",
  );
  assertStringIncludes(report, "3 matching reviews, newest id 610 of ");
  assertStringIncludes(report, "1 matching reviews, newest id 880 of ");
  assertStringIncludes(report.toLowerCase(), `chosen: ${WALLET} (the most`);
});

Deno.test("the wallet search finds app reviews older than the newest 30,000", async () => {
  // The app's last reviews are 30,500 back, behind strangers' reviews.
  const chain = chainWith(31_000n, [[498n, WALLET], [500n, WALLET]]);
  const found = await search(chain);
  assertEquals(found.wallet?.toLowerCase(), WALLET);
  assertEquals(found.candidates[0].newestId, 500n);
  assertEquals(found.scanned, { from: 1n, to: 31_000n });
  assertEquals(found.complete, true);
  // And it reads no further back than it is told to, and says so.
  const shallow = await search(chain, { depth: 600 });
  assertEquals(shallow.wallet, null);
  assertEquals(shallow.complete, true);
  assertStringIncludes(shallow.reason ?? "", "among reviews 30401 to 31000");
});

Deno.test("the wallet search: a tie has no winner", async () => {
  const chain = chainWith(900n, [[300n, WALLET], [610n, WALLET]]);
  chain.posts = new Map([post(880n, APP_METADATA), post(881n, APP_METADATA)]);
  const found = await search(chain);
  assertEquals(found.wallet, null);
  assertEquals(found.complete, true);
  assertStringIncludes(found.reason ?? "", "no clear winner");
  assertStringIncludes(
    found.reason ?? "",
    "each have 2 matching reviews among reviews 1 to 900",
  );
  assertEquals(found.candidates.length, 2);
});

Deno.test("the wallet search: no match says so and names the range", async () => {
  const chain = chainWith(450n);
  chain.posts = new Map([
    post(440n, JSON.stringify({ description: "anon.ethos.network" })),
  ]);
  const found = await search(chain);
  assertEquals(found.wallet, null);
  assertEquals(found.complete, true);
  assertEquals(found.candidates, []);
  assertStringIncludes(
    found.reason ?? "",
    "no review exactly as the app writes them",
  );
  assertStringIncludes(found.reason ?? "", "among reviews 1 to 450");
  assert(STRANGER.toLowerCase() !== WALLET);
});

Deno.test("the wallet search: an RPC error names the read and what the node said", async () => {
  // Calls 1 to 7 find the newest id; the ones after read the reviews.
  const early = chainWith(123_457n, [[123_207n, WALLET]]);
  early.failCall = (n) => n >= 3;
  const first = await search(early);
  assertEquals(first.wallet, null);
  assertEquals(early.calls, 3, "it stopped at the failed read");
  assertStringIncludes(
    first.reason ?? "",
    "the read for the newest review id failed",
  );
  assertStringIncludes(first.reason ?? "", "header not found");
  assertEquals(first.scanned, null);

  // Later: the first four reads (800 reviews) work, then the node fails.
  const late = chainWith(123_457n, [[123_207n, WALLET]]);
  late.failCall = (n) => n >= 12;
  const second = await search(late);
  assertEquals(second.wallet, null, "a partial tally chooses nobody");
  assertEquals(second.complete, false);
  assertEquals(second.scanned, { from: 122_658n, to: 123_457n });
  assertEquals(second.candidates.length, 1, "what was tallied is still shown");
  assertStringIncludes(second.reason ?? "", "failed (");
  assertStringIncludes(second.reason ?? "", "header not found");
  assertStringIncludes(
    second.reason ?? "",
    "reviews 122658 to 123457 read, of reviews 1 to 123457",
  );
  assertStringIncludes(second.reason ?? "", "partial");
  const { script } = await load();
  assertStringIncludes(script.searchReport(second).join("\n"), "PARTIAL");

  // One failed read is asked again in halves, and the search goes on.
  const once = chainWith(2_000n, [[700n, WALLET]]);
  once.failCall = (n) => n === 9;
  const third = await search(once);
  assertEquals(third.wallet?.toLowerCase(), WALLET);
  assertEquals(third.complete, true);
});

Deno.test("the wallet search: out of time says how far it got and chooses nobody", async () => {
  const chain = chainWith(123_457n, [[123_207n, WALLET]]);
  // A clock that moves a second each time it is read: time for two rounds.
  let clock = 0;
  const found = await search(chain, {
    budgetMs: 5_500,
    now: () => clock += 1000,
  });
  assertEquals(found.wallet, null);
  assertEquals(found.complete, false);
  assertEquals(found.scanned, { from: 121_858n, to: 123_457n });
  assertEquals(found.candidates.length, 1);
  assertStringIncludes(found.reason ?? "", "the time budget of 6 s ran out");
  assertStringIncludes(
    found.reason ?? "",
    "reviews 121858 to 123457 read, of reviews 1 to 123457",
  );
  // A node that never answers ends the same way, not in a hung job.
  const { script } = await load();
  const hung = await script.findWallet(
    { call: () => new Promise<string>(() => {}) },
    { budgetMs: 30 },
  );
  assertEquals(hung.wallet, null);
  assertStringIncludes(
    hung.reason ?? "",
    "ran out before the newest review id was read",
  );
});

Deno.test("a pinned or given address is used and no search is made", async () => {
  const chain = chainWith(900n, [[300n, STRANGER]]);
  const pinned = await withNode(
    chain,
    (provider, script) => script.resolveWallet(provider, { pinned: WALLET }),
  );
  assertEquals(pinned.wallet?.toLowerCase(), WALLET);
  assertStringIncludes(pinned.how, "pinned");
  assertEquals(pinned.search, undefined);
  assertEquals(chain.calls, 0, "nothing was read");
  // The argument comes before the pin; neither is taken if it is no address.
  const given = await withNode(
    chain,
    (provider, script) =>
      script.resolveWallet(provider, { argument: OLD_WALLET, pinned: WALLET }),
  );
  assertEquals(given.wallet?.toLowerCase(), OLD_WALLET);
  const bad = await withNode(
    chain,
    (provider, script) => script.resolveWallet(provider, { pinned: "0x1234" }),
  );
  assertEquals(bad.wallet, null);
  assertStringIncludes(bad.reason ?? "", "is not an address");
  assertEquals(chain.calls, 0);
  // With neither, the search is made.
  const searched = await withNode(
    chain,
    (provider, script) => script.resolveWallet(provider, { pinned: "" }),
  );
  assertEquals(searched.wallet?.toLowerCase(), STRANGER);
  assertStringIncludes(searched.how, "search");
  assert(chain.calls > 0);
});

Deno.test("the script counts for the app wallet's confirmed address by default, with no search", async () => {
  const chain = chainWith(900n, [[300n, STRANGER]]);
  const pinned = await withNode(
    chain,
    (provider, script) =>
      script.resolveWallet(provider, { pinned: script.PINNED_WALLET }),
  );
  assertEquals(pinned.wallet, "0xa5E60B3bcd4e9F1fE0f2d36027802dAE184689F8");
  assertStringIncludes(pinned.how, "pinned");
  assertEquals(pinned.reason, null);
  assertEquals(chain.calls, 0);
});

Deno.test("what a node says cannot become a GitHub workflow command", async () => {
  const words =
    "boom\r\n::error title=owned::gotcha\n::add-mask::x|y\u2028::stop-commands::z";
  const chain = chainWith(900n, [[300n, WALLET]]);
  chain.failCall = () => true;
  chain.failWords = words;
  const found = await search(chain);
  const { script } = await load();
  const reason = script.decide({
    walletFound: false,
    walletReason: found.reason ?? "",
    runs: 20,
    succeeded: 0,
    reviewsRead: 0,
    explorer: null,
  }).failures.join("; ");
  assertStringIncludes(reason, "boom");
  for (
    const text of [
      reason,
      script.searchReport(found).join("\n"),
      script.clean(words),
    ]
  ) {
    const command = script.workflowCommand(
      "error",
      "review-count-proof-verdict",
      text,
    );
    // One line, one command: ours. No "::" is left in what the node said.
    assertEquals(command.split(/[\r\n\u2028\u2029]/).length, 1);
    assertEquals(command.split("::").length, 3, command);
    assert(command.startsWith("::error title=review-count-proof-verdict::"));
    assert(!command.includes("|"));
  }
  // Our own line breaks, and a "%", are escaped as GitHub asks.
  assertEquals(
    script.workflowCommand("notice", "t", "a\nb 5%\r"),
    "::notice title=t::a%0Ab 5%25%0D",
  );
});

Deno.test("a Blockscout that hangs is not read, and nothing waits for it", async () => {
  const { script } = await load();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason),
      );
    });
  try {
    await assertRejects(
      () => script.blockscout("http://blockscout.invalid", WALLET, 20),
      Error,
      "Blockscout did not answer within 0.02 s",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});
