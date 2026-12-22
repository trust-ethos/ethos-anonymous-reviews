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

/**
 * The most RPC requests one count makes: the head block, the nonce twice,
 * the search for the end of the list, the newest ids if the search did not
 * already return them, and the reviews themselves. Usually it is 5.
 */
export const MAX_COUNT_READS = 3 + MAX_END_SEARCH_READS + 1 + 1;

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
 * Asks the review contract `questions` at the head block, in one RPC request.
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
  const raw = await reader.call({
    to: MULTICALL3_ADDRESS,
    data: MULTICALL3.encodeFunctionData("aggregate3", [calls]),
    blockTag: head.number,
  });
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
 * The wallet's newest reviews at the head block, newest first: at most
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
 * The nonce and the count are read at the same block. A transaction sent
 * with that nonce can only land if the wallet has sent nothing since, so the
 * count is still exact when it does: of two submissions racing for the last
 * slot, on one server or on two, the chain accepts one.
 */
export async function reserveReviewSlot(
  reader: ChainReader,
  wallet: string,
  contractAddress: string,
  target: { service: string; account: string },
): Promise<number> {
  let head: Head | null;
  let nonce: number;
  let pendingNonce: number;
  try {
    head = await reader.getBlock("latest");
    if (!head) throw new Error("no latest block");
    [nonce, pendingNonce] = await Promise.all([
      reader.getTransactionCount(wallet, head.number),
      reader.getTransactionCount(wallet, "pending"),
    ]);
  } catch (error) {
    throw unavailable("reading the latest block and nonce failed", error);
  }
  if (
    !Number.isSafeInteger(head.number) || !Number.isSafeInteger(head.timestamp)
  ) {
    throw unavailable("latest block is not a number");
  }
  if (
    !Number.isSafeInteger(nonce) || nonce < 0 || !Number.isInteger(pendingNonce)
  ) {
    throw unavailable("nonce is not a number");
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
    throw unavailable("reading the wallet's reviews failed", error);
  }

  // Newest first, by the head block's own clock. Archived reviews count: an
  // archived review was still posted.
  let total = 0;
  let forTarget = 0;
  let newer = head.timestamp;
  for (const review of reviews) {
    if (review.createdAt > newer) {
      throw unavailable("the wallet's reviews are out of order");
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
 * The node already holds this review's transaction, so it may be posted
 * although no receipt was seen. What the person is told says so, and asks
 * them to look before sending it again. Not a 503: nothing should retry it.
 */
export class ReviewMaybeSentError extends Error {
  readonly status = 409;

  constructor() {
    super(
      "Your review may already have been sent. Please check the profile on Ethos before trying again.",
    );
    this.name = "ReviewMaybeSentError";
  }
}
