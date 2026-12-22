// Stands in for Multicall3 on a fake chain: decodes an aggregate3 eth_call
// and answers it the way the contract does, for the tests of the daily caps.
// Written from Multicall3's published ABI, not from utils/review_caps.ts.

/** Multicall3's address, the same on every chain it is on. */
export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
/** The first four bytes of keccak256 of each function's signature. */
const AGGREGATE3 = "0x82ad56cb";
const GET_BLOCK_NUMBER = "0x42cbb15c";
const GET_CURRENT_BLOCK_TIMESTAMP = "0x0f28c97d";

export interface CallRequest {
  to: string;
  data: string;
  blockTag: number;
}

/** What an RPC sends back, through ethers, when the whole call reverts. */
export function reverted(): Error {
  return Object.assign(new Error("execution reverted"), {
    code: "CALL_EXCEPTION",
    data: "0x",
  });
}

/**
 * The answer to `tx` at `block`. `answer` is asked each inner call that is
 * not to Multicall3 itself: it returns the data, or null to revert with none.
 */
export async function answerAggregate3(
  tx: CallRequest,
  block: { number: number; timestamp: number },
  answer: (target: string, callData: string) => string | null,
): Promise<string> {
  // Loaded here, not at the top: see the note in review_caps_test.ts.
  const { ethers } = await import("ethers");
  const coder = ethers.AbiCoder.defaultAbiCoder();
  if (
    tx.to.toLowerCase() !== MULTICALL3.toLowerCase() ||
    !tx.data.startsWith(AGGREGATE3)
  ) {
    return "0x"; // what a call to an address with no such code returns
  }
  const [calls] = coder.decode(
    ["tuple(address target, bool allowFailure, bytes callData)[]"],
    "0x" + tx.data.slice(10),
  );
  const results: Array<[boolean, string]> = [];
  for (const call of calls) {
    let data: string | null;
    if (call.target.toLowerCase() === MULTICALL3.toLowerCase()) {
      data = call.callData === GET_BLOCK_NUMBER
        ? coder.encode(["uint256"], [block.number])
        : call.callData === GET_CURRENT_BLOCK_TIMESTAMP
        ? coder.encode(["uint256"], [block.timestamp])
        : null;
    } else {
      data = answer(call.target, call.callData);
    }
    if (data === null && !call.allowFailure) throw reverted();
    results.push([data !== null, data ?? "0x"]);
  }
  return coder.encode(["tuple(bool success, bytes returnData)[]"], [results]);
}
