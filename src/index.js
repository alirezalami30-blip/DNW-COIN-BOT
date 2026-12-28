require("dotenv").config();
const { Telegraf } = require("telegraf");
const { Pool } = require("pg");
const { randomInt } = require("crypto");
const fs = require("fs");
const path = require("path");

const token = process.env.BOT_TOKEN;
const databaseUrl = process.env.DATABASE_URL;
const groupId = String(process.env.GROUP_ID || "");
const owners = new Set((process.env.OWNER_IDS || "6238154276,8206859676").split(",").map(x => x.trim()));
const INFINITE_USER_ID = "6238154276";
if (!token || !databaseUrl) {
  console.error("Missing BOT_TOKEN or DATABASE_URL environment variable.");
  process.exit(1);
}
const bot = new Telegraf(token);
const pool = new Pool({ connectionString: databaseUrl, ssl: databaseUrl.includes("localhost") ? false : { rejectUnauthorized: false }, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000, keepAlive: true });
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
const dozGames = new Map();
function dozBoardKeyboard(game) {
  return [0,1,2].map(row => [0,1,2].map(col => {
    const i=row*3+col;
    return { text: game.board[i] || "▫️", callback_data: "doz:"+game.id+":"+i };
  }));
}
function dozGameText(game) {
  const x = game.xName || "بازیکن X";
  const o = game.oName || "در انتظار بازیکن دوم";
  const status = !game.oId ? "برای شروع، بازیکن دوم روی «ورود به بازی» بزند."
    : game.finished ? (game.winner ? "🏆 برنده: "+(game.winner===game.xId?x:o) : "🤝 بازی مساوی شد!")
    : "نوبت: "+(game.turn===game.xId ? x+" ❌" : o+" ⭕");
  return "⭕ بازی دوز دونفره\n━━━━━━━━━━━━━━\n❌ "+x+"\n⭕ "+o+"\n\n"+status;
}
function dozWinner(board) {
  const lines=[[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
  for (const line of lines) if (board[line[0]] && board[line[0]]===board[line[1]] && board[line[1]]===board[line[2]]) return board[line[0]];
  return null;
}
async function renderDoz(ctx, game) {
  const markup = { inline_keyboard: [
    ...dozBoardKeyboard(game),
    ...(!game.oId && !game.finished ? [[{text:"🎮 ورود به بازی",callback_data:"dozjoin:"+game.id}]] : [])
  ]};
  return ctx.editMessageText(dozGameText(game), { reply_markup: markup });
}


async function init() {
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  await pool.query(schema);
  await pool.query("CREATE TABLE IF NOT EXISTS game_log (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL, game TEXT NOT NULL, bet BIGINT NOT NULL CHECK (bet > 0), result TEXT NOT NULL, net BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS dice_challenges (id BIGSERIAL PRIMARY KEY, creator_id BIGINT NOT NULL, creator_name TEXT NOT NULL, bet BIGINT NOT NULL CHECK (bet > 0), chat_id BIGINT NOT NULL, message_id BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', accepted_by BIGINT, creator_roll INTEGER, acceptor_roll INTEGER, winner_id BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS bot_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS bot_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS coin_panel_drafts (owner_id BIGINT PRIMARY KEY, chat_id BIGINT NOT NULL, setting_key TEXT NOT NULL, setting_value TEXT NOT NULL, is_interval BOOLEAN NOT NULL DEFAULT FALSE, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_group_at TIMESTAMPTZ");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS infinite_granted_at TIMESTAMPTZ");
  await pool.query("UPDATE users SET infinite_granted_at=COALESCE(infinite_granted_at,NOW()) WHERE is_infinite=TRUE AND user_id<>$1", [INFINITE_USER_ID]);
  await pool.query("CREATE TABLE IF NOT EXISTS periodic_reward_scheduler (id INTEGER PRIMARY KEY CHECK (id=1), last_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS periodic_reward_drops (id BIGSERIAL PRIMARY KEY, chat_id BIGINT NOT NULL, message_id BIGINT, amount BIGINT NOT NULL CHECK (amount > 0), status TEXT NOT NULL DEFAULT 'open', winner_id BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("INSERT INTO periodic_reward_scheduler(id,last_run_at) VALUES(1,NOW()) ON CONFLICT(id) DO NOTHING");
  await pool.query("INSERT INTO bot_settings(key,value) VALUES ('periodic_reward_amount','1000'),('periodic_reward_interval_minutes','2'),('daily_reward_amount','1000'),('games_enabled','true') ON CONFLICT(key) DO NOTHING");
  // Never overwrite saved panel settings during startup; defaults are insert-only above.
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
  await pool.query("UPDATE users SET is_infinite=TRUE,infinite_granted_at=COALESCE(infinite_granted_at,'-infinity'::timestamptz) WHERE user_id=$1", [INFINITE_USER_ID]);
  // The primary owner is always represented as an infinite account in the leaderboard.
  await pool.query("INSERT INTO users(user_id,display_name,is_infinite) VALUES($1,$2,TRUE) ON CONFLICT(user_id) DO UPDATE SET is_infinite=TRUE", ["6238154276", "مالک اصلی"]);
}
async function ensureUser(u) {
  if (!u || u.is_bot) return;
  await pool.query(
    "INSERT INTO users(user_id, display_name, username) VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET display_name=EXCLUDED.display_name, username=COALESCE(EXCLUDED.username,users.username)",
    [String(u.id), displayName(u), u.username || null]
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
      try { await ctx.leaveChat(); } catch (_) {}
    }
    return false;
  }
  return true;
}
bot.use(async (ctx, next) => {
  const incomingText = ctx.message?.text || "";
  const isGroupChat = ctx.chat?.type === "group" || ctx.chat?.type === "supergroup";
  // Subscription commands are intentionally silent in groups: no URL, button, or upsell text.
  if (isGroupChat && (/^\/(?:subscription|subscribe|sub|اشتراک)(?:@\w+)?(?:\s|$)/i.test(incomingText) ||
      /^(?:اشتراک|خرید اشتراک|تمدید اشتراک|مدیریت اشتراک)$/i.test(incomingText.trim()))) return;
  if (ctx.chat?.type === "private") {
    const text = ctx.message?.text || "";
    if (/^\/(?:start|help)(?:@\w+)?(?:\s|$)/i.test(text)) {
      if (ctx.from) await ensureUser(ctx.from);
      return next();
    }
    return;
  }
  // Let the primary owner inspect the current group ID even when GROUP_ID is already set.
  if (isGroupChat && ctx.from && isOwner(ctx.from.id) &&
      /^\/groupid(?:@\w+)?$/i.test(incomingText.trim())) {
    await ctx.reply("🆔 شناسه این گروه:\\n" + ctx.chat.id);
    return;
  }
  if (!groupId) {
    const chatType = ctx.chat?.type;
    const text = ctx.message?.text || "";
    if ((chatType === "group" || chatType === "supergroup") &&
        ctx.from && isOwner(ctx.from.id) &&
        /^\/groupid(?:@\w+)?$/i.test(text)) {
      await ctx.reply("🆔 شناسه این گروه:\n" + ctx.chat.id);
    }
    return;
  }
  if (!(await ensureContext(ctx))) return;
  if (ctx.from) {
    await ensureUser(ctx.from);
    await pool.query("UPDATE users SET last_seen_group_at=NOW() WHERE user_id=$1",[String(ctx.from.id)]);
  }
  if (ctx.message?.reply_to_message?.from) {
    await ensureUser(ctx.message.reply_to_message.from);
    await pool.query("UPDATE users SET last_seen_group_at=NOW() WHERE user_id=$1",[String(ctx.message.reply_to_message.from.id)]);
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
    "• موجودی — نمایش موجودی خودت\n" +
    "• ریپلای روی پیام شخص + موجودی — نمایش موجودی او\n" +
    "• پروفایل — نمایش پروفایل و موجودی\n" +
    "• ایدیش 123456789 — نمایش یوزرنیم مربوط به آیدی عددی\n" +
    "• رتبه یا ثروتمندان — ۱۰ نفر برتر\n" +
    "• روزانه — دریافت ۱٬۰۰۰ کوین هر ۲۴ ساعت\n" +
    "• جایزه — نمایش وضعیت جایزه دکمه‌ای و زمان دوره بعد\n" +
    "• تاس 100 — شرط‌بندی روی تاس؛ عدد ۴ تا ۶ برنده است\n" +
    "• دوز — شروع بازی دوز دونفره با ❌ و ⭕\n" +
    "• شیرخط 100 شیر — حدس شیر یا خط با پرداخت ۲ برابر در برد\n" +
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
bot.hears(/^راهنما\\s+کوین$/i, sendHelp);

bot.hears(/^دوز$/i, async ctx => {
  if (!["group","supergroup"].includes(ctx.chat?.type)) return ctx.reply("بازی دوز را داخل گروه اجرا کن.");
  if (!ctx.from || ctx.from.is_bot) return;
  const existing = [...dozGames.values()].find(g => g.chatId===String(ctx.chat.id) && !g.finished);
  if (existing) return ctx.reply("⚠️ یک بازی دوز در این گروه در حال انجام است؛ ابتدا همان بازی را تمام کنید.");
  const game = { id:String(randomInt(100000,999999)), chatId:String(ctx.chat.id), xId:String(ctx.from.id), xName:displayName(ctx.from), oId:null, oName:null, board:Array(9).fill(null), turn:String(ctx.from.id), finished:false, winner:null };
  dozGames.set(game.id, game);
  const sent = await ctx.reply(dozGameText(game), { reply_markup:{inline_keyboard:[[{text:"🎮 ورود به بازی",callback_data:"dozjoin:"+game.id}]]} });
  game.messageId=sent.message_id;
});
bot.action(/^dozjoin:(\d{6})$/, async ctx => {
  const game=dozGames.get(ctx.match[1]);
  if(!game || game.finished) return ctx.answerCbQuery("این بازی دیگر فعال نیست.",{show_alert:true});
  if(String(ctx.chat.id)!==game.chatId) return ctx.answerCbQuery("این بازی مربوط به گروه دیگری است.",{show_alert:true});
  if(!ctx.from || ctx.from.is_bot) return ctx.answerCbQuery("فقط کاربران می‌توانند بازی کنند.");
  if(String(ctx.from.id)===game.xId) return ctx.answerCbQuery("خودت سازنده بازی هستی؛ یک نفر دیگر باید وارد شود.");
  if(game.oId && game.oId!==String(ctx.from.id)) return ctx.answerCbQuery("این بازی قبلاً بازیکن دوم دارد.",{show_alert:true});
  if(!game.oId){game.oId=String(ctx.from.id);game.oName=displayName(ctx.from);}
  await ctx.answerCbQuery("بازی شروع شد؛ نوبت ❌ است.");
  return renderDoz(ctx,game);
});
bot.action(/^doz:(\d{6}):(\d)$/, async ctx => {
  const game=dozGames.get(ctx.match[1]), cell=Number(ctx.match[2]);
  if(!game || game.finished) return ctx.answerCbQuery("این بازی تمام شده است.");
  if(!game.oId) return ctx.answerCbQuery("اول بازیکن دوم باید وارد بازی شود.");
  const uid=String(ctx.from?.id);
  if(uid!==game.xId && uid!==game.oId) return ctx.answerCbQuery("شما بازیکن این بازی نیستید.",{show_alert:true});
  if(uid!==game.turn) return ctx.answerCbQuery("الان نوبت شما نیست.");
  if(game.board[cell]) return ctx.answerCbQuery("این خانه قبلاً انتخاب شده است.");
  game.board[cell]=uid===game.xId?"❌":"⭕";
  const mark=dozWinner(game.board);
  if(mark){game.finished=true;game.winner=mark==="❌"?game.xId:game.oId;}
  else if(game.board.every(Boolean)){game.finished=true;game.winner=null;}
  else game.turn=uid===game.xId?game.oId:game.xId;
  await ctx.answerCbQuery(game.finished ? "بازی تمام شد!" : "حرکت ثبت شد.");
  await renderDoz(ctx,game);
  if(game.finished) {
    if(game.winner) {
      const winnerId=game.winner;
      const reward=10000000n;
      const winnerUser=await getUser(winnerId);
      let balanceText="∞ بی‌نهایت";
      if(winnerUser && !winnerUser.is_infinite) {
        const updated=await pool.query(
          "UPDATE users SET balance=balance+$1 WHERE user_id=$2 RETURNING balance",
          [reward.toString(),winnerId]
        );
        balanceText=updated.rowCount ? money(updated.rows[0].balance)+" کوین" : "نامشخص";
      }
      const winnerName=winnerId===game.xId?game.xName:game.oName;
      await ctx.telegram.sendMessage(game.chatId,
        "🏆 تبریک به "+winnerName+"!\n🎁 جایزه برد دوز: ۱۰٬۰۰۰٬۰۰۰ کوین"+(winnerUser?.is_infinite?"\n♾️ حساب برنده بی‌نهایت است؛ موجودی عددی تغییر نکرد.":"\n💰 موجودی جدید: "+balanceText),
        {reply_to_message_id:game.messageId}
      );
    }
    dozGames.delete(game.id);
  }
});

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
bot.hears(/^ایدیش\s+([0-9۰-۹٠-٩]{5,15})$/i, async ctx => {
  const numericId = normalizeDigits(ctx.match[1]);
  try {
    // First use the latest username already observed by this bot.
    const result = await pool.query("SELECT username FROM users WHERE user_id=$1", [numericId]);
    if (result.rows[0]?.username) {
      return replyToCommand(ctx, "@" + result.rows[0].username);
    }

    // Ask Telegram directly as a fallback. This only works when Telegram
    // makes that user's chat/profile available to this bot.
    const chat = await bot.telegram.getChat(numericId);
    if (chat?.username) {
      await ensureUser(chat);
      return replyToCommand(ctx, "@" + chat.username);
    }
    return replyToCommand(ctx, "ℹ️ برای این آیدی یوزرنیم عمومی ثبت نشده است.");
  } catch (error) {
    console.error("USERNAME LOOKUP ERROR:", error.description || error.message);
    return replyToCommand(ctx, "⚠️ تلگرام اجازه دسترسی به اطلاعات این آیدی را به ربات نمی‌دهد. کاربر باید قبلاً در گروهی که ربات عضو آن است پیام داده باشد یا ربات را شروع کرده باشد.");
  }
});
bot.hears(/^پروفایل$/i, async ctx => {
  if (ctx.message?.sender_chat || ctx.from?.is_bot) return ctx.reply("⚠️ برای نمایش پروفایل شخصی، با حساب خودت و نه به‌صورت ناشناس پیام بده.");
  const u = await getUser(ctx.from.id);
  await ctx.reply("👤 " + displayName(ctx.from) + "\n💰 موجودی: " + (u.is_infinite ? "∞ بی‌نهایت" : money(u.balance) + " کوین"));
});
async function renderLeaderboard(ctx, page=0, edit=false) {
  const size=10, offset=page*size;
  const r=await pool.query(
    "SELECT display_name,balance,is_infinite FROM users WHERE last_seen_group_at IS NOT NULL OR is_infinite=TRUE ORDER BY is_infinite DESC,infinite_granted_at ASC NULLS LAST,balance DESC,display_name ASC LIMIT $1 OFFSET $2",
    [size,offset]
  );
  const c=await pool.query("SELECT COUNT(*)::int AS total FROM users WHERE last_seen_group_at IS NOT NULL OR is_infinite=TRUE");
  const pages=Math.max(1,Math.ceil(c.rows[0].total/size));
  const lines=r.rows.map((u,i)=>(offset+i+1)+". "+u.display_name+" — "+(u.is_infinite?"∞ بی‌نهایت":money(u.balance)+" کوین"));
  const text="🏆 رتبه‌بندی کاربران گروه\n━━━━━━━━━━━━━━━━━━\n"+(lines.join("\n")||"هنوز اطلاعاتی ثبت نشده است.")+"\n━━━━━━━━━━━━━━━━━━\nصفحه "+(page+1)+" از "+pages;
  const nav=[];
  if(page>0)nav.push({text:"⬅️ قبلی",callback_data:"leaderboard:"+(page-1)});
  if(page+1<pages)nav.push({text:"بعدی ➡️",callback_data:"leaderboard:"+(page+1)});
  const keyboard=nav.length?[nav]:[];
  if(edit) return ctx.editMessageText(text,{reply_markup:{inline_keyboard:keyboard}});
  return ctx.reply(text,{reply_markup:{inline_keyboard:keyboard}});
}
bot.hears(/^رتبه$|^ثروتمندان$/i, async ctx => renderLeaderboard(ctx,0));
bot.action(/^leaderboard:(\d+)$/, async ctx => {
  const page=Number(ctx.match[1]);
  await ctx.answerCbQuery();
  return renderLeaderboard(ctx,page,true);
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

async function playCoinGame(ctx, game, bet, outcome, won, detail, payoutMultiplier = 2n) {
  if (!bet || bet > 4611686018427387903n) return ctx.reply("⚠️ مبلغ شرط معتبر نیست.", { reply_to_message_id: ctx.message.message_id });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query("SELECT balance,is_infinite FROM users WHERE user_id=$1 FOR UPDATE", [String(ctx.from.id)]);
    const user = locked.rows[0];
    if (!user) throw new Error("NO_USER");
    if (!user.is_infinite && BigInt(user.balance) < bet) throw new Error("INSUFFICIENT");
    if (!user.is_infinite) {
      await client.query("UPDATE users SET balance=balance-$1 WHERE user_id=$2", [bet.toString(), String(ctx.from.id)]);
      if (won) await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2", [(bet * payoutMultiplier).toString(), String(ctx.from.id)]);
    }
    await client.query("INSERT INTO game_log(user_id,game,bet,result,net) VALUES($1,$2,$3,$4,$5)", [String(ctx.from.id), game, bet.toString(), outcome, (won ? bet * (payoutMultiplier - 1n) : -bet).toString()]);
    const updated = await client.query("SELECT balance,is_infinite FROM users WHERE user_id=$1", [String(ctx.from.id)]);
    await client.query("COMMIT");
    const message = (won ? "🎉 بردی!" : "😅 این دست را باختی!") + "\n" + detail +
      "\n💵 شرط: " + money(bet) + " کوین" +
      (won ? "\n🏆 دریافتی: " + money(bet * payoutMultiplier) + " کوین" : "\n❌ شرط از دست رفت.") +
      "\n💰 موجودی: " + (updated.rows[0].is_infinite ? "∞ بی‌نهایت" : money(updated.rows[0].balance) + " کوین");
    return ctx.reply(message, { reply_to_message_id: ctx.message.message_id });
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    if (error.message === "INSUFFICIENT") return ctx.reply("❌ مبلغ شرط نمی‌تواند بیشتر از موجودی‌ات باشد.", { reply_to_message_id: ctx.message.message_id });
    if (error.message === "NO_USER") return ctx.reply("⚠️ ابتدا /start را برای ربات بفرست.", { reply_to_message_id: ctx.message.message_id });
    console.error("GAME ERROR:", error);
    return ctx.reply("❌ بازی انجام نشد؛ دوباره تلاش کن.", { reply_to_message_id: ctx.message.message_id });
  } finally { client.release(); }
}
bot.hears(/^تاس\s+([0-9۰-۹٠-٩,٬،]+)$/i, async ctx => {
  if ((await getSetting("games_enabled","true")) !== "true") return ctx.reply("🎮 بازی‌ها فعلاً غیرفعال هستند.");
  if (ctx.message?.sender_chat) return ctx.reply("⚠️ برای ساخت چالش تاس باید با حساب شخصی خودت پیام بدهی؛ تلگرام هویت مدیر ناشناس را به ربات نمی‌دهد.");
  const bet = amountFrom(ctx.match[1]);
  if (!bet || bet > 4611686018427387903n) return ctx.reply("روش بازی: تاس 100\nمبلغ شرط باید معتبر باشد.", { reply_to_message_id: ctx.message.message_id });
  const id = String(ctx.from.id);
  const creatorClient = await pool.connect();
  let challengeId;
  try {
    await creatorClient.query("BEGIN");
    const check = await creatorClient.query(
      "SELECT balance,(COALESCE(is_infinite,FALSE) OR user_id=$2::BIGINT) AS is_infinite FROM users WHERE user_id=$1 FOR UPDATE", [id, INFINITE_USER_ID]
    );
    const creator = check.rows[0];
    if (!creator) {
      await creatorClient.query("ROLLBACK");
      return ctx.reply("⚠️ حساب شما ثبت نشده است. ابتدا /start را برای ربات بفرست.", { reply_to_message_id: ctx.message.message_id });
    }
    if (!isInfiniteAccount(id, creator) && BigInt(creator.balance) < bet) {
      await creatorClient.query("ROLLBACK");
      return ctx.reply("❌ موجودی شما برای فعال‌کردن این شرط کافی نیست.\n💰 موجودی: " + money(creator.balance) + " کوین\n🎲 شرط لازم: " + money(bet) + " کوین", { reply_to_message_id: ctx.message.message_id });
    }
    const created = await creatorClient.query(
      "INSERT INTO dice_challenges(creator_id,creator_name,bet,chat_id,message_id,status) VALUES($1,$2,$3,$4,$5,'pending') RETURNING id",
      [id, displayName(ctx.from), bet.toString(), String(ctx.chat.id), ctx.message.message_id]
    );
    challengeId = created.rows[0].id;
    await creatorClient.query("COMMIT");
  } catch (error) {
    try { await creatorClient.query("ROLLBACK"); } catch (_) {}
    throw error;
  } finally {
    creatorClient.release();
  }
  return ctx.reply(
    "🎲 چالش تاس\n👤 سازنده: " + displayName(ctx.from) +
    "\n💰 شرط هر نفر: " + money(bet) + " کوین\n🎁 جایزه برنده: " + money(bet*2n) + " کوین (۲ برابر شرط)\n\nبرای شروع، یک نفر دیگر قبول کند.",
    { reply_to_message_id: ctx.message.message_id,
      reply_markup: { inline_keyboard: [[
        { text: "🎲 قبول چالش", callback_data: "dice_accept:" + challengeId },
        { text: "❌ لغو شرط", callback_data: "dice_cancel:" + challengeId }
      ]] } }
  );
});
bot.action(/^dice_cancel:(\d+)$/, async ctx => {
  const id = ctx.match[1];
  const result = await pool.query("UPDATE dice_challenges SET status='cancelled' WHERE id=$1 AND creator_id=$2 AND status='pending' RETURNING id", [id, String(ctx.from.id)]);
  if (!result.rowCount) return ctx.answerCbQuery("فقط سازنده می‌تواند شرط را لغو کند.", { show_alert: true });
  await ctx.answerCbQuery("شرط لغو شد.");
  try { await ctx.editMessageText("❌ این چالش توسط سازنده لغو شد."); } catch (_) {}
});
bot.action(/^dice_accept:(\d+)$/, async ctx => {
  if ((await getSetting("games_enabled","true")) !== "true") return ctx.answerCbQuery("بازی‌ها فعلاً غیرفعال هستند.",{show_alert:true});
  const challengeId = ctx.match[1];
  const challengerId = String(ctx.from.id);
  // Acknowledge the button immediately so Telegram does not leave it spinning.
  try { await ctx.answerCbQuery("🎲 در حال اجرای بازی..."); } catch (_) {}
  const client = await pool.connect();
  let users = {};
  let challenge = null;
  let transactionCommitted = false;
  try {
    await client.query("BEGIN");
    const c = await client.query("SELECT * FROM dice_challenges WHERE id=$1 AND status='pending' FOR UPDATE", [challengeId]);
    if (!c.rowCount) throw new Error("CLOSED");
    challenge = c.rows[0];
    if (String(challenge.creator_id) === challengerId) throw new Error("SELF");

    const ids = [String(challenge.creator_id), challengerId].sort();
    const locked = await client.query(
      "SELECT user_id,balance,(COALESCE(is_infinite,FALSE) OR user_id=$2::BIGINT) AS is_infinite,display_name FROM users WHERE user_id=ANY($1::bigint[]) ORDER BY user_id FOR UPDATE",
      [ids, INFINITE_USER_ID]
    );
    if (locked.rowCount !== 2) throw new Error("USER");
    users = Object.fromEntries(locked.rows.map(u => [String(u.user_id), u]));
    const bet = BigInt(challenge.bet);
    const hasInfinite = uid => isInfiniteAccount(uid, users[uid]);

    for (const uid of ids) {
      if (!hasInfinite(uid) && BigInt(users[uid].balance) < bet) {
        throw new Error(uid === String(challenge.creator_id) ? "FUNDS_CREATOR" : "FUNDS_CHALLENGER");
      }
    }

    for (const uid of ids) {
      if (!hasInfinite(uid)) {
        const debit = await client.query(
          "UPDATE users SET balance=balance-$1 WHERE user_id=$2 AND balance >= $1 RETURNING user_id",
          [bet.toString(), uid]
        );
        if (debit.rowCount !== 1) throw new Error(uid === String(challenge.creator_id) ? "FUNDS_CREATOR" : "FUNDS_CHALLENGER");
      }
    }

    let creatorRoll = randomInt(1, 7);
    let acceptorRoll = randomInt(1, 7);
    while (creatorRoll === acceptorRoll) {
      creatorRoll = randomInt(1, 7);
      acceptorRoll = randomInt(1, 7);
    }
    let winner = null;
    if (creatorRoll > acceptorRoll) winner = String(challenge.creator_id);
    else if (acceptorRoll > creatorRoll) winner = challengerId;

    if (winner) {
      if (!hasInfinite(winner)) {
        await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2", [(bet*2n).toString(), winner]);
      }
    } else {
      for (const uid of ids) {
        if (!hasInfinite(uid)) await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2", [bet.toString(), uid]);
      }
    }

    await client.query(
      "UPDATE dice_challenges SET status='finished',accepted_by=$1,creator_roll=$2,acceptor_roll=$3,winner_id=$4 WHERE id=$5",
      [challengerId,creatorRoll,acceptorRoll,winner,challengeId]
    );
    await client.query(
      "INSERT INTO game_log(user_id,game,bet,result,net) VALUES($1,'dice_duel',$2,$3,$4),($5,'dice_duel',$2,$6,$7)",
      [
        String(challenge.creator_id),bet.toString(),
        winner===String(challenge.creator_id)?"win":winner?"lose":"draw",
        winner===String(challenge.creator_id)?bet.toString():winner?"-"+bet.toString():"0",
        challengerId,
        winner===challengerId?"win":winner?"lose":"draw",
        winner===challengerId?bet.toString():winner?"-"+bet.toString():"0"
      ]
    );
    await client.query("COMMIT");
    transactionCommitted = true;
    const winnerName = winner
      ? (users[winner].display_name || (winner === challengerId ? displayName(ctx.from) : challenge.creator_name))
      : null;
    let resultText =
      "🎲 نتیجه چالش تاس\n" +
      "━━━━━━━━━━━━━━━━━━\n" +
      "👤 سازنده: " + challenge.creator_name + " — 🎲 " + creatorRoll + "\n" +
      "👤 حریف: " + displayName(ctx.from) + " — 🎲 " + acceptorRoll + "\n";

    if (winner) {
      resultText +=
        "🏆 برنده: " + winnerName + "\n" +
        "💰 مبلغ شرط هر نفر: " + money(bet) + " کوین\n" +
        "🎁 جایزه نهایی برنده (۲ برابر شرط): " + money(bet*2n) + " کوین\n" +
        "📈 سود خالص برنده: " + money(bet) + " کوین";
    } else {
      resultText += "🤝 مساوی شد! هر دو شرط برگشت داده شد.";
    }

    // Reply to the original challenge message. If Telegram rejects that reply,
    // fall back to the challenge card so the completed game still has a visible result.
    try {
      await ctx.telegram.sendMessage(challenge.chat_id, resultText, {
        reply_to_message_id: Number(challenge.message_id)
      });
    } catch (sendError) {
      console.error("DICE RESULT REPLY ERROR:", sendError.message);
      try {
        await ctx.editMessageText(resultText, { reply_markup: { inline_keyboard: [] } });
      } catch (editError) {
        console.error("DICE RESULT FALLBACK ERROR:", editError.message);
      }
    }
    try { await ctx.editMessageReplyMarkup({ inline_keyboard: [] }); } catch (_) {}
  } catch (e) {
    if (!transactionCommitted) {
      try { await client.query("ROLLBACK"); } catch (_) {}
    }
    const messages = {
      CLOSED: "این چالش قبلاً انجام شده یا دیگر فعال نیست.",
      SELF: "نمی‌توانی چالش خودت را قبول کنی!",
      USER: "اطلاعات یکی از بازیکنان پیدا نشد. هر دو نفر یک پیام در گروه بفرستند.",
      FUNDS_CREATOR: "موجودی سازنده چالش برای این شرط کافی نیست؛ باید شرط تازه‌ای با مبلغ کمتر ثبت کند.",
      FUNDS_CHALLENGER: "موجودی شما برای قبول این شرط کافی نیست. موجودی ثبت‌شده: " +
        money(users[challengerId]?.balance || 0) + " کوین."
    };
    console.error("DICE ACCEPT ERROR:", e);
    const errorText = "❌ چالش تاس انجام نشد.\n" + (messages[e.message] || "خطای نامشخص؛ دوباره تلاش کنید.");
    try {
      await ctx.telegram.sendMessage(challenge?.chat_id || ctx.chat.id, errorText, {
        reply_to_message_id: Number(challenge?.message_id || ctx.callbackQuery?.message?.message_id)
      });
    } catch (notifyError) {
      console.error("DICE ERROR NOTICE FAILED:", notifyError.message);
      try { await ctx.editMessageText(errorText, { reply_markup: { inline_keyboard: [] } }); } catch (_) {}
    }
  } finally {
    client.release();
  }
});
bot.hears(/^بازی$/i, async ctx => {
  if ((await getSetting("games_enabled","true")) !== "true") return ctx.reply("🎮 بازی‌ها فعلاً غیرفعال هستند.");
  if (ctx.message?.sender_chat || ctx.from?.is_bot) return ctx.reply("⚠️ برای بازی باید با حساب شخصی خودت پیام بدهی؛ پیام ناشناس به نام گروه حساب شخصی ندارد.");
  await ctx.reply("🎮 بازی‌های DNW COIN\n━━━━━━━━━━━━━━━━━━\n• تاس 100 — چالش دونفره؛ برنده ۲ برابر شرط را می‌گیرد.\n• شیرخط 100 شیر — حدس شیر یا خط؛ برد ۲ برابر شرط.\n• اسلات 100 — دو نماد یکسان ۲ برابر و سه نماد یکسان ۵ برابر جایزه دارد.\n• حدس 100 3 — عددی بین ۱ تا ۶ حدس بزن؛ حدس درست ۵ برابر شرط جایزه دارد.\nهمه مبلغ‌ها فقط کوین داخل ربات هستند.");
});
bot.hears(/^اسلات\s+([0-9۰-۹٠-٩,٬،]+)$/i, async ctx => {
  if ((await getSetting("games_enabled","true")) !== "true") return ctx.reply("🎮 بازی‌ها فعلاً غیرفعال هستند.");
  if (ctx.message?.sender_chat || ctx.from?.is_bot) return ctx.reply("⚠️ برای بازی باید با حساب شخصی خودت پیام بدهی؛ ناشناس‌بودن گروه را خاموش کن.");
  const bet=amountFrom(ctx.match[1]);
  if(!bet)return ctx.reply("روش بازی: اسلات 100",{reply_to_message_id:ctx.message.message_id});
  const symbols=["🍒","🍋","🔔","⭐","🍇","💎"];
  const reels=Array.from({length:3},()=>symbols[Math.floor(Math.random()*symbols.length)]);
  const counts=reels.reduce((m,x)=>(m[x]=(m[x]||0)+1,m),{});
  const max=Math.max(...Object.values(counts));
  const won=max>=2;
  const multiplier=max===3?5n:2n;
  const detail="🎰 اسلات: "+reels.join(" | ")+(max===3?"\n💎 سه نماد یکسان!":max===2?"\n✨ دو نماد یکسان!":"\nاین بار نمادها جور نشدند.");
  return playCoinGame(ctx,"slots",bet,reels.join("-"),won,detail,multiplier);
});
bot.hears(/^حدس\s+([0-9۰-۹٠-٩,٬،]+)\s+([1-6۱-۶])$/i, async ctx => {
  if ((await getSetting("games_enabled","true")) !== "true") return ctx.reply("🎮 بازی‌ها فعلاً غیرفعال هستند.");
  if (ctx.message?.sender_chat || ctx.from?.is_bot) return ctx.reply("⚠️ برای بازی باید با حساب شخصی خودت پیام بدهی؛ ناشناس‌بودن گروه را خاموش کن.");
  const bet=amountFrom(ctx.match[1]);
  const guess=Number(normalizeDigits(ctx.match[2]));
  if(!bet||guess<1||guess>6)return ctx.reply("روش بازی: حدس 100 3\nعدد آخر باید بین ۱ تا ۶ باشد.",{reply_to_message_id:ctx.message.message_id});
  const result=Math.floor(Math.random()*6)+1;
  const won=guess===result;
  return playCoinGame(ctx,"number_guess",bet,String(result),won,"🎯 حدس تو: "+guess+"\n🎲 عدد ربات: "+result+(won?"\nآفرین! درست حدس زدی.":"\nحدس درست نبود؛ دوباره تلاش کن."),5n);
});
bot.hears(/^شیرخط\s+([0-9۰-۹٠-٩,٬،]+)\s+(شیر|خط)$/i, async ctx => {
  if ((await getSetting("games_enabled","true")) !== "true") return ctx.reply("🎮 بازی‌ها فعلاً غیرفعال هستند.");
  if (ctx.message?.sender_chat || ctx.from?.is_bot) return ctx.reply("⚠️ برای بازی باید با حساب شخصی خودت پیام بدهی؛ ناشناس‌بودن گروه را خاموش کن.");
  const bet = amountFrom(ctx.match[1]);
  if (!bet) return ctx.reply("روش بازی: شیرخط 100 شیر", { reply_to_message_id: ctx.message.message_id });
  const guess = ctx.match[2];
  const landed = Math.random() < 0.5 ? "شیر" : "خط";
  return playCoinGame(ctx, "coinflip", bet, landed, guess === landed, "🪙 حدس تو: " + guess + "\nنتیجه سکه: " + landed);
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
  const allowedSettings=new Set(["periodic_reward_amount","periodic_reward_interval_minutes","daily_reward_amount"]);
  const numericValue=Number(draft.value);
  const maxValue=draft.key==="periodic_reward_interval_minutes"?10080:1000000000000000;
  if(!allowedSettings.has(draft.key)||!/^\d+$/.test(draft.value)||!Number.isSafeInteger(numericValue)||numericValue<1||numericValue>maxValue)
    return ctx.answerCbQuery("مقدار تنظیم معتبر نیست؛ دوباره واردش کن.",{show_alert:true});
  await pool.query("BEGIN");
  try{
    await pool.query("INSERT INTO bot_settings(key,value,updated_at) VALUES($1,$2,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[draft.key,draft.value]);
    await pool.query("DELETE FROM coin_panel_drafts WHERE owner_id=$1",[id]);
    await pool.query("COMMIT");
  }catch(error){
    await pool.query("ROLLBACK");
    console.error("PANEL APPLY ERROR:",error.stack||error);
    return ctx.answerCbQuery("ذخیره تنظیمات ناموفق بود؛ دوباره تلاش کن.",{show_alert:true});
  }
  pendingPanelDrafts.delete(id);
  const {msg,kb}=await getCoinPanelView();
  await ctx.editMessageText(msg+"\n\n✅ تغییرات ذخیره و اعمال شد.",{reply_markup:kb});
});
bot.hears(/^پنل کوین بسته شود$/i,async ctx=>{
  if(!isSuperOwner(ctx.from?.id))return ctx.reply("⛔ فقط مدیر اصلی اجازه بستن پنل را دارد.");
  const replied=ctx.message?.reply_to_message;
  const repliedText=String(replied?.text||replied?.caption||"");
  const isCoinPanel=Boolean(replied && replied.from?.is_bot && repliedText.startsWith("🛠 پنل مدیریت DNW COIN"));
  if(!isCoinPanel)
    return ctx.reply("⚠️ روی خود پیام پنل مدیریت DNW COIN ریپلای کن و بنویس: پنل کوین بسته شود");
  try{
    await ctx.telegram.deleteMessage(ctx.chat.id,replied.message_id);
  }catch(e){
    console.error("PANEL CLOSE ERROR:",e.description||e.message);
    return ctx.reply("⚠️ تلگرام اجازه حذف پیام پنل را نداد. مطمئن شو ربات دسترسی حذف پیام را دارد.");
  }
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
    const updated=await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2 RETURNING balance",[String(drop.amount),String(user.id)]);
    if(!updated.rowCount)throw new Error("USER_NOT_REGISTERED");
    newBalance=updated.rows[0].balance;
    await client.query("UPDATE periodic_reward_drops SET status='claimed',winner_id=$1 WHERE id=$2",[String(user.id),dropId]);
    // Start the next interval from the moment the current reward is claimed.
    await client.query("UPDATE periodic_reward_scheduler SET last_run_at=NOW() WHERE id=1");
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
    await ctx.telegram.sendMessage(ctx.chat.id,"🎉 زودتر از همه جایزه "+money(drop.amount)+" سکه را گرفت!\n👤 برنده: "+displayName(user)+"\n💰 موجودی جدید: "+money(newBalance)+" کوین",{reply_to_message_id:ctx.callbackQuery.message.message_id});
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
      // Keep the original schedule timestamp while a reward is waiting to be claimed.
      await client.query("ROLLBACK");started=false;return;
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
function startAutomaticPeriodicRewardScheduler() {
  setInterval(() => runAutomaticPeriodicReward().catch(error=>console.error("REWARD SCHEDULER ERROR:",error)),15000);
  console.log("Automatic periodic reward scheduler is active.");
}
async function ownerAdjust(ctx, mode, amount) {
  if (!ctx.from || !isOwner(ctx.from.id)) return;
  const target=replyTarget(ctx);
  if (!target) return ctx.reply("برای این دستور روی پیام یک کاربر دیگر ریپلای کن.");
  if (target.is_bot) return ctx.reply("⛔ انجام این عملیات روی حساب ربات‌ها مجاز نیست.");
  if (String(target.id) === String(ctx.from.id))
    return ctx.reply("⛔ نمی‌توانی روی پیام خودت ریپلای کنی و این عملیات را روی حساب خودت انجام بدهی. روی پیام کاربر دیگری ریپلای کن.");
  if ((mode === "infinite" || mode === "removeInfinite") && !isSuperOwner(ctx.from.id))
    return ctx.reply("⛔ فقط مدیر اصلی اجازه اجرای این دستور را دارد.");
  if ((mode === "add" || mode === "subtract") && (!amount || amount <= 0n))
    return ctx.reply("⚠️ مبلغ باید عددی بزرگ‌تر از صفر باشد.");
  if (mode === "removeInfinite" && String(target.id) === INFINITE_USER_ID)
    return ctx.reply("⛔ حساب بی‌نهایت اصلی قابل تغییر یا حذف نیست.");
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const r=await client.query("SELECT * FROM users WHERE user_id=$1 FOR UPDATE",[String(target.id)]);
    const u=r.rows[0];
    if (!u) { await client.query("ROLLBACK"); return ctx.reply("⚠️ حساب این کاربر هنوز در ربات ثبت نشده است."); }
    if (mode==="infinite" && (u.is_infinite || u.infinite_granted_at)) {
      await client.query("ROLLBACK");
      return ctx.reply("⚠️ این کاربر قبلاً کوین بی‌نهایت دریافت کرده است؛ اعطای دوباره مجاز نیست.");
    }
    let deducted=0n;
    if (mode==="infinite") await client.query("UPDATE users SET is_infinite=TRUE,infinite_granted_at=CASE WHEN is_infinite=TRUE THEN COALESCE(infinite_granted_at,NOW()) ELSE NOW() END WHERE user_id=$1",[String(target.id)]);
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

(async()=>{
  await init();
  await bot.launch();
  startAutomaticPeriodicRewardScheduler();
  console.log("DNW COIN BOT is running.");
})().catch(err=>{console.error(err);process.exit(1);});
process.once("SIGINT",()=>bot.stop("SIGINT"));
process.once("SIGTERM",()=>bot.stop("SIGTERM"));
