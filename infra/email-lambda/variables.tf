variable "region" {
  type    = string
  default = "us-east-1"
}

variable "name" {
  type    = string
  default = "tot-daily-email"
}

variable "supabase_url" {
  type        = string
  description = "e.g. https://abcd.supabase.co"
}

variable "sender_domain" {
  type        = string
  description = "Domain verified in SES, e.g. thisthatpicks.com"
}

variable "from_address" {
  type        = string
  description = "e.g. T|T Picks <picks@thisthatpicks.com>"
}

variable "schedule" {
  type        = string
  default     = "cron(30 10 * * ? *)"
  description = "Evaluated in schedule_timezone, so 10:30 CT stays 10:30 CT across DST"
}

variable "schedule_timezone" {
  type    = string
  default = "America/Chicago"
}

variable "schedule_enabled" {
  type        = bool
  default     = false
  description = "Keep false until the Vercel /api/cron/email entry is removed"
}

variable "send_concurrency" {
  type        = number
  default     = 10
  description = "Parallel SES sends; keep at or below your account's max send rate"
}

variable "alarm_email" {
  type        = string
  default     = null
  description = "Optional: subscribe this address to failure alarms"
}
