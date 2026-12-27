-- Up Migration
-- Image enrichment stored whatever character names the model returned, including ones the reader's
-- chapters never wrote. It now keeps only supported names, so the old results are dropped and the
-- next enrichment run makes them again. Data only; safe to repeat: results made with the filter carry
-- `names_checked` and are kept, so a replay over a schema.sql database does not pay for them again.
UPDATE assets SET enriched_metadata = NULL
WHERE enriched_metadata IS NOT NULL AND NOT enriched_metadata ? 'names_checked';

-- Down Migration
