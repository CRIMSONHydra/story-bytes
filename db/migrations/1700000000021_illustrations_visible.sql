-- Up Migration
-- Character pages are ordinary chapters now, and images used only by colour-insert pages (still front
-- matter) unlock at the story's last story chapter instead of staying hidden. The two title lists and
-- the matching rules (whole title, optional " page" suffix, "and"/"&" joins) MUST stay in sync with
-- ingestion/front_matter.py. Data only: nothing to mirror into db/schema.sql. Safe to replay.

CREATE TEMP TABLE m021_titles (kind TEXT, name TEXT);
INSERT INTO m021_titles
    SELECT 'character', unnest(ARRAY[
        'characters', 'main characters', 'cast of characters', 'dramatis personae',
        'character introduction', 'character introductions', 'character profiles',
        'character gallery', 'character design concept gallery'
    ]);
INSERT INTO m021_titles
    SELECT 'insert', unnest(ARRAY[
        'color insert', 'color inserts', 'colour insert', 'colour inserts',
        'insert illustration', 'insert illustrations', 'illustrations', 'frontispiece',
        'color illustrations', 'colour illustrations', 'color gallery', 'colour gallery',
        'color pages', 'colour pages', 'insert', 'inserts', 'illustration gallery'
    ]);

CREATE TEMP TABLE m021_parts AS
    SELECT c.chapter_id, part
    FROM chapters c
    CROSS JOIN LATERAL regexp_split_to_table(
        regexp_replace(btrim(regexp_replace(lower(c.title), '\s+', ' ', 'g')), ' page$', ''),
        ' (?:and|&) ') AS part
    WHERE c.title IS NOT NULL;

-- Only titles made of character pages alone: "Contents and Characters" stays front matter.
WITH matched AS (
    SELECT p.chapter_id
    FROM m021_parts p
    LEFT JOIN m021_titles t ON t.name = p.part AND t.kind = 'character'
    GROUP BY p.chapter_id
    HAVING bool_and(t.name IS NOT NULL)
),
unflagged AS (
    UPDATE chapters SET is_front_matter = FALSE
    WHERE is_front_matter AND chapter_id IN (SELECT chapter_id FROM matched)
    RETURNING story_id
)
-- Summaries cached without those chapters no longer describe what has been read.
DELETE FROM chapter_summaries WHERE story_id IN (SELECT story_id FROM unflagged);

-- Re-anchor (as the loader does) every image shown by a character page or a colour insert.
WITH inserts AS (
    SELECT p.chapter_id FROM m021_parts p
    JOIN m021_titles t ON t.name = p.part AND t.kind = 'insert'
),
touched AS (
    SELECT p.chapter_id FROM m021_parts p JOIN m021_titles t ON t.name = p.part
),
anchors AS (
    SELECT a.asset_id,
           COALESCE(
               MIN(c.chapter_order) FILTER (WHERE NOT c.is_front_matter),
               CASE WHEN bool_and(c.chapter_id IN (SELECT chapter_id FROM inserts)) THEN
                   (SELECT MAX(x.chapter_order) FROM chapters x
                    WHERE x.story_id = a.story_id AND NOT x.is_front_matter)
               END) AS first_order
    FROM assets a
    JOIN chapter_blocks cb ON cb.image_src = a.href
    JOIN chapters c ON c.chapter_id = cb.chapter_id AND c.story_id = a.story_id
    GROUP BY a.asset_id, a.story_id
    HAVING bool_or(c.chapter_id IN (SELECT chapter_id FROM touched))
)
UPDATE assets a SET first_chapter_order = anchors.first_order, updated_at = NOW()
FROM anchors
WHERE a.asset_id = anchors.asset_id
  AND a.first_chapter_order IS DISTINCT FROM anchors.first_order;

DROP TABLE m021_parts;
DROP TABLE m021_titles;

-- Down Migration
-- Not reversible: which chapters were flagged, and where images were anchored, is not recorded.
