import { describe, expect, it } from 'vitest';
import { DawSessionModel } from '../../core/daw-brain/daw-session-model.ts';
import type { DawConnection, DawProject, DawStateSnapshot } from '../../core/daw-brain/types.ts';

// Regression: getSession → evaluateFreshness → markStale → requireSession → getSession
// recursed forever once an observed snapshot aged past the stale threshold, so every
// /api/daw/overview call returned 500 "Maximum call stack size exceeded".
const SECTIONS = ['tracks', 'channels', 'mixerChannels', 'buses', 'routing', 'plugins', 'automationLanes', 'audioClips', 'midiClips', 'markers', 'regions'];
const snapshot = (observedAt: string): DawStateSnapshot =>
  ({
    provenance: { observedAt },
    stateDigest: 'd',
    ...Object.fromEntries(SECTIONS.map((s) => [s, { status: 'available', items: [] }])),
  }) as unknown as DawStateSnapshot;

describe('DawSessionModel stale transition', () => {
  it('marks an expired observation stale instead of recursing', () => {
    const model = new DawSessionModel({ staleThresholdMs: 500 });
    const observedAt = new Date(Date.now() - 60_000).toISOString();
    model.createSession({
      sessionId: 's1',
      dawId: 'xyp3rn-daw',
      hostVersion: '0.1.1',
      connection: { adapterId: 'xyp3rn-daw', status: 'connected_read_only' } as unknown as DawConnection,
      project: {} as unknown as DawProject,
      initialObserved: snapshot(observedAt),
    });

    const sess = model.getSession('s1');

    expect(sess?.stale).toBe(true);
    expect(sess?.observed).toBeNull();
    expect(sess?.stateFreshness).toBe('stale');
  });
});
