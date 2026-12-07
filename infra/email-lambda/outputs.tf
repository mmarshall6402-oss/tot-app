output "lambda_name" {
  value = aws_lambda_function.this.function_name
}

output "ssm_key_param" {
  value = aws_ssm_parameter.supabase_key.name
}

# Add these CNAMEs at your DNS provider to verify the SES domain (DKIM).
output "dkim_cnames" {
  value = [for t in aws_sesv2_email_identity.domain.dkim_signing_attributes[0].tokens :
  "${t}._domainkey.${var.sender_domain} CNAME ${t}.dkim.amazonses.com"]
}

output "dlq_url" {
  value = aws_sqs_queue.dlq.url
}
