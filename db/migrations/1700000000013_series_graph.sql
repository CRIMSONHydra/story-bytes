-- Up Migration
-- Series-wide identity: an entity row stays per volume; series_root_id names the earliest-volume row
-- of the same character (NULL = itself). kg_entity_links holds the matching same_as pairs.

ALTER TABLE kg_entities
  ADD COLUMN IF NOT EXISTS series_root_id UUID REFERENCES kg_entities(entity_id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_kg_entities_series_root ON kg_entities (series_root_id)
  WHERE series_root_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kg_entity_links_b ON kg_entity_links (entity_b);

-- Down Migration
DROP INDEX IF EXISTS idx_kg_entity_links_b;
DROP INDEX IF EXISTS idx_kg_entities_series_root;
ALTER TABLE kg_entities DROP COLUMN IF EXISTS series_root_id;
