-- The seq of the newest submission.checking event of the submission. The intake compares it with the seq of
-- its own claim, so an old check result is not recorded after a requeue and a new claim.
ALTER TABLE submissions ADD COLUMN checking_seq BIGINT;
