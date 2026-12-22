// Read-only check that the daily review count works against a real RPC.
// Run by .github/workflows/live-review-count.yml; exits 1 when it fails.
//
//   deno run --allow-net=mainnet.base.org,base.blockscout.com \
//     --allow-env scripts/prove_review_count.ts [wallet address]
//
// Runs the real reserveReviewSlot (utils/review_caps.ts) RUNS times through
// the same kind of provider the app builds, with nothing tried again around
// it: the only retries are the count's own. It prints for each run whether
// it succeeded, how many attempts the count made (more than one means a node
// did not have the block yet), the failing step and error code if it didn't,
// how many requests it made and how long it took, then the wallet's newest
// reviews as
// the count read them, next to Blockscout's record of the same transactions.
//
// It fails (see decide) when the wallet's address can't be found (the verdict
// says why: which read failed, or what the search found), when fewer
// than 19 of 20 runs count, when no run read any review, or when Blockscout
// answered and disagrees with the reviews the count read. Blockscout being
// out of reach is said ("not matched") and is not a failure on its own.
//
// It only reads: eth_getBlockByNumber, eth_getTransactionCount, eth_call and
// ethers' own eth_chainId. No key is read or needed, nothing is signed and
// nothing is sent. The wallet is its PUBLIC address: given as the argument,
// or PINNED_WALLET (confirmed, see there), or else searched for
// onchain (findWallet): the author of the most reviews, among the newest
// SCAN_DEPTH, that carry exactly what the app writes (isAppReview). One
// review proves nothing, since anyone can post a copy.
//
// Everything a node or Blockscout said is cleaned (clean) before it is
// printed, so it cannot start a GitHub workflow command or break a table.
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
/**
 * The app wallet's PUBLIC address. When set, it is used and the search below
 * is not made (set it to "" to search again).
 *
 * Confirmed on 2026-12-22: the search's live run on 6f6be7c found it as the
 * only author of reviews exactly as the app writes them among ids 479790 to
 * 729789 (10 reviews, the newest 600554), and
 * https://api.ethos.network/api/v2/activities/review/600554 shows that
 * review's author as profile 866 "Kairos Agent", with source
 * anon.ethos.network and the app's exact disclaimer, dated 2025-12-22.
 *
 * It MUST change when the app's key changes (MAINNET_PRIVATE_KEY): this check
 * would otherwise go on counting for a wallet the app no longer posts from.
 */
export const PINNED_WALLET = "0xa5E60B3bcd4e9F1fE0f2d36027802dAE184689F8";
/**
 * The wallet search: how many of the newest reviews it reads (the wallet's
 * last known review, of 2025-12-22, was about 130,000 back in December
 * 2026), how many one read asks for (halved, down to the least, when a read
 * fails), how many reads are in flight at once, and how long it may take
 * before it stops and says how far it got. The job's timeout
 * (live-review-count.yml) leaves room after it for the runs and Blockscout.
 */
const SCAN_DEPTH = 250_000;
const SCAN_BATCH = 200;
const SCAN_LEAST_BATCH = 50;
const SCAN_LANES = 4;
const SCAN_BUDGET_MS = 5 * 60_000;
/** How long one Blockscout page may take before it counts as not read. */
const BLOCKSCOUT_TIMEOUT_MS = 10_000;

/** What the app writes as `source` in a review's metadata. */
const APP_SOURCE = "anon.ethos.network";
const APP_SOURCE_HEX = ethers.hexlify(ethers.toUtf8Bytes(APP_SOURCE)).slice(2);
/**
 * Every disclaimer the app has put first in metadata.description: today's
 * (ANONYMOUS_DISCLAIMER, utils/blockchain.ts) and, before 2025-07-05, the
 * reviewer's own level, which was "reputable" or "exemplary".
 */
export const APP_DISCLAIMERS = ["reputable+", "reputable", "exemplary"].map(
  (level) =>
    `_This review was left anonymously by a **${level}** Ethos user via anon.ethos.network_\n\n`,
);

/**
 * True only for metadata exactly as the app writes it: JSON whose `source`
 * is anon.ethos.network and whose `description` starts with one of the
 * app's disclaimers. Anything else, and anything that is not JSON, is false.
 */
export function isAppReview(metadata: string): boolean {
  try {
    const parsed = JSON.parse(metadata);
    return parsed !== null && typeof parsed === "object" &&
      parsed.source === APP_SOURCE && typeof parsed.description === "string" &&
      APP_DISCLAIMERS.some((disclaimer) =>
        parsed.description.startsWith(disclaimer)
      );
  } catch {
    return false;
  }
}

/**
 * Text from outside (a node's error, Blockscout's JSON) made safe to print:
 * one line, with no control characters, no "::" for GitHub to read as a
 * workflow command and no "|" to break a table.
 */
export function clean(text: unknown, most = 200): string {
  return String(text)
    // deno-lint-ignore no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replaceAll("::", ": :")
    .replaceAll("|", "/")
    .slice(0, most);
}

/**
 * One GitHub workflow command for an annotation. `text` may have newlines
 * of our own; they and "%" are escaped as GitHub asks, so the command is
 * always exactly one line.
 */
export function workflowCommand(
  level: string,
  title: string,
  text: string,
): string {
  const data = text.replaceAll("%", "%25").replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
  return `::${level} title=${title}::${data}`;
}

const REVIEWS = new ethers.Interface([
  "function reviews(uint256 id) view returns (bool archived, uint8 score, address author, address subject, uint256 reviewId, uint256 createdAt, string comment, string metadata, (string account, string service) attestationDetails)",
  "event ReviewCreated(uint8 score, address indexed author, bytes32 indexed attestationHash, address indexed subject, uint256 reviewId, uint256 profileId)",
]);
const REVIEWS_SELECTOR = REVIEWS.getFunction("reviews")!.selector;
const MULTICALL3 = new ethers.Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);

/** What the script has learned; decide turns it into pass or fail. */
export interface ProofFacts {
  walletFound: boolean;
  /** Why the wallet was not found, in words fit for the verdict. */
  walletReason?: string;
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
    failures.push(
      "the wallet's address could not be found" +
        (facts.walletReason ? `: ${facts.walletReason}` : ""),
    );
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
  return clean(words, 120);
}

/** Why a read failed: the error's code and what the node said, cleaned. */
function why(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const words = nodeWords(error) || clean((error as Error)?.message ?? error);
  return `${code ? `${clean(code, 40)} ` : ""}${words}`;
}

interface Seen {
  /** Latest blocks read: one for each attempt the count made. */
  attempts: number;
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
      seen.errors.push(`${what}: ${clean(code ?? "", 40)} ${nodeWords(error)}`);
      throw error;
    }
  };
  return {
    getBlock: (tag) => {
      if (tag === "latest") seen.attempts++;
      return note(`getBlock(${tag})`, provider.getBlock(tag));
    },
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
 * Reads reviews(id) for each id in one eth_call at `latest`: the review as
 * the contract answered it (`data`, still encoded: decoding a quarter of a
 * million of them is too slow, and the search needs few), or null where the
 * contract holds none (its getter answers an empty review, it does not
 * revert). Throws if any part was not answered: a read that failed must
 * never look like "no review here".
 */
async function readReviews(node: Caller, ids: bigint[]) {
  const raw = await node.call({
    to: MULTICALL3_ADDRESS,
    data: MULTICALL3.encodeFunctionData("aggregate3", [
      ids.map((id) => ({
        target: CONTRACT,
        allowFailure: true,
        // reviews(id): the selector and the id as one 32-byte word.
        callData: REVIEWS_SELECTOR + id.toString(16).padStart(64, "0"),
      })),
    ]),
  });
  const [answers] = MULTICALL3.decodeFunctionResult("aggregate3", raw);
  if (answers.length !== ids.length) throw new Error("answers are missing");
  return ids.map((id, i) => {
    const data: string = answers[i].returnData;
    // createdAt is the sixth 32-byte word of the answer.
    if (!answers[i].success || data.length < 2 + 64 * 6) {
      throw new Error(`reviews(${id}) was not answered`);
    }
    return BigInt("0x" + data.slice(2 + 64 * 5, 2 + 64 * 6)) > 0n
      ? { id, data }
      : null;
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

/** One author of reviews that are exactly as the app writes them. */
export interface Candidate {
  author: string;
  matches: number;
  /** The newest of them, and when it was created (seconds). */
  newestId: bigint;
  newestAt: number;
}

/** What the wallet search read and what it concluded. */
export interface WalletSearch {
  /** The chosen address, or null with `reason` saying why none was. */
  wallet: string | null;
  reason: string | null;
  /** Every author with a match among the ids read, most matches first. */
  candidates: Candidate[];
  newestId: bigint | null;
  /** The ids read, all of them, or null if none was. */
  scanned: { from: bigint; to: bigint } | null;
  /** True only when every id the search set out to read was read. */
  complete: boolean;
}

export interface ScanOptions {
  depth?: number;
  budgetMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * Searches for the app wallet: reads the newest `depth` reviews and counts,
 * for each author, the reviews that are exactly as the app writes them
 * (isAppReview). The wallet is the author with the most, never just the
 * newest: one review with copied metadata does not make its author the
 * wallet. It never throws and never guesses: a failed read, a run out of
 * time, no match and a tie each end with no wallet and their own reason, and
 * a tally from a search that stopped early is marked as not complete.
 */
export async function findWallet(
  node: Caller,
  options: ScanOptions = {},
): Promise<WalletSearch> {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const budgetMs = options.budgetMs ?? SCAN_BUDGET_MS;
  const deadline = now() + budgetMs;
  const outOfTime = Symbol("out of time");
  /** `work`, or outOfTime if the budget ends first. */
  const within = async <T>(work: Promise<T>): Promise<T | typeof outOfTime> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<typeof outOfTime>((resolve) => {
      timer = setTimeout(
        () => resolve(outOfTime),
        Math.max(0, deadline - now()),
      );
    });
    work.catch(() => {}); // if it fails after time ran out, nobody is waiting
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  };

  const search: WalletSearch = {
    wallet: null,
    reason: null,
    candidates: [],
    newestId: null,
    scanned: null,
    complete: false,
  };
  const budget = `the time budget of ${Math.round(budgetMs / 1000)} s ran out`;
  let newest: bigint | typeof outOfTime;
  try {
    newest = await within(newestReviewId(node));
  } catch (error) {
    search.reason = `the read for the newest review id failed (${why(error)})`;
    return search;
  }
  if (newest === outOfTime) {
    search.reason = `${budget} before the newest review id was read`;
    return search;
  }
  search.newestId = newest;
  if (newest === 0n) {
    search.reason = "the contract answered no review at all";
    return search;
  }
  log(`newest review id onchain: ${newest}`);

  const depth = BigInt(options.depth ?? SCAN_DEPTH);
  const last = newest > depth ? newest - depth + 1n : 1n;
  const wanted = `reviews ${last} to ${newest}`;
  let batch = SCAN_BATCH;
  /** One read, or two of half the size (and smaller reads from then on). */
  const read = async (
    ids: bigint[],
  ): Promise<Awaited<ReturnType<typeof readReviews>>> => {
    try {
      return await readReviews(node, ids);
    } catch (error) {
      if (ids.length <= SCAN_LEAST_BATCH) {
        throw new Error(
          `the read of reviews ${ids[ids.length - 1]} to ${ids[0]} failed (${
            why(error)
          })`,
        );
      }
      const half = Math.ceil(ids.length / 2);
      batch = Math.min(batch, Math.max(SCAN_LEAST_BATCH, half));
      return [
        ...await read(ids.slice(0, half)),
        ...await read(ids.slice(half)),
      ];
    }
  };

  const tally = new Map<string, Candidate>();
  let next = newest;
  let stopped = "";
  while (next >= last) {
    if (now() >= deadline) {
      stopped = budget;
      break;
    }
    const lanes: bigint[][] = [];
    let at = next;
    for (let lane = 0; lane < SCAN_LANES && at >= last; lane++) {
      const ids: bigint[] = [];
      for (; at >= last && ids.length < batch; at--) ids.push(at);
      lanes.push(ids);
    }
    const settled = await within(Promise.allSettled(lanes.map(read)));
    if (settled === outOfTime) {
      stopped = budget;
      break;
    }
    const failed = settled.find((lane) => lane.status === "rejected");
    if (failed) {
      stopped = clean((failed as PromiseRejectedResult).reason?.message, 300);
      break;
    }
    // Newest first, so the first of an author's reviews seen is their newest.
    for (const lane of settled) {
      for (const found of (lane as PromiseFulfilledResult<any>).value) {
        // The app's metadata holds its source as plain text, so an answer
        // without those bytes cannot be the app's and is not decoded.
        if (!found || !found.data.includes(APP_SOURCE_HEX)) continue;
        let review: ethers.Result;
        try {
          review = REVIEWS.decodeFunctionResult("reviews", found.data);
        } catch {
          continue;
        }
        if (!isAppReview(review.metadata)) continue;
        const author = ethers.getAddress(review.author);
        const candidate = tally.get(author);
        if (candidate) candidate.matches++;
        else {
          tally.set(author, {
            author,
            matches: 1,
            newestId: found.id,
            newestAt: Number(review.createdAt),
          });
        }
      }
    }
    next = at;
    search.scanned = { from: next + 1n, to: newest };
  }
  search.candidates = [...tally.values()].sort((a, b) =>
    b.matches - a.matches || Number(b.newestId - a.newestId)
  );
  search.complete = !stopped;
  const read_ = search.scanned
    ? `reviews ${search.scanned.from} to ${search.scanned.to}`
    : "no review";
  const [first, second] = search.candidates;
  if (stopped) {
    search.reason =
      `${stopped}; the search stopped with ${read_} read, of ${wanted}, so its tally is partial and no wallet was chosen`;
  } else if (!first) {
    search.reason =
      `no review exactly as the app writes them (source ${APP_SOURCE} and its disclaimer) among ${read_}`;
  } else if (second && second.matches === first.matches) {
    search.reason =
      `no clear winner: ${first.author} and ${second.author} each have ${first.matches} matching reviews among ${read_}`;
  } else {
    search.wallet = first.author;
  }
  return search;
}

/** The search as lines for the summary and the check run's annotation. */
export function searchReport(search: WalletSearch): string[] {
  const lines: string[] = [];
  lines.push(
    search.scanned
      ? `review ids read: ${search.scanned.from} to ${search.scanned.to} (${
        search.scanned.to - search.scanned.from + 1n
      } reviews; ${
        search.complete ? "complete" : "PARTIAL: the search stopped early"
      }); newest review id onchain ${search.newestId}`
      : `review ids read: none; newest review id onchain ${
        search.newestId ?? "not read"
      }`,
  );
  lines.push(
    `authors of reviews exactly as the app writes them${
      search.complete ? "" : " (partial tally)"
    }: ${search.candidates.length}`,
  );
  for (const candidate of search.candidates.slice(0, 10)) {
    lines.push(
      `candidate ${candidate.author}: ${candidate.matches} matching reviews, newest id ${candidate.newestId} of ${
        new Date(candidate.newestAt * 1000).toISOString().slice(0, 10)
      }`,
    );
  }
  if (search.candidates.length > 10) {
    lines.push(`and ${search.candidates.length - 10} more with fewer`);
  }
  lines.push(
    search.wallet
      ? `chosen: ${search.wallet} (the most matching reviews)`
      : `chosen: none (${search.reason})`,
  );
  return lines;
}

/**
 * The wallet to count for and how it was come by: the argument, else the
 * pinned address, else the search. With either address no search is made.
 */
export async function resolveWallet(
  node: Caller,
  given: { argument?: string; pinned?: string },
  options: ScanOptions = {},
): Promise<
  {
    wallet: string | null;
    how: string;
    reason: string | null;
    search?: WalletSearch;
  }
> {
  const known: Array<[string | undefined, string]> = [
    [given.argument, "given as the argument"],
    [given.pinned, "pinned in the script (PINNED_WALLET)"],
  ];
  for (const [address, how] of known) {
    if (!address) continue;
    if (!ethers.isAddress(address)) {
      return {
        wallet: null,
        how,
        reason: `the address ${how} is not an address`,
      };
    }
    return { wallet: ethers.getAddress(address), how, reason: null };
  }
  const search = await findWallet(node, options);
  return {
    wallet: search.wallet,
    how: "found by the onchain search",
    reason: search.reason,
    search,
  };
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
export async function blockscout(
  base: string,
  wallet: string,
  timeoutMs = BLOCKSCOUT_TIMEOUT_MS,
): Promise<ExplorerPage> {
  const url = `${base}/api/v2/addresses/${wallet}/transactions?filter=from`;
  // Each page has `timeoutMs` to answer in full: a hang is "not read".
  const get = (url: string) =>
    fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  let response: Response;
  try {
    response = await get(url);
  } catch (error) {
    throw new Error(
      (error as Error)?.name === "TimeoutError"
        ? `Blockscout did not answer within ${timeoutMs / 1000} s`
        : `Blockscout could not be reached (${
          clean((error as Error)?.message, 120)
        })`,
    );
  }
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
    rows.push({ hash: clean(tx.hash, 66), createdAt: time });
  }
  // The review id is in each transaction's ReviewCreated log.
  for (const row of rows.slice(0, 5)) {
    try {
      const logs = await (await get(
        `${base}/api/v2/transactions/${encodeURIComponent(row.hash)}/logs`,
      )).json();
      for (const log of logs.items) {
        const parsed = REVIEWS.parseLog({
          topics: log.topics.filter((topic: unknown) => topic),
          data: log.data,
        });
        if (parsed?.name === "ReviewCreated") {
          row.id = String(parsed.args.reviewId);
        }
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
  const SCAN_BUDGET = Deno.env.get("PROOF_SCAN_BUDGET_MS");

  // Every HTTP request ethers makes, counted where it leaves the process.
  const http = {
    requests: 0,
    methods: [] as string[],
    statuses: [] as number[],
  };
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
      console.log(workflowCommand(level, title, text));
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
      await Deno.writeTextFile(summary, out.join("\n") + "\n", {
        append: true,
      });
    }
    provider.destroy();
    return verdict.pass ? 0 : 1;
  };

  // The search reads on a provider of its own, one request per read, so its
  // reads can be in flight together; the runs below use the app's kind.
  const scanner = new ethers.JsonRpcProvider(RPC_URL, undefined, {
    batchMaxCount: 1,
  });
  const resolved = await resolveWallet(
    scanner,
    { argument: Deno.args[0], pinned: PINNED_WALLET },
    {
      log: console.log,
      ...(SCAN_BUDGET ? { budgetMs: Number(SCAN_BUDGET) } : {}),
    },
  );
  scanner.destroy();
  const found = [
    `wallet (public address): ${
      resolved.wallet ?? "not found"
    } · ${resolved.how}`,
    ...(resolved.search ? searchReport(resolved.search) : []),
  ];
  annotate(
    "review-count-proof-wallet",
    found.join("\n"),
    resolved.wallet ? "notice" : "error",
  );
  if (!resolved.wallet) {
    say(`### reserveReviewSlot against ${RPC_URL}: no wallet to count for`);
    say(`The wallet's address could not be found: ${resolved.reason}.`);
    say();
    for (const line of found) say(`- ${line}`);
    return await finish({
      walletFound: false,
      walletReason: resolved.reason ?? undefined,
      runs: RUNS,
      succeeded: 0,
      reviewsRead: 0,
      explorer: null,
    });
  }
  const wallet = resolved.wallet;
  await new Promise((resolve) => setTimeout(resolve, 3000));

  say(`### reserveReviewSlot, ${RUNS} read-only runs against ${RPC_URL}`);
  say(`wallet ${wallet} · contract ${CONTRACT} · ${new Date().toISOString()}`);
  say();
  for (const line of found) say(`- ${line}`);
  say();
  say(
    "| run | result | attempts | failing step | code | reads | HTTP requests (JSON-RPC calls) | HTTP statuses other than 200 | ms |",
  );
  say("|---|---|---|---|---|---|---|---|---|");

  const realError = console.error;
  const newest = new Map<string, number>();
  const compact: string[] = [];
  let succeeded = 0;
  let retried = 0;
  for (let run = 1; run <= RUNS; run++) {
    const seen: Seen = {
      attempts: 0,
      reads: 0,
      errors: [],
      wrongBlock: 0,
      reviews: new Map(),
    };
    http.requests = 0;
    http.methods = [];
    http.statuses = [];
    // The count names its failing step in its one log line; keep it.
    let step = "";
    let code = "";
    console.error = (...args: unknown[]) => {
      if (String(args[0]).includes("Review cap count unavailable")) {
        step = clean(args[1] ?? "", 80);
        code = clean(args[2] ?? "", 40);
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
        : `threw ${clean((error as Error)?.name, 40)}`;
    } finally {
      console.error = realError;
    }
    const ms = Math.round(performance.now() - started);
    // A cap or "busy" is an answer: every read worked. Only
    // count-unavailable (or anything thrown) is a failed count.
    const failed = result === "count-unavailable" || result.startsWith("threw");
    if (!failed) succeeded++;
    if (seen.attempts > 1) retried++;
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
      `| ${run} | ${result} | ${seen.attempts} | ${step}${
        detail ? ` (${detail})` : ""
      } | ${code} | ${seen.reads} | ${http.requests} (${http.methods.length}) | ${odd} | ${ms} |`,
    );
    compact.push(
      `${run}:${
        failed ? "FAIL" : "ok"
      }[${result}] a${seen.attempts} ${step} ${code} ${detail} r${seen.reads} h${http.requests}/${http.methods.length} ${
        odd ? `s${odd} ` : ""
      }${ms}ms`
        .replace(/\s+/g, " "),
    );
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  }
  say();
  say(
    `**${succeeded} of ${RUNS} runs counted; ${
      RUNS - succeeded
    } failed. At least ${runsNeeded(RUNS)} must count.**`,
  );
  const retries =
    `${retried} of ${RUNS} runs needed a retry (the count took itself again because a node did not have the block yet)`;
  say();
  say(`${retries}.`);
  annotate(
    "review-count-proof-runs",
    `${succeeded}/${RUNS} counted against ${RPC_URL} wallet ${wallet}\n${retries}\n${
      compact.join("\n")
    }`,
  );

  say();
  say(
    "### The wallet's newest reviews, as the count read them, against Blockscout",
  );
  let page: ExplorerPage | null = null;
  try {
    page = await blockscout(BLOCKSCOUT, wallet);
  } catch (error) {
    say(
      `Blockscout could not be read from here (${
        clean((error as Error).message)
      }), so nothing below is matched; match by hand at ${BLOCKSCOUT}/address/${wallet}?tab=txs`,
    );
  }
  say();
  say(
    "| review id | createdAt (count) | createdAt (UTC) | Blockscout transaction | Blockscout time | Blockscout id | match |",
  );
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
      `| ${id} | ${createdAt} | ${new Date(createdAt * 1000).toISOString()} | ${
        tx ? `${BLOCKSCOUT}/tx/${tx.hash}` : ""
      } | ${tx?.createdAt ?? ""} | ${tx?.id ?? ""} | ${match} |`,
    );
    matches.push(
      `${id}@${createdAt} ${
        tx ? `${tx.hash} ${tx.createdAt} ${tx.id ?? "?"}` : "-"
      } ${match}`,
    );
  }
  if (rows.length === 0) say("| none read | | | | | | |");
  annotate(
    "review-count-proof-reviews",
    `wallet ${wallet} newest reviews id@createdAt, Blockscout tx, time, id, match\n${
      matches.join("\n")
    }`,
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
