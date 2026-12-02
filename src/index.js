require("dotenv").config();
const { Telegraf } = require("telegraf");
const { Pool } = require("pg");
const fs = require("fs");
const path = require("path");

const token = process.env.BOT_TOKEN;
const databaseUrl = process.env.DATABASE_URL;
const groupId = String(process.env.GROUP_ID || "");
const owners = new Set((process.env.OWNER_IDS || "6238154276,8206859676").split(",").map(x => x.trim()));
if (!token || !databaseUrl) {
  console.error("Missing BOT_TOKEN or DATABASE_URL environment variable.");
  process.exit(1);
}
const bot = new Telegraf(token);
const pool = new Pool({ connectionString: databaseUrl, ssl: databaseUrl.includes("localhost") ? false : { rejectUnauthorized: false } });
const isOwner = id => owners.has(String(id));
const displayName = u => [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || String(u.id);
const money = n => BigInt(n).toLocaleString("en-US");

async function init() {
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  await pool.query(schema);
  for (const id of owners) {
    await pool.query("INSERT INTO users(user_id, display_name, is_infinite) VALUES($1,$2,TRUE) ON CONFLICT(user_id) DO UPDATE SET is_infinite=TRUE", [id, "Owner " + id]);
  }
}
async function ensureUser(u) {
  await pool.query(
    "INSERT INTO users(user_id, display_name) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET display_name=EXCLUDED.display_name",
    [String(u.id), displayName(u)]
  );
}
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
  if (!groupId) {
    const chatType = ctx.chat?.type;
    const text = ctx.message?.text || "";
    if ((chatType === "group" || chatType === "supergroup") &&
        ctx.from && isOwner(ctx.from.id) &&
        /^\\/groupid(?:@\\w+)?$/i.test(text)) {
      await ctx.reply("🆔 شناسه این گروه:\\n" + ctx.chat.id);
    }
    return;
  }
  if (!(await ensureContext(ctx))) return;
  if (ctx.from) await ensureUser(ctx.from);
  if (ctx.message?.reply_to_message?.from) await ensureUser(ctx.message.reply_to_message.from);
  return next();
});
const replyTarget = ctx => ctx.message?.reply_to_message?.from;
const amountFrom = text => {
  const raw = String(text || "").replace(/,/g, "").match(/\d+/);
  if (!raw) return null;
  try { const n = BigInt(raw[0]); return n > 0n ? n : null; } catch { return null; }
};
async function sendHelp(ctx) {
  await ctx.reply("دستورات ربات:\nموجودی - نمایش موجودی\nپروفایل - پروفایل شما\nرتبه - ۱۰ نفر برتر\nروزانه - دریافت پاداش روزانه\nانتقال 500 - در پاسخ به پیام گیرنده\nفونت نام - فقط مالکان\nمدیریت موجودی: افزایش 500 / کسر 500 / انتقال بی نهایت / حذف بی نهایت (با ریپلای)");
}
bot.start(sendHelp);
bot.command("help", sendHelp);
bot.hears(/^راهنما$/i, sendHelp);

bot.hears(/^موجودی$/i, async ctx => {
  const u = await getUser(ctx.from.id);
  await ctx.reply("💰 موجودی شما: " + (u.is_infinite ? "♾️ بی‌نهایت" : money(u.balance) + " کوین"));
});
bot.hears(/^پروفایل$/i, async ctx => {
  const u = await getUser(ctx.from.id);
  await ctx.reply("👤 " + displayName(ctx.from) + "\n💰 موجودی: " + (u.is_infinite ? "♾️ بی‌نهایت" : money(u.balance) + " کوین"));
});
bot.hears(/^رتبه$|^ثروتمندان$/i, async ctx => {
  const r = await pool.query("SELECT display_name,balance,is_infinite FROM users ORDER BY is_infinite DESC,balance DESC LIMIT 10");
  const lines = r.rows.map((u,i) => (i+1)+". "+u.display_name+" — "+(u.is_infinite ? "♾️" : money(u.balance)+" کوین"));
  await ctx.reply("🏆 ۱۰ نفر برتر گروه\n\n"+(lines.join("\n") || "هنوز اطلاعاتی ثبت نشده است."));
});
bot.hears(/^روزانه$/i, async ctx => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query("SELECT * FROM users WHERE user_id=$1 FOR UPDATE",[String(ctx.from.id)]);
    const u = r.rows[0];
    if (u.is_infinite) { await client.query("COMMIT"); return ctx.reply("♾️ موجودی شما بی‌نهایت است."); }
    if (u.last_daily_at && Date.now()-new Date(u.last_daily_at).getTime() < 86400000) {
      await client.query("ROLLBACK"); return ctx.reply("پاداش روزانه را قبلاً دریافت کردی. فردا دوباره امتحان کن.");
    }
    await client.query("UPDATE users SET balance=balance+1000,last_daily_at=NOW() WHERE user_id=$1",[String(ctx.from.id)]);
    await client.query("COMMIT");
    await ctx.reply("🎁 ۱٬۰۰۰ کوین روزانه دریافت کردی!");
  } catch(e) { await client.query("ROLLBACK"); console.error(e); await ctx.reply("خطا در دریافت پاداش."); }
  finally { client.release(); }
});
bot.hears(/^انتقال\s+([\d,]+)$/i, async ctx => {
  const target = replyTarget(ctx);
  const amount = amountFrom(ctx.match[1]);
  if (!target || target.is_bot || target.id === ctx.from.id) return ctx.reply("برای انتقال، روی پیام گیرنده ریپلای کن.");
  if (!amount) return ctx.reply("مبلغ معتبر وارد کن.");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const senderR = await client.query("SELECT * FROM users WHERE user_id=$1 FOR UPDATE",[String(ctx.from.id)]);
    const targetR = await client.query("SELECT * FROM users WHERE user_id=$1 FOR UPDATE",[String(target.id)]);
    const sender=senderR.rows[0], recipient=targetR.rows[0];
    if (!sender.is_infinite && BigInt(sender.balance) < amount) { await client.query("ROLLBACK"); return ctx.reply("موجودی کافی نداری."); }
    if (!sender.is_infinite) await client.query("UPDATE users SET balance=balance-$1 WHERE user_id=$2",[amount.toString(),String(ctx.from.id)]);
    if (!recipient.is_infinite) await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2",[amount.toString(),String(target.id)]);
    await client.query("INSERT INTO transfer_log(recipient_id,recipient_name,amount) VALUES($1,$2,$3)",[String(target.id),displayName(target),amount.toString()]);
    await client.query("COMMIT");
    await ctx.reply("✅ انتقال انجام شد.");
    await ctx.reply("💰 افزایش موجودی\n👤 نام: "+displayName(target)+"\n💰 افزایش موجودی: "+money(amount)+" کوین");
  } catch(e) { await client.query("ROLLBACK"); console.error(e); await ctx.reply("انتقال انجام نشد."); }
  finally { client.release(); }
});
bot.hears(/^فونت\s+(.+)$/i, async ctx => {
  if (!isOwner(ctx.from.id)) return;
  const input=ctx.match[1].trim();
  const styles=[
    s=>s.split("").map(c=>c>="A"&&c<="Z"?String.fromCodePoint(0x1D400+c.charCodeAt(0)-65):c>="a"&&c<="z"?String.fromCodePoint(0x1D41A+c.charCodeAt(0)-97):c).join(""),
    s=>s.split("").map(c=>c>="A"&&c<="Z"?String.fromCodePoint(0x1D434+c.charCodeAt(0)-65):c>="a"&&c<="z"?String.fromCodePoint(0x1D44E+c.charCodeAt(0)-97):c).join(""),
    s=>s.split("").map(c=>c>="A"&&c<="Z"?String.fromCodePoint(0x1D468+c.charCodeAt(0)-65):c>="a"&&c<="z"?String.fromCodePoint(0x1D482+c.charCodeAt(0)-97):c).join(""),
    s=>"𝔸"+s,
    s=>"『"+s+"』",s=>"【"+s+"】",s=>"꧁"+s+"꧂",s=>"★彡 "+s+" 彡★",s=>"『"+s.toUpperCase()+"』",
    s=>"〆"+s+"〆",s=>"乂"+s+"乂",s=>"么"+s+"么",s=>"•"+s+"•",s=>"ツ"+s+"ツ",
    s=>"亗"+s+"亗",s=>"「"+s+"」",s=>"《"+s+"》",s=>"♛ "+s+" ♛",s=>"✦ "+s+" ✦",s=>"༺"+s+"༻"
  ];
  const out=styles.map((f,i)=>(i+1)+". "+f(input)).join("\n");
  await ctx.reply(out);
});
async function ownerAdjust(ctx, mode, amount) {
  if (!isOwner(ctx.from.id)) return;
  const target=replyTarget(ctx);
  if (!target) return ctx.reply("برای این دستور روی پیام شخص موردنظر ریپلای کن.");
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const r=await client.query("SELECT * FROM users WHERE user_id=$1 FOR UPDATE",[String(target.id)]);
    const u=r.rows[0];
    if (mode==="infinite") await client.query("UPDATE users SET is_infinite=TRUE WHERE user_id=$1",[String(target.id)]);
    else if (mode==="removeInfinite") await client.query("UPDATE users SET is_infinite=FALSE,balance=0 WHERE user_id=$1",[String(target.id)]);
    else if (mode==="add") await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2",[amount.toString(),String(target.id)]);
    else if (mode==="subtract") await client.query("UPDATE users SET balance=GREATEST(balance-$1,0) WHERE user_id=$2",[amount.toString(),String(target.id)]);
    await client.query("COMMIT");
    await ctx.reply("✅ انجام شد.");
    if (mode==="add") await ctx.reply("💰 افزایش موجودی\n👤 نام: "+displayName(target)+"\n💰 افزایش موجودی: "+money(amount)+" کوین");
  } catch(e) { await client.query("ROLLBACK"); console.error(e); await ctx.reply("عملیات انجام نشد."); }
  finally { client.release(); }
}
bot.hears(/^انتقال\s+بی\s*نهایت$/i, ctx=>ownerAdjust(ctx,"infinite"));
bot.hears(/^حذف\s+بی\s*نهایت$/i, ctx=>ownerAdjust(ctx,"removeInfinite"));
bot.hears(/^افزایش\s+([\d,]+)$/i, ctx=>ownerAdjust(ctx,"add",amountFrom(ctx.match[1])));
bot.hears(/^کسر\s+([\d,]+)$/i, ctx=>ownerAdjust(ctx,"subtract",amountFrom(ctx.match[1])));

(async()=>{
  await init();
  await bot.launch();
  console.log("DNW COIN BOT is running.");
})().catch(err=>{console.error(err);process.exit(1);});
process.once("SIGINT",()=>bot.stop("SIGINT"));
process.once("SIGTERM",()=>bot.stop("SIGTERM"));
