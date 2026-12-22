// A fake Base node for the tests of scripts/prove_review_count.ts: answers
// the JSON-RPC a read-only ethers provider sends (eth_chainId, eth_call
// through the fake Multicall3, the latest block, a nonce) from a made-up
// review contract. It has no eth_sendRawTransaction: nothing can be sent.
//
// The tests hand `answerRpc` to ethers in place of the network. Run as a
// program it serves the same answers on 127.0.0.1, for trying the whole
// script by hand:
//
//   deno run --allow-net=127.0.0.1 --allow-env tests/fake_node.ts 8545
import { answerAggregate3, MULTICALL3 } from "./fake_multicall.ts";

const REVIEW_GETTERS = [
  "function reviewIdsByAuthorAddress(address, uint256) view returns (uint256)",
  "function reviews(uint256) view returns (bool archived, uint8 score, address author, address subject, uint256 reviewId, uint256 createdAt, string comment, string metadata, tuple(string account, string service) attestationDetails)",
];
const ZERO = "0x" + "00".repeat(20);
/** Everyone who posts reviews that did not come through the app. */
export const STRANGER = "0x" + "cd".repeat(20);

export interface FakeChain {
  head: { number: number; timestamp: number };
  /** Reviews 1..newestId exist; reviews(id) is empty for any other id. */
  newestId: bigint;
  /** The reviews posted through anon.ethos.network, and by which wallet. */
  anon: Map<bigint, string>;
  /** The nonce the node answers for any address. */
  nonce: number;
  /** How many eth_calls have been answered or refused. */
  calls: number;
  /** True to answer the nth eth_call (from 1) with a JSON-RPC error. */
  failCall?: (n: number) => boolean;
}

/** When review `id` was created: a minute apart, the newest an hour ago. */
export function createdAt(chain: FakeChain, id: bigint): number {
  const back = chain.newestId - id;
  // Far enough back they all share one time, so it stays after 1970.
  return chain.head.timestamp - 3600 - Number(back < 1_000_000n ? back : 1_000_000n) * 60;
}

async function ethCall(
  chain: FakeChain,
  tx: { to: string; data: string },
): Promise<string> {
  const { ethers } = await import("ethers");
  const contract = new ethers.Interface(REVIEW_GETTERS);
  return await answerAggregate3(
    { to: tx.to, data: tx.data, blockTag: chain.head.number },
    chain.head,
    (_target, callData) => {
      const call = contract.parseTransaction({ data: callData });
      if (call?.name === "reviews") {
        const id = call.args[0] as bigint;
        if (id < 1n || id > chain.newestId) {
          return contract.encodeFunctionResult("reviews", [
            false,
            0,
            ZERO,
            ZERO,
            0,
            0,
            "",
            "",
            ["", ""],
          ]);
        }
        const author = chain.anon.get(id);
        return contract.encodeFunctionResult("reviews", [
          false,
          1,
          author ?? STRANGER,
          ZERO,
          id,
          createdAt(chain, id),
          "a review",
          author
            ? JSON.stringify({ description: "x", source: "anon.ethos.network" })
            : JSON.stringify({ description: "x" }),
          ["1234", "x.com"],
        ]);
      }
      if (call?.name === "reviewIdsByAuthorAddress") {
        const author = String(call.args[0]).toLowerCase();
        const ids = [...chain.anon].filter(([, wallet]) =>
          wallet.toLowerCase() === author
        ).map(([id]) => id).sort((a, b) => Number(a - b));
        const id = ids[Number(call.args[1])];
        // Past the end of the list the real contract reverts with no data.
        return id === undefined
          ? null
          : contract.encodeFunctionResult("reviewIdsByAuthorAddress", [id]);
      }
      return null;
    },
  );
}

/** The node's answer to one JSON-RPC request, or to a batch of them. */
export async function answerRpc(
  chain: FakeChain,
  payload: unknown,
): Promise<unknown> {
  if (Array.isArray(payload)) {
    return await Promise.all(payload.map((one) => answerRpc(chain, one)));
  }
  const { id, method, params } = payload as {
    id: number;
    method: string;
    params: any[];
  };
  const hex = (n: number) => "0x" + n.toString(16);
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "eth_chainId":
      return ok("0x2105");
    case "eth_getTransactionCount":
      return ok(hex(chain.nonce));
    case "eth_getBlockByNumber":
      return ok({
        number: hex(chain.head.number),
        timestamp: hex(chain.head.timestamp),
        hash: "0x" + "11".repeat(32),
        parentHash: "0x" + "22".repeat(32),
        nonce: "0x0000000000000000",
        difficulty: "0x0",
        gasLimit: "0x1c9c380",
        gasUsed: "0x0",
        miner: ZERO,
        extraData: "0x",
        baseFeePerGas: "0x1",
        transactions: [],
      });
    case "eth_call": {
      chain.calls++;
      if (chain.failCall?.(chain.calls)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "header not found" },
        };
      }
      return ok(await ethCall(chain, params[0]));
    }
    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `no ${method} on the fake node` },
      };
  }
}

if (import.meta.main) {
  // A wallet with three anonymous reviews among 5,000, on 127.0.0.1 only.
  const wallet = "0x" + "ab".repeat(20);
  const chain: FakeChain = {
    head: { number: 1000, timestamp: Math.floor(Date.now() / 1000) },
    newestId: 5000n,
    anon: new Map([[4100n, wallet], [4500n, wallet], [4777n, wallet]]),
    nonce: 40,
    calls: 0,
  };
  const failFrom = Number(Deno.env.get("FAKE_FAIL_FROM_CALL") || 0);
  if (failFrom) chain.failCall = (n) => n >= failFrom;
  // What the fake Blockscout says: agree, disagree, or a challenge page.
  const explorer = Deno.env.get("FAKE_BLOCKSCOUT") || "challenge";
  Deno.serve(
    { hostname: "127.0.0.1", port: Number(Deno.args[0] || 8545) },
    async (request) => {
      if (request.method === "POST") {
        return Response.json(await answerRpc(chain, await request.json()));
      }
      const path = new URL(request.url).pathname;
      if (explorer === "challenge" || !path.endsWith("/transactions")) {
        return new Response("<html><title>Just a moment...</title></html>", {
          status: 403,
          headers: { "content-type": "text/html" },
        });
      }
      const shift = explorer === "disagree" ? 7 : 0;
      return Response.json({
        items: [...chain.anon.keys()].map((id) => ({
          hash: "0x" + id.toString(16).padStart(64, "0"),
          status: "ok",
          to: { hash: "0x6D3A8Fd5cF89f9a429BFaDFd970968F646AFF325" },
          timestamp: new Date((createdAt(chain, id) + shift) * 1000)
            .toISOString(),
        })),
      });
    },
  );
}
