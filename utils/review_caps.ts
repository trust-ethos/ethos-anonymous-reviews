// Daily caps on what the app wallet posts, counted from the wallet's own
// public ReviewCreated events on the review contract.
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

// Base (mainnet and Sepolia) makes one block every 2 seconds. The count
// checks this against real block times and refuses to guess if it is off.
const BLOCK_SECONDS = 2;
export const CAP_WINDOW_BLOCKS = CAP_WINDOW_SECONDS / BLOCK_SECONDS;

// RPC providers refuse eth_getLogs over too many blocks, so a day is read in
// slices. REVIEW_LOG_CHUNK_BLOCKS (a plain variable) overrides the slice size
// for a provider with a tighter limit.
export const LOG_CHUNK_BLOCKS = 5_000;

const REVIEW_CREATED_TOPIC = ethers.id(
  "ReviewCreated(uint8,address,bytes32,address,uint256,uint256)",
);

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
  getLogs(filter: {
    address: string;
    topics: string[];
    fromBlock: number;
    toBlock: number;
  }): Promise<
    ReadonlyArray<{
      blockNumber: number;
      topics: ReadonlyArray<string>;
      removed?: boolean;
    }>
  >;
}

/**
 * The attestationHash topic of a ReviewCreated event for this target:
 * keccak256(abi.encode(service, account)). Checked against review 600554
 * (tests/review_caps_test.ts).
 */
export function attestationHash(service: string, account: string): string {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(["string", "string"], [
      service,
      account,
    ]),
  );
}

function logChunkBlocks(): number {
  const configured = Number(Deno.env.get("REVIEW_LOG_CHUNK_BLOCKS"));
  return Number.isInteger(configured) && configured > 0
    ? configured
    : LOG_CHUNK_BLOCKS;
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
  let head: { number: number; timestamp: number } | null;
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
  if (!Number.isInteger(nonce) || !Number.isInteger(pendingNonce)) {
    throw unavailable("nonce is not a number");
  }
  if (pendingNonce !== nonce) {
    // Something from this wallet is still on its way. Wait for it to land
    // rather than count without it or send over it.
    throw new ReviewCapError("busy");
  }

  // The window is the last CAP_WINDOW_BLOCKS blocks. The block just before
  // it must be at least 24 hours older than the head, or the window is short.
  const fromBlock = Math.max(0, head.number - CAP_WINDOW_BLOCKS + 1);
  if (fromBlock > 0) {
    let before: { number: number; timestamp: number } | null;
    try {
      before = await reader.getBlock(fromBlock - 1);
    } catch (error) {
      throw unavailable("reading the block before the window failed", error);
    }
    if (!before || before.timestamp > head.timestamp - CAP_WINDOW_SECONDS) {
      throw unavailable("blocks do not span 24 hours");
    }
  }

  const authorTopic = ethers.zeroPadValue(wallet, 32).toLowerCase();
  const chunk = logChunkBlocks();
  const ranges: Array<{ fromBlock: number; toBlock: number }> = [];
  for (let from = fromBlock; from <= head.number; from += chunk) {
    ranges.push({
      fromBlock: from,
      toBlock: Math.min(from + chunk - 1, head.number),
    });
  }

  const targetTopic = attestationHash(target.service, target.account);
  let total = 0;
  let forTarget = 0;
  try {
    const slices = await Promise.all(ranges.map((range) =>
      reader.getLogs({
        address: contractAddress,
        topics: [REVIEW_CREATED_TOPIC, authorTopic],
        ...range,
      })
    ));
    slices.forEach((logs, i) => {
      if (!Array.isArray(logs)) throw new Error("logs are not a list");
      for (const log of logs) {
        if (log.removed) continue;
        // A log that is not what was asked for means the answer cannot be
        // trusted to be complete either.
        if (
          !(log.blockNumber >= ranges[i].fromBlock) ||
          !(log.blockNumber <= ranges[i].toBlock) ||
          log.topics?.length !== 4 ||
          log.topics[0] !== REVIEW_CREATED_TOPIC ||
          log.topics[1].toLowerCase() !== authorTopic
        ) {
          throw new Error("unexpected log in answer");
        }
        total++;
        if (log.topics[2].toLowerCase() === targetTopic) forTarget++;
      }
    });
  } catch (error) {
    throw unavailable("reading the wallet's review events failed", error);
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
  return /nonce too low|nonce has already been used|already known|replacement transaction underpriced/i
    .test(message);
}
