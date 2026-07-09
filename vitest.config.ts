import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoSrc = process.env.REPLEN_SRC ?? path.resolve(here, "src");

export default defineConfig({
  resolve: { alias: { "@": repoSrc, "server-only": path.resolve(here, "tests/stubs/server-only.ts") } },
  test: {
    environment: "node",
    include: ["**/*.property.test.ts", "tests/**/*.test.ts"],
    env: { ENCRYPTION_KEY: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=" },
  },
});
