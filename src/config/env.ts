import "dotenv/config";
import { checkEnv } from "./env-schema.js";

// Checked once, when the first module imports it: server.ts imports the app (and so this file)
// before it calls listen, so a bad configuration stops the process before any request is accepted.
// The rules are in env-schema.ts (unit tested). Messages name a variable, never its value.
const checked = checkEnv(process.env);

if (!checked.ok) {
  console.error("❌ Invalid environment variables:");
  for (const e of checked.errors) console.error(`   - ${e}`);
  process.exit(1);
}

if (checked.env.NODE_ENV === "development")
  for (const w of checked.warnings) console.warn(`⚠️  ${w}`);

export const env = checked.env;
export type { Env } from "./env-schema.js";
