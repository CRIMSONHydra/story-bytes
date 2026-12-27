/** Chapter numbers restart in each volume: a fact from a prior volume names it. */
export const chapterLabel = (chapter: number, volume?: number): string =>
  (volume === undefined ? `Ch. ${chapter}` : `Vol. ${volume}, Ch. ${chapter}`);
