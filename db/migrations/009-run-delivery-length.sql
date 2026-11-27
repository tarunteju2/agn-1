-- Keep persisted run delivery IDs bounded like webhook delivery records and API input.

ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_delivery_length_check;
ALTER TABLE runs ADD CONSTRAINT runs_delivery_length_check
  CHECK (delivery IS NULL OR char_length(delivery) BETWEEN 1 AND 100);
