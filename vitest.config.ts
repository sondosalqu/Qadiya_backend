import { defineConfig } from "vitest/config";

// unit: the importer and pure logic (tests/unit), no database.
// api:  writes to the database → only on the Neon test branch (tests/api/test-database.ts checks it first).
export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["tests/importer/**/*.test.ts", "tests/unit/**/*.test.ts"] } },
      { test: { name: "api", include: ["tests/api/**/*.test.ts"], setupFiles: ["tests/api/test-database.ts"] } },
    ],
  },
});
