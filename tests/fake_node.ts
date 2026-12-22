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

/** Metadata exactly as the app writes it (buildMetadata, utils/blockchain.ts). */
export const APP_METADATA = JSON.stringify({
  description:
    "_This review was left anonymously by a **reputable+** Ethos user via anon.ethos.network_\n\nx",
  source: "anon.ethos.network",
});

export interface FakeChain {
  head: { number: number; timestamp: number };
  /** Reviews 1..newestId exist; reviews(id) is empty for any other id. */
  newestId: bigint;
  /** The reviews posted through anon.ethos.network, and by which wallet. */
  anon: Map<bigint, string>;
  /** Other reviews, with whatever author and metadata a test gives them. */
  posts?: Map<bigint, { author: string; metadata: string }>;
  /** What the node says when it fails a call ("header not found" if unset). */
  failWords?: string;
  /** The nonce the node answers for any address. */
  nonce: number;
  /** How many eth_calls have been answered or refused. */
  calls: number;
  /** True to answer the nth eth_call (from 1) with a JSON-RPC error. */
  failCall?: (n: number) => boolean;
  /** How many nonces have been asked for at a numbered block. */
  nonceReads?: number;
  /** True to answer the nth of those (from 1) with a JSON-RPC error. */
  failNonce?: (n: number) => boolean;
  /**
   * Every block a nonce, an eth_call or a numbered block's header was asked
   * at, as the node got it.
   */
  askedAt?: string[];
}

/**
 * The block a request names, as the node has it: the head for a word like
 * "latest", null for a number past the head. Base's 200 ms blocks: five
 * share each second.
 */
function blockAt(
  chain: FakeChain,
  tag: unknown,
): { number: number; timestamp: number } | null {
  if (typeof tag !== "string" || !tag.startsWith("0x")) return chain.head;
  const number = Number(tag);
  if (number > chain.head.number) return null;
  return {
    number,
    timestamp: chain.head.timestamp -
      Math.floor((chain.head.number - number) / 5),
  };
}

/** When review `id` was created: a minute apart, the newest an hour ago. */
export function createdAt(chain: FakeChain, id: bigint): number {
  const back = chain.newestId - id;
  // Far enough back they all share one time, so it stays after 1970.
  return chain.head.timestamp - 3600 -
    Number(back < 1_000_000n ? back : 1_000_000n) * 60;
}

let plain: string | undefined;

async function ethCall(
  chain: FakeChain,
  tx: { to: string; data: string },
  block: { number: number; timestamp: number },
): Promise<string> {
  const { ethers } = await import("ethers");
  const contract = new ethers.Interface(REVIEW_GETTERS);
  return await answerAggregate3(
    { to: tx.to, data: tx.data, blockTag: block.number },
    block,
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
        const post = chain.posts?.get(id);
        const encode = (reviewId: bigint, at: number, metadata: string) =>
          contract.encodeFunctionResult("reviews", [
            false,
            1,
            author ?? post?.author ?? STRANGER,
            ZERO,
            reviewId,
            at,
            "a review",
            metadata,
            ["1234", "x.com"],
          ]);
        if (author) return encode(id, createdAt(chain, id), APP_METADATA);
        if (post) return encode(id, createdAt(chain, id), post.metadata);
        // A stranger's plain review: encoded once, then only its id and time
        // (the fifth and sixth words) are written in, which is much faster.
        plain ??= encode(0n, 0, JSON.stringify({ description: "x" }));
        const word = (n: bigint | number) => n.toString(16).padStart(64, "0");
        return plain.slice(0, 2 + 64 * 4) + word(id) +
          word(createdAt(chain, id)) + plain.slice(2 + 64 * 6);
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
      chain.askedAt?.push(String(params[1]));
      if (params[1] !== "pending") {
        chain.nonceReads = (chain.nonceReads ?? 0) + 1;
        if (chain.failNonce?.(chain.nonceReads)) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32000,
              message: chain.failWords ?? "header not found",
            },
          };
        }
      }
      return ok(hex(chain.nonce));
    case "eth_getBlockByNumber": {
      if (params[0] !== "latest") chain.askedAt?.push(String(params[0]));
      const block = blockAt(chain, params[0]);
      // What a node answers for a block number it does not have.
      if (!block) return ok(null);
      return ok({
        number: hex(block.number),
        timestamp: hex(block.timestamp),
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
    }
    case "eth_call": {
      chain.calls++;
      chain.askedAt?.push(String(params[1]));
      if (chain.failCall?.(chain.calls)) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: chain.failWords ?? "header not found",
          },
        };
      }
      const block = blockAt(chain, params[1]);
      if (!block) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: `block not found: ${params[1]}` },
        };
      }
      return ok(await ethCall(chain, params[0], block));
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
  chain.failWords = Deno.env.get("FAKE_FAIL_WORDS") || undefined;
  // What the chain holds besides: "copy" is one stranger's newer review with
  // the app's metadata copied, "tie" is three of them, "none" has no review
  // of the app's at all.
  const kind = Deno.env.get("FAKE_CHAIN") || "good";
  if (kind === "none") chain.anon.clear();
  const copies = kind === "copy"
    ? [4990n]
    : kind === "tie"
    ? [4988n, 4989n, 4990n]
    : [];
  chain.posts = new Map(
    copies.map((id) => [id, { author: STRANGER, metadata: APP_METADATA }]),
  );
  // What the fake Blockscout says: agree, disagree, or a challenge page.
  const explorer = Deno.env.get("FAKE_BLOCKSCOUT") || "challenge";
  Deno.serve(
    { hostname: "127.0.0.1", port: Number(Deno.args[0] || 8545) },
    async (request) => {
      if (request.method === "POST") {
        return Response.json(await answerRpc(chain, await request.json()));
      }
      const path = new URL(request.url).pathname;
      if (explorer === "hang") await new Promise(() => {});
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
