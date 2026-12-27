-- Up Migration
-- Chapters loaded before the is_front_matter flag existed are all FALSE; retrieval and chapter lists
-- now rely on the flag alone. The title list and the matching rules below (whole title, optional
-- " page" suffix, "and"/"&" joins, bare "title" only as "title page") MUST stay in sync with
-- ingestion/front_matter.py. Data only: nothing to mirror into db/schema.sql.

WITH normalised AS (
    SELECT chapter_id, btrim(regexp_replace(lower(title), '\s+', ' ', 'g')) AS t
    FROM chapters
    WHERE NOT is_front_matter AND title IS NOT NULL
),
matched AS (
    SELECT n.chapter_id
    FROM normalised n
    CROSS JOIN LATERAL regexp_split_to_table(regexp_replace(n.t, ' page$', ''), ' (?:and|&) ') AS part
    GROUP BY n.chapter_id, n.t
    HAVING bool_and(
        part = ANY (ARRAY[
            'table of contents', 'contents', 'copyright', 'copyrights', 'credits', 'cover',
            'title', 'about the author', 'about the authors', 'newsletter', 'dedication',
            'acknowledgments', 'acknowledgements',
            'color insert', 'color inserts', 'colour insert', 'colour inserts',
            'insert illustration', 'insert illustrations', 'illustrations', 'frontispiece',
            'characters', 'main characters', 'cast of characters', 'dramatis personae',
            'character introduction', 'character introductions', 'character profiles',
            'character gallery', 'character design concept gallery'
        ])
        AND (part <> 'title' OR n.t ~ ' page$')
    )
),
flagged AS (
    UPDATE chapters SET is_front_matter = TRUE
    WHERE chapter_id IN (SELECT chapter_id FROM matched)
    RETURNING story_id
)
-- Summaries cached from those chapters were generated with front matter in the prompt.
DELETE FROM chapter_summaries WHERE story_id IN (SELECT story_id FROM flagged);

-- An image's anchor is its first STORY chapter (as the loader computes it). One anchored by a front
-- matter page (colour inserts depict later scenes) moves to its first story use, or becomes hidden.
WITH anchors AS (
    SELECT a.asset_id,
           MIN(c.chapter_order) FILTER (WHERE NOT c.is_front_matter) AS first_story_order
    FROM assets a
    JOIN chapter_blocks cb ON cb.image_src = a.href
    JOIN chapters c ON c.chapter_id = cb.chapter_id AND c.story_id = a.story_id
    GROUP BY a.asset_id
    HAVING bool_or(c.is_front_matter)
)
UPDATE assets a SET first_chapter_order = anchors.first_story_order
FROM anchors
WHERE a.asset_id = anchors.asset_id
  AND a.first_chapter_order IS DISTINCT FROM anchors.first_story_order;

-- Down Migration
-- Not reversible: which rows were already flagged is not recorded.
