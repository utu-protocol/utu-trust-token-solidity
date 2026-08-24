import { requireEnv, updateRolloutReport } from "./common";

async function main(): Promise<void> {
  const phase = requireEnv("ROLLOUT_PHASE");
  const isE2eRun = phase === "e2e" || phase === "e2e-canonical";

  await updateRolloutReport({
    schemaVersion: 1,
    rollout: isE2eRun
      ? "UTU testnet end-to-end verification"
      : "UTU cross-chain testnet rollout",
    mode: requireEnv("ROLLOUT_EXECUTE") === "true" ? "execute" : "read-only",
    phase,
    startedAt: requireEnv("ROLLOUT_STARTED_AT"),
    git: {
      commit: requireEnv("ROLLOUT_GIT_COMMIT"),
      branch: requireEnv("ROLLOUT_GIT_BRANCH"),
      dirty: requireEnv("ROLLOUT_GIT_DIRTY") === "true",
    },
    status: "started",
    error: null,
    failedAt: null,
    completedAt: null,
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
