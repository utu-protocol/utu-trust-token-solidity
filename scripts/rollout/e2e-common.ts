import {
  Contract,
  EventLog,
  Provider,
  TransactionResponse,
  formatEther,
  getAddress,
  isAddress,
} from "ethers";

import {
  TransactionRecord,
  getConfirmations,
  optionalAddressList,
  parsePositiveIntegerEnv,
  requireEnv,
  sleep,
  toErrorMessage,
  updateRolloutReport,
} from "./common";
import { CANONICAL_TESTNET } from "./testnet-config";

export type E2eActionKey = "endorse" | "withdraw" | "disapprove";
export type E2eContractMethod = "endorse" | "withdrawStake" | "disapprove";
export type E2eEventName = "Endorse" | "WithdrawStake" | "Disapprove";

export interface E2eScenario {
  targetAddress: string;
  endorseAmount: bigint;
  withdrawAmount: bigint;
  disapproveAmount: bigint;
}

export interface E2eActionResult {
  transactionId: string;
  sourceTransaction: {
    hash: string;
    blockNumber: number;
    gasUsed: string;
  };
  canonicalEvent: {
    transactionHash: string;
    blockNumber: number;
    logIndex: number;
  };
}

export async function getFundedChainlinkNodeBalances(
  canonicalProvider: Provider
): Promise<Record<string, bigint>> {
  const nodeAddresses = optionalAddressList("TESTNET_CHAINLINK_NODE_ADDRESSES");
  if (nodeAddresses.length === 0) {
    throw new Error(
      "TESTNET_CHAINLINK_NODE_ADDRESSES must contain at least one Ethereum Sepolia Chainlink wallet"
    );
  }

  const balances: Record<string, bigint> = {};
  for (const nodeAddress of nodeAddresses) {
    const balance = await canonicalProvider.getBalance(nodeAddress);
    if (balance < CANONICAL_TESTNET.minimumChainlinkNodeBalance) {
      throw new Error(
        `Chainlink wallet ${nodeAddress} has ${formatEther(balance)} Ethereum Sepolia ETH; ` +
          `at least ${formatEther(CANONICAL_TESTNET.minimumChainlinkNodeBalance)} ETH is required before E2E`
      );
    }
    balances[nodeAddress] = balance;
  }

  return balances;
}

export function getE2eScenario(actionUserAddress: string): E2eScenario {
  const targetRaw = requireEnv("TESTNET_ACTION_TARGET_ADDRESS");
  if (!isAddress(targetRaw)) {
    throw new Error("TESTNET_ACTION_TARGET_ADDRESS is not a valid address");
  }

  const targetAddress = getAddress(targetRaw);
  if (targetAddress === getAddress(actionUserAddress)) {
    throw new Error("The E2E target must differ from the action user");
  }

  const endorseAmount = parsePositiveIntegerEnv("TESTNET_ENDORSE_AMOUNT", 100n);
  const withdrawAmount = parsePositiveIntegerEnv("TESTNET_WITHDRAW_AMOUNT", 1n);
  const disapproveAmount = parsePositiveIntegerEnv(
    "TESTNET_DISAPPROVE_AMOUNT",
    CANONICAL_TESTNET.desiredDMin
  );
  if (withdrawAmount > endorseAmount) {
    throw new Error("TESTNET_WITHDRAW_AMOUNT cannot exceed TESTNET_ENDORSE_AMOUNT");
  }

  return {
    targetAddress,
    endorseAmount,
    withdrawAmount,
    disapproveAmount,
  };
}

export async function executeE2eAction(args: {
  sourceContract: Contract;
  canonicalContract: Contract;
  reportKey: string;
  actionKey: E2eActionKey;
  contractMethod: E2eContractMethod;
  eventName: E2eEventName;
  sourceAddress: string;
  targetAddress: string;
  amount: bigint;
  transactionId: string;
}): Promise<E2eActionResult> {
  const canonicalProvider = args.canonicalContract.runner?.provider;
  if (canonicalProvider === null || canonicalProvider === undefined) {
    throw new Error("Canonical E2E provider is unavailable");
  }

  const canonicalStartBlock = await canonicalProvider.getBlockNumber();
  const sourceTransaction = await (args.sourceContract as any)[args.contractMethod](
    args.targetAddress,
    args.amount,
    args.transactionId
  );
  console.log(`${args.reportKey} ${args.contractMethod}: submitted ${sourceTransaction.hash}`);
  await updateRolloutReport({
    e2e: {
      [args.reportKey]: {
        status: `${args.actionKey}-submitted`,
        actions: {
          [args.actionKey]: {
            transactionId: args.transactionId,
            sourceTransaction: {
              hash: sourceTransaction.hash,
            },
          },
        },
      },
    },
  });

  const sourceReceipt = await waitForE2eTransactionReceipt(
    sourceTransaction,
    `${args.reportKey} ${args.contractMethod}`
  );
  await updateRolloutReport({
    e2e: {
      [args.reportKey]: {
        status: `${args.actionKey}-submitted`,
        actions: {
          [args.actionKey]: {
            transactionId: args.transactionId,
            sourceTransaction: sourceReceipt,
          },
        },
      },
    },
  });

  const canonicalEvent = await waitForCanonicalEvent({
    contract: args.canonicalContract,
    eventName: args.eventName,
    sourceAddress: args.sourceAddress,
    targetAddress: args.targetAddress,
    transactionId: args.transactionId,
    startBlock: canonicalStartBlock,
  });
  console.log(
    `${args.eventName} observed on Ethereum Sepolia in ${canonicalEvent.transactionHash}`
  );

  const result = {
    transactionId: args.transactionId,
    sourceTransaction: sourceReceipt,
    canonicalEvent,
  };
  await updateRolloutReport({
    e2e: {
      [args.reportKey]: {
        status: `${args.actionKey}-completed`,
        actions: {
          [args.actionKey]: result,
        },
      },
    },
  });
  return result;
}

export async function waitForE2eTransactionReceipt(
  transaction: TransactionResponse,
  label: string
): Promise<TransactionRecord> {
  const provider = transaction.provider;
  if (provider === null) {
    throw new Error(`${label} transaction provider is unavailable`);
  }

  const confirmations = getConfirmations();
  const timeoutSeconds = Number(
    parsePositiveIntegerEnv("ROLLOUT_E2E_TIMEOUT_SECONDS", 600n)
  );
  const pollSeconds = Number(
    parsePositiveIntegerEnv("ROLLOUT_E2E_POLL_SECONDS", 5n)
  );
  const deadline = Date.now() + timeoutSeconds * 1000;
  let lastRpcError: string | null = null;
  let lastLoggedError: string | null = null;

  while (Date.now() < deadline) {
    try {
      const receipt = await provider.getTransactionReceipt(transaction.hash);
      if (receipt !== null) {
        if (receipt.status !== 1) {
          throw new Error(`${label} transaction failed: ${transaction.hash}`);
        }

        const latestBlock = await provider.getBlockNumber();
        const observedConfirmations = latestBlock - receipt.blockNumber + 1;
        if (observedConfirmations >= confirmations) {
          console.log(`${label}: confirmed in block ${receipt.blockNumber}`);
          return {
            hash: receipt.hash,
            blockNumber: receipt.blockNumber,
            gasUsed: receipt.gasUsed.toString(),
          };
        }
      }
      lastRpcError = null;
      lastLoggedError = null;
    } catch (error) {
      const message = toErrorMessage(error);
      if (message === `${label} transaction failed: ${transaction.hash}`) {
        throw error;
      }

      lastRpcError = message;
      if (message !== lastLoggedError) {
        console.warn(`${label}: RPC request failed; retrying (${message})`);
        lastLoggedError = message;
      }
    }

    await sleep(pollSeconds * 1000);
  }

  const rpcContext = lastRpcError === null ? "" : ` Last RPC error: ${lastRpcError}`;
  throw new Error(
    `Timed out after ${timeoutSeconds}s waiting for ${label} transaction ${transaction.hash}.${rpcContext}`
  );
}

async function waitForCanonicalEvent(args: {
  contract: Contract;
  eventName: E2eEventName;
  sourceAddress: string;
  targetAddress: string;
  transactionId: string;
  startBlock: number;
}): Promise<E2eActionResult["canonicalEvent"]> {
  const timeoutSeconds = Number(
    parsePositiveIntegerEnv("ROLLOUT_E2E_TIMEOUT_SECONDS", 600n)
  );
  const pollSeconds = Number(
    parsePositiveIntegerEnv("ROLLOUT_E2E_POLL_SECONDS", 5n)
  );
  const deadline = Date.now() + timeoutSeconds * 1000;
  const filter = (args.contract.filters as any)[args.eventName](
    args.sourceAddress,
    args.targetAddress
  );
  let nextBlock = args.startBlock;

  while (Date.now() < deadline) {
    const provider = args.contract.runner?.provider;
    if (provider === null || provider === undefined) {
      throw new Error("Canonical E2E provider is unavailable");
    }

    const latestBlock = await provider.getBlockNumber();
    if (latestBlock >= nextBlock) {
      const logs = await args.contract.queryFilter(filter, nextBlock, latestBlock);
      for (const log of logs) {
        if (
          log instanceof EventLog &&
          String(log.args._transactionId) === args.transactionId
        ) {
          return {
            transactionHash: log.transactionHash,
            blockNumber: log.blockNumber,
            logIndex: log.index,
          };
        }
      }
      nextBlock = latestBlock + 1;
    }
    await sleep(pollSeconds * 1000);
  }

  throw new Error(
    `Timed out after ${timeoutSeconds}s waiting for canonical ${args.eventName} (${args.transactionId})`
  );
}
