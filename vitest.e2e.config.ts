import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/e2e/**/*.test.ts"],
    exclude: [
      ...configDefaults.exclude,
      ...(process.env.AOE_E2E_DOCKER === "1" ? [] : ["**/*.docker.test.ts"]),
      ...(process.platform === "linux" ? [] : ["**/parity-uninstall.docker.test.ts"]),
    ],
    // Each file starts its own aoe daemon and tmux server; run them one at a time.
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
