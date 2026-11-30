import { defineConfig } from "vitest/config";

export default defineConfig({
    // The fixture project has its own `*.test.mjs` files. The check command of the fixture runs them, not vitest.
    test: { include: ["test/**/*.test.ts"], fileParallelism: false, testTimeout: 30000, hookTimeout: 60000 },
});
