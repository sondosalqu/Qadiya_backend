// Runs before every file in tests/api. These tests write to the database (they create and delete cases,
// users and files), so they run ONLY on the Neon test branch, never on the shared database.
//   .env:  TEST_DATABASE_URL = the connection string of the Neon branch "test"
// The check compares the Neon endpoint (the first part of the host), so it holds even if someone
// copies the wrong link into TEST_DATABASE_URL or forgets to change .env.
import { config } from "dotenv";

config({ quiet: true });

// "ep-name-1234abcd-pooler.c-1.region.aws.neon.tech" → "ep-name-1234abcd" (pooled or direct)
const endpointOf = (url: string | undefined): string | null => {
  if (!url) return null;
  try {
    return new URL(url).hostname.split(".")[0].replace(/-pooler$/, "");
  } catch {
    return null;
  }
};

const test = process.env.TEST_DATABASE_URL;
const testEndpoint = endpointOf(test);
if (!test || !testEndpoint)
  throw new Error("TEST_DATABASE_URL is not set in .env. The API tests write to the database, so they only run on the Neon test branch.");

const forbidden = [
  ["DATABASE_URL (the shared database)", process.env.DATABASE_URL],
  ["RESTORE_DATABASE_URL (the restore branch)", process.env.RESTORE_DATABASE_URL],
] as const;
for (const [name, url] of forbidden)
  if (endpointOf(url) === testEndpoint)
    throw new Error(`TEST_DATABASE_URL points to the same Neon endpoint as ${name}. Put the link of the "test" branch in TEST_DATABASE_URL.`);

// from here on the app (src/config/env.ts, Prisma) uses the test branch
process.env.DATABASE_URL = test;
