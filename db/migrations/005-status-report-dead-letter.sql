-- Record exhausted GitHub final-status reports as dead letters that an operator can inspect and retry.

ALTER TABLE runs ADD COLUMN IF NOT EXISTS status_report_dead_lettered_at timestamptz;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS status_report_last_error text;

ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_status_report_last_error_check;
ALTER TABLE runs ADD CONSTRAINT runs_status_report_last_error_check
  CHECK (status_report_last_error IS NULL OR char_length(status_report_last_error) <= 1000);

CREATE INDEX IF NOT EXISTS runs_tenant_status_report_dead_letter_idx
  ON runs (tenant_id, status_report_dead_lettered_at)
  WHERE status_report_dead_lettered_at IS NOT NULL;
