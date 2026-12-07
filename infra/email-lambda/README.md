# Daily pick email — AWS (EventBridge Scheduler → Lambda → SES)

AWS port of `app/api/cron/email`. Both share `lib/daily-email.js`, so the email is byte-identical.

```
EventBridge Scheduler (10:30 America/Chicago, retries ×2 → SQS DLQ)
  └─▶ Lambda (Node 22, arm64)
        ├─ SSM SecureString  → Supabase service-role key (cold start, cached)
        ├─ Supabase REST     → picks_cache, model_picks, email_list
        ├─ picks_cache insert `__email_<date>__` (atomic claim; 409 = already sent)
        └─ SES v2 SendEmail  (worker pool, CONCURRENCY ≤ SES send rate)
CloudWatch alarms (Lambda Errors, DLQ depth) → SNS → email
```

## Design decisions
- **Scheduler, not an EventBridge rule**: native time zones, so the send stays at 10:30 CT through DST. The Vercel cron is UTC and drifts an hour.
- **Claim before send**: retries and a concurrent Vercel run can't double-send. Trade-off: a crash mid-send skips the remainder rather than re-mailing people.
- **Secret out of state**: Terraform creates the SSM parameter and ignores its value; you set it with the CLI.
- **No runtime deps**: AWS SDK v3 ships with the runtime; Supabase is plain `fetch` to PostgREST. Bundle is ~10 KB.
- **Least-privilege IAM**: Lambda can send only as the one identity/config set and read only the one parameter. The scheduler role is scoped to the account (confused-deputy guard).

## Deploy
```bash
npm ci && npm run build
cp example.tfvars prod.tfvars   # fill in
terraform init && terraform apply -var-file=prod.tfvars
aws ssm put-parameter --name "$(terraform output -raw ssm_key_param)" --type SecureString --overwrite --value '<service-role-key>'
```
1. Add the `dkim_cnames` output records to DNS and wait for SES to verify the domain.
2. Request SES production access (the sandbox only sends to verified addresses).
3. Test: `aws lambda invoke --function-name tot-daily-email out.json && cat out.json`
4. Cut over: remove `/api/cron/email` from `vercel.json`, then set `schedule_enabled = true` and apply.

## Not covered yet
- SES bounces/complaints aren't fed back to `email_list`. Next step: SES event destination → SNS → a Lambda that deletes hard bounces.
- At ~5k+ subscribers, move to SQS fan-out instead of one 300 s invocation.
