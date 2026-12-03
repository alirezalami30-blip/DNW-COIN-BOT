let appPromise;

async function loadApp(env) {
  if (!appPromise) {
    if (!env.BOT_TOKEN) throw new Error("Missing BOT_TOKEN secret.");
    if (!env.HYPERDRIVE?.connectionString) throw new Error("Missing HYPERDRIVE binding.");

    process.env.BOT_TOKEN = env.BOT_TOKEN;
    process.env.DATABASE_URL = env.HYPERDRIVE.connectionString;
    process.env.GROUP_ID = String(env.GROUP_ID || "-1005751587632");
    process.env.OWNER_IDS = String(env.OWNER_IDS || "6238154276,8206859676");

    appPromise = (async () => {
      const loaded = await import("./index.js");
      const app = loaded.default || loaded;
      app.setAiBinding(env.AI);
      await app.init();
      app.bot.botInfo = await app.bot.telegram.getMe();
      return app;
    })().catch(error => {
      appPromise = null;
      throw error;
    });
  }
  return appPromise;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    console.log("WORKER REQUEST:", request.method, url.pathname);

    if (url.pathname === "/health") {
      try {
        const app = await loadApp(env);
        const me = await app.bot.telegram.getMe();
        const databaseOk = await app.checkDatabase();
        const webhook = await app.bot.telegram.getWebhookInfo();
        const groupId = String(env.GROUP_ID || "-1005751587632");
        return Response.json({
          ok: true,
          service: "DNW COIN BOT",
          runtime: "cloudflare-workers",
          database: { connected: databaseOk },
          bot: { username: me.username, id: me.id },
          group: { configured: Boolean(groupId), id: groupId },
          webhook: {
            configured: Boolean(webhook.url),
            url: webhook.url || null,
            pending_update_count: webhook.pending_update_count || 0,
            last_error_date: webhook.last_error_date || null,
            last_error_message: webhook.last_error_message || null,
            allowed_updates: webhook.allowed_updates || []
          }
        });
      } catch (error) {
        console.error("HEALTH CHECK ERROR:", error?.stack || error);
        return Response.json({
          ok: false,
          error: String(error?.message || error).slice(0, 250),
          botTokenPresent: Boolean(env.BOT_TOKEN),
          databaseBindingPresent: Boolean(env.HYPERDRIVE?.connectionString),
          webhookSecretPresent: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
          groupConfigured: Boolean(env.GROUP_ID || "-1005751587632")
        }, { status: 500 });
      }
    }

    if (url.pathname === "/setup" && request.method === "GET") {
      if (!env.SETUP_SECRET || url.searchParams.get("key") !== env.SETUP_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      try {
        if (!env.TELEGRAM_WEBHOOK_SECRET) {
          throw new Error("Missing TELEGRAM_WEBHOOK_SECRET secret.");
        }
        const app = await loadApp(env);
        const webhookUrl = new URL("/telegram", url.origin).toString();
        await app.bot.telegram.setWebhook(webhookUrl, {
          secret_token: env.TELEGRAM_WEBHOOK_SECRET,
          allowed_updates: ["message", "callback_query"]
        });
        return new Response("Webhook configured. DNW COIN BOT is ready.", { status: 200 });
      } catch (error) {
        console.error("WEBHOOK SETUP ERROR:", error?.stack || error);
        return new Response("Webhook setup failed. Check Worker secrets and Hyperdrive binding.", { status: 500 });
      }
    }

    if (url.pathname === "/telegram" && request.method === "POST") {
      if (!env.TELEGRAM_WEBHOOK_SECRET ||
          request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) {
        console.error("TELEGRAM WEBHOOK REJECTED: secret token mismatch or missing secret");
        return new Response("Forbidden", { status: 403 });
      }

      let update;
      try {
        update = await request.json();
      } catch (error) {
        console.error("TELEGRAM INVALID JSON:", error?.message || error);
        return new Response("Invalid update", { status: 400 });
      }

      console.log("TELEGRAM WEBHOOK RECEIVED:", update?.update_id);
      // Process the update before acknowledging it. Returning 200 before the
      // background task finishes can silently lose updates when the Worker
      // isolate is stopped or the database is temporarily unavailable.
      try {
        const app = await loadApp(env);
        console.log("TELEGRAM UPDATE PROCESSING:", update?.update_id, update?.message?.chat?.type || "callback");
        await app.bot.handleUpdate(update);
        console.log("TELEGRAM UPDATE PROCESSED:", update?.update_id);
        return new Response("OK", { status: 200 });
      } catch (error) {
        console.error("TELEGRAM UPDATE ERROR:", error?.stack || error);
        // Ask Telegram to retry transient failures instead of silently dropping them.
        return new Response("Temporary update processing failure", { status: 503 });
      }
    }

    return new Response("DNW COIN BOT Worker", { status: 200 });
  },

  async scheduled(controller, env) {
    try {
      const app = await loadApp(env);
      await app.runAutomaticPeriodicReward();
      await app.runWeeklyCoinInterest();
    } catch (error) {
      console.error("SCHEDULED REWARD ERROR:", error?.stack || error);
    }
  }
};
