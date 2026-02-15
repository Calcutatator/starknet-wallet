import { createAgent } from "@lucid-agents/core";
import { http } from "@lucid-agents/http";
import { payments } from "@lucid-agents/payments";
import { createAgentApp } from "@lucid-agents/hono";
import { z } from "zod";
import {
  Account,
  RpcProvider,
  Contract,
  cairo,
  type Call,
} from "starknet";

// ---------------------------------------------------------------------------
// Known tokens (mainnet addresses)
// ---------------------------------------------------------------------------

const MAINNET_TOKENS: Record<
  string,
  { address: string; decimals: number; symbol: string }
> = {
  ETH: {
    address:
      "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7",
    decimals: 18,
    symbol: "ETH",
  },
  STRK: {
    address:
      "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
    decimals: 18,
    symbol: "STRK",
  },
  USDC: {
    address:
      "0x053c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8",
    decimals: 6,
    symbol: "USDC",
  },
  USDT: {
    address:
      "0x068f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8",
    decimals: 6,
    symbol: "USDT",
  },
  WBTC: {
    address:
      "0x03fe2b97c1fd336e750087d68b9b867997fd64a2661ff3ca5a7c771641e8e7ac",
    decimals: 8,
    symbol: "WBTC",
  },
  DAI: {
    address:
      "0x00da114221cb83fa859dbdb4c44beeaa0bb37c7537ad5ae66fe5e0efd20e6eb3",
    decimals: 18,
    symbol: "DAI",
  },
};

const SEPOLIA_TOKENS: Record<
  string,
  { address: string; decimals: number; symbol: string }
> = {
  ETH: {
    address:
      "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7",
    decimals: 18,
    symbol: "ETH",
  },
  STRK: {
    address:
      "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
    decimals: 18,
    symbol: "STRK",
  },
};

const ERC20_ABI = [
  {
    name: "balanceOf",
    type: "function",
    inputs: [{ name: "account", type: "felt" }],
    outputs: [{ name: "balance", type: "Uint256" }],
    stateMutability: "view",
  },
  {
    name: "transfer",
    type: "function",
    inputs: [
      { name: "recipient", type: "felt" },
      { name: "amount", type: "Uint256" },
    ],
    outputs: [{ name: "success", type: "felt" }],
  },
] as const;

// ---------------------------------------------------------------------------
// Schemas (Zod v4)
// ---------------------------------------------------------------------------

const AddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]+$/, "Must be a hex address");

const TokenSymbol = z
  .enum(["STRK", "ETH", "USDC", "USDT", "WBTC", "DAI"])
  .default("STRK");

const CheckBalanceInput = z.object({
  walletAddress: AddressSchema.describe("StarkNet wallet address to check"),
  tokenSymbol: TokenSymbol.describe("Token to check balance for"),
});

const TransferInput = z.object({
  recipient: AddressSchema.describe("Recipient StarkNet address"),
  amount: z.string().describe("Human-readable amount, e.g. '10.5'"),
  tokenSymbol: TokenSymbol.describe("Token to transfer"),
});

const BatchTransferInput = z.object({
  tokenSymbol: TokenSymbol,
  transfers: z
    .array(z.object({ recipient: AddressSchema, amount: z.string() }))
    .min(1)
    .max(20)
    .describe("Array of {recipient, amount} pairs"),
});

const StakeInput = z.object({
  poolAddress: AddressSchema.describe("Validator pool contract address"),
  amount: z.string().describe("Amount of STRK to stake"),
});

const ClaimRewardsInput = z.object({
  poolAddress: AddressSchema.describe("Pool to claim rewards from"),
});

const ExitStakeInput = z.object({
  poolAddress: AddressSchema.describe("Pool to exit"),
  amount: z
    .string()
    .optional()
    .describe("Amount to unstake (required for intent step)"),
  step: z
    .enum(["intent", "complete"])
    .describe("'intent' to start exit, 'complete' after cooldown"),
});

const PoolPositionInput = z.object({
  poolAddress: AddressSchema.describe("Pool to query position for"),
});

// ---------------------------------------------------------------------------
// StarkNet setup (starknet.js v6)
// ---------------------------------------------------------------------------

const network = process.env.STARKNET_NETWORK ?? "mainnet";

const RPC_URLS: Record<string, string> = {
  mainnet: "https://api.cartridge.gg/x/starknet/mainnet",
  sepolia: "https://api.cartridge.gg/x/starknet/sepolia",
};

const EXPLORER_URLS: Record<string, string> = {
  mainnet: "https://voyager.online/tx",
  sepolia: "https://sepolia.voyager.online/tx",
};

const STAKING_CONTRACT =
  process.env.STARKNET_STAKING_CONTRACT ??
  "0x00ca1702e64c81d9a07b86bd2c540188d92a2c73cf5cc0e508d949015e7e84a7";

const provider = new RpcProvider({
  nodeUrl: RPC_URLS[network] ?? RPC_URLS.mainnet,
});

const account = new Account(
  provider,
  process.env.STARKNET_ACCOUNT_ADDRESS!,
  process.env.STARKNET_PRIVATE_KEY!
);

function getTokens() {
  return network === "sepolia" ? SEPOLIA_TOKENS : MAINNET_TOKENS;
}

function resolveToken(symbol: string) {
  const tokens = getTokens();
  const token = tokens[symbol.toUpperCase()];
  if (!token) throw new Error(`Token ${symbol} not found on ${network}`);
  return token;
}

function parseAmount(amount: string, decimals: number): bigint {
  const parts = amount.split(".");
  const whole = BigInt(parts[0]) * BigInt(10 ** decimals);
  if (parts[1]) {
    const frac = parts[1].padEnd(decimals, "0").slice(0, decimals);
    return whole + BigInt(frac);
  }
  return whole;
}

function formatAmount(raw: bigint, decimals: number): string {
  const str = raw.toString().padStart(decimals + 1, "0");
  const whole = str.slice(0, str.length - decimals) || "0";
  const frac = str.slice(str.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

function explorerUrl(txHash: string): string {
  const base = EXPLORER_URLS[network] ?? EXPLORER_URLS.mainnet;
  return `${base}/${txHash}`;
}

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------

const agent = createAgent({
  name: "starknet-wallet",
  description:
    "StarkNet wallet operations: balance checks, token transfers, staking, and batch transactions on StarkNet L2.",
  version: "1.0.0",
});

agent.use(http());

agent.use(
  payments({
    config: {
      network: "eip155:8453",
      payTo: process.env.PAYMENTS_RECEIVABLE_ADDRESS!,
      facilitatorUrl:
        process.env.FACILITATOR_URL ?? "https://facilitator.xgate.run",
    },
  })
);

// ---------------------------------------------------------------------------
// Entrypoints
// ---------------------------------------------------------------------------

agent.addEntrypoint({
  key: "check-balance",
  description: "Check the ERC20 token balance of a StarkNet wallet address",
  input: CheckBalanceInput,
  price: "0.001",
  handler: async (ctx) => {
    const input = ctx.input as z.infer<typeof CheckBalanceInput>;
    const token = resolveToken(input.tokenSymbol);
    const contract = new Contract(ERC20_ABI, token.address, provider);
    const result = await contract.balanceOf(input.walletAddress);
    const raw =
      BigInt(result.balance.low) + (BigInt(result.balance.high) << 128n);
    const formatted = formatAmount(raw, token.decimals);
    return {
      output: {
        address: input.walletAddress,
        token: token.symbol,
        balance: formatted,
        formatted: `${formatted} ${token.symbol}`,
        raw: raw.toString(),
        isZero: raw === 0n,
      },
    };
  },
});

agent.addEntrypoint({
  key: "transfer-tokens",
  description: "Transfer tokens to a recipient on StarkNet",
  input: TransferInput,
  price: "0.003",
  handler: async (ctx) => {
    const input = ctx.input as z.infer<typeof TransferInput>;
    const token = resolveToken(input.tokenSymbol);
    const amountRaw = parseAmount(input.amount, token.decimals);
    const call: Call = {
      contractAddress: token.address,
      entrypoint: "transfer",
      calldata: [input.recipient, cairo.uint256(amountRaw)],
    };
    const tx = await account.execute([call]);
    await provider.waitForTransaction(tx.transaction_hash);
    return {
      output: {
        status: "confirmed",
        hash: tx.transaction_hash,
        explorerUrl: explorerUrl(tx.transaction_hash),
        recipient: input.recipient,
        amount: input.amount,
        token: token.symbol,
      },
    };
  },
});

agent.addEntrypoint({
  key: "batch-transfer",
  description:
    "Transfer tokens to multiple recipients in a single atomic transaction",
  input: BatchTransferInput,
  price: "0.004",
  handler: async (ctx) => {
    const input = ctx.input as z.infer<typeof BatchTransferInput>;
    const token = resolveToken(input.tokenSymbol);
    const calls: Call[] = input.transfers.map((t) => ({
      contractAddress: token.address,
      entrypoint: "transfer",
      calldata: [
        t.recipient,
        cairo.uint256(parseAmount(t.amount, token.decimals)),
      ],
    }));
    const tx = await account.execute(calls);
    await provider.waitForTransaction(tx.transaction_hash);
    return {
      output: {
        status: "confirmed",
        hash: tx.transaction_hash,
        explorerUrl: explorerUrl(tx.transaction_hash),
        recipientCount: input.transfers.length,
        token: token.symbol,
      },
    };
  },
});

agent.addEntrypoint({
  key: "stake-tokens",
  description: "Stake STRK tokens into a validator pool",
  input: StakeInput,
  price: "0.003",
  handler: async (ctx) => {
    const input = ctx.input as z.infer<typeof StakeInput>;
    const strk = resolveToken("STRK");
    const amountRaw = parseAmount(input.amount, strk.decimals);

    const approveCall: Call = {
      contractAddress: strk.address,
      entrypoint: "approve",
      calldata: [STAKING_CONTRACT, cairo.uint256(amountRaw)],
    };

    const stakeCall: Call = {
      contractAddress: input.poolAddress,
      entrypoint: "enter_delegation_pool",
      calldata: [cairo.uint256(amountRaw), account.address],
    };

    const tx = await account.execute([approveCall, stakeCall]);
    await provider.waitForTransaction(tx.transaction_hash);
    return {
      output: {
        status: "confirmed",
        hash: tx.transaction_hash,
        explorerUrl: explorerUrl(tx.transaction_hash),
        pool: input.poolAddress,
        amount: input.amount,
      },
    };
  },
});

agent.addEntrypoint({
  key: "claim-rewards",
  description: "Claim accumulated staking rewards from a validator pool",
  input: ClaimRewardsInput,
  price: "0.002",
  handler: async (ctx) => {
    const input = ctx.input as z.infer<typeof ClaimRewardsInput>;
    const call: Call = {
      contractAddress: input.poolAddress,
      entrypoint: "claim_rewards",
      calldata: [account.address],
    };
    const tx = await account.execute([call]);
    await provider.waitForTransaction(tx.transaction_hash);
    return {
      output: {
        status: "confirmed",
        hash: tx.transaction_hash,
        explorerUrl: explorerUrl(tx.transaction_hash),
        pool: input.poolAddress,
      },
    };
  },
});

agent.addEntrypoint({
  key: "exit-stake",
  description:
    "Exit a staking pool. Two-step: 'intent' declares exit, 'complete' withdraws after cooldown.",
  input: ExitStakeInput,
  price: "0.003",
  handler: async (ctx) => {
    const input = ctx.input as z.infer<typeof ExitStakeInput>;

    if (input.step === "intent") {
      if (!input.amount)
        throw new Error("amount is required for exit intent step");
      const strk = resolveToken("STRK");
      const amountRaw = parseAmount(input.amount, strk.decimals);
      const call: Call = {
        contractAddress: input.poolAddress,
        entrypoint: "exit_delegation_pool_intent",
        calldata: [cairo.uint256(amountRaw)],
      };
      const tx = await account.execute([call]);
      await provider.waitForTransaction(tx.transaction_hash);
      return {
        output: {
          status: "exit_intent_confirmed",
          hash: tx.transaction_hash,
          explorerUrl: explorerUrl(tx.transaction_hash),
          pool: input.poolAddress,
          nextStep:
            "Wait for the cooldown window, then call with step='complete'",
        },
      };
    }

    const call: Call = {
      contractAddress: input.poolAddress,
      entrypoint: "exit_delegation_pool_action",
      calldata: [account.address],
    };
    const tx = await account.execute([call]);
    await provider.waitForTransaction(tx.transaction_hash);
    return {
      output: {
        status: "exit_complete",
        hash: tx.transaction_hash,
        explorerUrl: explorerUrl(tx.transaction_hash),
        pool: input.poolAddress,
      },
    };
  },
});

agent.addEntrypoint({
  key: "get-pool-position",
  description:
    "Get staking position: staked amount, earned rewards, pending withdrawals",
  input: PoolPositionInput,
  price: "0.001",
  handler: async (ctx) => {
    const input = ctx.input as z.infer<typeof PoolPositionInput>;
    const poolContract = new Contract(
      [
        {
          name: "pool_member_info",
          type: "function",
          inputs: [{ name: "pool_member", type: "felt" }],
          outputs: [
            { name: "amount", type: "Uint256" },
            { name: "unclaimed_rewards", type: "Uint256" },
            { name: "unpool_amount", type: "Uint256" },
            { name: "unpool_time", type: "felt" },
          ],
          stateMutability: "view",
        },
      ],
      input.poolAddress,
      provider
    );

    try {
      const result = await poolContract.pool_member_info(account.address);
      const strk = resolveToken("STRK");
      const staked =
        BigInt(result.amount.low) + (BigInt(result.amount.high) << 128n);
      const rewards =
        BigInt(result.unclaimed_rewards.low) +
        (BigInt(result.unclaimed_rewards.high) << 128n);
      const unpoolAmt =
        BigInt(result.unpool_amount.low) +
        (BigInt(result.unpool_amount.high) << 128n);

      return {
        output: {
          staked: `${formatAmount(staked, strk.decimals)} STRK`,
          rewards: `${formatAmount(rewards, strk.decimals)} STRK`,
          pendingWithdrawal: `${formatAmount(unpoolAmt, strk.decimals)} STRK`,
          unpoolTime: result.unpool_time?.toString() ?? null,
        },
      };
    } catch {
      return {
        output: {
          staked: "0 STRK",
          rewards: "0 STRK",
          pendingWithdrawal: "0 STRK",
          unpoolTime: null,
          note: "No active position found in this pool",
        },
      };
    }
  },
});

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const runtime = await agent.build();
const { app } = await createAgentApp(runtime);
export default { port: Number(process.env.PORT ?? 3000), fetch: app.fetch };
