-- Persist bounded conversation context for runs.

ALTER TABLE runs ADD COLUMN IF NOT EXISTS conversation_context text;
