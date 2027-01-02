import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { fileSigningEnabled } from "./utils/signedFiles.js";

// الحماية بتشتغل لحالها لما يكون FILE_URL_SECRET بالـ.env
const app = createApp({ protectFiles: fileSigningEnabled() });

// Express 5 بيبعت غلط الـlisten للـcallback (مثلاً الـport مستعمل)، فلازم نفحصه
app.listen(env.PORT, (err?: Error) => {
  if (err) {
    const busy = (err as NodeJS.ErrnoException).code === "EADDRINUSE";
    console.error(busy
      ? `❌ Port ${env.PORT} is already in use. Stop the other server (or change PORT in .env) and try again.`
      : `❌ The server could not start: ${err.message}`);
    process.exit(1);
  }
  console.log(`🔎 QADIYA API running on http://localhost:${env.PORT}/api/health`);
});
