import type { Express } from "express";
import { authenticateOr401 } from "@/lib/auth/core.server.ts";
import { defaultResourceManager } from "@/lib/auth/resources.ts";
import { asyncHandler } from "@/middleware/asyncHandler.ts";
import { getRootDB } from "@/lib/mongo/core.server.ts";
import { archiveDB } from "@/lib/telegram/db.ts";
import { runSync } from "@/lib/telegram/run.ts";

export function registerTelegramWorker(app: Express) {
  // The isolated worker gets no Mongo, viewer or MCP network permissions.
  app.post(
    "/api/telegram/worker",
    asyncHandler(async (req, res) => {
      const auth = await authenticateOr401(req, res);
      if (
        !auth.principal.startsWith("job:") || auth.credentialBindings
      ) return res.sendStatus(403);
      await defaultResourceManager.ensureAllowed(auth, {
        path: "telegram/worker",
        actions: ["sync"],
      });
      const source = req.body?.source;
      if (source !== undefined && source !== "mac" && source !== "bastion") {
        return res.sendStatus(400);
      }
      res.type("application/x-ndjson");
      try {
        const result = await runSync(
          await getRootDB(),
          await archiveDB(),
          source,
          (progress) => res.write(JSON.stringify({ progress }) + "\n"),
        );
        res.end(JSON.stringify({ result }) + "\n");
      } catch {
        res.end(
          JSON.stringify({
            error: "Telegram sync failed. Check Telegram Archive settings.",
          }) + "\n",
        );
      }
    }),
  );
}
