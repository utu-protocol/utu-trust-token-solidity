import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect } from "chai";
import { getAddress, type Provider, type TransactionResponse } from "ethers";
import { ethers, upgrades } from "hardhat";

import {
  deepMerge,
  getUpgradeTransaction,
  phaseIncludesE2e,
  readBooleanEnv,
  updateRolloutReport,
  withPreservedFile,
} from "../scripts/rollout/common";
import { externalJobIdToBytes32 } from "../scripts/rollout/job-id";
import {
  CANONICAL_TESTNET,
  PROXY_TESTNETS,
} from "../scripts/rollout/testnet-config";
import {
  getFundedChainlinkNodeBalances,
  waitForE2eTransactionReceipt,
} from "../scripts/rollout/e2e-common";
import { deployUTT } from "./UTT.fixture";

describe("testnet rollout configuration", function () {
  it("should pin the intended canonical and proxy networks", function () {
    expect(CANONICAL_TESTNET.chainId).to.equal(11155111n);
    expect(CANONICAL_TESTNET.proxyAddress).to.equal(
      getAddress("0x537BE61c5EFB865Df53CA55eeA07ceEe5d5fB162")
    );
    expect(CANONICAL_TESTNET.minimumChainlinkNodeBalance).to.equal(
      10000000000000000n
    );
    expect(PROXY_TESTNETS.testnet_base.chainId).to.equal(84532n);
    expect(PROXY_TESTNETS.testnet_base.proxyAddress).to.equal(
      getAddress("0xC72b7A6146d3D53B614A4769A1A1459882ED4B1A")
    );
    expect(PROXY_TESTNETS.testnet_optimism.chainId).to.equal(11155420n);
    expect(PROXY_TESTNETS.testnet_optimism.proxyAddress).to.equal(
      getAddress("0xbdF3b87B410C50Ba9620d8Ac416A81e6bF7296eF")
    );
  });

  it("should produce exactly 32 bytes for every proxy action job id", function () {
    for (const config of Object.values(PROXY_TESTNETS)) {
      expect(externalJobIdToBytes32(config.actionJobId)).to.match(
        /^0x[0-9a-f]{64}$/
      );
    }
  });

  it("should deep-merge network report updates without losing earlier transactions", function () {
    const merged = deepMerge(
      {
        networks: {
          testnet_base: {
            status: "proxy-upgraded",
            transactions: { upgrade: { hash: "0x01" } },
          },
        },
      },
      {
        networks: {
          testnet_base: {
            status: "completed",
            transactions: { setActionJobId: { hash: "0x02" } },
          },
        },
      }
    );

    expect(merged).to.deep.equal({
      networks: {
        testnet_base: {
          status: "completed",
          transactions: {
            upgrade: { hash: "0x01" },
            setActionJobId: { hash: "0x02" },
          },
        },
      },
    });
  });

  it("should atomically persist bigint values in a rollout report", async function () {
    const temporaryDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "utu-rollout-test-")
    );
    const reportPath = path.join(temporaryDirectory, "report.json");
    const previousReportPath = process.env.ROLLOUT_REPORT_PATH;
    process.env.ROLLOUT_REPORT_PATH = reportPath;

    try {
      await updateRolloutReport({ chainId: 84532n });
      await updateRolloutReport({ status: "completed" });
      expect(JSON.parse(fs.readFileSync(reportPath, "utf8"))).to.deep.equal({
        chainId: "84532",
        status: "completed",
      });
      expect(fs.readdirSync(temporaryDirectory)).to.deep.equal(["report.json"]);
    } finally {
      if (previousReportPath === undefined) {
        delete process.env.ROLLOUT_REPORT_PATH;
      } else {
        process.env.ROLLOUT_REPORT_PATH = previousReportPath;
      }
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("should restore OpenZeppelin manifests after read-only validation", async function () {
    const temporaryDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "utu-manifest-test-")
    );
    const manifestPath = path.join(temporaryDirectory, "manifest.json");
    fs.writeFileSync(manifestPath, "original\n");

    try {
      await withPreservedFile(manifestPath, true, async () => {
        fs.writeFileSync(manifestPath, "generated\n");
      });
      expect(fs.readFileSync(manifestPath, "utf8")).to.equal("original\n");
    } finally {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("should reject ambiguous boolean environment values", function () {
    const previousValue = process.env.ROLLOUT_TEST_BOOLEAN;
    process.env.ROLLOUT_TEST_BOOLEAN = "sometimes";
    try {
      expect(() => readBooleanEnv("ROLLOUT_TEST_BOOLEAN", false)).to.throw(
        "ROLLOUT_TEST_BOOLEAN must be true or false"
      );
    } finally {
      if (previousValue === undefined) {
        delete process.env.ROLLOUT_TEST_BOOLEAN;
      } else {
        process.env.ROLLOUT_TEST_BOOLEAN = previousValue;
      }
    }
  });

  it("should keep E2E requirements separate from deployment", function () {
    expect(phaseIncludesE2e("deploy")).to.equal(false);
    expect(phaseIncludesE2e("canonical")).to.equal(false);
    expect(phaseIncludesE2e("proxies")).to.equal(false);
    expect(phaseIncludesE2e("e2e")).to.equal(true);
    expect(phaseIncludesE2e("e2e-canonical")).to.equal(true);
    expect(phaseIncludesE2e("all")).to.equal(true);
  });

  it("should retry transient RPC failures while waiting for an E2E receipt", async function () {
    const previousConfirmations = process.env.ROLLOUT_CONFIRMATIONS;
    const previousPollSeconds = process.env.ROLLOUT_E2E_POLL_SECONDS;
    const previousTimeoutSeconds = process.env.ROLLOUT_E2E_TIMEOUT_SECONDS;
    process.env.ROLLOUT_CONFIRMATIONS = "2";
    process.env.ROLLOUT_E2E_POLL_SECONDS = "1";
    process.env.ROLLOUT_E2E_TIMEOUT_SECONDS = "3";

    let receiptRequests = 0;
    const transaction = {
      hash: `0x${"12".repeat(32)}`,
      provider: {
        getTransactionReceipt: async () => {
          receiptRequests += 1;
          if (receiptRequests === 1) {
            throw new Error("Connect Timeout Error");
          }
          return {
            status: 1,
            hash: `0x${"12".repeat(32)}`,
            blockNumber: 100,
            gasUsed: 12345n,
          };
        },
        getBlockNumber: async () => 101,
      },
    } as unknown as TransactionResponse;

    try {
      expect(await waitForE2eTransactionReceipt(transaction, "test action")).to.deep.equal({
        hash: transaction.hash,
        blockNumber: 100,
        gasUsed: "12345",
      });
      expect(receiptRequests).to.equal(2);
    } finally {
      restoreEnvironmentVariable("ROLLOUT_CONFIRMATIONS", previousConfirmations);
      restoreEnvironmentVariable("ROLLOUT_E2E_POLL_SECONDS", previousPollSeconds);
      restoreEnvironmentVariable("ROLLOUT_E2E_TIMEOUT_SECONDS", previousTimeoutSeconds);
    }
  });

  it("should reject an underfunded Chainlink wallet before E2E", async function () {
    const previousAddresses = process.env.TESTNET_CHAINLINK_NODE_ADDRESSES;
    const nodeAddress = getAddress("0x70d19481eAbA11891EAF7EE005fE9e2923b1bBC6");
    process.env.TESTNET_CHAINLINK_NODE_ADDRESSES = nodeAddress;
    const provider = {
      getBalance: async () => CANONICAL_TESTNET.minimumChainlinkNodeBalance - 1n,
    } as unknown as Provider;

    try {
      let reportedError: Error | null = null;
      try {
        await getFundedChainlinkNodeBalances(provider);
      } catch (error) {
        reportedError = error as Error;
      }

      expect(reportedError?.message).to.include(nodeAddress);
      expect(reportedError?.message).to.include(
        "at least 0.01 ETH is required before E2E"
      );
    } finally {
      restoreEnvironmentVariable(
        "TESTNET_CHAINLINK_NODE_ADDRESSES",
        previousAddresses
      );
    }
  });

  it("should read upgrade transactions from supported OpenZeppelin shapes", function () {
    const modernTransaction = { hash: "0x01" } as TransactionResponse;
    const legacyTransaction = { hash: "0x02" } as TransactionResponse;

    expect(
      getUpgradeTransaction(
        { deploymentTransaction: () => modernTransaction },
        "modern"
      )
    ).to.equal(modernTransaction);
    expect(
      getUpgradeTransaction(
        {
          deploymentTransaction: () => null,
          deployTransaction: legacyTransaction,
        },
        "legacy"
      )
    ).to.equal(legacyTransaction);
    expect(() =>
      getUpgradeTransaction({ deploymentTransaction: () => null }, "missing")
    ).to.throw("OpenZeppelin did not return the missing upgrade transaction");
  });

  it("should read the transaction returned by the installed upgrades plugin", async function () {
    const deployment = await deployUTT();
    if (deployment === undefined) {
      throw new Error("UTT test deployment failed");
    }
    const upgradedFactory = await ethers.getContractFactory("TestUpgradedUTT");
    const upgraded = await upgrades.upgradeProxy(
      deployment.uttAddress,
      upgradedFactory
    );

    const transaction = getUpgradeTransaction(upgraded, "test UTT");
    expect(transaction.hash).to.match(/^0x[0-9a-f]{64}$/);
    const receipt = await transaction.wait();
    expect(receipt?.status).to.equal(1);
  });
});

function restoreEnvironmentVariable(
  name: string,
  previousValue: string | undefined
): void {
  if (previousValue === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = previousValue;
  }
}
