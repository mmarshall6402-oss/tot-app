// Runs at 3:30 PM UTC (10:30 AM CT) daily — sends today's free pick to email list.
// AWS equivalent (EventBridge Scheduler → Lambda → SES): infra/email-lambda.
import { createClient } from "@supabase/supabase-js";
import { Resend } from "resend";
import { timingSafeEqual } from "../../../../lib/auth.js";
import { buildDailyEmail, ctDate, personalize } from "../../../../lib/daily-email.js";

const getSupabase = () => createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export async function GET(request) {
  const authHeader = request.headers.get("authorization")?.replace("Bearer ", "");
  if (!timingSafeEqual(authHeader, process.env.CRON_SECRET)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!process.env.RESEND_API_KEY) {
    return Response.json({ error: "RESEND_API_KEY not set" }, { status: 500 });
  }

  const supabase = getSupabase();
  const resend   = new Resend(process.env.RESEND_API_KEY);
  const today     = ctDate();
  const yesterday = ctDate(new Date(Date.now() - 86400000));

  // Idempotency guard — a retried/duplicated cron invocation must not re-send
  // to the whole list a second time (can't un-send an email once it's out).
  const { data: alreadySent } = await supabase
    .from("picks_cache").select("date").eq("date", `__email_${today}__`).single();
  if (alreadySent) return Response.json({ sent: 0, reason: "already sent today" });

  const { data: cached } = await supabase.from("picks_cache").select("picks").eq("date", today).single();

  const { data: yPicks } = await supabase.from("model_picks").select("result,is_bet")
    .eq("date", yesterday).eq("is_bet", true).in("result",["win","loss","push"]);
  const yWins   = (yPicks||[]).filter(p=>p.result==="win").length;
  const yLosses = (yPicks||[]).filter(p=>p.result==="loss").length;

  const email = buildDailyEmail(cached?.picks || [], yWins, yLosses);
  if (!email) return Response.json({ sent: 0, reason: "no pick today" });
  const { pick, subject, html } = email;

  const { data: subscribers } = await supabase.from("email_list").select("email");
  if (!subscribers?.length) return Response.json({ sent: 0, reason: "no subscribers" });

  const fromAddr = process.env.RESEND_FROM || "T|T Picks <onboarding@resend.dev>";

  // Send in batches of 50 (Resend rate limit)
  let sent = 0, failed = 0;
  const errors = [];
  const BATCH = 50;
  for (let i = 0; i < subscribers.length; i += BATCH) {
    const batch = subscribers.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(({ email }) =>
      resend.emails.send({
        from: fromAddr, to: email, subject,
        html: personalize(html, email, process.env.SUPABASE_SERVICE_ROLE_KEY),
      }).then(() => ({ ok: true })).catch(err => ({ ok: false, err: err.message }))
    ));
    for (const r of results) {
      if (r.ok) sent++;
      else { failed++; if (errors.length < 3) errors.push(r.err); }
    }
  }

  if (sent > 0) {
    await supabase.from("picks_cache").upsert(
      { date: `__email_${today}__`, picks: [], generated_at: new Date().toISOString() },
      { onConflict: "date" }
    );
  }

  return Response.json({ sent, failed, errors, today, pick: `${pick.awayTeam} @ ${pick.homeTeam}` });
}
