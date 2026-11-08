-- Track GitHub final-status delivery so a restart can reconcile missed reports.

ALTER TABLE runs ADD COLUMN IF NOT EXISTS status_reported_at timestamptz;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS status_report_attempts integer NOT NULL DEFAULT 0;

ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_status_report_attempts_check;
ALTER TABLE runs ADD CONSTRAINT runs_status_report_attempts_check
  CHECK (status_report_attempts >= 0);

CREATE INDEX IF NOT EXISTS runs_tenant_status_report_idx
  ON runs (tenant_id, created_at)
  WHERE trigger_kind = 'github' AND status_reported_at IS NULL;
