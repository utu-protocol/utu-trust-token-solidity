import { Contract } from "ethers";
import { ethers, network, upgrades } from "hardhat";

import {
  isExecutionEnabled,
  toErrorMessage,
  updateRolloutReport,
  walletFromEnv,
} from "./common";
import {
  executeE2eAction,
  getE2eScenario,
  getFundedChainlinkNodeBalances,
} from "./e2e-common";
import { CANONICAL_TESTNET } from "./testnet-config";

const ERC20_BALANCE_ABI = [
  "function balanceOf(address account) view returns (uint256)",
];
const REPORT_KEY = CANONICAL_TESTNET.network;

async function main(): Promise<void> {
  const execute = isExecutionEnabled();

  try {
    if (network.name !== CANONICAL_TESTNET.network) {
      throw new Error(
        `Canonical E2E must run on ${CANONICAL_TESTNET.network}, received ${network.name}`
      );
    }

    const providerNetwork = await ethers.provider.getNetwork();
    if (providerNetwork.chainId !== CANONICAL_TESTNET.chainId) {
      throw new Error(
        `Wrong canonical chain: expected ${CANONICAL_TESTNET.chainId}, received ${providerNetwork.chainId}`
      );
    }

    const userSigner = walletFromEnv(
      ["TEST_PRIVATE_KEY"],
      ethers.provider,
      "canonical E2E action user"
    );
    const {
      targetAddress,
      endorseAmount,
      withdrawAmount,
      disapproveAmount,
    } = getE2eScenario(userSigner.wallet.address);
    const canonicalUtt = await ethers.getContractAt(
      "UTT",
      CANONICAL_TESTNET.proxyAddress,
      userSigner.wallet
    );

    if (await canonicalUtt.paused()) {
      throw new Error("Canonical Ethereum Sepolia UTT is paused");
    }
    if (
      (await canonicalUtt.isMigratingDataFromOldContract()) ||
      (await canonicalUtt.isMigratingToNewContract())
    ) {
      throw new Error("Canonical Ethereum Sepolia UTT is in a migration state");
    }

    const currentDMin = await canonicalUtt.D_min();
    if (disapproveAmount < currentDMin) {
      throw new Error(
        `TESTNET_DISAPPROVE_AMOUNT must be at least the canonical D_min (${currentDMin})`
      );
    }

    const nativeBalance = await ethers.provider.getBalance(userSigner.wallet.address);
    if (nativeBalance === 0n) {
      throw new Error(
        `${userSigner.wallet.address} has no Ethereum Sepolia ETH for canonical E2E transactions`
      );
    }

    const userBalanceBefore = await canonicalUtt.balanceOf(userSigner.wallet.address);
    if (userBalanceBefore < endorseAmount + disapproveAmount) {
      throw new Error(
        `Canonical E2E user needs at least ${endorseAmount + disapproveAmount} UTT; current balance is ${userBalanceBefore}`
      );
    }

    const linkToken = new Contract(
      CANONICAL_TESTNET.linkTokenAddress,
      ERC20_BALANCE_ABI,
      ethers.provider
    );
    const linkBalance = await linkToken.balanceOf(CANONICAL_TESTNET.proxyAddress);
    const requiredLink = CANONICAL_TESTNET.expectedOracleFee * 2n;
    if (linkBalance < requiredLink) {
      throw new Error(
        `Canonical Ethereum Sepolia UTT needs at least ${requiredLink} LINK wei for endorsement and disapproval; current balance is ${linkBalance}`
      );
    }
    const chainlinkNodeBalances = await getFundedChainlinkNodeBalances(
      ethers.provider
    );

    const canonicalImplementation = await upgrades.erc1967.getImplementationAddress(
      CANONICAL_TESTNET.proxyAddress
    );
    const stakeBefore = await canonicalUtt.previousEndorserStakes(
      targetAddress,
      userSigner.wallet.address
    );
    const totalStakeBefore = await canonicalUtt.totalStake(targetAddress);

    await updateRolloutReport({
      e2e: {
        [REPORT_KEY]: {
          kind: "direct-canonical",
          status: "ready",
          error: null,
          failedAt: null,
          canonicalProxy: CANONICAL_TESTNET.proxyAddress,
          canonicalImplementation,
          actionUser: userSigner.wallet.address,
          targetAddress,
          amounts: {
            endorse: endorseAmount,
            withdraw: withdrawAmount,
            disapprove: disapproveAmount,
          },
          balances: {
            sourceNative: nativeBalance,
            canonicalUtt: userBalanceBefore,
            canonicalLink: linkBalance,
            chainlinkNodes: chainlinkNodeBalances,
          },
          minimumChainlinkNodeBalance:
            CANONICAL_TESTNET.minimumChainlinkNodeBalance,
          stakeBefore,
          totalStakeBefore,
        },
      },
    });

    console.log(`\n${REPORT_KEY} direct E2E readiness`);
    console.log(`  mode: ${execute ? "EXECUTE" : "READ ONLY"}`);
    console.log(`  action user: ${userSigner.wallet.address}`);
    console.log(`  target: ${targetAddress}`);
    console.log(`  canonical UTT balance: ${userBalanceBefore}`);
    console.log(`  existing target stake: ${stakeBefore}`);
    console.log(
      `  Chainlink wallet minimum (wei): ${CANONICAL_TESTNET.minimumChainlinkNodeBalance}`
    );

    if (!execute) {
      return;
    }

    const idPrefix = `utu-e2e-${REPORT_KEY}-${Date.now()}`;
    const actions: Record<string, unknown> = {};

    actions.endorse = await executeE2eAction({
      sourceContract: canonicalUtt,
      canonicalContract: canonicalUtt,
      reportKey: REPORT_KEY,
      actionKey: "endorse",
      contractMethod: "endorse",
      eventName: "Endorse",
      sourceAddress: userSigner.wallet.address,
      targetAddress,
      amount: endorseAmount,
      transactionId: `${idPrefix}-endorse`,
    });
    const stakeAfterEndorse = await canonicalUtt.previousEndorserStakes(
      targetAddress,
      userSigner.wallet.address
    );
    const totalStakeAfterEndorse = await canonicalUtt.totalStake(targetAddress);
    if (stakeAfterEndorse !== stakeBefore + endorseAmount) {
      throw new Error("Canonical direct stake did not increase by the endorsement amount");
    }
    if (totalStakeAfterEndorse !== totalStakeBefore + endorseAmount) {
      throw new Error("Canonical total stake did not increase by the endorsement amount");
    }
    const balanceAfterEndorse = await canonicalUtt.balanceOf(userSigner.wallet.address);

    actions.withdraw = await executeE2eAction({
      sourceContract: canonicalUtt,
      canonicalContract: canonicalUtt,
      reportKey: REPORT_KEY,
      actionKey: "withdraw",
      contractMethod: "withdrawStake",
      eventName: "WithdrawStake",
      sourceAddress: userSigner.wallet.address,
      targetAddress,
      amount: withdrawAmount,
      transactionId: `${idPrefix}-withdraw`,
    });
    const stakeAfterWithdraw = await canonicalUtt.previousEndorserStakes(
      targetAddress,
      userSigner.wallet.address
    );
    const totalStakeAfterWithdraw = await canonicalUtt.totalStake(targetAddress);
    if (stakeAfterWithdraw !== stakeAfterEndorse - withdrawAmount) {
      throw new Error("Canonical direct stake did not decrease by the withdrawal amount");
    }
    if (totalStakeAfterWithdraw !== totalStakeAfterEndorse - withdrawAmount) {
      throw new Error("Canonical total stake did not decrease by the withdrawal amount");
    }
    const balanceAfterWithdraw = await canonicalUtt.balanceOf(userSigner.wallet.address);
    if (balanceAfterWithdraw !== balanceAfterEndorse + withdrawAmount) {
      throw new Error("Canonical withdrawal did not re-mint the withdrawn UTT");
    }

    actions.disapprove = await executeE2eAction({
      sourceContract: canonicalUtt,
      canonicalContract: canonicalUtt,
      reportKey: REPORT_KEY,
      actionKey: "disapprove",
      contractMethod: "disapprove",
      eventName: "Disapprove",
      sourceAddress: userSigner.wallet.address,
      targetAddress,
      amount: disapproveAmount,
      transactionId: `${idPrefix}-disapprove`,
    });
    const balanceAfterDisapprove = await canonicalUtt.balanceOf(userSigner.wallet.address);
    if (balanceAfterDisapprove !== balanceAfterWithdraw - disapproveAmount) {
      throw new Error("Canonical disapproval did not burn the configured UTT amount");
    }
    const stakeAfterDisapprove = await canonicalUtt.previousEndorserStakes(
      targetAddress,
      userSigner.wallet.address
    );
    const totalStakeAfterDisapprove = await canonicalUtt.totalStake(targetAddress);

    await updateRolloutReport({
      e2e: {
        [REPORT_KEY]: {
          status: "completed",
          error: null,
          failedAt: null,
          actions,
          balancesAfter: {
            endorse: balanceAfterEndorse,
            withdraw: balanceAfterWithdraw,
            disapprove: balanceAfterDisapprove,
          },
          stakeAfterEndorse,
          stakeAfterWithdraw,
          stakeAfterDisapprove,
          totalStakeAfterEndorse,
          totalStakeAfterWithdraw,
          totalStakeAfterDisapprove,
          completedAt: new Date().toISOString(),
        },
      },
    });
    console.log(`${REPORT_KEY} direct E2E completed successfully.`);
  } catch (error) {
    const message = toErrorMessage(error);
    await updateRolloutReport({
      e2e: {
        [REPORT_KEY]: {
          status: "failed",
          error: message,
          failedAt: new Date().toISOString(),
        },
      },
    }).catch(() => undefined);
    throw error;
  }
}

main().catch((error) => {
  console.error(toErrorMessage(error));
  process.exitCode = 1;
});
