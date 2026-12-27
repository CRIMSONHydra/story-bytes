import { useChapters } from '../../hooks/useChapters';
import type { SeriesVolume } from '../../api/types';
import type { Boundary } from './types';

interface SpoilerSelectorProps {
  storyId: string;
  /** The volumes of the story's series; empty outside one. */
  volumes: SeriesVolume[];
  /** The chapter open in the reader, if any. */
  currentChapter?: number;
  value: Boundary | null;
  onChange: (boundary: Boundary) => void;
}

const toValue = (storyId: string, chapter: number) => `${storyId}:${chapter}`;

export function SpoilerSelector({ storyId, volumes, currentChapter, value, onChange }: SpoilerSelectorProps) {
  const { chapters } = useChapters(storyId);
  const groups = volumes.length > 1 ? volumes : [{ story_id: storyId, story_title: '', volume_number: null, chapters }];
  const selected = value ? toValue(value.storyId, value.chapter) : '';
  const listed = groups.some((g) => g.chapters.some((c) => toValue(g.story_id, c.chapter_order) === selected));

  const options = (group: (typeof groups)[number]) => group.chapters.map((c) => (
    <option key={toValue(group.story_id, c.chapter_order)} value={toValue(group.story_id, c.chapter_order)}>
      {c.title}{group.story_id === storyId && c.chapter_order === currentChapter ? ' (current)' : ''}
    </option>
  ));

  return (
    <div className="spoiler-selector">
      <label htmlFor="spoiler-limit">Spoiler limit:</label>
      <select
        id="spoiler-limit"
        value={selected}
        onChange={(e) => {
          const [id, chapter] = e.target.value.split(':');
          onChange({ storyId: id, chapter: Number(chapter) });
        }}
      >
        {!value && <option value="" disabled>Choose a chapter</option>}
        {/* Keeps the shown choice truthful while the list loads, or if the chapter is not in it. */}
        {value && !listed && <option value={selected}>Ch. {value.chapter}</option>}
        {volumes.length > 1
          ? groups.map((group) => (
            <optgroup
              key={group.story_id}
              label={group.volume_number === null ? group.story_title : `Vol. ${group.volume_number}`}
            >
              {options(group)}
            </optgroup>
          ))
          : options(groups[0])}
      </select>
    </div>
  );
}
