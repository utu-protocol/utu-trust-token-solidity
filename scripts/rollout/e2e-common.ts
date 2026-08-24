import { Contract, EventLog, getAddress, isAddress } from "ethers";

import {
  parsePositiveIntegerEnv,
  requireEnv,
  sleep,
  updateRolloutReport,
  waitForSuccessfulTransaction,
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
  const sourceReceipt = await waitForSuccessfulTransaction(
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
