import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [".claude/hooks/**/*.test.mts"],
    environment: "node",
  },
});
