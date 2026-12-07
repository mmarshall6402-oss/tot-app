// EventBridge Scheduler → this Lambda → SES. Port of app/api/cron/email.
import { SSMClient, GetParametersCommand } from "@aws-sdk/client-ssm";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { buildDailyEmail, ctDate, personalize } from "../../../lib/daily-email.js";

const ses = new SESv2Client();
const { SUPABASE_URL, SSM_KEY_PARAM, FROM_ADDRESS, CONFIG_SET, CONCURRENCY = "10" } = process.env;

// Secret lives in SSM, fetched once per cold start, never in Lambda env or TF state.
let keyPromise;
const getKey = () => keyPromise ??= new SSMClient()
  .send(new GetParametersCommand({ Names: [SSM_KEY_PARAM], WithDecryption: true }))
  .then(r => r.Parameters[0].Value)
  .catch(e => { keyPromise = undefined; throw e; }); // don't cache a failure across warm starts

// Minimal PostgREST client: avoids bundling supabase-js.
async function db(path, init = {}) {
  const key = await getKey();
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...init.headers },
  });
  if (!res.ok && res.status !== 409) throw new Error(`Supabase ${res.status}: ${await res.text()}`);
  return res;
}

export async function handler() {
  const today = ctDate(), yesterday = ctDate(new Date(Date.now() - 86400000));

  const [[cached], yPicks, subscribers] = await Promise.all([
    db(`picks_cache?select=picks&date=eq.${today}`).then(r => r.json()),
    db(`model_picks?select=result&is_bet=eq.true&date=eq.${yesterday}&result=in.(win,loss,push)`).then(r => r.json()),
    db("email_list?select=email").then(r => r.json()),
  ]);
  const count = v => yPicks.filter(p => p.result === v).length;
  const email = buildDailyEmail(cached?.picks || [], count("win"), count("loss"));
  if (!email) return log({ sent: 0, reason: "no pick today" });
  if (!subscribers.length) return log({ sent: 0, reason: "no subscribers" });

  // Atomic claim BEFORE sending: PK conflict (409) means another run (retry, or the
  // Vercel cron during cutover) already owns today. Trade-off: a crash mid-send
  // skips the rest rather than double-sending, since sent mail can't be recalled.
  const claim = await db("picks_cache", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ date: `__email_${today}__`, picks: [], generated_at: new Date().toISOString() }),
  });
  if (claim.status === 409) return log({ sent: 0, reason: "already sent today" });

  const key = await getKey();
  let sent = 0, failed = 0;
  const errors = [];
  const queue = subscribers.map(s => s.email);
  // Fixed-size worker pool keeps us under the SES per-second send quota.
  await Promise.all(Array.from({ length: +CONCURRENCY }, async () => {
    for (let to; (to = queue.pop());) {
      try {
        await ses.send(new SendEmailCommand({
          FromEmailAddress: FROM_ADDRESS,
          Destination: { ToAddresses: [to] },
          ConfigurationSetName: CONFIG_SET,
          Content: { Simple: {
            Subject: { Data: email.subject, Charset: "UTF-8" },
            Body: { Html: { Data: personalize(email.html, to, key), Charset: "UTF-8" } },
          } },
        }));
        sent++;
      } catch (e) {
        failed++;
        if (errors.length < 3) errors.push(e.name);
      }
    }
  }));

  const result = log({ sent, failed, errors, today, pick: `${email.pick.awayTeam} @ ${email.pick.homeTeam}` });
  if (!sent) throw new Error(`All ${failed} sends failed`); // fail the invocation so CloudWatch alarms fire
  return result;
}

const log = r => (console.log(JSON.stringify(r)), r);
