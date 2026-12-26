-- Up Migration
-- Image enrichment stored whatever character names the model returned, including ones the reader's
-- chapters never wrote. It now keeps only supported names, so the old results are dropped and the
-- next enrichment run makes them again. Data only; safe to repeat (it only costs another run).
UPDATE assets SET enriched_metadata = NULL WHERE enriched_metadata IS NOT NULL;

-- Down Migration
