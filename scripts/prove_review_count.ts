// Read-only proof that the daily review count works against a real RPC.
//
//   deno run -A scripts/prove_review_count.ts [wallet address]
//
// Runs the real reserveReviewSlot (utils/review_caps.ts) RUNS times through
// the same kind of provider the app builds, and prints for each run whether
// it succeeded, the failing step and error code if it didn't, how many
// requests it made and how long it took, then the wallet's newest reviews as
// the count read them, next to Blockscout's record of the same transactions.
//
// It only reads: eth_getBlockByNumber, eth_getTransactionCount, eth_call and
// ethers' own eth_chainId. No key is read or needed, nothing is signed and
// nothing is sent. The wallet is its PUBLIC address: given as the argument,
// or found onchain as the author of the newest review whose metadata says it
// came from anon.ethos.network.
import { ethers } from "ethers";
import {
  type ChainReader,
  MULTICALL3_ADDRESS,
  reserveReviewSlot,
  ReviewCapError,
} from "../utils/review_caps.ts";

const RPC_URL = Deno.env.get("PROOF_RPC_URL") || "https://mainnet.base.org";
const CONTRACT = "0x6D3A8Fd5cF89f9a429BFaDFd970968F646AFF325";
const RUNS = Number(Deno.env.get("PROOF_RUNS") || 20);
const PAUSE_MS = 500;
const BLOCKSCOUT = "https://base.blockscout.com";

const REVIEWS = new ethers.Interface([
  "function reviews(uint256 id) view returns (bool archived, uint8 score, address author, address subject, uint256 reviewId, uint256 createdAt, string comment, string metadata, (string account, string service) attestationDetails)",
  "event ReviewCreated(uint8 score, address indexed author, bytes32 indexed attestationHash, address indexed subject, uint256 reviewId, uint256 profileId)",
]);
const MULTICALL3 = new ethers.Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);

// Every HTTP request ethers makes, counted where it leaves the process.
const http = { requests: 0, methods: [] as string[], statuses: [] as number[] };
const send = ethers.FetchRequest.createGetUrlFunc();
ethers.FetchRequest.registerGetUrl(async (request, signal) => {
  http.requests++;
  try {
    const body = JSON.parse(ethers.toUtf8String(request.body ?? "0x"));
    for (const call of Array.isArray(body) ? body : [body]) {
      http.methods.push(String(call.method));
    }
  } catch { /* not JSON-RPC */ }
  const response = await send(request, signal);
  http.statuses.push(response.statusCode);
  return response;
});

// Built exactly as utils/blockchain.ts builds it, minus the wallet.
const provider = new ethers.JsonRpcProvider(RPC_URL);

/** What the node itself said, without anything else an error may carry. */
function nodeWords(error: unknown): string {
  const e = error as Record<string, any> | null;
  const words = e?.info?.error?.message ?? e?.error?.message ??
    e?.info?.responseStatus ?? e?.shortMessage ?? "";
  return String(words).slice(0, 120);
}

interface Seen {
  reads: number;
  errors: string[];
  wrongBlock: number;
  reviews: Map<string, number>;
}

/** The provider as the count sees it, noting each read and how it ended. */
function watched(seen: Seen): ChainReader {
  const note = async <T>(what: string, read: Promise<T>): Promise<T> => {
    seen.reads++;
    try {
      return await read;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      seen.errors.push(`${what}: ${String(code ?? "")} ${nodeWords(error)}`);
      throw error;
    }
  };
  return {
    getBlock: (tag) => note(`getBlock(${tag})`, provider.getBlock(tag)),
    getTransactionCount: (address, tag) =>
      note(
        `getTransactionCount(${tag})`,
        provider.getTransactionCount(address, tag),
      ),
    call: async (tx) => {
      const raw = await note(`call@${tx.blockTag}`, provider.call(tx));
      try {
        const [answers] = MULTICALL3.decodeFunctionResult("aggregate3", raw);
        const at = ethers.AbiCoder.defaultAbiCoder().decode(
          ["uint256"],
          answers[0].returnData,
        )[0];
        if (at !== BigInt(tx.blockTag)) seen.wrongBlock++;
        for (const { success, returnData } of answers) {
          if (!success || returnData.length < 2 + 64 * 9) continue;
          try {
            const review = REVIEWS.decodeFunctionResult("reviews", returnData);
            seen.reviews.set(String(review.reviewId), Number(review.createdAt));
          } catch { /* an id, not a review */ }
        }
      } catch { /* the count itself will refuse it */ }
      return raw;
    },
  };
}

/** Reads reviews(id) for each id in one eth_call at `latest`. */
async function readReviews(ids: bigint[]) {
  const raw = await provider.call({
    to: MULTICALL3_ADDRESS,
    data: MULTICALL3.encodeFunctionData("aggregate3", [
      ids.map((id) => ({
        target: CONTRACT,
        allowFailure: true,
        callData: REVIEWS.encodeFunctionData("reviews", [id]),
      })),
    ]),
  });
  const [answers] = MULTICALL3.decodeFunctionResult("aggregate3", raw);
  return ids.map((id, i) => {
    if (!answers[i].success) return null;
    const review = REVIEWS.decodeFunctionResult(
      "reviews",
      answers[i].returnData,
    );
    return review.createdAt > 0n ? { id, review } : null;
  });
}

/** The author of the newest review posted through anon.ethos.network. */
async function findWallet(): Promise<string> {
  // The newest review id: ids count up from 0 and reviews(id) is empty past
  // the end. Powers of two first, then 64 evenly spaced ids per read.
  let low = 0n;
  let high = 1n << 40n;
  for (let read = 0; read < 8 && high - low > 1n; read++) {
    const step = (high - low) / 64n + 1n;
    const ids: bigint[] = [];
    for (let id = low + step; id < high; id += step) ids.push(id);
    if (ids.length === 0) break;
    const found = await readReviews(ids);
    const firstMissing = found.findIndex((review) => review === null);
    if (firstMissing === -1) low = ids[ids.length - 1];
    else {
      if (firstMissing > 0) low = ids[firstMissing - 1];
      high = ids[firstMissing];
    }
  }
  console.log(`newest review id onchain: ${low}`);
  for (let batch = 0; batch < 300; batch++) {
    const ids: bigint[] = [];
    for (let id = low; id >= 0n && ids.length < 100; id--) ids.push(id);
    if (ids.length === 0) break;
    for (const found of await readReviews(ids)) {
      if (found && found.review.metadata.includes("anon.ethos.network")) {
        console.log(
          `wallet found as the author of review ${found.id} (source anon.ethos.network)`,
        );
        return found.review.author;
      }
    }
    low -= 100n;
  }
  throw new Error("no anon.ethos.network review in the newest 30,000");
}

/** Blockscout's record of the wallet's transactions (GET, public). */
async function blockscout(wallet: string) {
  const url = `${BLOCKSCOUT}/api/v2/addresses/${wallet}/transactions?filter=from`;
  const response = await fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`Blockscout answered ${response.status}`);
  const { items } = await response.json();
  const rows: Array<{ hash: string; createdAt: number; id?: string }> = [];
  for (const tx of items as Array<Record<string, any>>) {
    if (String(tx.to?.hash).toLowerCase() !== CONTRACT.toLowerCase()) continue;
    if (tx.status !== "ok") continue;
    rows.push({
      hash: tx.hash,
      createdAt: Math.floor(Date.parse(tx.timestamp) / 1000),
    });
  }
  // The review id is in each transaction's ReviewCreated log.
  for (const row of rows.slice(0, 5)) {
    try {
      const logs = await (await fetch(
        `${BLOCKSCOUT}/api/v2/transactions/${row.hash}/logs`,
        { headers: { accept: "application/json" } },
      )).json();
      for (const log of logs.items) {
        const parsed = REVIEWS.parseLog({
          topics: log.topics.filter((topic: unknown) => topic),
          data: log.data,
        });
        if (parsed?.name === "ReviewCreated") row.id = String(parsed.args.reviewId);
      }
    } catch { /* left without an id */ }
  }
  return rows;
}

const out: string[] = [];
const say = (line = "") => {
  console.log(line);
  out.push(line);
};
/** A line a later reader can fetch from the check run without signing in. */
const annotate = (title: string, text: string) => {
  if (Deno.env.get("GITHUB_ACTIONS")) {
    console.log(`::notice title=${title}::${text.replaceAll("\n", "%0A")}`);
  }
};

let wallet = Deno.args[0] ?? "";
try {
  if (!wallet) wallet = await findWallet();
  wallet = ethers.getAddress(wallet);
} catch (error) {
  say(`UNPROVEN: the wallet's address could not be found: ${nodeWords(error) || error}`);
  annotate("review-count-proof", out.join("\n"));
  Deno.exit(0);
}
await new Promise((resolve) => setTimeout(resolve, 3000));

say(`### reserveReviewSlot, ${RUNS} read-only runs against ${RPC_URL}`);
say(`wallet ${wallet} · contract ${CONTRACT} · ${new Date().toISOString()}`);
say();
say("| run | result | failing step | code | reads | HTTP requests (JSON-RPC calls) | HTTP statuses other than 200 | ms |");
say("|---|---|---|---|---|---|---|---|");

const realError = console.error;
const newest = new Map<string, number>();
const compact: string[] = [];
let succeeded = 0;
for (let run = 1; run <= RUNS; run++) {
  const seen: Seen = { reads: 0, errors: [], wrongBlock: 0, reviews: new Map() };
  http.requests = 0;
  http.methods = [];
  http.statuses = [];
  // The count names its failing step in its one log line; keep it.
  let step = "";
  let code = "";
  console.error = (...args: unknown[]) => {
    if (String(args[0]).includes("Review cap count unavailable")) {
      step = String(args[1] ?? "");
      code = String(args[2] ?? "");
    }
  };
  const started = performance.now();
  let result: string;
  try {
    // An X account id nobody has: the count is the same for any target.
    const nonce = await reserveReviewSlot(watched(seen), wallet, CONTRACT, {
      service: "x.com",
      account: "0",
    });
    result = `ok, nonce ${nonce}`;
  } catch (error) {
    result = error instanceof ReviewCapError
      ? error.reason
      : `threw ${(error as Error)?.name}`;
  }
  const ms = Math.round(performance.now() - started);
  console.error = realError;
  // A cap or "busy" is an answer: every read worked. Only
  // count-unavailable (or anything thrown) is a failed count.
  const failed = result === "count-unavailable" || result.startsWith("threw");
  if (!failed) succeeded++;
  if (!failed && seen.reviews.size > 0) {
    newest.clear();
    for (const [id, createdAt] of seen.reviews) newest.set(id, createdAt);
  }
  const detail = [
    ...seen.errors,
    seen.wrongBlock ? `${seen.wrongBlock} answered at another block` : "",
  ].filter(Boolean).join("; ");
  const odd = http.statuses.filter((status) => status !== 200).join(" ");
  say(
    `| ${run} | ${result} | ${step}${detail ? ` (${detail})` : ""} | ${code} | ${seen.reads} | ${http.requests} (${http.methods.length}) | ${odd} | ${ms} |`,
  );
  compact.push(
    `${run}:${failed ? "FAIL" : "ok"}[${result}] ${step} ${code} ${detail} r${seen.reads} h${http.requests}/${http.methods.length} ${odd ? `s${odd} ` : ""}${ms}ms`
      .replace(/\s+/g, " "),
  );
  await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
}
say();
say(`**${succeeded} of ${RUNS} runs counted; ${RUNS - succeeded} failed.**`);
annotate(
  "review-count-proof-runs",
  `${succeeded}/${RUNS} counted against ${RPC_URL} wallet ${wallet}\n${compact.join("\n")}`,
);

say();
say("### The wallet's newest reviews, as the count read them, against Blockscout");
let explorer: Awaited<ReturnType<typeof blockscout>> = [];
try {
  explorer = await blockscout(wallet);
} catch (error) {
  say(`Blockscout could not be read from here (${(error as Error).message}); match by hand at ${BLOCKSCOUT}/address/${wallet}?tab=txs`);
}
say();
say("| review id | createdAt (count) | createdAt (UTC) | Blockscout transaction | Blockscout time | Blockscout id | match |");
say("|---|---|---|---|---|---|---|");
const rows = [...newest].sort((a, b) => Number(BigInt(b[0]) - BigInt(a[0])))
  .slice(0, 5);
const matches: string[] = [];
for (const [id, createdAt] of rows) {
  const tx = explorer.find((row) => row.id === id) ??
    explorer.find((row) => row.createdAt === createdAt);
  const match = tx
    ? (tx.createdAt === createdAt && (tx.id ?? id) === id ? "yes" : "NO")
    : "not checked";
  say(
    `| ${id} | ${createdAt} | ${new Date(createdAt * 1000).toISOString()} | ${tx ? `${BLOCKSCOUT}/tx/${tx.hash}` : ""} | ${tx?.createdAt ?? ""} | ${tx?.id ?? ""} | ${match} |`,
  );
  matches.push(`${id}@${createdAt} ${tx ? `${tx.hash} ${tx.createdAt} ${tx.id ?? "?"}` : "-"} ${match}`);
}
if (rows.length === 0) say("| none read | | | | | | |");
annotate(
  "review-count-proof-reviews",
  `wallet ${wallet} newest reviews id@createdAt, Blockscout tx, time, id, match\n${matches.join("\n")}`,
);

const summary = Deno.env.get("GITHUB_STEP_SUMMARY");
if (summary) await Deno.writeTextFile(summary, out.join("\n") + "\n", { append: true });
provider.destroy();
