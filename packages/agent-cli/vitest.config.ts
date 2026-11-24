import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The typed-data module the agent library hashes with, loaded before any test.
    setupFiles: ["@outis-wallet/typed-data/node/load"],
  },
});
