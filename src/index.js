const { Telegraf } = require("telegraf");
const { Pool } = require("pg");

const token = process.env.BOT_TOKEN;
const databaseUrl = process.env.DATABASE_URL;
const groupId = String(process.env.GROUP_ID || "");
const owners = new Set((process.env.OWNER_IDS || "6238154276,8206859676").split(",").map(x => x.trim()));
let aiBinding = null;
const INFINITE_USER_ID = "8206859676";
if (!token || !databaseUrl) {
  throw new Error("Missing BOT_TOKEN or DATABASE_URL environment variable.");
}
const bot = new Telegraf(token);
const pool = new Pool({ connectionString: databaseUrl, max: 5, connectionTimeoutMillis: 15000, idleTimeoutMillis: 10000, keepAlive: true });
pool.on("error", err => console.error("DATABASE POOL ERROR:", err.message));
const isOwner = id => String(id) === INFINITE_USER_ID || owners.has(String(id));
const isSuperOwner = id => String(id) === INFINITE_USER_ID;
const isInfiniteAccount = (id, user) => {
  const flag = user?.is_infinite;
  return String(id) === INFINITE_USER_ID || flag === true || flag === "true" || flag === "t" || flag === 1;
};
const displayName = u => [u?.first_name, u?.last_name].filter(Boolean).join(" ") || (u?.username ? "@"+u.username : null) || u?.title || String(u?.id || "کاربر");
const money = n => BigInt(n).toLocaleString("en-US");
const pendingPanelInputs = new Map();
const pendingPanelDrafts = new Map();
const panelMessages = new Map();

async function init() {
  await pool.query("CREATE TABLE IF NOT EXISTS users (user_id BIGINT PRIMARY KEY, display_name TEXT NOT NULL DEFAULT 'User', balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0), is_infinite BOOLEAN NOT NULL DEFAULT FALSE, last_daily_at TIMESTAMPTZ); CREATE TABLE IF NOT EXISTS transfer_log (id BIGSERIAL PRIMARY KEY, recipient_id BIGINT NOT NULL, recipient_name TEXT NOT NULL, amount BIGINT NOT NULL CHECK (amount > 0), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()); CREATE TABLE IF NOT EXISTS periodic_rewards (period_key BIGINT PRIMARY KEY, user_id BIGINT NOT NULL, claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS game_points (user_id BIGINT PRIMARY KEY, points BIGINT NOT NULL DEFAULT 0 CHECK (points >= 0))");
  await pool.query("CREATE TABLE IF NOT EXISTS game_log (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL, game TEXT NOT NULL, bet BIGINT NOT NULL CHECK (bet > 0), result TEXT NOT NULL, net BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS dice_challenges (id BIGSERIAL PRIMARY KEY, creator_id BIGINT NOT NULL, creator_name TEXT NOT NULL, bet BIGINT NOT NULL CHECK (bet > 0), chat_id BIGINT NOT NULL, message_id BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', accepted_by BIGINT, creator_roll INTEGER, acceptor_roll INTEGER, winner_id BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS bot_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS bot_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS coin_panel_drafts (owner_id BIGINT PRIMARY KEY, chat_id BIGINT NOT NULL, setting_key TEXT NOT NULL, setting_value TEXT NOT NULL, is_interval BOOLEAN NOT NULL DEFAULT FALSE, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_group_at TIMESTAMPTZ");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS started_bot BOOLEAN NOT NULL DEFAULT FALSE");
  await pool.query("CREATE TABLE IF NOT EXISTS periodic_reward_scheduler (id INTEGER PRIMARY KEY CHECK (id=1), last_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS coin_interest_scheduler (id INTEGER PRIMARY KEY CHECK (id=1), last_applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_applied_week TEXT)");
  await pool.query("ALTER TABLE coin_interest_scheduler ADD COLUMN IF NOT EXISTS last_applied_week TEXT");
  await pool.query("INSERT INTO coin_interest_scheduler(id,last_applied_at,last_applied_week) VALUES(1,NOW(),NULL) ON CONFLICT(id) DO NOTHING");
  await pool.query("CREATE TABLE IF NOT EXISTS periodic_reward_drops (id BIGSERIAL PRIMARY KEY, chat_id BIGINT NOT NULL, message_id BIGINT, amount BIGINT NOT NULL CHECK (amount > 0), status TEXT NOT NULL DEFAULT 'open', winner_id BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("INSERT INTO periodic_reward_scheduler(id,last_run_at) VALUES(1,NOW()) ON CONFLICT(id) DO NOTHING");
  await pool.query("INSERT INTO bot_settings(key,value) VALUES ('periodic_reward_amount','1000'),('periodic_reward_interval_minutes','2'),('daily_reward_amount','1000'),('games_enabled','true') ON CONFLICT(key) DO NOTHING");
  const defaultsV2 = await pool.query("INSERT INTO bot_migrations(name) VALUES($1) ON CONFLICT DO NOTHING RETURNING name", ["coin_panel_defaults_v2"]);
  if (defaultsV2.rowCount) {
    await pool.query("UPDATE bot_settings SET value='1000' WHERE key='periodic_reward_amount'");
    await pool.query("UPDATE bot_settings SET value='2' WHERE key='periodic_reward_interval_minutes'");
  }
  const migration = await pool.query("SELECT name FROM bot_migrations WHERE name=$1", ["restrict_infinite_owner_v1"]);
  if (migration.rowCount === 0) {
    await pool.query("UPDATE users SET is_infinite=FALSE WHERE user_id <> $1", [INFINITE_USER_ID]);
    await pool.query("INSERT INTO bot_migrations(name) VALUES($1) ON CONFLICT DO NOTHING", ["restrict_infinite_owner_v1"]);
  }
  await pool.query(
    "INSERT INTO users(user_id, display_name, is_infinite) VALUES($1,$2,TRUE) ON CONFLICT(user_id) DO UPDATE SET is_infinite=TRUE",
    [INFINITE_USER_ID, "DNW Owner"]
  );
  // Keep the primary account's infinite flag authoritative in the database.
  await pool.query("UPDATE users SET is_infinite=TRUE WHERE user_id=$1", [INFINITE_USER_ID]);
}
async function checkDatabase() {
  const result = await pool.query("SELECT 1 AS ok");
  return result.rows[0]?.ok === 1;
}
async function ensureUser(u) {
  if (!u || u.is_bot) return;
  await pool.query(
    "INSERT INTO users(user_id, display_name) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET display_name=EXCLUDED.display_name",
    [String(u.id), displayName(u)]
  );
}
async function getSetting(key,fallback) { const r=await pool.query("SELECT value FROM bot_settings WHERE key=$1",[key]); return r.rows[0]?.value ?? fallback; }
async function setSetting(key,value) { await pool.query("INSERT INTO bot_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[key,String(value)]); }
async function getUser(id) {
  const r = await pool.query("SELECT * FROM users WHERE user_id=$1", [String(id)]);
  return r.rows[0];
}
async function ensureContext(ctx) {
  if (!ctx.chat || String(ctx.chat.id) !== groupId) {
    if (ctx.chat?.type === "group" || ctx.chat?.type === "supergroup") {
      console.warn("IGNORED GROUP MESSAGE: configured GROUP_ID does not match this chat.", {
        configuredGroupId: groupId,
        receivedChatId: String(ctx.chat.id)
      });
    }
    return false;
  }
  return true;
}
bot.use(async (ctx, next) => {
  // Allow normal commands in private chat; previously all but /start, /help
  // and /ai were silently discarded here.
  if (ctx.chat?.type === "private") {
    if (ctx.from) {
      await ensureUser(ctx.from);
      const text = ctx.message?.text || "";
      if (/^\/start(?:@\w+)?(?:\s|$)/i.test(text)) {
        await pool.query("UPDATE users SET started_bot=TRUE WHERE user_id=$1", [String(ctx.from.id)]);
      }
    }
    return next();
  }

  if (ctx.chat?.type === "group" || ctx.chat?.type === "supergroup") {
    if (!groupId) {
      const text = ctx.message?.text || "";
      if (ctx.from && isOwner(ctx.from.id) && /^\/groupid(?:@\w+)?$/i.test(text)) {
        await ctx.reply("🆔 شناسه این گروه:\n" + ctx.chat.id);
      }
      return;
    }
    if (!(await ensureContext(ctx))) return;

    // One upsert records the sender and activity timestamp together.
    if (ctx.from && !ctx.from.is_bot) {
      await pool.query(
        "INSERT INTO users(user_id,display_name,last_seen_group_at) VALUES($1,$2,NOW()) ON CONFLICT(user_id) DO UPDATE SET display_name=EXCLUDED.display_name,last_seen_group_at=NOW()",
        [String(ctx.from.id), displayName(ctx.from)]
      );
    }
    const repliedUser = ctx.message?.reply_to_message?.from;
    if (repliedUser && !repliedUser.is_bot) {
      await pool.query(
        "INSERT INTO users(user_id,display_name,last_seen_group_at) VALUES($1,$2,NOW()) ON CONFLICT(user_id) DO UPDATE SET display_name=EXCLUDED.display_name,last_seen_group_at=NOW()",
        [String(repliedUser.id), displayName(repliedUser)]
      );
    }
  }
  return next();
});
const replyTarget = ctx => ctx.message?.reply_to_message?.sender_chat ? null : ctx.message?.reply_to_message?.from;
const replyToCommand = (ctx, message, extra = {}) => ctx.reply(message, { reply_to_message_id: ctx.message?.message_id, ...extra });
const normalizeDigits = text => String(text || "").replace(/[۰-۹٠-٩]/g, d => {
  const code = d.charCodeAt(0);
  return String(code >= 0x06F0 ? code - 0x06F0 : code - 0x0660);
});
const amountFrom = text => {
  const raw = normalizeDigits(text).replace(/[,٬،]/g, "").match(/[0-9]+/);
  if (!raw) return null;
  try { const n = BigInt(raw[0]); return n > 0n ? n : null; } catch { return null; }
};
async function sendHelp(ctx) {
  await ctx.reply(
    "📚 راهنمای کامل ربات DNW COIN\n" +
    "━━━━━━━━━━━━━━━━━━\n" +
    "👛 دستورات کاربران\n" +
    "• /ai سؤال — پرسش از دستیار هوشمند فارسی\n" +
    "• موجودی — نمایش موجودی خودت\n" +
    "• ریپلای روی پیام شخص + موجودی — نمایش موجودی او\n" +
    "• پروفایل — نمایش پروفایل و موجودی\n" +
    "• رتبه یا ثروتمندان — ۱۰ نفر برتر\n" +
    "• روزانه — دریافت ۱٬۰۰۰ کوین هر ۲۴ ساعت\n" +
    "• جایزه — نمایش وضعیت جایزه دکمه‌ای و زمان دوره بعد\n" +
    "• تاس، شیرخط، اسلات و حدس — بازی‌های سرگرمی بدون شرط\n" +
    "• امتیاز بازی — جدول امتیازهای سرگرمی\n" +
    "• تاریخچه — آخرین بازی‌ها و انتقال‌های دریافتی\n" +
    "• آمار — آمار کلی گروه\n" +
    "• ریپلای روی پیام گیرنده + انتقال 19000000 — انتقال کوین\n" +
    "• فونت بده — ۲۰ مدل از اسم تلگرامت (فقط مدیر اصلی)\n" +
    "━━━━━━━━━━━━━━━━━━\n" +
    "🛡️ دستورات مدیریت (همراه ریپلای)\n" +
    "• افزایش 500 — افزایش موجودی کاربر\n" +
    "• کسر 500 — نمایش مبلغ کسرشده و موجودی باقی‌مانده\n" +
    "• حذف کل کوین ها — حذف تمام کوین‌های کاربر (فقط مدیر اصلی)\n" +
    "• انتقال بی نهایت — فعال‌کردن بی‌نهایت (فقط مدیر اصلی)\n" +
    "• حذف بی نهایت — لغو بی‌نهایت (فقط مدیر اصلی)\n" +
    "━━━━━━━━━━━━━━━━━━\n" +
    "💡 انتقال: روی پیام گیرنده ریپلای کن و مبلغ را بعد از کلمه انتقال بنویس. اعداد فارسی و انگلیسی قابل استفاده‌اند."
  );
}
bot.start(sendHelp);
bot.command("help", sendHelp);

bot.command("ai", async ctx => {
  const prompt = String(ctx.message?.text || "").replace(/^\/ai(?:@\w+)?\s*/i, "").trim();
  if (!prompt) return replyToCommand(ctx,
    "🤖 دستیار هوشمند DNW\n\nبرای پرسیدن سؤال بنویس:\n/ai سؤال تو\n\nمثال: /ai درباره منظومه شمسی توضیح بده"
  );
  if (!aiBinding) return replyToCommand(ctx, "⚠️ سرویس هوش مصنوعی هنوز راه‌اندازی نشده است.");
  try {
    await ctx.sendChatAction("typing");
    const result = await aiBinding.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      messages: [
        { role: "system", content: "تو دستیار فارسی‌زبان و مفید ربات تلگرامی DNW هستی. پاسخ‌ها را روشن، مؤدبانه و ترجیحاً فارسی بده. ادعا نکن به دیتابیس یا موجودی کاربران دسترسی داری. هیچ دستور مدیریتی یا تغییری در کوین‌ها را اجرا نکن؛ فقط راهنمایی متنی ارائه بده." },
        { role: "user", content: prompt.slice(0, 4000) }
      ],
      max_tokens: 700,
      temperature: 0.6
    });
    const answer = String(result?.response || "").trim();
    if (!answer) return replyToCommand(ctx, "پاسخی دریافت نشد؛ کمی بعد دوباره امتحان کن.");
    return replyToCommand(ctx, answer.slice(0, 3900));
  } catch (error) {
    console.error("AI COMMAND ERROR:", error?.message || error);
    return replyToCommand(ctx, "⚠️ فعلاً پاسخ هوش مصنوعی در دسترس نیست. کمی بعد دوباره امتحان کن.");
  }
});
bot.hears(/^راهنما\s+کوین$/i, sendHelp);
bot.catch((err, ctx) => {
  console.error("BOT HANDLER ERROR:", err.stack || err);
  if (ctx?.chat) ctx.reply("⚠️ هنگام اجرای دستور خطایی رخ داد. دوباره تلاش کن.").catch(() => {});
});

bot.hears(/^موجودی$/i, async ctx => {
  if (ctx.message?.sender_chat || ctx.from?.is_bot) return ctx.reply("⚠️ پیام شما با هویت ناشناس گروه ارسال شده است؛ موجودی شخصی قابل تشخیص نیست. ناشناس‌بودن مدیر را خاموش کن و با حساب خودت دوباره بنویس.");
  const target = replyTarget(ctx);
  const user = await getUser(target ? target.id : ctx.from.id);
  if (!user) return replyToCommand(ctx, "⚠️ اطلاعات این کاربر هنوز ثبت نشده است.");
  const name = target ? displayName(target) : displayName(ctx.from);
  const balance = user.is_infinite ? "∞ بی‌نهایت" : money(user.balance) + " DNW";
  await replyToCommand(ctx, 
    "👤 " + name + "\n" +
    "━━━━━━━━━━━━━━\n" +
    "💰 موجودی " + (target ? "این کاربر" : "شما") + ":\n" +
    "✨ " + balance + " Coin"
  );
});
bot.hears(/^پروفایل$/i, async ctx => {
  if (ctx.message?.sender_chat || ctx.from?.is_bot) return ctx.reply("⚠️ برای نمایش پروفایل شخصی، با حساب خودت و نه به‌صورت ناشناس پیام بده.");
  const u = await getUser(ctx.from.id);
  await ctx.reply("👤 " + displayName(ctx.from) + "\n💰 موجودی: " + (u.is_infinite ? "∞ بی‌نهایت" : money(u.balance) + " کوین"));
});
bot.hears(/^رتبه$|^ثروتمندان$/i, async ctx => {
  const r = await pool.query("SELECT display_name,balance,is_infinite FROM users WHERE is_infinite=TRUE OR balance>0 ORDER BY is_infinite DESC,balance DESC LIMIT 10");
  const lines = r.rows.map((u,i) => (i+1)+". "+u.display_name+" — "+(u.is_infinite ? "∞" : money(u.balance)+" کوین"));
  await ctx.reply("🏆 ۱۰ نفر برتر گروه\n\n"+(lines.join("\n") || "هنوز اطلاعاتی ثبت نشده است."));
});
bot.hears(/^جایزه$/i, async ctx => {
  const rewardAmount=BigInt(await getSetting("periodic_reward_amount","1000"));
  const intervalMinutes=Number(await getSetting("periodic_reward_interval_minutes","2"));
  const schedule=await pool.query("SELECT last_run_at FROM periodic_reward_scheduler WHERE id=1");
  const lastRun=schedule.rows[0]?.last_run_at ? new Date(schedule.rows[0].last_run_at).getTime() : Date.now();
  const remaining=Math.max(0,Math.ceil(intervalMinutes*60-(Date.now()-lastRun)/1000));
  return ctx.reply("🎁 جایزه خودکار با دکمه دریافت می‌شود؛ اولین نفری که بزند برنده است.\n💎 مبلغ هر دوره: "+money(rewardAmount)+" کوین\n⏱ فاصله: هر "+intervalMinutes+" دقیقه\n⌛ زمان تقریبی قرعه‌کشی بعدی: "+Math.floor(remaining/60)+" دقیقه و "+(remaining%60)+" ثانیه");
});
bot.hears(/^روزانه$/i, async ctx => {
  const dailyAmount=BigInt(await getSetting("daily_reward_amount","1000"));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query("SELECT * FROM users WHERE user_id=$1 FOR UPDATE",[String(ctx.from.id)]);
    const u = r.rows[0];
    if (u.is_infinite) { await client.query("COMMIT"); return ctx.reply("∞ موجودی شما بی‌نهایت است."); }
    if (u.last_daily_at && Date.now()-new Date(u.last_daily_at).getTime() < 86400000) {
      await client.query("ROLLBACK"); return ctx.reply("پاداش روزانه را قبلاً دریافت کردی. فردا دوباره امتحان کن.");
    }
    await client.query("UPDATE users SET balance=balance+$1,last_daily_at=NOW() WHERE user_id=$2",[dailyAmount.toString(),String(ctx.from.id)]);
    await client.query("COMMIT");
    await ctx.reply("🎁 " + money(dailyAmount) + " کوین روزانه دریافت کردی!");
  } catch(e) { await client.query("ROLLBACK"); console.error(e); await ctx.reply("خطا در دریافت پاداش."); }
  finally { client.release(); }
});
bot.hears(/^انتقال\s+([0-9۰-۹٠-٩,٬،]+)$/i, async ctx => {
  if (ctx.message?.sender_chat) return ctx.reply("⚠️ برای انتقال، پیام را با حساب شخصی خودت بفرست؛ هویت ارسال ناشناس گروه از طرف تلگرام مخفی است.");
  const target = replyTarget(ctx);
  const amount = amountFrom(ctx.match[1]);
  if (!target) return ctx.reply("⚠️ اول روی پیام گیرنده ریپلای کن، بعد بنویس: انتقال 19000000");
  // Do not reject based on Telegram's is_bot flag here; reply-target accounts
  // are handled by the same registered-account and balance checks below.
  if (String(target.id) === String(ctx.from.id)) return ctx.reply("⚠️ نمی‌توانی به خودت کوین انتقال بدهی.");
  if (!amount) return ctx.reply("⚠️ مبلغ باید عددی بزرگ‌تر از صفر باشد.");

  const client = await pool.connect();
  let started = false;
  try {
    await client.query("BEGIN"); started = true;
    const ids = [String(ctx.from.id), String(target.id)].sort((x,y) => x.localeCompare(y));
    const locked = {};
    for (const id of ids) {
      const q = await client.query("SELECT user_id,balance,is_infinite FROM users WHERE user_id=$1 FOR UPDATE", [id]);
      if (q.rows[0]) locked[id] = q.rows[0];
    }
    const sender = locked[String(ctx.from.id)];
    const recipient = locked[String(target.id)];
    if (!sender || !recipient) {
      await client.query("ROLLBACK"); started = false;
      return ctx.reply("⚠️ حساب یکی از دو نفر ثبت نشده است. هر دو نفر یک پیام در گروه بفرستند و دوباره امتحان کنید.");
    }
    if (!sender.is_infinite && BigInt(sender.balance) < amount) {
      await client.query("ROLLBACK"); started = false;
      return ctx.reply("❌ موجودی کافی نیست. موجودی فعلی: " + money(sender.balance) + " کوین");
    }
    if (!sender.is_infinite) {
      const debit = await client.query(
        "UPDATE users SET balance=balance-$1 WHERE user_id=$2 AND balance >= $1 RETURNING balance",
        [amount.toString(), String(ctx.from.id)]
      );
      if (debit.rowCount !== 1) throw new Error("Insufficient balance during debit");
    }
    if (!recipient.is_infinite) {
      await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2", [amount.toString(), String(target.id)]);
    }
    await client.query(
      "INSERT INTO transfer_log(recipient_id,recipient_name,amount) VALUES($1,$2,$3)",
      [String(target.id), displayName(target), amount.toString()]
    );
    const balances = await client.query(
      "SELECT user_id,balance,is_infinite FROM users WHERE user_id = ANY($1::BIGINT[])",
      [[String(ctx.from.id), String(target.id)]]
    );
    const byId = Object.fromEntries(balances.rows.map(row => [String(row.user_id), row]));
    await client.query("COMMIT"); started = false;

    const senderAfter = byId[String(ctx.from.id)];
    const recipientAfter = byId[String(target.id)];
    const senderBalance = senderAfter.is_infinite ? "∞ بی‌نهایت" : money(senderAfter.balance) + " کوین";
    const recipientBalance = recipientAfter.is_infinite ? "∞ بی‌نهایت" : money(recipientAfter.balance) + " کوین";
    const amountText = money(amount);
    try { await ctx.reply(
      "╭━━━ 💸 انتقال موفق ━━━╮\n" +
      "👤 فرستنده: " + displayName(ctx.from) + "\n" +
      "👤 گیرنده: " + displayName(target) + "\n" +
      "💎 مبلغ انتقال: " + amountText + " کوین\n" +
      "━━━━━━━━━━━━━━━━━━\n" +
      "💰 موجودی فرستنده: " + senderBalance + "\n" +
      "🏦 موجودی گیرنده: " + recipientBalance + "\n" +
      "╰━━━━━━ DNW COIN ✅ ━━━━━━╯"
    , { reply_to_message_id: ctx.message.message_id }); } catch (notifyError) { console.error("TRANSFER RECEIPT ERROR:", notifyError.message); }
    try {
      await bot.telegram.sendMessage(target.id,
        "🎁 یک انتقال کوین دریافت کردی!\n\n" +
        "👤 فرستنده: " + displayName(ctx.from) + "\n" +
        "💎 مبلغ دریافتی: " + amountText + " کوین\n" +
        "🏦 موجودی فعلی: " + recipientBalance
      );
    } catch (_) {
      console.log("Private receipt not delivered; recipient may need /start.");
    }
  } catch (e) {
    if (started) { try { await client.query("ROLLBACK"); } catch (_) {} }
    console.error("TRANSFER ERROR:", e);
    await ctx.reply("❌ انتقال انجام نشد و موجودی‌ها تغییر نکردند. کمی بعد دوباره تلاش کن.");
  } finally { client.release(); }
});


async function awardGamePoints(userId, points) {
  await pool.query(
    "INSERT INTO game_points(user_id,points) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET points=game_points.points+EXCLUDED.points",
    [String(userId), String(points)]
  );
  const r = await pool.query("SELECT points FROM game_points WHERE user_id=$1", [String(userId)]);
  return r.rows[0]?.points || 0;
}
async function gamesAllowed(ctx) {
  return (await getSetting("games_enabled","true")) === "true";
}
bot.hears(/^بازی$/i, async ctx => {
  if (!(await gamesAllowed(ctx))) return ctx.reply("🎮 بازی‌ها فعلاً غیرفعال هستند.");
  return ctx.reply("🎮 بازی‌های سرگرمی DNW\n━━━━━━━━━━━━━━━━━━\n• تاس — پرتاب تاس بدون شرط\n• شیرخط — انداختن سکه بدون شرط\n• اسلات — سه نماد شانسی بدون شرط\n• حدس 3 — حدس عدد ۱ تا ۶\n• امتیاز بازی — جدول امتیازها\n━━━━━━━━━━━━━━━━━━\n⭐ بازی‌ها فقط امتیاز سرگرمی دارند و هیچ کوینی کم یا زیاد نمی‌کنند.");
});
bot.hears(/^تاس$/i, async ctx => {
  if (!(await gamesAllowed(ctx))) return ctx.reply("🎮 بازی‌ها فعلاً غیرفعال هستند.");
  const roll = Math.floor(Math.random()*6)+1;
  const points = roll >= 5 ? 2 : 1;
  const total = await awardGamePoints(ctx.from.id, points);
  return replyToCommand(ctx, "🎲 نتیجه تاس: "+roll+"\n⭐ امتیاز این بازی: +"+points+"\n🏆 امتیاز کل: "+total);
});
bot.hears(/^شیرخط$/i, async ctx => {
  if (!(await gamesAllowed(ctx))) return ctx.reply("🎮 بازی‌ها فعلاً غیرفعال هستند.");
  const result = Math.random()<0.5 ? "شیر" : "خط";
  const total = await awardGamePoints(ctx.from.id, 1);
  return replyToCommand(ctx, "🪙 نتیجه: "+result+"\n⭐ امتیاز سرگرمی: +1\n🏆 امتیاز کل: "+total);
});
bot.hears(/^اسلات$/i, async ctx => {
  if (!(await gamesAllowed(ctx))) return ctx.reply("🎮 بازی‌ها فعلاً غیرفعال هستند.");
  const symbols=["🍒","🍋","🔔","⭐","🍇","💎"];
  const reels=Array.from({length:3},()=>symbols[Math.floor(Math.random()*symbols.length)]);
  const counts=reels.reduce((m,x)=>(m[x]=(m[x]||0)+1,m),{});
  const max=Math.max(...Object.values(counts));
  const points=max===3?5:max===2?3:1;
  const total=await awardGamePoints(ctx.from.id,points);
  return replyToCommand(ctx,"🎰 "+reels.join(" | ")+"\n⭐ امتیاز این بازی: +"+points+"\n🏆 امتیاز کل: "+total);
});
bot.hears(/^حدس\s+([1-6۱-۶])$/i, async ctx => {
  if (!(await gamesAllowed(ctx))) return ctx.reply("🎮 بازی‌ها فعلاً غیرفعال هستند.");
  const guess=Number(String(ctx.match[1]).replace(/[۱-۶]/g,d=>"۱۲۳۴۵۶".indexOf(d)+1));
  const result=Math.floor(Math.random()*6)+1;
  const points=guess===result?5:1;
  const total=await awardGamePoints(ctx.from.id,points);
  return replyToCommand(ctx,"🎯 حدس تو: "+guess+"\n🎲 عدد شانسی: "+result+"\n"+(guess===result?"🎉 درست حدس زدی!":"این بار درست نبود.")+"\n⭐ امتیاز این بازی: +"+points+"\n🏆 امتیاز کل: "+total);
});
bot.hears(/^امتیاز بازی$/i, async ctx => {
  const r=await pool.query("SELECT u.display_name,g.points FROM game_points g LEFT JOIN users u ON u.user_id=g.user_id ORDER BY g.points DESC LIMIT 10");
  const rows=r.rows.map((x,i)=>(i+1)+". "+(x.display_name||"کاربر")+" — "+x.points+" ⭐");
  return ctx.reply("🏆 برترین امتیازهای بازی\n\n"+(rows.join("\n")||"هنوز امتیازی ثبت نشده است."));
});
bot.hears(/^(?:فونت\s+بده|فونت)$/i, async ctx => {
  if (String(ctx.from.id) !== INFINITE_USER_ID)
    return ctx.reply("⛔ این دستور فقط برای مدیر اصلی فعاله.");

  const input = displayName(ctx.from);
  const latin = (upper, lower) => s => [...s].map(c =>
    c >= "A" && c <= "Z" ? String.fromCodePoint(upper + c.charCodeAt(0) - 65) :
    c >= "a" && c <= "z" ? String.fromCodePoint(lower + c.charCodeAt(0) - 97) : c
  ).join("");
  const styles = [
    latin(0x1D400,0x1D41A),
    latin(0x1D434,0x1D44E),
    latin(0x1D468,0x1D482),
    s=>"『"+s+"』",
    s=>"【"+s+"】",
    s=>"꧁ "+s+" ꧂",
    s=>"★彡 "+s+" 彡★",
    s=>"〆 "+s+" 〆",
    s=>"乂 "+s+" 乂",
    s=>"么 "+s+" 么",
    s=>"•° "+s+" °•",
    s=>"ツ "+s+" ツ",
    s=>"亗 "+s+" 亗",
    s=>"「"+s+"」",
    s=>"《"+s+"》",
    s=>"♛ "+s+" ♛",
    s=>"✦ "+s+" ✦",
    s=>"༺ "+s+" ༻",
    s=>"◥ "+s+" ◤",
    s=>"彡 "+s+" 彡"
  ];
  const escapeHtml = value => String(value).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  const out = styles.map((format,i)=>(i+1)+". <code>"+escapeHtml(format(input))+"</code>").join("\n");
  await ctx.reply("✨ ۲۰ مدل اسم با فونت و استایل\n👤 اسم: "+escapeHtml(input)+"\n\n"+out+"\n\n📋 برای کپی، روی متن هر مدل چند لحظه نگه دار.",{parse_mode:"HTML"});
});
async function getCoinPanelView(draft=null) {
  const amount=await getSetting("periodic_reward_amount","1000");
  const interval=await getSetting("periodic_reward_interval_minutes","2");
  const daily=await getSetting("daily_reward_amount","1000");
  const games=await getSetting("games_enabled","true");
  const msg="🛠 پنل مدیریت DNW COIN\n🎁 جایزه خودکار: "+money(amount)+" کوین\n⏱ فاصله قرعه‌کشی: "+interval+" دقیقه\n🌅 روزانه: "+money(daily)+" کوین\n🎮 بازی‌ها: "+(games==="true"?"روشن":"خاموش");
  const draftNames={periodic_reward_amount:"مبلغ جایزه",periodic_reward_interval_minutes:"فاصله جایزه",daily_reward_amount:"مبلغ روزانه"};
  const draftText=draft?"\n\n📝 تغییر ذخیره‌نشده: "+draftNames[draft.key]+" = "+money(draft.value)+(draft.isInterval?" دقیقه":" کوین")+"\nبرای نهایی‌کردن، دکمه «اعمال تغییرات» را بزن.":"\n\nℹ️ عدد تنظیم دلخواه را وارد کن؛ سپس دکمه «اعمال تغییرات» را بزن.";
  const kb={inline_keyboard:[
    [{text:"🎁 مبلغ جایزه",callback_data:"coinpanel:amount"},{text:"⏱ فاصله جایزه",callback_data:"coinpanel:interval"}],
    [{text:"🌅 جایزه روزانه",callback_data:"coinpanel:daily"}],
    [{text:"👥 لیست موجودی کاربران",callback_data:"coinusers:0"}],
    [{text:games==="true"?"🔴 خاموش‌کردن بازی‌ها":"🟢 روشن‌کردن بازی‌ها",callback_data:"coinpanel:toggle"}],
    [{text:"✅ اعمال تغییرات",callback_data:"coinpanelapply:yes"},{text:"❌ لغو تغییر",callback_data:"coinpanelapply:no"}],
    [{text:"🔄 بروزرسانی",callback_data:"coinpanel:home"}]
  ]};
  return {msg:msg+draftText,kb};
}

async function renderCoinPanel(ctx, edit=false) {
  const {msg,kb}=await getCoinPanelView();
  if (edit) {
    try { return await ctx.editMessageText(msg,{reply_markup:kb}); }
    catch (error) {
      if (String(error.description || error.message || "").includes("message is not modified")) {
        try { await ctx.answerCbQuery("پنل به‌روز است."); } catch (_) {}
        return;
      }
      throw error;
    }
  }
  const sent=await ctx.reply(msg,{reply_markup:kb});
  panelMessages.set(String(ctx.from.id),{chatId:String(ctx.chat.id),messageId:sent.message_id});
  return sent;
}

async function renderCoinUsers(ctx,page=0) {
  const size=10,offset=page*size;
  const r=await pool.query("SELECT display_name,balance,is_infinite FROM users WHERE is_infinite=TRUE OR balance>0 ORDER BY is_infinite DESC,balance DESC,display_name ASC LIMIT $1 OFFSET $2",[size,offset]);
  const c=await pool.query("SELECT COUNT(*)::int AS total FROM users WHERE is_infinite=TRUE OR balance>0");
  const pages=Math.max(1,Math.ceil(c.rows[0].total/size));
  const rows=r.rows.map((u,i)=>(offset+i+1)+". "+u.display_name+" — "+(u.is_infinite?"∞ بی‌نهایت":money(u.balance)+" کوین"));
  const msg="👥 کاربران دارای کوین (بیشترین به کمترین)\n━━━━━━━━━━━━━━━━━━\n"+(rows.join("\n")||"کاربری با موجودی وجود ندارد.")+"\n━━━━━━━━━━━━━━━━━━\nصفحه "+(page+1)+" از "+pages;
  const nav=[]; if(page>0)nav.push({text:"⬅️ قبلی",callback_data:"coinusers:"+(page-1)}); if(page+1<pages)nav.push({text:"بعدی ➡️",callback_data:"coinusers:"+(page+1)});
  const keyboard=[]; if(nav.length)keyboard.push(nav); keyboard.push([{text:"🏠 بازگشت به پنل",callback_data:"coinpanel:home"}]);
  return ctx.editMessageText(msg,{reply_markup:{inline_keyboard:keyboard}});
}
bot.hears(/^پنل کوین$/i,async ctx=>{ if(!isSuperOwner(ctx.from?.id))return ctx.reply("⛔ فقط مدیر اصلی اجازه بازکردن پنل کوین را دارد."); return renderCoinPanel(ctx); });
bot.action(/^coinpanel:(home|amount|interval|daily|toggle)$/,async ctx=>{
  if(!isSuperOwner(ctx.from?.id))return ctx.answerCbQuery("⛔ فقط مدیر اصلی.",{show_alert:true});
  const a=ctx.match[1]; await ctx.answerCbQuery();
  if(a==="home")return renderCoinPanel(ctx,true);
  if(a==="amount"||a==="interval"||a==="daily"){
    const keys={amount:"periodic_reward_amount",interval:"periodic_reward_interval_minutes",daily:"daily_reward_amount"};
    const names={amount:"مبلغ جایزه دوره‌ای",interval:"فاصله جایزه به دقیقه",daily:"مبلغ جایزه روزانه"};
    const sent=await ctx.telegram.sendMessage(ctx.chat.id,"✍️ "+names[a]+" را به‌صورت عدد دلخواه بفرست. مثال: 1000\nبرای لغو بنویس: لغو",{reply_markup:{force_reply:true,selective:true}});
    pendingPanelInputs.set(String(ctx.from.id),{key:keys[a],chatId:String(ctx.chat.id),promptId:sent.message_id}); return;
  }
  if(a==="toggle"){const old=await getSetting("games_enabled","true");await setSetting("games_enabled",old==="true"?"false":"true");return renderCoinPanel(ctx,true);}
});
bot.action(/^coinusers:(\d+)$/,async ctx=>{if(!isSuperOwner(ctx.from?.id))return ctx.answerCbQuery("⛔ فقط مدیر اصلی.",{show_alert:true});await ctx.answerCbQuery();return renderCoinUsers(ctx,Number(ctx.match[1]));});
bot.action(/^coinpanelapply:(yes|no)$/,async ctx=>{
  if(!isSuperOwner(ctx.from?.id))return ctx.answerCbQuery("⛔ فقط مدیر اصلی.",{show_alert:true});
  const id=String(ctx.from.id);
  const draftResult=await pool.query("SELECT chat_id,setting_key,setting_value,is_interval FROM coin_panel_drafts WHERE owner_id=$1",[id]);
  const draft=draftResult.rows[0]?{chatId:String(draftResult.rows[0].chat_id),key:draftResult.rows[0].setting_key,value:draftResult.rows[0].setting_value,isInterval:draftResult.rows[0].is_interval}:null;
  if(!draft)return ctx.answerCbQuery("تغییری برای اعمال پیدا نشد؛ دوباره مقدار را وارد کن.",{show_alert:true});
  if(String(ctx.chat?.id)!==draft.chatId)return ctx.answerCbQuery("این تغییر مربوط به پنل گروه دیگری است.",{show_alert:true});
  await ctx.answerCbQuery();
  if(ctx.match[1]==="no"){
    pendingPanelDrafts.delete(id);
    await pool.query("DELETE FROM coin_panel_drafts WHERE owner_id=$1",[id]);
    const {msg,kb}=await getCoinPanelView();
    return ctx.editMessageText(msg+"\n\n❎ تغییر لغو شد.",{reply_markup:kb});
  }
  await setSetting(draft.key,draft.value);
  await pool.query("DELETE FROM coin_panel_drafts WHERE owner_id=$1",[id]);
  pendingPanelDrafts.delete(id);
  const {msg,kb}=await getCoinPanelView();
  await ctx.editMessageText(msg+"\n\n✅ تغییرات ذخیره و اعمال شد.",{reply_markup:kb});
});
bot.hears(/^پنل کوین بسته شود$/i,async ctx=>{
  if(!isSuperOwner(ctx.from?.id))return ctx.reply("⛔ فقط مدیر اصلی اجازه بستن پنل را دارد.");
  const p=panelMessages.get(String(ctx.from.id));
  const repliedId=Number(ctx.message?.reply_to_message?.message_id);
  if(!p||p.chatId!==String(ctx.chat.id)||repliedId!==Number(p.messageId))
    return ctx.reply("⚠️ برای بستن پنل، روی همان پیام پنل ربات ریپلای کن و بنویس: پنل کوین بسته شود");
  try{await ctx.telegram.deleteMessage(p.chatId,p.messageId);}catch(e){console.error("PANEL CLOSE ERROR:",e.message);}
  panelMessages.delete(String(ctx.from.id));
  pendingPanelInputs.delete(String(ctx.from.id));
  pendingPanelDrafts.delete(String(ctx.from.id));
  return ctx.reply("✅ پنل کوین بسته شد.");
});
bot.hears(/^(?:[0-9۰-۹٠-٩,٬،]+|لغو)$/i,async(ctx,next)=>{
  const id=String(ctx.from?.id),p=pendingPanelInputs.get(id);
  if(!p||p.chatId!==String(ctx.chat?.id))return next();
  if(ctx.message.text==="لغو"){pendingPanelInputs.delete(id);return ctx.reply("❎ تغییر تنظیمات لغو شد.");}
  const raw=normalizeDigits(ctx.message.text).replace(/[,٬،]/g,"");
  if(!/^\d{1,15}$/.test(raw))return ctx.reply("عدد معتبر نیست؛ دوباره تلاش کن.");
  const n=BigInt(raw),isInterval=p.key==="periodic_reward_interval_minutes";
  if(n<1n||n>(isInterval?10080n:1000000000000000n))return ctx.reply(isInterval?"فاصله باید بین ۱ تا ۱۰۰۸۰ دقیقه باشد.":"مبلغ باید بین ۱ تا ۱٬۰۰۰٬۰۰۰٬۰۰۰٬۰۰۰٬۰۰۰ باشد.");
  pendingPanelInputs.delete(id);
  const draft={key:p.key,value:raw,isInterval,chatId:String(ctx.chat.id)};
  pendingPanelDrafts.set(id,draft);
  await pool.query("INSERT INTO coin_panel_drafts(owner_id,chat_id,setting_key,setting_value,is_interval) VALUES($1,$2,$3,$4,$5) ON CONFLICT(owner_id) DO UPDATE SET chat_id=EXCLUDED.chat_id,setting_key=EXCLUDED.setting_key,setting_value=EXCLUDED.setting_value,is_interval=EXCLUDED.is_interval,updated_at=NOW()",[id,String(ctx.chat.id),p.key,raw,isInterval]);
  const panel=panelMessages.get(id);
  if(panel && panel.chatId===String(ctx.chat.id)){
    const {msg,kb}=await getCoinPanelView(draft);
    try{
      await ctx.telegram.editMessageText(panel.chatId,panel.messageId,undefined,msg,{reply_markup:kb});
      return ctx.reply("✅ مقدار وارد شد. حالا روی دکمه «اعمال تغییرات» داخل خود پنل بزن.");
    }catch(error){
      console.error("PANEL DRAFT UPDATE ERROR:",error.description||error.message);
    }
  }
  return ctx.reply("🔎 مقدار واردشده: "+money(raw)+(isInterval?" دقیقه":" کوین")+"\nبرای ذخیره، روی «اعمال شود» بزن.",{reply_markup:{inline_keyboard:[[{text:"✅ اعمال شود",callback_data:"coinpanelapply:yes"},{text:"❌ لغو",callback_data:"coinpanelapply:no"}]]}});
});
bot.action(/^reward_claim:(\d+)$/,async ctx=>{
  const dropId=ctx.match[1];
  const user=ctx.from;
  if(!user||user.is_bot)return ctx.answerCbQuery("این جایزه برای حساب کاربری است.",{show_alert:true});
  await ensureUser(user);
  const client=await pool.connect();
  let started=false,drop=null,newBalance=null;
  try{
    await client.query("BEGIN");started=true;
    const found=await client.query("SELECT * FROM periodic_reward_drops WHERE id=$1 FOR UPDATE",[dropId]);
    if(!found.rowCount)throw new Error("NOT_FOUND");
    drop=found.rows[0];
    if(String(drop.chat_id)!==String(ctx.chat?.id))throw new Error("WRONG_CHAT");
    if(drop.status!=="open")throw new Error("ALREADY_CLAIMED");
    const updated=await client.query("UPDATE users SET balance=CASE WHEN is_infinite=TRUE THEN balance ELSE balance+$1 END WHERE user_id=$2 RETURNING balance,is_infinite",[String(drop.amount),String(user.id)]);
    if(!updated.rowCount)throw new Error("USER_NOT_REGISTERED");
    newBalance=updated.rows[0].is_infinite ? "∞ بی‌نهایت" : money(updated.rows[0].balance)+" کوین";
    await client.query("UPDATE periodic_reward_drops SET status='claimed',winner_id=$1 WHERE id=$2",[String(user.id),dropId]);
    await client.query("COMMIT");started=false;
  }catch(error){
    if(started){try{await client.query("ROLLBACK");}catch(_){}}
    if(error.message==="ALREADY_CLAIMED")return ctx.answerCbQuery("⏳ این جایزه قبلاً دریافت شده است.",{show_alert:true});
    if(error.message==="WRONG_CHAT")return ctx.answerCbQuery("این جایزه مربوط به گروه دیگری است.",{show_alert:true});
    if(error.message==="NOT_FOUND")return ctx.answerCbQuery("این جایزه پیدا نشد.",{show_alert:true});
    console.error("REWARD CLAIM ERROR:",error.stack||error);
    return ctx.answerCbQuery("خطا در دریافت جایزه؛ دوباره تلاش کن.",{show_alert:true});
  }finally{client.release();}
  await ctx.answerCbQuery("🎉 جایزه به حسابت اضافه شد!");
  try{
    await ctx.editMessageText("🎁 این جایزه دریافت شد!\n🏆 برنده: "+displayName(user)+"\n💎 مبلغ جایزه: "+money(drop.amount)+" کوین");
  }catch(error){console.error("REWARD MESSAGE UPDATE ERROR:",error.description||error.message);}
  try{
    await ctx.telegram.sendMessage(ctx.chat.id,"🎉 زودتر از همه جایزه "+money(drop.amount)+" سکه را گرفت!\n👤 برنده: "+displayName(user)+"\n💰 موجودی جدید: "+newBalance,{reply_to_message_id:ctx.callbackQuery.message.message_id});
  }catch(error){console.error("REWARD WINNER ANNOUNCEMENT ERROR:",error.description||error.message);}
});
async function runAutomaticPeriodicReward() {
  if (!groupId) return;
  const intervalMinutes=Number(await getSetting("periodic_reward_interval_minutes","2"));
  const rewardAmount=BigInt(await getSetting("periodic_reward_amount","1000"));
  if (!Number.isInteger(intervalMinutes)||intervalMinutes<1||intervalMinutes>10080||rewardAmount<1n) {
    console.error("AUTOMATIC REWARD: invalid panel settings");
    return;
  }
  const client=await pool.connect();
  let started=false,dropId=null;
  try{
    await client.query("BEGIN");started=true;
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)",["7319042201"]);
    await client.query("INSERT INTO periodic_reward_scheduler(id,last_run_at) VALUES(1,NOW()) ON CONFLICT(id) DO NOTHING");
    const due=await client.query("SELECT EXTRACT(EPOCH FROM (NOW()-last_run_at)) AS elapsed_seconds FROM periodic_reward_scheduler WHERE id=1 FOR UPDATE");
    if(Number(due.rows[0].elapsed_seconds)<intervalMinutes*60){
      await client.query("ROLLBACK");started=false;return;
    }
    const pending=await client.query("SELECT id FROM periodic_reward_drops WHERE status='open' LIMIT 1");
    if(pending.rowCount){
      await client.query("UPDATE periodic_reward_scheduler SET last_run_at=NOW() WHERE id=1");
      await client.query("COMMIT");started=false;return;
    }
    const created=await client.query("INSERT INTO periodic_reward_drops(chat_id,amount,status) VALUES($1,$2,'open') RETURNING id",[groupId,rewardAmount.toString()]);
    dropId=created.rows[0].id;
    await client.query("UPDATE periodic_reward_scheduler SET last_run_at=NOW() WHERE id=1");
    await client.query("COMMIT");started=false;
  }catch(error){
    if(started){try{await client.query("ROLLBACK");}catch(_){}}
    console.error("AUTOMATIC REWARD SCHEDULER ERROR:",error.stack||error);
    return;
  }finally{client.release();}
  if(dropId===null)return;
  try{
    const sent=await bot.telegram.sendMessage(groupId,
      "🎁 کوین رایگان! اولین نفری باشید که دکمه را می‌زند و "+money(rewardAmount)+" سکه بگیرد.",
      {reply_markup:{inline_keyboard:[[{text:"🎁 دریافت جایزه",callback_data:"reward_claim:"+dropId}]]}}
    );
    await pool.query("UPDATE periodic_reward_drops SET message_id=$1 WHERE id=$2",[sent.message_id,String(dropId)]);
  }catch(error){
    await pool.query("UPDATE periodic_reward_drops SET status='failed' WHERE id=$1 AND status='open'",[String(dropId)]).catch(()=>{});
    console.error("AUTOMATIC REWARD POST ERROR:",error.stack||error);
  }
}

async function runWeeklyCoinInterest() {
  if (!groupId) return;
  // Run once on the Friday calendar date in Iran; the minute cron retries safely.
  const iranParts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tehran",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const parts = Object.fromEntries(iranParts.map(part => [part.type, part.value]));
  if (parts.weekday !== "Fri") return;
  const iranWeekKey = parts.year + "-" + parts.month + "-" + parts.day;
  const client = await pool.connect();
  let started = false;
  let creditedUsers = 0;
  let totalInterest = 0n;
  try {
    await client.query("BEGIN");
    started = true;
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", ["7319042202"]);
    await client.query("INSERT INTO coin_interest_scheduler(id,last_applied_at,last_applied_week) VALUES(1,NOW(),NULL) ON CONFLICT(id) DO NOTHING");
    await client.query("ALTER TABLE coin_interest_scheduler ADD COLUMN IF NOT EXISTS last_applied_week TEXT");
    const scheduler = await client.query(
      "SELECT last_applied_week FROM coin_interest_scheduler WHERE id=1 FOR UPDATE"
    );
    if (scheduler.rows[0]?.last_applied_week === iranWeekKey) {
      await client.query("ROLLBACK");
      started = false;
      return;
    }
    const updated = await client.query(
      "UPDATE users SET balance = balance + FLOOR(balance::numeric * 30 / 100)::bigint WHERE is_infinite=FALSE AND balance>0 AND last_seen_group_at IS NOT NULL RETURNING FLOOR((balance::numeric * 30 / 130))::bigint AS credited_interest"
    );
    creditedUsers = updated.rowCount;
    for (const row of updated.rows) totalInterest += BigInt(row.credited_interest || 0);
    await client.query(
      "UPDATE coin_interest_scheduler SET last_applied_at=NOW(),last_applied_week=$1 WHERE id=1",
      [iranWeekKey]
    );
    await client.query("COMMIT");
    started = false;
  } catch (error) {
    if (started) { try { await client.query("ROLLBACK"); } catch (_) {} }
    console.error("WEEKLY COIN INTEREST ERROR:", error.stack || error);
    return;
  } finally {
    client.release();
  }
  try {
    await bot.telegram.sendMessage(
      groupId,
      "📈 سود هفتگی جمعه اعمال شد! (به وقت ایران)\n👥 تعداد دریافت‌کنندگان: " + creditedUsers +
      "\n💎 مجموع سود پرداخت‌شده: " + money(totalInterest) + " کوین\n📊 نرخ سود: ۳۰٪"
    );
  } catch (error) {
    console.error("WEEKLY INTEREST ANNOUNCEMENT ERROR:", error?.message || error);
  }
}

async function ownerAdjust(ctx, mode, amount) {
  if (!isOwner(ctx.from.id)) return;
  const target=replyTarget(ctx);
  if (!target) return ctx.reply("برای این دستور روی پیام شخص موردنظر ریپلای کن.");
  if ((mode === "infinite" || mode === "removeInfinite") && !isSuperOwner(ctx.from.id))
    return ctx.reply("⛔ فقط مدیر اصلی اجازه اجرای این دستور را دارد.");
  if (mode === "removeInfinite" && String(target.id) === INFINITE_USER_ID)
    return ctx.reply("⛔ حساب بی‌نهایت اصلی قابل تغییر یا حذف نیست.");
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const r=await client.query("SELECT * FROM users WHERE user_id=$1 FOR UPDATE",[String(target.id)]);
    const u=r.rows[0];
    if (!u) { await client.query("ROLLBACK"); return ctx.reply("⚠️ حساب این کاربر هنوز در ربات ثبت نشده است."); }
    let deducted=0n;
    if (mode==="infinite") await client.query("UPDATE users SET is_infinite=TRUE WHERE user_id=$1",[String(target.id)]);
    else if (mode==="removeInfinite") await client.query("UPDATE users SET is_infinite=FALSE,balance=0 WHERE user_id=$1",[String(target.id)]);
    else if (mode==="clear") await client.query("UPDATE users SET balance=0 WHERE user_id=$1",[String(target.id)]);
    else if (mode==="add") await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2",[amount.toString(),String(target.id)]);
    else if (mode==="subtract" && !u.is_infinite && String(target.id)!==INFINITE_USER_ID) {
      const current=BigInt(u.balance);
      deducted=current < amount ? current : amount;
      await client.query("UPDATE users SET balance=balance-$1 WHERE user_id=$2",[deducted.toString(),String(target.id)]);
    }
    const updated=await client.query("SELECT balance,is_infinite FROM users WHERE user_id=$1",[String(target.id)]);
    await client.query("COMMIT");
    const balance=updated.rows[0].is_infinite ? "∞ بی‌نهایت" : money(updated.rows[0].balance)+" کوین";
    const actor=displayName(ctx.from);
    let message;
    let privateMessage;
    if (mode==="subtract") {
      const cut=u.is_infinite ? "۰ (حساب بی‌نهایت است)" : money(deducted);
      message="➖ کسر کوین انجام شد\n👤 کاربر: "+displayName(target)+"\n➖ مقدار کسرشده: "+cut+" کوین\n💰 موجودی فعلی: "+balance;
      privateMessage="➖ از موجودی حسابت کوین کسر شد.\n\n👤 انجام‌دهنده: "+actor+"\n➖ مقدار کسرشده: "+cut+" کوین\n💰 موجودی فعلی: "+balance;
    } else if (mode==="clear") {
      message="🧹 کوین‌های حساب پاک شدند\n👤 کاربر: "+displayName(target)+"\n🗑 موجودی عددی صفر شد.\n💰 موجودی فعلی: "+balance;
      privateMessage="🧹 کوین‌های حسابت پاک شدند.\n\n👤 انجام‌دهنده: "+actor+"\n🗑 موجودی عددی صفر شد.\n💰 موجودی فعلی: "+balance;
    } else if (mode==="removeInfinite") {
      message="♾️ وضعیت بی‌نهایت حذف شد\n👤 کاربر: "+displayName(target)+"\n🗑 بی‌نهایت غیرفعال و موجودی صفر شد.\n💰 موجودی فعلی: ۰ کوین";
      privateMessage="♾️ کوین بی‌نهایت حسابت حذف شد.\n\n👤 انجام‌دهنده: "+actor+"\n🗑 بی‌نهایت غیرفعال شد و موجودی صفر شد.\n💰 موجودی فعلی: ۰ کوین";
    } else if (mode==="add") {
      message="💰 افزایش موجودی\n👤 کاربر: "+displayName(target)+"\n➕ مقدار افزوده‌شده: "+money(amount)+" کوین\n💰 موجودی فعلی: "+balance;
      privateMessage="🎁 به حسابت کوین هدیه داده شد!\n\n👤 فرستنده: "+actor+"\n💎 مقدار هدیه: "+money(amount)+" کوین\n💰 موجودی فعلی: "+balance;
    } else {
      message="♾️ حساب بی‌نهایت فعال شد\n👤 کاربر: "+displayName(target)+"\n💰 موجودی: ∞ بی‌نهایت";
      privateMessage="🎁 تبریک! از طرف "+actor+" به حسابت کوین بی‌نهایت هدیه داده شد!\n\n💎 هدیه: ∞ بی‌نهایت کوین\n💰 موجودی فعلی: ∞ بی‌نهایت";
    }
    await ctx.reply(message,{reply_to_message_id:ctx.message.message_id});
    try { await bot.telegram.sendMessage(target.id,privateMessage); }
    catch (notifyError) { console.log("Private balance notification not delivered; recipient may need /start:",notifyError.message); }
  } catch(e) { try { await client.query("ROLLBACK"); } catch (_) {} console.error(e); await ctx.reply("❌ عملیات انجام نشد."); }
  finally { client.release(); }
}
bot.hears(/^انتقال\s+بی\s*نهایت$/i, ctx=>ownerAdjust(ctx,"infinite"));
bot.hears(/^حذف\s+بی\s*نهایت(?:\s+کوین)?$/i, ctx=>ownerAdjust(ctx,"removeInfinite"));
bot.hears(/^حذف\s+کل\s+کوین\s*ها$/i, ctx=>ownerAdjust(ctx,"clear"));
bot.hears(/^افزایش\s+([0-9۰-۹٠-٩,٬،]+)$/i, ctx=>ownerAdjust(ctx,"add",amountFrom(ctx.match[1])));
bot.hears(/^کسر\s+([0-9۰-۹٠-٩,٬،]+)$/i, ctx=>ownerAdjust(ctx,"subtract",amountFrom(ctx.match[1])));

bot.on("new_chat_members", async ctx => {
  try {
    if (!ctx.chat || String(ctx.chat.id) !== groupId) return;
    const newMembers = ctx.message?.new_chat_members || [];
    for (const member of newMembers) {
      if (member.is_bot) continue;
      await ensureUser(member);
      const status = await pool.query("SELECT started_bot FROM users WHERE user_id=$1", [String(member.id)]);
      if (status.rows[0]?.started_bot) continue;
      const username = bot.botInfo?.username;
      if (!username) {
        console.error("WELCOME START LINK ERROR: bot username is unavailable.");
        continue;
      }
      await ctx.telegram.sendMessage(ctx.chat.id,
        "👋 خوش آمدی " + displayName(member) + "!\nبرای اینکه بتوانی از امکانات ربات استفاده کنی، اول ربات را استارت کن و بعد در گروه پیام بده.",
        {
          reply_to_message_id: ctx.message.message_id,
          allow_sending_without_reply: true,
          reply_markup: {
            inline_keyboard: [[{ text: "🚀 استارت ربات", url: "https://t.me/" + username + "?start=group_welcome" }]]
          }
        }
      );
    }
  } catch (error) {
    console.error("OWNER WELCOME ERROR:", error?.message || error);
  }
});

module.exports = {
  bot,
  init,
  runAutomaticPeriodicReward,
  runWeeklyCoinInterest,
  setAiBinding(binding) { aiBinding = binding; },
  checkDatabase
};