/** Series volume order: by volume number, unnumbered ones last, then by title. */

export const byVolume = <T extends { volume_number: number | null }>(title: (volume: T) => string) =>
  (a: T, b: T): number =>
    (a.volume_number ?? Infinity) - (b.volume_number ?? Infinity) || title(a).localeCompare(title(b));
