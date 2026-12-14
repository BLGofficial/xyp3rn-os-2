import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { validateAdapterContract, type DawCommand } from '../../core/daw-brain/index.ts';
import { Xyp3rnDawAdapter, type Xyp3rnInspect } from '../../core/daw-adapters/xyp3rn-daw/index.ts';

// Trimmed from `loopcraft-cli info --demo` (the same JSON `engine.inspect` returns).
const demo = (): Xyp3rnInspect => ({
  project: {
    title: 'First Light',
    tempo: 126,
    beats_per_bar: 4,
    beat_unit: 4,
    channels: [{ id: 1, name: 'Kick', plugin: { kind: 'drum-synth' }, volume: 0.9, pan: 0, muted: false, solo: false, insert: 1 }],
    tracks: [{ name: 'Drums', color: [176, 92, 104], muted: false }],
    clips: [{ track: 0, start: 1536, len: 384, muted: false, gain: 0, source: { type: 'pattern', index: 0 } }],
    markers: [],
    mixer: [
      { name: '', color: [86, 98, 108], volume: 1, pan: 0, muted: false, solo: false, to_master: true, sends: [], effects: [{ enabled: true, mix: 1, plugin: { kind: 'limiter', params: [3, -0.3, 100] } }] },
      { name: 'Kick', color: [176, 92, 104], volume: 1, pan: 0, muted: false, solo: false, to_master: true, sends: [{ to: 0, level: 0.5, sidechain: false }], effects: [] },
    ],
  },
  transport: { playing: false, tick: 192, loop: null },
  file: { path: null, dirty: false },
});

// From crates/project/src/plugins.rs (LIMITER), as `engine.plugins` serialises it.
const TABLES = {
  limiter: [
    { id: 'gain', name: 'Gain (dB)', min: 0, max: 24, default: 0, choices: [] },
    { id: 'ceiling', name: 'Ceiling (dB)', min: -24, max: 0, default: -0.3, choices: [] },
    { id: 'release', name: 'Release (ms)', min: 1, max: 1000, default: 100, choices: [] },
  ],
};

/** A stand-in for `loopcraft --control <port>`: same framing, same reply shape. */
const startFakeDaw = async () => {
  const state = demo();
  const executed: Array<{ command: string; params: Record<string, unknown> }> = [];
  const server = net.createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        let reply: Record<string, unknown>;
        if (req.method === 'engine.inspect') reply = { ok: true, result: state };
        else if (req.method === 'engine.plugins') reply = { ok: true, result: TABLES };
        else if (req.method === 'engine.version') reply = { ok: true, result: { version: '0.1.1', protocol: 1 } };
        else if (req.method === 'engine.execute') {
          executed.push(req.params);
          const { command, params } = req.params;
          if (command === 'mixer.set') {
            const ins = state.project.mixer[params.insert] as { volume: number; muted: boolean };
            if (params.volume !== undefined) ins.volume = params.volume;
            if (params.muted !== undefined) ins.muted = params.muted;
            reply = { ok: true, result: null };
          } else if (command === 'mixer.effect' && typeof params.param === 'string') {
            const fx = state.project.mixer[params.insert]?.effects[params.slot] as { plugin: { params: number[] } } | undefined;
            const i = TABLES.limiter.findIndex((d) => d.id === params.param);
            if (fx && i >= 0) fx.plugin.params[i] = params.value;
            reply = fx && i >= 0 ? { ok: true, result: null } : { ok: false, error: 'no such slot/param' };
          } else reply = { ok: false, error: `unknown command '${command}'` };
        } else reply = { ok: false, error: `unknown method '${req.method}'` };
        sock.write(`${JSON.stringify({ ...reply, id: req.id })}\n`);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return { port, executed, close: () => new Promise<void>((r) => server.close(() => r())) };
};

const cmd = (sessionId: string, over: Partial<DawCommand>): DawCommand => ({
  commandId: 'c1',
  sessionId,
  kind: 'mixer.volume_pan_mute',
  capabilityId: 'daw.mixer.fader_pan_mute',
  targetRef: 'xyp3rn:mixer:1',
  params: {},
  requestedBy: 'test',
  requestedClass: 'executor' as DawCommand['requestedClass'],
  correlationId: 'corr-1',
  createdAt: new Date().toISOString(),
  ...over,
});

describe('XYP3RN DAW adapter', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    while (cleanup.length) await cleanup.pop()?.();
  });

  it('meets the adapter contract and finds nothing when the DAW is not running', async () => {
    const adapter = new Xyp3rnDawAdapter({ port: 1 });
    expect(validateAdapterContract(adapter).ok).toBe(true);
    expect(await adapter.discover()).toEqual([]);
    expect((await adapter.healthCheck()).reachable).toBe(false);
  });

  it('maps engine.inspect, executes mixer.set, verifies by readback, refuses unsupported kinds', async () => {
    const daw = await startFakeDaw();
    cleanup.push(daw.close);
    const adapter = new Xyp3rnDawAdapter({ port: daw.port });
    const { initialSnapshot: snap, connection, instance } = await adapter.connect();
    cleanup.push(() => adapter.disconnect(connection.connectionId)); // popped first: client closes before server
    expect(instance).toMatchObject({ version: '0.1.1', apiVersion: '1' });
    expect(snap.transport.tempo.bpm).toBe(126);
    expect(snap.transport.songPositionBeats).toBe(2); // 192 ticks / 96 PPQ
    const mixer = snap.mixerChannels.status === 'available' ? snap.mixerChannels.value : [];
    expect(mixer[0]).toMatchObject({ id: 'xyp3rn:mixer:0', isMaster: true, name: 'Master', volumeDb: 0 });
    expect(mixer[0]?.pluginSlots[0]).toMatchObject({ id: 'xyp3rn:fx:0:0', name: 'limiter', bypassed: false });
    expect(snap.routing.status === 'available' && snap.routing.value.map((r) => r.id)).toEqual(['xyp3rn:route:1->0', 'xyp3rn:send:1->0']);
    expect(snap.midiClips.status === 'available' && snap.midiClips.value[0]?.startBeats).toBe(16);

    const res = await adapter.execute(cmd(snap.sessionId, { params: { volumeDb: -6, muted: true } }), snap);
    expect(res.ok).toBe(true);
    expect(res.verifiedByReadback).toBe(true);
    expect(daw.executed).toEqual([{ command: 'mixer.set', params: { insert: 1, volume: 10 ** (-6 / 20), muted: true } }]);
    expect(res.afterState).toMatchObject({ muted: true, volumeDb: -6 });

    const refused = await adapter.execute(cmd(snap.sessionId, { kind: 'track.create_delete', capabilityId: 'daw.track.create_delete' }), snap);
    expect(refused).toMatchObject({ ok: false, status: 'unsupported' });
    expect(daw.executed).toHaveLength(1);
  });

  it('names effect params from engine.plugins and writes one by readback-verified mixer.effect', async () => {
    const daw = await startFakeDaw();
    cleanup.push(daw.close);
    const adapter = new Xyp3rnDawAdapter({ port: daw.port });
    const { initialSnapshot: snap, connection } = await adapter.connect();
    cleanup.push(() => adapter.disconnect(connection.connectionId));

    const limiter = snap.plugins.status === 'available' ? snap.plugins.value[0] : undefined;
    const params = limiter?.parameters.status === 'available' ? limiter.parameters.value : [];
    expect(params.map((d) => d.name)).toEqual(['Gain (dB)', 'Ceiling (dB)', 'Release (ms)']);
    expect(params[0]?.valueNormalized).toBeCloseTo(3 / 24); // inspect value 3 on a 0..24 range

    const write = cmd(snap.sessionId, { kind: 'plugin.param_write', capabilityId: 'daw.plugin.param_write', targetRef: 'xyp3rn:fx:0:0' });
    const res = await adapter.execute({ ...write, params: { paramId: 'gain', valueNormalized: 0.5 } }, snap);
    expect(res).toMatchObject({ ok: true, verifiedByReadback: true, afterState: { paramId: 'gain', valueNormalized: 0.5 } });
    expect(daw.executed.at(-1)).toEqual({ command: 'mixer.effect', params: { insert: 0, slot: 0, param: 'gain', value: 12 } });

    const bad = await adapter.execute({ ...write, params: { paramId: 'drive', valueNormalized: 0.5 } }, snap);
    expect(bad).toMatchObject({ ok: false, status: 'failed' });
    expect(bad.error?.message).toContain('have: gain, ceiling, release');
  });
});
