// Read-only check that the daily review count works against a real RPC.
// Run by .github/workflows/live-review-count.yml; exits 1 when it fails.
//
//   deno run --allow-net=mainnet.base.org,base.blockscout.com \
//     --allow-env scripts/prove_review_count.ts [wallet address]
//
// Runs the real reserveReviewSlot (utils/review_caps.ts) RUNS times through
// the same kind of provider the app builds, and prints for each run whether
// it succeeded, the failing step and error code if it didn't, how many
// requests it made and how long it took, then the wallet's newest reviews as
// the count read them, next to Blockscout's record of the same transactions.
//
// It fails (see decide) when the wallet's address can't be found, when fewer
// than 19 of 20 runs count, when no run read any review, or when Blockscout
// answered and disagrees with the reviews the count read. Blockscout being
// out of reach is said ("not matched") and is not a failure on its own.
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

const DEFAULT_RPC_URL = "https://mainnet.base.org";
const CONTRACT = "0x6D3A8Fd5cF89f9a429BFaDFd970968F646AFF325";
const DEFAULT_RUNS = 20;
const PAUSE_MS = 500;
const DEFAULT_BLOCKSCOUT = "https://base.blockscout.com";
/** How many reviews one read of the wallet search asks for, and how many reads. */
const SEARCH_BATCH = 100;
const SEARCH_READS = 300;

const REVIEWS = new ethers.Interface([
  "function reviews(uint256 id) view returns (bool archived, uint8 score, address author, address subject, uint256 reviewId, uint256 createdAt, string comment, string metadata, (string account, string service) attestationDetails)",
  "event ReviewCreated(uint8 score, address indexed author, bytes32 indexed attestationHash, address indexed subject, uint256 reviewId, uint256 profileId)",
]);
const MULTICALL3 = new ethers.Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);

/** What the script has learned; decide turns it into pass or fail. */
export interface ProofFacts {
  walletFound: boolean;
  runs: number;
  /** Runs where every read worked: a nonce, a cap or "busy" all count. */
  succeeded: number;
  /** How many of the wallet's reviews the last good run read. */
  reviewsRead: number;
  /** Blockscout's verdict on those reviews, or null if it could not be read. */
  explorer: { agreed: number; disagreed: number } | null;
}

/** 19 of 20: one run in twenty may fail before the check does. */
export function runsNeeded(runs: number): number {
  return Math.ceil(runs * 0.95);
}

/**
 * Pass or fail, from the facts alone. `failures` are why it failed; `notes`
 * are things a reader should know that do not fail it.
 */
export function decide(
  facts: ProofFacts,
): { pass: boolean; failures: string[]; notes: string[] } {
  const failures: string[] = [];
  const notes: string[] = [];
  if (!facts.walletFound) {
    failures.push("the wallet's address could not be found");
    return { pass: false, failures, notes };
  }
  const needed = runsNeeded(facts.runs);
  if (!(facts.runs > 0)) {
    failures.push("no runs were made");
  } else if (!(facts.succeeded >= needed)) {
    failures.push(
      `only ${facts.succeeded} of ${facts.runs} runs counted (at least ${needed} must)`,
    );
  }
  if (!(facts.reviewsRead > 0)) {
    failures.push("no run read any of the wallet's reviews");
  }
  if (facts.explorer === null) {
    notes.push(
      "not matched: Blockscout could not be read, so the reviews were not compared with it",
    );
  } else if (facts.explorer.disagreed > 0) {
    failures.push(
      `Blockscout disagrees with ${facts.explorer.disagreed} of the reviews the count read`,
    );
  } else if (facts.explorer.agreed === 0) {
    notes.push(
      "not matched: Blockscout answered, but none of the reviews read are on the page it returned",
    );
  }
  return { pass: failures.length === 0, failures, notes };
}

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
function watched(provider: ethers.Provider, seen: Seen): ChainReader {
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

/** The one read the wallet search makes: an eth_call at `latest`. */
export interface Caller {
  call(tx: { to: string; data: string }): Promise<string>;
}

/**
 * Reads reviews(id) for each id in one eth_call at `latest`: the review, or
 * null where the contract holds none (its getter answers an empty review,
 * it does not revert). Throws if any part was not answered: a read that
 * failed must never look like "no review here".
 */
async function readReviews(node: Caller, ids: bigint[]) {
  const raw = await node.call({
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
  if (answers.length !== ids.length) throw new Error("answers are missing");
  return ids.map((id, i) => {
    if (!answers[i].success) throw new Error(`reviews(${id}) was not answered`);
    const review = REVIEWS.decodeFunctionResult(
      "reviews",
      answers[i].returnData,
    );
    return review.createdAt > 0n ? { id, review } : null;
  });
}

/**
 * The newest review id onchain, or 0 when there is none. Ids count up from 1
 * and reviews(id) is empty past the end, so each read asks about up to 64
 * evenly spaced ids between the newest one seen (`low`) and the lowest one
 * seen empty (`high`). Seven reads cover 2^40 ids. Throws if the two have
 * not met by then, rather than call an older review the newest.
 */
export async function newestReviewId(node: Caller): Promise<bigint> {
  let low = 0n;
  let high = 1n << 40n;
  for (let read = 0; read < 8 && high - low > 1n; read++) {
    const step = (high - low) / 64n + 1n;
    const ids: bigint[] = [];
    for (let id = low + step; id < high; id += step) ids.push(id);
    const found = await readReviews(node, ids);
    const firstMissing = found.findIndex((review) => review === null);
    if (firstMissing === -1) low = ids[ids.length - 1];
    else {
      if (firstMissing > 0) low = ids[firstMissing - 1];
      high = ids[firstMissing];
    }
  }
  if (high - low > 1n) throw new Error("the newest review id was not found");
  return low;
}

/** The author of the newest review posted through anon.ethos.network. */
export async function findWallet(
  node: Caller,
  log: (line: string) => void = () => {},
): Promise<string> {
  const newest = await newestReviewId(node);
  if (newest === 0n) throw new Error("the contract answered no review at all");
  log(`newest review id onchain: ${newest}`);
  let next = newest;
  for (let read = 0; read < SEARCH_READS && next >= 1n; read++) {
    const ids: bigint[] = [];
    for (; next >= 1n && ids.length < SEARCH_BATCH; next--) ids.push(next);
    for (const found of await readReviews(node, ids)) {
      if (found && found.review.metadata.includes("anon.ethos.network")) {
        log(
          `wallet found as the author of review ${found.id} (source anon.ethos.network)`,
        );
        return found.review.author;
      }
    }
  }
  throw new Error(
    `no anon.ethos.network review in the newest ${newest - next} reviews`,
  );
}

/** One successful transaction from the wallet to the review contract. */
export interface ExplorerRow {
  hash: string;
  createdAt: number;
  id?: string;
}
/** A page of the wallet's transactions and the stretch of time it covers. */
export interface ExplorerPage {
  rows: ExplorerRow[];
  oldest: number;
  newest: number;
}

/**
 * One review the count read, against Blockscout's page. "yes": the same
 * time, and the same id where Blockscout gave one. "NO": Blockscout has it
 * otherwise, or has no such transaction at a time its page covers. "not
 * matched": Blockscout was not read, or its page does not reach that time.
 */
export function matchReview(
  review: { id: string; createdAt: number },
  page: ExplorerPage | null,
): { match: "yes" | "NO" | "not matched"; tx?: ExplorerRow } {
  if (!page) return { match: "not matched" };
  const tx = page.rows.find((row) => row.id === review.id) ??
    page.rows.find((row) => row.createdAt === review.createdAt);
  if (tx) {
    const same = tx.createdAt === review.createdAt &&
      (tx.id ?? review.id) === review.id;
    return { match: same ? "yes" : "NO", tx };
  }
  const covered = review.createdAt >= page.oldest &&
    review.createdAt <= page.newest;
  return { match: covered ? "NO" : "not matched" };
}

/**
 * Blockscout's record of the wallet's transactions (GET, public). Throws
 * unless it answered with a list: an error status and a challenge page both
 * mean it was not read.
 */
async function blockscout(base: string, wallet: string): Promise<ExplorerPage> {
  const url = `${base}/api/v2/addresses/${wallet}/transactions?filter=from`;
  const response = await fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Blockscout answered ${response.status}`);
  }
  let items: Array<Record<string, any>>;
  try {
    items = (await response.json()).items;
  } catch {
    throw new Error("Blockscout did not answer with JSON");
  }
  if (!Array.isArray(items)) throw new Error("Blockscout answered no list");
  const rows: ExplorerRow[] = [];
  const times: number[] = [];
  for (const tx of items) {
    const time = Math.floor(Date.parse(tx.timestamp) / 1000);
    if (Number.isFinite(time)) times.push(time);
    if (String(tx.to?.hash).toLowerCase() !== CONTRACT.toLowerCase()) continue;
    if (tx.status !== "ok" || !Number.isFinite(time)) continue;
    rows.push({ hash: String(tx.hash), createdAt: time });
  }
  // The review id is in each transaction's ReviewCreated log.
  for (const row of rows.slice(0, 5)) {
    try {
      const logs = await (await fetch(
        `${base}/api/v2/transactions/${row.hash}/logs`,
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
  // The page covers from its oldest transaction to its newest; nothing is
  // said about a review outside that.
  return {
    rows,
    oldest: times.length ? Math.min(...times) : Infinity,
    newest: times.length ? Math.max(...times) : -Infinity,
  };
}

/** Runs the whole check and returns the exit code: 0 proven, 1 not. */
async function main(): Promise<number> {
  const RPC_URL = Deno.env.get("PROOF_RPC_URL") || DEFAULT_RPC_URL;
  const BLOCKSCOUT = Deno.env.get("PROOF_BLOCKSCOUT_URL") || DEFAULT_BLOCKSCOUT;
  const RUNS = Number(Deno.env.get("PROOF_RUNS") || DEFAULT_RUNS);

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

  const out: string[] = [];
  const say = (line = "") => {
    console.log(line);
    out.push(line);
  };
  /** A line a later reader can fetch from the check run without signing in. */
  const annotate = (title: string, text: string, level = "notice") => {
    if (Deno.env.get("GITHUB_ACTIONS")) {
      console.log(`::${level} title=${title}::${text.replaceAll("\n", "%0A")}`);
    }
  };
  /** Says the verdict, writes the job summary and returns the exit code. */
  const finish = async (facts: ProofFacts): Promise<number> => {
    const verdict = decide(facts);
    say();
    for (const note of verdict.notes) say(`Note: ${note}.`);
    say(
      verdict.pass
        ? "**PROVEN: the review count works against this RPC.**"
        : `**UNPROVEN: ${verdict.failures.join("; ")}.**`,
    );
    annotate(
      "review-count-proof-verdict",
      [
        verdict.pass ? "PROVEN" : `UNPROVEN: ${verdict.failures.join("; ")}`,
        ...verdict.notes,
      ].join("\n"),
      verdict.pass ? "notice" : "error",
    );
    const summary = Deno.env.get("GITHUB_STEP_SUMMARY");
    if (summary) {
      await Deno.writeTextFile(summary, out.join("\n") + "\n", { append: true });
    }
    provider.destroy();
    return verdict.pass ? 0 : 1;
  };

  let wallet = Deno.args[0] ?? "";
  try {
    if (!wallet) wallet = await findWallet(provider, console.log);
    wallet = ethers.getAddress(wallet);
  } catch (error) {
    say(`### reserveReviewSlot against ${RPC_URL}: no wallet to count for`);
    say(`The search for the wallet's address failed: ${nodeWords(error) || error}`);
    return await finish({
      walletFound: false,
      runs: RUNS,
      succeeded: 0,
      reviewsRead: 0,
      explorer: null,
    });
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
      const nonce = await reserveReviewSlot(
        watched(provider, seen),
        wallet,
        CONTRACT,
        { service: "x.com", account: "0" },
      );
      result = `ok, nonce ${nonce}`;
    } catch (error) {
      result = error instanceof ReviewCapError
        ? error.reason
        : `threw ${(error as Error)?.name}`;
    } finally {
      console.error = realError;
    }
    const ms = Math.round(performance.now() - started);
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
  say(
    `**${succeeded} of ${RUNS} runs counted; ${RUNS - succeeded} failed. At least ${runsNeeded(RUNS)} must count.**`,
  );
  annotate(
    "review-count-proof-runs",
    `${succeeded}/${RUNS} counted against ${RPC_URL} wallet ${wallet}\n${compact.join("\n")}`,
  );

  say();
  say("### The wallet's newest reviews, as the count read them, against Blockscout");
  let page: ExplorerPage | null = null;
  try {
    page = await blockscout(BLOCKSCOUT, wallet);
  } catch (error) {
    say(`Blockscout could not be read from here (${(error as Error).message}), so nothing below is matched; match by hand at ${BLOCKSCOUT}/address/${wallet}?tab=txs`);
  }
  say();
  say("| review id | createdAt (count) | createdAt (UTC) | Blockscout transaction | Blockscout time | Blockscout id | match |");
  say("|---|---|---|---|---|---|---|");
  const rows = [...newest].sort((a, b) => Number(BigInt(b[0]) - BigInt(a[0])))
    .slice(0, 5);
  const matches: string[] = [];
  let agreed = 0;
  let disagreed = 0;
  for (const [id, createdAt] of rows) {
    const { match, tx } = matchReview({ id, createdAt }, page);
    if (match === "yes") agreed++;
    if (match === "NO") disagreed++;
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

  return await finish({
    walletFound: true,
    runs: RUNS,
    succeeded,
    reviewsRead: newest.size,
    explorer: page ? { agreed, disagreed } : null,
  });
}

if (import.meta.main) Deno.exit(await main());
