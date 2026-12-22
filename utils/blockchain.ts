import { ethers } from "ethers";
import {
  MAX_DESCRIPTION_BYTES,
  MAX_TITLE_BYTES,
  safeErrorCode,
  utf8ByteLength,
  validateReviewContent,
} from "./security.ts";
import {
  alreadyKnown,
  type ChainReader,
  lostNonceRace,
  reserveReviewSlot,
  ReviewCapError,
  ReviewMaybeSentError,
  ReviewNotPostedError,
  type ReviewStage,
} from "./review_caps.ts";

// Environment configuration
export interface BlockchainConfig {
  rpcUrl: string;
  privateKey: string;
  contractAddress: string;
  chainId: number;
}

// Review contract ABI - including events to parse review ID
const REVIEW_CONTRACT_ABI = [
  {
    "inputs": [
      { "internalType": "uint8", "name": "score", "type": "uint8" },
      { "internalType": "address", "name": "subject", "type": "address" },
      { "internalType": "address", "name": "paymentToken", "type": "address" },
      { "internalType": "string", "name": "comment", "type": "string" },
      { "internalType": "string", "name": "metadata", "type": "string" },
      {
        "components": [
          { "internalType": "string", "name": "account", "type": "string" },
          { "internalType": "string", "name": "service", "type": "string" }
        ],
        "internalType": "struct AttestationDetails",
        "name": "attestationDetails",
        "type": "tuple"
      }
    ],
    "name": "addReview",
    "outputs": [],
    "stateMutability": "nonpayable",
    "type": "function"
  },
  {
    "anonymous": false,
    "inputs": [
      { "indexed": false, "internalType": "uint8", "name": "score", "type": "uint8" },
      { "indexed": true, "internalType": "address", "name": "author", "type": "address" },
      { "indexed": true, "internalType": "bytes32", "name": "attestationHash", "type": "bytes32" },
      { "indexed": true, "internalType": "address", "name": "subject", "type": "address" },
      { "indexed": false, "internalType": "uint256", "name": "reviewId", "type": "uint256" },
      { "indexed": false, "internalType": "uint256", "name": "profileId", "type": "uint256" }
    ],
    "name": "ReviewCreated",
    "type": "event"
  }
];

export function getBlockchainConfig(): BlockchainConfig {
  const isTestnet = Deno.env.get("BLOCKCHAIN_NETWORK") === "testnet";
  
  if (isTestnet) {
    return {
      rpcUrl: Deno.env.get("TESTNET_RPC_URL") || "https://sepolia.base.org",
      privateKey: Deno.env.get("TESTNET_PRIVATE_KEY") || "",
      contractAddress: Deno.env.get("TESTNET_CONTRACT_ADDRESS") || "",
      chainId: 84532 // Base Sepolia
    };
  } else {
    return {
      rpcUrl: Deno.env.get("MAINNET_RPC_URL") || "https://mainnet.base.org",
      privateKey: Deno.env.get("MAINNET_PRIVATE_KEY") || "",
      contractAddress: Deno.env.get("MAINNET_CONTRACT_ADDRESS") || "0x6D3A8Fd5cF89f9a429BFaDFd970968F646AFF325",
      chainId: 8453 // Base Mainnet
    };
  }
}

export interface ReviewData {
  score: number; // 0-2 sentiment score (0=negative, 1=neutral, 2=positive)
  subjectAddress: string; // Ethereum address (can be zero address when using attestation)
  comment: string; // Short review title
  description: string; // Detailed review description
  reviewerUsername: string; // X username of reviewer (for attestation)
  subjectXAccountId: string; // X account ID of the person being reviewed (REQUIRED - no fallback to username)
  reviewerReputationLevel?: string; // Reputation level of the reviewer (for anonymous disclaimer)
}

export interface AttestationDetails {
  account: string;
  service: string;
}

export interface ReviewSubmissionResult {
  transactionHash: string;
  reviewId?: number;
}

const ANONYMOUS_DISCLAIMER =
  "_This review was left anonymously by a **reputable+** Ethos user via anon.ethos.network_\n\n";

// The metadata string stored onchain with a review.
function buildMetadata(description: string): string {
  return JSON.stringify({
    description: ANONYMOUS_DISCLAIMER + description,
    source: "anon.ethos.network",
  });
}

// Largest sizes, in UTF-8 bytes, of the strings addReview stores.
export const MAX_ACCOUNT_BYTES = 64; // X account ids are about 20 digits
const SERVICE_BYTES = utf8ByteLength("x.com");
export const MAX_METADATA_BYTES = utf8ByteLength(buildMetadata("")) +
  MAX_DESCRIPTION_BYTES;

// What a review costs, counted from what the contract does with it:
// - every 32 bytes of a stored string fills a fresh storage slot (20,000 gas
//   to set it + 2,100 for first access), plus one slot for the length;
// - every byte is also paid for as calldata (16 gas, counted as non-zero),
//   with 512 bytes allowed for the ABI layout around the strings;
// - a fixed allowance for the rest of the call: the base transaction, the
//   review's other fields and indexes, profile lookups and the event.
const GAS_PER_STORAGE_SLOT = 22_100;
const GAS_PER_CALLDATA_BYTE = 16;
const ABI_LAYOUT_BYTES = 512;
const FIXED_GAS = 500_000;
const GAS_HEADROOM = 1.25;

export function estimateReviewGas(
  commentBytes: number,
  metadataBytes: number,
  accountBytes: number,
): number {
  const strings = [commentBytes, metadataBytes, accountBytes, SERVICE_BYTES];
  const slots = strings.reduce((n, bytes) => n + Math.ceil(bytes / 32) + 1, 0);
  const calldataBytes = strings.reduce((n, bytes) => n + bytes, ABI_LAYOUT_BYTES);
  return FIXED_GAS + slots * GAS_PER_STORAGE_SLOT +
    calldataBytes * GAS_PER_CALLDATA_BYTE;
}

// The gas limit sent with every addReview: the largest review allowed plus
// 25% headroom, rounded up to the next 100,000. Unused gas is not charged.
export const REVIEW_GAS_LIMIT = Math.ceil(
  estimateReviewGas(MAX_TITLE_BYTES, MAX_METADATA_BYTES, MAX_ACCOUNT_BYTES) *
    GAS_HEADROOM / 100_000,
) * 100_000;

// Builds the review contract bound to the app wallet. Kept in one replaceable
// place so tests can stand in a fake and never sign or send anything.
export const reviewChain = {
  connect(config: BlockchainConfig): ethers.Contract {
    const provider = new ethers.JsonRpcProvider(config.rpcUrl);
    const wallet = new ethers.Wallet(config.privateKey, provider);
    return new ethers.Contract(config.contractAddress, REVIEW_CONTRACT_ABI, wallet);
  },
};

export async function submitReview(reviewData: ReviewData): Promise<ReviewSubmissionResult> {
  // Check type and size again here, before a wallet exists to sign with, so
  // no caller can put more onchain than the gas limit was sized for.
  const content = validateReviewContent(reviewData.comment, reviewData.description);
  if (!content.valid) {
    throw new Error(content.error);
  }
  if (
    typeof reviewData.subjectXAccountId !== "string" ||
    utf8ByteLength(reviewData.subjectXAccountId) > MAX_ACCOUNT_BYTES
  ) {
    throw new Error("Subject X account ID is not valid");
  }

  const config = getBlockchainConfig();
  
  if (!config.privateKey) {
    throw new ReviewNotPostedError("config", "PRIVATE_KEY_MISSING");
  }
  
  if (!config.contractAddress) {
    throw new ReviewNotPostedError("config", "CONTRACT_ADDRESS_MISSING");
  }

  // Create provider, wallet and contract instance
  const contract = reviewChain.connect(config);
  
  // Prepare description with anonymous disclaimer
  const reputationLevel = "reputable+"; // Always use "reputable+" to protect anonymity
  console.log("🏷️ Creating anonymous disclaimer with reputation level:", {
    protected: reputationLevel,
    note: "Always showing 'reputable+' to protect reviewer anonymity"
  });

  // Prepare metadata JSON
  const metadata = buildMetadata(reviewData.description);
  if (utf8ByteLength(metadata) > MAX_METADATA_BYTES) {
    throw new Error("Review is too large");
  }
  
  // Prepare attestation details - use subject's X account ID for attestation
  if (!reviewData.subjectXAccountId) {
    throw new Error("Subject X account ID is required - will not fall back to username for data integrity");
  }
  
  const attestationDetails: AttestationDetails = {
    account: reviewData.subjectXAccountId,
    service: "x.com"
  };
  
  // Convert score to uint8 (0-2 scale for sentiment: 0=negative, 1=neutral, 2=positive)
  const score = Math.max(0, Math.min(2, reviewData.score));
  
  // How far this review has got, for the catch at the end: until "send"
  // nothing has been signed, and from "send" on the transaction may be out.
  let stage: ReviewStage = "count";

  try {
    console.log("🔗 Submitting review to blockchain with parameters:", {
      sentiment: score,
      subject: reviewData.subjectAddress,
      paymentToken: "0x0000000000000000000000000000000000000000",
      comment: reviewData.comment,
      metadata,
      attestationDetails,
      network: config.chainId === 8453 ? "mainnet" : "testnet",
      contractAddress: config.contractAddress
    });
    
    const args = [
      score,
      reviewData.subjectAddress,
      "0x0000000000000000000000000000000000000000", // No payment token (ETH)
      reviewData.comment,
      metadata,
      attestationDetails,
    ];

    // Daily caps, counted from the wallet's own public reviews (see
    // utils/review_caps.ts). The count comes with the wallet's nonce at the
    // block it was taken; sending with that nonce means this review can only
    // land if the wallet has posted nothing since the count.
    const signer = contract.runner as ethers.Signer | null;
    const reader = signer?.provider as ChainReader | null | undefined;
    if (!signer || !reader) {
      throw new ReviewCapError("count-unavailable");
    }
    const nonce = await reserveReviewSlot(
      reader,
      await signer.getAddress(),
      config.contractAddress,
      attestationDetails,
    );
    const overrides = { gasLimit: REVIEW_GAS_LIMIT };

    // A fixed gas limit skips the gas estimate that used to stop a failing
    // call before it was sent. Simulate it instead (nothing is signed): a
    // review that would revert or run out of gas is refused here for free.
    stage = "simulate";
    await contract.addReview.staticCall(...args, overrides);

    // Submit transaction
    stage = "send";
    const tx = await contract.addReview(...args, { ...overrides, nonce });
    
    console.log("📝 Transaction submitted, waiting for confirmation...", tx.hash);
    
    // Wait for confirmation with timeout (max 5 minutes)
    stage = "confirm";
    const receipt = await tx.wait(3); // Wait for 3 confirmations for reliability
    stage = "confirmed";
    console.log("✅ Transaction confirmed with", receipt.confirmations, "confirmations:", receipt.hash);
    
    // Parse events to extract review ID with improved error handling
    let reviewId: number | undefined;
    
    try {
      console.log("🔍 Parsing transaction logs for ReviewCreated event...");
      console.log("Total logs in receipt:", receipt.logs.length);
      
      // Calculate expected event signature hash for debugging
      const eventSignature = "ReviewCreated(uint8,address,bytes32,address,uint256,uint256)";
      console.log("🎯 Expected event signature:", eventSignature);
      console.log("🔑 Contract interface events:", contract.interface.fragments.filter(f => f.type === 'event').map(e => e.format()));
      
      // Look for ReviewAdded event in the transaction receipt
      for (const log of receipt.logs) {
        try {
          // Only try to parse logs from our contract address
          if (log.address.toLowerCase() === config.contractAddress.toLowerCase()) {
            console.log("🔍 Attempting to parse log from contract:", {
              address: log.address,
              topics: log.topics,
              data: log.data
            });
            
            const parsedLog = contract.interface.parseLog({
              topics: log.topics,
              data: log.data
            });
            
            console.log("📝 Parsed log result:", {
              name: parsedLog?.name,
              hasArgs: !!parsedLog?.args,
              signature: parsedLog?.signature
            });
            
            if (parsedLog && parsedLog.name === 'ReviewCreated') {
              reviewId = parseInt(parsedLog.args.reviewId.toString());
              console.log("✅ Review ID successfully extracted from ReviewCreated event:", reviewId);
              console.log("📊 Event details:", {
                reviewId: reviewId,
                author: parsedLog.args.author,
                attestationHash: parsedLog.args.attestationHash,
                subject: parsedLog.args.subject,
                score: parsedLog.args.score.toString(),
                profileId: parsedLog.args.profileId.toString()
              });
              break; // Found the event, stop searching
            } else if (parsedLog) {
              console.log("📝 Found different event:", parsedLog.name);
            }
          }
        } catch (parseError) {
          console.log("❌ Error parsing log:", parseError instanceof Error ? parseError.message : String(parseError));
          // Continue to next log if this one fails to parse
          continue;
        }
      }
      
      if (!reviewId) {
        console.log("⚠️ No ReviewCreated event found in transaction receipt");
        console.log("📋 Available logs:", receipt.logs.map((log: any) => ({
          address: log.address,
          topics: log.topics
        })));
      }
    } catch (error) {
      console.error("❌ Failed to parse review ID from events:", safeErrorCode(error));
    }
    
    return {
      transactionHash: receipt.hash,
      reviewId
    };
  } catch (error) {
    // A cap refusal, or a failed count, goes to the caller as it is.
    if (error instanceof ReviewCapError) throw error;
    // The node already holds this same transaction and it may still land.
    // Checked before the nonce races: this one must never read as not posted,
    // and nothing is sent again.
    if (alreadyKnown(error)) throw new ReviewMaybeSentError();
    // Another transaction from the wallet took the nonce first: this review
    // was not posted and the count it passed is out of date.
    if (lostNonceRace(error)) throw new ReviewCapError("busy");

    // Anything else. The error itself goes no further, not to the log and
    // not to the caller: an ethers send error carries the raw signed
    // transaction in its message, its stack and its properties, and anyone
    // holding that can broadcast it. Only the stage and a code from a known
    // list leave here, for the route to log.
    const code = safeErrorCode(error);
    // Nothing was signed or sent before the send, so it was not posted.
    if (stage === "count" || stage === "simulate") {
      throw new ReviewNotPostedError(stage, code);
    }
    // The node refused the send because the wallet cannot pay for the gas:
    // it never took the transaction, so the review was not posted. Only at
    // the send: after it, the same code proves nothing about what was sent.
    if (stage === "send" && refusedForFunds(error)) {
      throw new ReviewNotPostedError(stage, "INSUFFICIENT_FUNDS");
    }
    // The transaction was confirmed in a block and it reverted: not posted.
    if (stage === "confirm" && confirmedRevert(error)) {
      throw new ReviewNotPostedError(stage, "REVERTED");
    }
    // The send was attempted and nothing proves how it ended: the review
    // may be posted, or may still land.
    throw new ReviewMaybeSentError(stage, code);
  }
}

/**
 * True for what ethers 6.13.2 rejects `tx.wait()` with when the transaction
 * is in a block and failed there: CALL_EXCEPTION with the receipt, whose
 * status is 0. A CALL_EXCEPTION without that receipt proves nothing.
 */
function confirmedRevert(error: unknown): boolean {
  const { code, receipt } = (error ?? {}) as {
    code?: unknown;
    receipt?: { status?: unknown } | null;
  };
  return code === "CALL_EXCEPTION" && receipt?.status === 0;
}

/**
 * True for what ethers 6.13.2 rejects a send with when the node answers
 * eth_sendRawTransaction with "insufficient funds": INSUFFICIENT_FUNDS. The
 * node turned the transaction away, so it is in no pool and no block.
 */
function refusedForFunds(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "INSUFFICIENT_FUNDS";
}

export function isValidEthereumAddress(address: string): boolean {
  try {
    return ethers.isAddress(address);
  } catch {
    return false;
  }
}

// Convert sentiment to numeric score
export function sentimentToScore(sentiment: "negative" | "neutral" | "positive"): number {
  switch (sentiment) {
    case "negative":
      return 0; // 0 for negative reviews
    case "neutral":
      return 1; // 1 for neutral reviews
    case "positive":
      return 2; // 2 for positive reviews
    default:
      return 1;
  }
} 