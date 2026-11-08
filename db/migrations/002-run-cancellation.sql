-- Cooperative run cancellation.

ALTER TABLE runs ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz;

ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_status_check;
ALTER TABLE runs ADD CONSTRAINT runs_status_check
  CHECK (status IN ('queued', 'running', 'passed', 'failed', 'interrupted', 'canceled'));
