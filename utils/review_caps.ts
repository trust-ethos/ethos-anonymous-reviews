// Daily caps on what the app wallet posts, counted from the review contract's
// own public list of the wallet's reviews and the time each was created.
//
// Nothing here knows who is asking: the only inputs are the wallet's address,
// the contract and the review target, all of which are public onchain. Nothing
// is stored, in memory or anywhere else.
import { ethers } from "ethers";

// The caps, in one place. Measured from the wallet's 82 anonymous reviews
// between 2025-06-16 and 2025-12-22: the busiest 24 hours had 3 reviews of
// one target (95th percentile 2) and 11 reviews in total (95th percentile 10).
export const MAX_REVIEWS_PER_TARGET_PER_DAY = 3;
export const MAX_REVIEWS_PER_DAY = 25;
export const CAP_WINDOW_SECONDS = 24 * 60 * 60;

// The review contract keeps, for every author, the ids of their reviews in
// the order they were posted (reviewIdsByAuthorAddress), and for every review
// the block time it was created at (reviews). The count walks back from the
// wallet's newest review, so it is measured in seconds, never in blocks, and
// reads at most MAX_REVIEWS_PER_DAY reviews however fast blocks come.
const REVIEW_CONTRACT = new ethers.Interface([
  "function reviewIdsByAuthorAddress(address author, uint256 index) view returns (uint256)",
  "function reviews(uint256 id) view returns (bool archived, uint8 score, address author, address subject, uint256 reviewId, uint256 createdAt, string comment, string metadata, (string account, string service) attestationDetails)",
]);

// The id list has no length, and asking past its end reverts. Asked straight
// of an RPC, that revert arrives as an error that looks like any other RPC
// error (geth sends no revert data for it). So every question goes through
// Multicall3 (https://www.multicall3.com, the same address on Base and Base
// Sepolia), which answers "that call reverted" as data inside a successful
// answer, next to the block it was answered at. An RPC failure is then always
// an error and can never read as "no more reviews". It also makes each read
// one RPC request, whatever it asks.
export const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11";
const MULTICALL3 = new ethers.Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
  "function getBlockNumber() view returns (uint256)",
  "function getCurrentBlockTimestamp() view returns (uint256)",
]);
// What Solidity answers for an index past the end of an array: nothing from
// a public getter, or Panic(0x32).
const OUT_OF_RANGE_PANIC = ethers.concat([
  "0x4e487b71",
  ethers.toBeHex(0x32, 32),
]);

// Finding the end of the id list: each read asks about this many places in
// it at once, first the ones just under the wallet's nonce (a wallet cannot
// have posted more reviews than it has sent transactions), then spread over
// what is left. Four reads are enough for a wallet that has sent up to
// 262,144 transactions; past that the count is refused, not guessed.
const PLACES_PER_READ = 64;
const MAX_END_SEARCH_READS = 4;

// A count is taken at one numbered block, and Base's public RPC is several
// nodes behind one address: the node asked for the nonce or the reviews at
// a block may not have it yet, and says so ("block not found"). Asked at the
// latest block itself, that happened on about a third of all counts. So the
// count is pinned to the block this many behind the latest one: its nonce,
// its reviews and its clock are all that block's.
//
// The margin is for node lag only. It is never used to measure time: the 24
// hours are counted from the pinned block's own timestamp. What it costs is
// that a review which landed after the pinned block is not in the count yet;
// the pending nonce is then ahead of the pinned block's, and the answer is
// "busy" until the pinned block has passed it (see reserveReviewSlot).
//
// 10 blocks is 2 seconds at Base's 200 ms a block. Measured on 2026-12-22
// from seven live runs of scripts/prove_review_count.ts against
// mainnet.base.org (140 counts at the latest block): all 46 "block not
// found" answers were to the first read after the latest block was learnt,
// and none of the 272 contract reads that followed at the same block, 40 to
// 150 ms later, was refused. A lagging node was a fraction of a second
// behind, so 2 seconds is about ten times what was seen.
export const PINNED_BLOCKS_BEHIND = 10;

// A node may still lack the pinned block. Then the whole count is taken
// again, pinned behind a new latest block, after a short pause, and after
// the third such answer it is refused. Each attempt is complete in itself:
// nothing read in one is used in another, and no check is relaxed.
//
// The pause is 300 ms, then 600 ms (900 ms at most). It must be longer than
// the 250 ms for which an ethers provider repeats the answer to a request it
// has just made, failures included (cacheTimeout): any shorter and the "new"
// latest block and the refusal could be the old ones, never asked again.
export const MAX_COUNT_ATTEMPTS = 3;
const RETRY_PAUSE_MS = 300;

/**
 * The most RPC requests one attempt at the count makes: the latest block,
 * the pinned block, the nonce twice, the search for the end of the list, the
 * newest ids if the search did not already return them, and the reviews
 * themselves. Usually it is 6.
 */
export const MAX_READS_PER_ATTEMPT = 4 + MAX_END_SEARCH_READS + 1 + 1;
/**
 * The most RPC requests one count makes: every attempt, each at its most.
 * A count that never meets a node without its block makes one attempt.
 */
export const MAX_COUNT_READS = MAX_COUNT_ATTEMPTS * MAX_READS_PER_ATTEMPT;

export type ReviewCapReason =
  | "target-cap"
  | "wallet-cap"
  | "count-unavailable"
  | "busy";

// What the person is told. None of it says anything about earlier reviews
// beyond the fact that a limit was reached.
const REFUSALS: Record<
  ReviewCapReason,
  { status: 429 | 503; message: string }
> = {
  "target-cap": {
    status: 429,
    message:
      "This profile has reached its limit of anonymous reviews for today. Please try again tomorrow.",
  },
  "wallet-cap": {
    status: 429,
    message:
      "Anonymous reviews have reached today's limit. Please try again tomorrow.",
  },
  "count-unavailable": {
    status: 503,
    message:
      "Anonymous reviews are temporarily unavailable. Please try again later.",
  },
  "busy": {
    status: 503,
    message:
      "Another review is being posted right now. Please try again in a moment.",
  },
};

export class ReviewCapError extends Error {
  readonly status: 429 | 503;

  constructor(readonly reason: ReviewCapReason) {
    super(REFUSALS[reason].message);
    this.name = "ReviewCapError";
    this.status = REFUSALS[reason].status;
  }
}

/** The chain reads the count needs. An ethers provider is one. */
export interface ChainReader {
  getBlock(
    tag: number | "latest",
  ): Promise<{ number: number; timestamp: number } | null>;
  getTransactionCount(
    address: string,
    tag: number | "pending",
  ): Promise<number>;
  call(tx: { to: string; data: string; blockTag: number }): Promise<string>;
}

function unavailable(step: string, error?: unknown): ReviewCapError {
  // The step and the error's code only: an RPC error's full text can carry
  // the provider URL. Never the reviewer, never the target.
  const code = (error as { code?: unknown } | null)?.code;
  console.error(
    "⛔ Review cap count unavailable:",
    step,
    typeof code === "string" ? code : "",
  );
  return new ReviewCapError("count-unavailable");
}

type Head = { number: number; timestamp: number };

/**
 * A read at the pinned block (`head` below) that the node refused, kept apart
 * from an answer that was read and found wrong: only the first can mean "no
 * such block yet".
 */
class NodeRefusal {
  constructor(readonly error: unknown) {}
}
function atHead<T>(read: Promise<T>): Promise<T> {
  return read.catch((error) => {
    throw new NodeRefusal(error);
  });
}

/** One attempt at the count that could not be finished, and at which step. */
class AttemptFailed {
  readonly error: unknown;
  /** True when the node only lacked the block the attempt was taken at. */
  readonly blockMissing: boolean;

  constructor(readonly step: string, error?: unknown) {
    this.error = error instanceof NodeRefusal ? error.error : error;
    this.blockMissing = error instanceof NodeRefusal &&
      missingBlock(error.error);
  }
}

// What a node says of a block number it does not have (yet): geth "header
// not found", reth and op-reth "block not found: 0x…", erigon and others
// "unknown block". Nothing wider: a rate limit, a timeout and a revert are
// not this.
const MISSING_BLOCK =
  /\b(?:block|header)(?: for hash)? not found\b|\bunknown block\b|\bcould not find block\b/i;

/**
 * True when a read at a numbered block failed because the node that answered
 * does not have that block.
 *
 * ethers 6.13.2 has no code of its own for it. A nonce read rejects with
 * UNKNOWN_ERROR and the node's words in `error.error.message`; an eth_call
 * rejects with CALL_EXCEPTION ("missing revert data") and the node's words
 * in `error.info.error.message`. So the error is searched, not just its
 * message. A CALL_EXCEPTION that carries revert data is the contract's own
 * answer, whatever its words, and is never this.
 */
export function missingBlock(error: unknown, depth = 0): boolean {
  if (typeof error === "string") return MISSING_BLOCK.test(error);
  if (typeof error !== "object" || error === null || depth > 5) return false;
  const { code, message, shortMessage, error: inner, info, data, cause } =
    error as Record<string, unknown>;
  if (code === "CALL_EXCEPTION" && typeof data === "string") return false;
  return [message, shortMessage, inner, info, data, cause].some((part) =>
    missingBlock(part, depth + 1)
  );
}

/**
 * Asks the review contract `questions` at the pinned block, in one RPC request.
 * Each answer is the returned data, or null where the contract reverted the
 * way an array does for an index past its end. Throws on anything else: an
 * RPC error, an answer that does not decode, one taken at another block.
 */
async function askAtHead(
  reader: ChainReader,
  head: Head,
  contractAddress: string,
  questions: string[],
): Promise<Array<string | null>> {
  const blockNumber = {
    target: MULTICALL3_ADDRESS,
    allowFailure: false,
    callData: MULTICALL3.encodeFunctionData("getBlockNumber"),
  };
  const calls = [
    blockNumber,
    {
      target: MULTICALL3_ADDRESS,
      allowFailure: false,
      callData: MULTICALL3.encodeFunctionData("getCurrentBlockTimestamp"),
    },
    ...questions.map((callData) => ({
      target: contractAddress,
      allowFailure: true,
      callData,
    })),
    // Asked again last and not allowed to fail: a batch that ran out of gas
    // part-way fails as a whole instead of looking like a shorter list.
    blockNumber,
  ];
  const raw = await atHead(reader.call({
    to: MULTICALL3_ADDRESS,
    data: MULTICALL3.encodeFunctionData("aggregate3", [calls]),
    blockTag: head.number,
  }));
  const [answers] = MULTICALL3.decodeFunctionResult("aggregate3", raw);
  if (answers.length !== calls.length) throw new Error("answers are missing");
  const uint = (i: number) => {
    if (!answers[i].success) throw new Error("block not answered");
    return ethers.AbiCoder.defaultAbiCoder().decode(
      ["uint256"],
      answers[i].returnData,
    )[0] as bigint;
  };
  if (
    uint(0) !== BigInt(head.number) || uint(1) !== BigInt(head.timestamp) ||
    uint(answers.length - 1) !== BigInt(head.number)
  ) {
    throw new Error("answered at another block");
  }
  return questions.map((_, i) => {
    const { success, returnData } = answers[i + 2] as unknown as {
      success: boolean;
      returnData: string;
    };
    if (success) return returnData;
    if (returnData === "0x" || returnData === OUT_OF_RANGE_PANIC) return null;
    throw new Error("unexpected revert");
  });
}

/**
 * The wallet's newest reviews at the pinned block, newest first: at most
 * MAX_REVIEWS_PER_DAY of them, each with the time it was created and what it
 * reviewed. Throws unless every part was read and fits together.
 */
async function newestReviews(
  reader: ChainReader,
  head: Head,
  wallet: string,
  contractAddress: string,
  nonce: number,
): Promise<Array<{ createdAt: number; service: string; account: string }>> {
  const ids = new Map<number, bigint>();
  // Reads the review ids at these places in the wallet's list (ascending).
  // Returns how many of them exist; they must all come before the others.
  const readIds = async (places: number[]): Promise<number> => {
    const answers = await askAtHead(
      reader,
      head,
      contractAddress,
      places.map((place) =>
        REVIEW_CONTRACT.encodeFunctionData("reviewIdsByAuthorAddress", [
          wallet,
          place,
        ])
      ),
    );
    let found = answers.indexOf(null);
    if (found === -1) found = answers.length;
    answers.forEach((answer, i) => {
      if ((answer === null) !== (i >= found)) {
        throw new Error("a gap in the list");
      }
      if (answer !== null) {
        ids.set(
          places[i],
          REVIEW_CONTRACT.decodeFunctionResult(
            "reviewIdsByAuthorAddress",
            answer,
          )[0],
        );
      }
    });
    return found;
  };

  // The end of the list: every place below `low` holds a review, and the
  // place `high` is believed not to. Each read narrows the two until they
  // meet, and always sees for itself a place that holds nothing.
  let low = 0;
  let high = nonce;
  let length: number | undefined;
  for (let read = 0; read < MAX_END_SEARCH_READS; read++) {
    const step = read === 0 ? 1 : Math.ceil((high - low + 1) / PLACES_PER_READ);
    const places: number[] = [];
    for (
      let place = high;
      place >= low && places.length < PLACES_PER_READ;
      place -= step
    ) {
      places.unshift(place);
    }
    const found = await readIds(places);
    if (found === places.length) {
      throw new Error("more reviews than transactions");
    }
    if (found > 0) low = places[found - 1] + 1;
    high = places[found];
    if (low === high) {
      length = low;
      break;
    }
  }
  if (length === undefined) throw new Error("end of the list not found");

  const newest: number[] = [];
  for (
    let place = length - 1;
    place >= 0 && newest.length < MAX_REVIEWS_PER_DAY;
    place--
  ) {
    newest.push(place);
  }
  if (newest.length === 0) return [];
  const unread = newest.filter((place) => !ids.has(place)).reverse();
  if (unread.length > 0 && await readIds(unread) !== unread.length) {
    throw new Error("the list changed between reads");
  }

  const answers = await askAtHead(
    reader,
    head,
    contractAddress,
    newest.map((place) =>
      REVIEW_CONTRACT.encodeFunctionData("reviews", [ids.get(place)])
    ),
  );
  return answers.map((answer, i) => {
    if (answer === null) throw new Error("a review could not be read");
    const review = REVIEW_CONTRACT.decodeFunctionResult("reviews", answer);
    const id = ids.get(newest[i]) as bigint;
    const createdAt = Number(review.createdAt);
    const older = i + 1 < newest.length
      ? ids.get(newest[i + 1]) as bigint
      : undefined;
    // A review that is not what was asked for means the answer cannot be
    // trusted to be complete either.
    if (
      review.reviewId !== id ||
      review.author.toLowerCase() !== wallet.toLowerCase() ||
      (older !== undefined && older >= id) ||
      !(createdAt > 0) || createdAt > head.timestamp
    ) {
      throw new Error("unexpected review in answer");
    }
    return {
      createdAt,
      service: String(review.attestationDetails.service),
      account: String(review.attestationDetails.account),
    };
  });
}

/**
 * Counts the wallet's reviews over the last 24 hours and returns the nonce
 * the next review must be sent with, or throws a ReviewCapError.
 *
 * The nonce and the count are read at the same block, PINNED_BLOCKS_BEHIND
 * behind the latest one. A transaction sent with that nonce can only land if
 * the wallet has sent nothing since that block, so the count is still exact
 * when it does: of two submissions racing for the last slot, on one server
 * or on two, the chain accepts one. A review that landed after the pinned
 * block is not in the count, and has used that nonce: the pending nonce
 * shows it ("busy"), and if a lagging node hides it there, the chain refuses
 * the send. The caller must send with the returned nonce and no other.
 *
 * When the node does not have the pinned block, the whole count is taken
 * again behind a new latest block, MAX_COUNT_ATTEMPTS times at most. Nothing
 * else is tried again: a cap and "busy" are answers, and any other failure
 * is refused at once.
 */
export async function reserveReviewSlot(
  reader: ChainReader,
  wallet: string,
  contractAddress: string,
  target: { service: string; account: string },
): Promise<number> {
  for (let attempt = 1;; attempt++) {
    try {
      return await countAtPinnedBlock(reader, wallet, contractAddress, target);
    } catch (failure) {
      if (!(failure instanceof AttemptFailed)) throw failure;
      if (!failure.blockMissing || attempt >= MAX_COUNT_ATTEMPTS) {
        throw unavailable(failure.step, failure.error);
      }
      await new Promise((resolve) =>
        setTimeout(resolve, RETRY_PAUSE_MS * attempt)
      );
    }
  }
}

/**
 * One attempt at the count, all of it at one block: the one
 * PINNED_BLOCKS_BEHIND behind the latest block as one read gives it (the
 * first block, on a chain shorter than that). The latest block gives its
 * number and nothing else. Returns the pinned block's nonce, or throws a cap
 * or "busy" (ReviewCapError), or AttemptFailed when a read failed or an
 * answer could not be trusted.
 */
async function countAtPinnedBlock(
  reader: ChainReader,
  wallet: string,
  contractAddress: string,
  target: { service: string; account: string },
): Promise<number> {
  let latest: Head | null;
  try {
    latest = await reader.getBlock("latest");
    if (!latest) throw new Error("no latest block");
  } catch (error) {
    throw new AttemptFailed("reading the latest block and nonce failed", error);
  }
  if (!Number.isSafeInteger(latest.number) || latest.number < 0) {
    throw new AttemptFailed("latest block is not a number");
  }
  const pinned = Math.max(0, latest.number - PINNED_BLOCKS_BEHIND);

  let head: Head;
  let nonce: number;
  let pendingNonce: number;
  try {
    [head, nonce, pendingNonce] = await Promise.all([
      atHead(
        reader.getBlock(pinned).then((block) => {
          // What a node answers for a block number it does not have.
          if (!block) throw new Error("block not found");
          return block;
        }),
      ),
      atHead(reader.getTransactionCount(wallet, pinned)),
      reader.getTransactionCount(wallet, "pending"),
    ]);
  } catch (error) {
    throw new AttemptFailed("reading the latest block and nonce failed", error);
  }
  if (head.number !== pinned || !Number.isSafeInteger(head.timestamp)) {
    throw new AttemptFailed("pinned block is not the one asked for");
  }
  if (
    !Number.isSafeInteger(nonce) || nonce < 0 || !Number.isInteger(pendingNonce)
  ) {
    throw new AttemptFailed("nonce is not a number");
  }
  if (pendingNonce !== nonce) {
    // Something from this wallet is still on its way. Wait for it to land
    // rather than count without it or send over it.
    throw new ReviewCapError("busy");
  }

  let reviews: Awaited<ReturnType<typeof newestReviews>>;
  try {
    reviews = await newestReviews(reader, head, wallet, contractAddress, nonce);
  } catch (error) {
    throw new AttemptFailed("reading the wallet's reviews failed", error);
  }

  // Newest first, by the pinned block's own clock. Archived reviews count:
  // an archived review was still posted.
  let total = 0;
  let forTarget = 0;
  let newer = head.timestamp;
  for (const review of reviews) {
    if (review.createdAt > newer) {
      throw new AttemptFailed("the wallet's reviews are out of order");
    }
    newer = review.createdAt;
    if (head.timestamp - review.createdAt >= CAP_WINDOW_SECONDS) break;
    total++;
    if (
      review.service === target.service && review.account === target.account
    ) {
      forTarget++;
    }
  }

  if (forTarget >= MAX_REVIEWS_PER_TARGET_PER_DAY) {
    throw new ReviewCapError("target-cap");
  }
  if (total >= MAX_REVIEWS_PER_DAY) {
    throw new ReviewCapError("wallet-cap");
  }
  return nonce;
}

/**
 * True when a send or its confirmation failed because the wallet's nonce was
 * taken by another transaction first: the loser of a race for one slot.
 */
export function lostNonceRace(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (
    code === "NONCE_EXPIRED" || code === "REPLACEMENT_UNDERPRICED" ||
    code === "TRANSACTION_REPLACED"
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /nonce too low|nonce has already been used|replacement transaction underpriced/i
    .test(message);
}

/**
 * True when the node refused a send with "already known": it already holds
 * this very transaction, which may still land. That is not a lost race, and
 * nothing here may say the review was not posted.
 *
 * ethers 6.13.2 has no code of its own for it: the send rejects with
 * UNKNOWN_ERROR ("could not coalesce error") and the node's words are in
 * `error.error.message`, or deeper when an RPC wraps them (`error.error.data`),
 * and only by the way in `error.message`. So the error is searched, not just
 * its message.
 */
export function alreadyKnown(error: unknown, depth = 0): boolean {
  if (typeof error === "string") return /already known/i.test(error);
  if (typeof error !== "object" || error === null || depth > 5) return false;
  const { message, shortMessage, error: inner, info, data, cause } =
    error as Record<string, unknown>;
  return [message, shortMessage, inner, info, data, cause].some((part) =>
    alreadyKnown(part, depth + 1)
  );
}

/**
 * How far a review had got when it failed. A fixed list, so it is safe to
 * log. From "send" on, the signed transaction may have left the server.
 */
export type ReviewStage =
  | "route"
  | "config"
  | "count"
  | "simulate"
  | "send"
  | "confirm"
  | "confirmed";

/**
 * The review's transaction may be with the network although no receipt was
 * seen: the node already holds it, or the send or the wait for confirmation
 * failed in a way that proves nothing. What the person is told says so, and
 * asks them to look before sending it again. Not a 503: nothing should
 * retry it.
 *
 * Carries where it happened and a code from a known list, for the log.
 * Never the error it came from: that can hold the signed transaction.
 */
export class ReviewMaybeSentError extends Error {
  readonly status = 409;

  constructor(
    readonly stage: ReviewStage = "send",
    readonly code: string = "ALREADY_KNOWN",
  ) {
    super(
      "Your review may already have been sent. Please check the profile on Ethos before trying again.",
    );
    this.name = "ReviewMaybeSentError";
  }
}

/** The one thing a person is told when a review fails for an unlisted reason. */
export const REVIEW_NOT_POSTED_MESSAGE =
  "Your review was not posted. Something went wrong on our side. Please try again later.";

/**
 * The review failed where it cannot have been posted: before anything was
 * sent, in a send the node refused because the wallet cannot pay for gas, or
 * in a transaction that was confirmed as reverted. Like
 * ReviewMaybeSentError it carries a stage and a known code and nothing of
 * the error it came from.
 */
export class ReviewNotPostedError extends Error {
  readonly status = 500;

  constructor(readonly stage: ReviewStage, readonly code: string) {
    super(REVIEW_NOT_POSTED_MESSAGE);
    this.name = "ReviewNotPostedError";
  }
}
