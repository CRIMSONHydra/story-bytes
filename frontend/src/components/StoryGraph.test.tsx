import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataSet } from 'vis-data/peer';

import StoryGraph from './StoryGraph';
import type { GraphEdge, GraphEntity } from './entityGraph';

type Item = { id: string; label?: string };
const { selected } = vi.hoisted(() => ({ selected: [] as string[] }));
const made = vi.hoisted(() => ({ networks: [] as { nodes: unknown; edges: unknown; destroyed: boolean }[] }));

// jsdom has no canvas; the DataSets stay real.
vi.mock('vis-network/peer', () => ({
  Network: class {
    record;
    constructor(_: HTMLElement, data: { nodes: unknown; edges: unknown }) {
      this.record = { ...data, destroyed: false };
      made.networks.push(this.record);
    }
    on() {}
    selectNodes(ids: string[]) { selected.push(...ids); }
    focus() {}
    destroy() { this.record.destroyed = true; }
  },
}));

const entity = (id: string, name = id): GraphEntity => ({
  entityId: id, entityType: 'character', name, aliases: [], latestState: null, firstChapter: 1, degree: 1,
});
const edge = (id: string): GraphEdge => ({
  relId: id, sourceId: 'a', targetId: 'b', relType: 'ally', description: null, sinceChapter: 1, untilChapter: null,
});
const nodes = () => (made.networks[0].nodes as DataSet<Item>);
const edges = () => (made.networks[0].edges as DataSet<Item>);

describe('StoryGraph', () => {
  beforeEach(() => { made.networks.length = 0; selected.length = 0; });

  it('updates one network in place and destroys it on unmount', () => {
    const select = () => {};
    const { rerender, unmount } = render(
      <StoryGraph entities={[entity('a'), entity('b')]} edges={[edge('r1')]} onSelectEntity={select} />);
    const removed: unknown[] = [];
    nodes().on('remove', (_, payload) => removed.push(...(payload?.items ?? [])));

    rerender(<StoryGraph entities={[entity('a', 'Aria'), entity('c')]} edges={[edge('r2')]} onSelectEntity={select} />);
    expect(made.networks).toHaveLength(1);
    expect(nodes().getIds().sort()).toEqual(['a', 'c']);
    expect(nodes().get('a')?.label).toBe('Aria');
    // A node that stays is never removed, so it keeps its place.
    expect(removed).toEqual(['b']);
    expect(edges().getIds()).toEqual(['r2']);

    unmount();
    expect(made.networks[0].destroyed).toBe(true);
  });

  it('focuses a searched entity once the graph that holds it arrives, and only once', () => {
    const select = () => {};
    const view = (entities: GraphEntity[]) => (
      <StoryGraph entities={entities} edges={[]} onSelectEntity={select} focusEntityId="c" />);
    const { rerender } = render(view([entity('a')]));
    expect(selected).toEqual([]);
    rerender(view([entity('a'), entity('c')]));
    rerender(view([entity('a'), entity('c'), entity('d')]));
    expect(selected).toEqual(['c']);
  });
});
