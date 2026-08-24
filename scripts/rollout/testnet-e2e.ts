import { Contract, JsonRpcProvider, getAddress } from "ethers";
import { artifacts, ethers, network } from "hardhat";

import {
  isExecutionEnabled,
  optionalAddressList,
  requireEnv,
  toErrorMessage,
  updateRolloutReport,
  walletFromEnv,
} from "./common";
import { executeE2eAction, getE2eScenario } from "./e2e-common";
import { externalJobIdToBytes32 } from "./job-id";
import { CANONICAL_TESTNET, getProxyTestnetConfig } from "./testnet-config";

const ERC20_BALANCE_ABI = [
  "function balanceOf(address account) view returns (uint256)",
];
const EIP1967_IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

async function main(): Promise<void> {
  const execute = isExecutionEnabled();
  const config = getProxyTestnetConfig(network.name);

  try {
    const providerNetwork = await ethers.provider.getNetwork();
    if (providerNetwork.chainId !== config.chainId) {
      throw new Error(
        `Wrong source chain: expected ${config.chainId}, received ${providerNetwork.chainId}`
      );
    }

    const userSigner = walletFromEnv(
      ["TEST_PRIVATE_KEY"],
      ethers.provider,
      "testnet E2E action user"
    );
    const {
      targetAddress,
      endorseAmount,
      withdrawAmount,
      disapproveAmount,
    } = getE2eScenario(userSigner.wallet.address);

    const sourceProxy = await ethers.getContractAt(
      "UTTProxy",
      config.proxyAddress,
      userSigner.wallet
    );
    if (await sourceProxy.isMigrating()) {
      throw new Error(`${network.name} UTTProxy is in migration mode`);
    }
    const expectedActionJobId = externalJobIdToBytes32(config.actionJobId);
    if (
      (await sourceProxy.actionJobId()).toLowerCase() !==
      expectedActionJobId.toLowerCase()
    ) {
      throw new Error(`${network.name} UTTProxy actionJobId is not configured`);
    }

    const fee = await sourceProxy.fee();
    const linkToken = new Contract(
      config.linkTokenAddress,
      ERC20_BALANCE_ABI,
      ethers.provider
    );
    const sourceLinkBalance = await linkToken.balanceOf(config.proxyAddress);
    if (sourceLinkBalance < fee * 3n) {
      throw new Error(
        `${network.name} UTTProxy needs at least ${fee * 3n} LINK wei for three requests; current balance is ${sourceLinkBalance}`
      );
    }
    const sourceNativeBalance = await ethers.provider.getBalance(
      userSigner.wallet.address
    );
    if (sourceNativeBalance === 0n) {
      throw new Error(`${userSigner.wallet.address} has no native token on ${network.name}`);
    }

    const canonicalProvider = new JsonRpcProvider(requireEnv("TESTNET_ETHEREUM_URL"));
    const canonicalNetwork = await canonicalProvider.getNetwork();
    if (canonicalNetwork.chainId !== CANONICAL_TESTNET.chainId) {
      throw new Error(
        `TESTNET_ETHEREUM_URL returned chain ${canonicalNetwork.chainId}, expected ${CANONICAL_TESTNET.chainId}`
      );
    }
    const canonicalArtifact = await artifacts.readArtifact("UTT");
    const canonicalUtt = new Contract(
      CANONICAL_TESTNET.proxyAddress,
      canonicalArtifact.abi,
      canonicalProvider
    );
    const canonicalImplementation = await getEip1967ImplementationAddress(
      canonicalProvider,
      CANONICAL_TESTNET.proxyAddress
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

    const canonicalUserBalance = await canonicalUtt.balanceOf(
      userSigner.wallet.address
    );
    if (canonicalUserBalance < endorseAmount + disapproveAmount) {
      throw new Error(
        `E2E user needs at least ${endorseAmount + disapproveAmount} UTT on Ethereum Sepolia; current balance is ${canonicalUserBalance}`
      );
    }
    const canonicalLinkToken = new Contract(
      CANONICAL_TESTNET.linkTokenAddress,
      ERC20_BALANCE_ABI,
      canonicalProvider
    );
    const canonicalLinkBalance = await canonicalLinkToken.balanceOf(
      CANONICAL_TESTNET.proxyAddress
    );
    const requiredCanonicalLink = CANONICAL_TESTNET.expectedOracleFee * 2n;
    if (canonicalLinkBalance < requiredCanonicalLink) {
      throw new Error(
        `Canonical Ethereum Sepolia UTT needs at least ${requiredCanonicalLink} LINK wei for endorsement and disapproval oracle requests; current balance is ${canonicalLinkBalance}`
      );
    }

    const chainlinkNodeAddresses = optionalAddressList(
      "TESTNET_CHAINLINK_NODE_ADDRESSES"
    );
    if (chainlinkNodeAddresses.length === 0) {
      throw new Error(
        "TESTNET_CHAINLINK_NODE_ADDRESSES must contain at least one destination-chain node wallet"
      );
    }
    const proxyRole = await canonicalUtt.PROXY_ENDORSER_ROLE();
    const chainlinkNodeBalances: Record<string, bigint> = {};
    for (const nodeAddress of chainlinkNodeAddresses) {
      if (!(await canonicalUtt.hasRole(proxyRole, nodeAddress))) {
        throw new Error(`${nodeAddress} is missing canonical PROXY_ENDORSER_ROLE`);
      }
      const nodeBalance = await canonicalProvider.getBalance(nodeAddress);
      if (nodeBalance === 0n) {
        throw new Error(`${nodeAddress} has no Ethereum Sepolia ETH for Chainlink action transactions`);
      }
      chainlinkNodeBalances[nodeAddress] = nodeBalance;
    }

    const stakeBefore = await canonicalUtt.previousEndorserStakes(
      targetAddress,
      userSigner.wallet.address
    );
    await updateRolloutReport({
      e2e: {
        [network.name]: {
          status: "ready",
          error: null,
          failedAt: null,
          sourceProxy: config.proxyAddress,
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
            sourceNative: sourceNativeBalance,
            sourceLink: sourceLinkBalance,
            canonicalUtt: canonicalUserBalance,
            canonicalLink: canonicalLinkBalance,
            chainlinkNodes: chainlinkNodeBalances,
          },
          stakeBefore,
        },
      },
    });

    console.log(`\n${network.name} E2E readiness`);
    console.log(`  mode: ${execute ? "EXECUTE" : "READ ONLY"}`);
    console.log(`  action user: ${userSigner.wallet.address}`);
    console.log(`  target: ${targetAddress}`);
    console.log(`  canonical UTT balance: ${canonicalUserBalance}`);
    console.log(`  existing target stake: ${stakeBefore}`);

    if (!execute) {
      return;
    }

    const idPrefix = `utu-e2e-${network.name}-${Date.now()}`;
    const actions: Record<string, unknown> = {};

    actions.endorse = await executeE2eAction({
      sourceContract: sourceProxy,
      canonicalContract: canonicalUtt,
      reportKey: network.name,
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
    if (stakeAfterEndorse < stakeBefore + endorseAmount) {
      throw new Error(
        `Canonical stake did not increase by at least ${endorseAmount} after endorsement`
      );
    }

    actions.withdraw = await executeE2eAction({
      sourceContract: sourceProxy,
      canonicalContract: canonicalUtt,
      reportKey: network.name,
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
    if (stakeAfterWithdraw !== stakeAfterEndorse - withdrawAmount) {
      throw new Error("Canonical stake did not decrease by the withdrawal amount");
    }

    actions.disapprove = await executeE2eAction({
      sourceContract: sourceProxy,
      canonicalContract: canonicalUtt,
      reportKey: network.name,
      actionKey: "disapprove",
      contractMethod: "disapprove",
      eventName: "Disapprove",
      sourceAddress: userSigner.wallet.address,
      targetAddress,
      amount: disapproveAmount,
      transactionId: `${idPrefix}-disapprove`,
    });

    await updateRolloutReport({
      e2e: {
        [network.name]: {
          status: "completed",
          error: null,
          failedAt: null,
          actions,
          stakeAfterEndorse,
          stakeAfterWithdraw,
          completedAt: new Date().toISOString(),
        },
      },
    });
    console.log(`${network.name} E2E completed successfully.`);
  } catch (error) {
    const message = toErrorMessage(error);
    await updateRolloutReport({
      e2e: {
        [network.name]: {
          status: "failed",
          error: message,
          failedAt: new Date().toISOString(),
        },
      },
    }).catch(() => undefined);
    throw error;
  }
}

async function getEip1967ImplementationAddress(
  provider: JsonRpcProvider,
  proxyAddress: string
): Promise<string> {
  const storedValue = await provider.getStorage(
    proxyAddress,
    EIP1967_IMPLEMENTATION_SLOT
  );
  const implementation = getAddress(`0x${storedValue.slice(-40)}`);
  if (implementation === "0x0000000000000000000000000000000000000000") {
    throw new Error(`${proxyAddress} has an empty EIP-1967 implementation slot`);
  }
  return implementation;
}

main().catch((error) => {
  console.error(toErrorMessage(error));
  process.exitCode = 1;
});
