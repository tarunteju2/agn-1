-- Idempotent terminal completion after a lost acknowledgement.

ALTER TABLE runs ADD COLUMN IF NOT EXISTS completion_attempt integer;

ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_completion_attempt_check;
ALTER TABLE runs ADD CONSTRAINT runs_completion_attempt_check
  CHECK (completion_attempt IS NULL OR completion_attempt > 0);
