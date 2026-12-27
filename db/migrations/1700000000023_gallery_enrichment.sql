-- Up Migration
-- Migration 021 could move an image to an earlier character page without dropping its enrichment, which
-- may name characters not yet met there. Results that do not record the chapter they were checked for
-- (`checked_at`), on an image anchored at a character page, are dropped and made again by the next
-- enrichment run. The titles and matching rules are 021's and MUST stay in sync with
-- ingestion/front_matter.py. Data only: nothing to mirror into db/schema.sql. Safe to replay.
UPDATE assets a SET enriched_metadata = NULL, updated_at = NOW()
WHERE a.enriched_metadata IS NOT NULL AND NOT a.enriched_metadata ? 'checked_at'
  AND EXISTS (
    SELECT 1
    FROM chapter_blocks cb
    JOIN chapters c ON c.chapter_id = cb.chapter_id
    WHERE c.story_id = a.story_id AND cb.image_src = a.href AND c.chapter_order = a.first_chapter_order
      AND (SELECT bool_and(part = ANY(ARRAY[
              'characters', 'main characters', 'cast of characters', 'dramatis personae',
              'character introduction', 'character introductions', 'character profiles',
              'character gallery', 'character design concept gallery'
          ]))
           FROM regexp_split_to_table(
               regexp_replace(btrim(regexp_replace(lower(c.title), '\s+', ' ', 'g')), ' page$', ''),
               ' (?:and|&) ') AS part)
  );

-- Down Migration
-- Not reversible: the dropped results are made again by enrichment.
