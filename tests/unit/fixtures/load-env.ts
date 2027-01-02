// Loads only config/env.ts (as the server does first), for tests/unit/env-startup.test.ts.
import { env } from "../../../src/config/env.js";
console.log(`ENV_OK ${env.NODE_ENV}`);
