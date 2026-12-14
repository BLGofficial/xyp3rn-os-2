import { randomUUID } from 'node:crypto';
import net from 'node:net';
import {
  computeSnapshotDigest,
  DawBrainError,
  type DawAdapter,
  type DawAdapterManifest,
  type DawAdapterPushEvent,
  type DawAvailability,
  type DawCapability,
  type DawCommand,
  type DawCommandResult,
  type DawCommandValidationResult,
  type DawConnection,
  type DawHealthReport,
  type DawInstance,
  type DawMixerChannel,
  type DawObservationProvenance,
  type DawPluginInstance,
  type DawStateSnapshot,
} from '../../daw-brain/index.ts';

/**
 * Adapter for XYP3RN DAW (the LoopCraft-based Rust workstation).
 *
 * Speaks the DAW's own control channel: start the app with `loopcraft --control <port>`
 * (default 9878). The channel is newline-delimited JSON over loopback TCP:
 * `{"id","method","params"}` → `{"id","ok","result"|"error"}`.
 * Snapshots come from `engine.inspect`; every mutation goes through `engine.execute`
 * with the DAW's own command ids, so each one lands as a normal undo step in the app.
 */

/** Ticks per quarter note (`loopcraft_project::PPQ`). */
export const XYP3RN_PPQ = 96;
export const XYP3RN_DEFAULT_PORT = 9878;

const cap = (
  capabilityId: string,
  category: string,
  requiredTier: DawCapability['requiredTier'],
  supportLevel: DawCapability['supportLevel'],
  rollbackSupported = false,
  notes?: string,
): DawCapability => ({ capabilityId, category, requiredTier, supportLevel, rollbackSupported, notes });

export const XYP3RN_CAPABILITIES: readonly DawCapability[] = [
  cap('daw.health.probe', 'daw_observation', 'observe', 'READ_ONLY'),
  cap('daw.session.inspect', 'session_inspection', 'observe', 'READ_ONLY'),
  cap('daw.transport.read', 'daw_observation', 'observe', 'READ_ONLY'),
  cap('daw.mixer.read', 'track_inspection', 'observe', 'READ_ONLY'),
  cap('daw.routing.read', 'routing_inspection', 'observe', 'READ_ONLY'),
  cap('daw.transport.control', 'daw_command_execution', 'execute', 'SUPPORTED', true, 'play/stop/toggle, bpm, positionBeats'),
  cap('daw.mixer.fader_pan_mute', 'daw_command_execution', 'execute', 'SUPPORTED', true, 'mixer.set: volume 0–2 linear (1 = 0 dB), pan −1..1'),
  cap('daw.plugin.bypass', 'daw_command_execution', 'execute', 'SUPPORTED', true, 'mixer.effect enabled flag'),
  cap('daw.project.save', 'daw_command_execution', 'execute', 'SUPPORTED', false, 'file.save; a never-saved project needs params.path'),
  cap('daw.plugin.param_write', 'daw_command_execution', 'execute', 'SUPPORTED', true, 'mixer.effect param/value; needs a DAW build with engine.plugins'),
  cap('daw.audio.pcm_tap', 'audio_analysis', 'analyze', 'UNSUPPORTED', false, 'control channel carries no audio'),
];

const KIND_TO_CAPABILITY: Partial<Record<DawCommand['kind'], string>> = {
  'transport.control': 'daw.transport.control',
  'mixer.volume_pan_mute': 'daw.mixer.fader_pan_mute',
  'plugin.bypass': 'daw.plugin.bypass',
  'plugin.param_write': 'daw.plugin.param_write',
  'project.save': 'daw.project.save',
};

/** `engine.plugins`: each plugin kind's parameter table, in the order of its `params` values. */
export type Xyp3rnPluginTables = Readonly<
  Record<string, ReadonlyArray<{ id: string; name: string; min: number; max: number; default: number; choices: readonly string[] }>>
>;

// ─── Wire client ───────────────────────────────────────────────────────────

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/** One persistent loopback socket; replies are matched to requests by `id`. */
export class Xyp3rnControlClient {
  readonly #host: string;
  readonly #port: number;
  #socket: net.Socket | null = null;
  #buffer = '';
  #seq = 0;
  readonly #pending = new Map<number, Pending>();
  onClose: ((reason: string) => void) | null = null;

  constructor(port = XYP3RN_DEFAULT_PORT, host = '127.0.0.1') {
    this.#port = port;
    this.#host = host;
  }

  isOpen(): boolean {
    return this.#socket !== null && !this.#socket.destroyed;
  }

  open(timeoutMs = 1_500): Promise<void> {
    if (this.isOpen()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.#host, port: this.#port });
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new DawBrainError('DAW_HOST_OFFLINE', `XYP3RN DAW control port ${this.#port} did not answer in ${timeoutMs}ms`));
      }, timeoutMs);
      sock.setEncoding('utf8');
      sock.once('connect', () => {
        clearTimeout(timer);
        this.#socket = sock;
        resolve();
      });
      sock.once('error', (err) => {
        clearTimeout(timer);
        if (this.#socket !== sock) {
          reject(new DawBrainError('DAW_HOST_OFFLINE', `XYP3RN DAW not reachable on ${this.#host}:${this.#port} (${err.message}). Start it with \`loopcraft --control ${this.#port}\`.`));
        }
      });
      sock.on('data', (chunk: string) => this.#onData(chunk));
      sock.on('close', () => {
        if (this.#socket === sock) this.#socket = null;
        this.#failAll('XYP3RN DAW control connection closed');
        this.onClose?.('control connection closed');
      });
    });
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 5_000): Promise<T> {
    await this.open();
    const id = ++this.#seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new DawBrainError('DAW_TIMEOUT', `XYP3RN DAW "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.#socket?.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  async close(): Promise<void> {
    this.#socket?.destroy();
    this.#socket = null;
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    let nl: number;
    while ((nl = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, nl).trim();
      this.#buffer = this.#buffer.slice(nl + 1);
      if (!line) continue;
      let msg: { id?: unknown; ok?: boolean; result?: unknown; error?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // chisle: a garbled line has no id to route; its caller times out.
      }
      const p = typeof msg.id === 'number' ? this.#pending.get(msg.id) : undefined;
      if (!p) continue;
      this.#pending.delete(msg.id as number);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result ?? null);
      else p.reject(new DawBrainError('DAW_INVALID_COMMAND', `XYP3RN DAW: ${msg.error ?? 'unknown error'}`));
    }
  }

  #failAll(reason: string): void {
    for (const [id, p] of this.#pending) {
      clearTimeout(p.timer);
      p.reject(new DawBrainError('DAW_HOST_OFFLINE', reason));
      this.#pending.delete(id);
    }
  }
}

// ─── engine.inspect → snapshot ─────────────────────────────────────────────

/** The parts of `engine.inspect` this adapter reads (shape of `loopcraft-cli info`). */
export type Xyp3rnInspect = {
  readonly project: {
    readonly title: string;
    readonly tempo: number;
    readonly beats_per_bar: number;
    readonly beat_unit: number;
    readonly channels: ReadonlyArray<{ id: number; name: string; plugin: { kind: string }; volume: number; pan: number; muted: boolean; solo: boolean; insert: number }>;
    readonly tracks: ReadonlyArray<{ name: string; color: readonly number[]; muted: boolean }>;
    readonly clips: ReadonlyArray<{ track: number; start: number; len: number; muted: boolean; gain: number; source: { type: string; index?: number; channel?: number } }>;
    readonly markers: ReadonlyArray<{ tick: number; name: string; kind: string }>;
    readonly mixer: ReadonlyArray<{
      name: string;
      color: readonly number[];
      volume: number;
      pan: number;
      muted: boolean;
      solo: boolean;
      to_master: boolean;
      sends: ReadonlyArray<{ to: number; level: number; sidechain: boolean }>;
      effects: ReadonlyArray<{ enabled: boolean; mix: number; plugin: { kind: string; params?: readonly number[] } }>;
    }>;
  };
  readonly transport: { playing: boolean; tick: number; loop: { start: number; end: number } | null };
  readonly options?: { armed?: boolean };
  readonly file: { path: string | null; dirty: boolean; revision?: number };
  readonly meters?: ReadonlyArray<number | readonly number[]>;
};

const toDb = (linear: number): number | null => (linear > 0 && Number.isFinite(linear) ? Number((20 * Math.log10(linear)).toFixed(2)) : null);
const fromDb = (db: number): number => Math.max(0, Math.min(2, 10 ** (db / 20)));
const hex = (rgb: readonly number[]): string | null =>
  rgb.length === 3 ? `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}` : null;
const ok = <T>(value: T): DawAvailability<T> => ({ status: 'available', value });
const mixerId = (i: number): string => `xyp3rn:mixer:${i}`;
const fxId = (insert: number, slot: number): string => `xyp3rn:fx:${insert}:${slot}`;

const norm = (v: number, min: number, max: number): number => (max > min ? (v - min) / (max - min) : 0);

export const mapXyp3rnInspect = (
  sessionId: string,
  provenance: DawObservationProvenance,
  raw: Xyp3rnInspect,
  tables: Xyp3rnPluginTables | null = null,
): DawStateSnapshot => {
  const p = raw.project;
  const beats = (tick: number): number => tick / XYP3RN_PPQ;
  const plugins: DawPluginInstance[] = [];

  const mixerChannels: DawMixerChannel[] = p.mixer.map((ins, i) => {
    const slots = ins.effects.map((fx, slot): DawPluginInstance => ({
      id: fxId(i, slot),
      slotIndex: slot,
      containerId: mixerId(i),
      name: fx.plugin.kind,
      vendor: null,
      format: 'NATIVE',
      bypassed: !fx.enabled,
      mixLevel: fx.mix,
      editionCompatible: 'verified',
      parameterCount: fx.plugin.params?.length ?? 0,
      parameters: (() => {
        const table = tables?.[fx.plugin.kind];
        if (!table) return { status: 'unavailable' as const, reason: tables ? `no parameter table for "${fx.plugin.kind}"` : 'DAW build lacks engine.plugins' };
        return ok(
          table.map((d, index) => {
            const v = fx.plugin.params?.[index] ?? d.default;
            return {
              index,
              id: d.id,
              name: d.name,
              valueNormalized: norm(v, d.min, d.max),
              displayValue: d.choices.length ? (d.choices[Math.round(v)] ?? String(v)) : String(Number(v.toFixed(3))),
              defaultNormalized: norm(d.default, d.min, d.max),
              unit: null,
              readable: true,
              writable: true,
            };
          }),
        );
      })(),
    }));
    plugins.push(...slots);
    const meter = raw.meters?.[i];
    const peak = meter === undefined ? null : Array.isArray(meter) ? Math.max(...meter) : (meter as number);
    return {
      id: mixerId(i),
      index: i,
      name: i === 0 ? ins.name || 'Master' : ins.name || `Insert ${i}`,
      isMaster: i === 0,
      volumeNormalized: ins.volume / 2,
      volumeDb: toDb(ins.volume),
      panNormalized: ins.pan,
      muted: ins.muted,
      soloed: ins.solo,
      stereoSeparation: null,
      peakDb: peak === null ? null : toDb(peak),
      pluginSlots: slots,
    };
  });

  const routing = p.mixer.flatMap((ins, i) => [
    ...(i > 0 && ins.to_master
      ? [{ id: `xyp3rn:route:${i}->0`, sourceId: mixerId(i), targetId: mixerId(0), sendNormalized: 1, sendDb: 0, enabled: true, preFader: false, sidechain: false }]
      : []),
    ...ins.sends.map((s) => ({
      id: `xyp3rn:send:${i}->${s.to}`,
      sourceId: mixerId(i),
      targetId: mixerId(s.to),
      sendNormalized: s.level,
      sendDb: toDb(s.level),
      enabled: true,
      preFader: false,
      sidechain: s.sidechain,
    })),
  ]);

  const tempoFresh = { bpm: p.tempo, freshness: 'observed' as const };
  const snapshot: DawStateSnapshot = {
    snapshotId: `xyp3rn-snap-${randomUUID().slice(0, 8)}`,
    sessionId,
    freshness: 'observed',
    provenance,
    transport: {
      playing: raw.transport.playing,
      paused: false,
      recording: Boolean(raw.options?.armed && raw.transport.playing),
      loopEnabled: raw.transport.loop !== null,
      songPositionBeats: beats(raw.transport.tick),
      // chisle: constant-tempo conversion; tempo-map automation is ignored.
      songPositionSeconds: (beats(raw.transport.tick) * 60) / p.tempo,
      tempo: tempoFresh,
      timeSignature: { numerator: p.beats_per_bar, denominator: p.beat_unit, ppq: XYP3RN_PPQ },
      provenance,
    },
    tracks: ok(
      p.tracks.map((t, i) => {
        const own = p.clips.filter((c) => c.track === i);
        return {
          id: `xyp3rn:track:${i}`,
          index: i,
          name: t.name,
          kind: own.length > 0 && own.every((c) => c.source.type === 'audio') ? ('audio' as const) : ('midi' as const),
          color: hex(t.color),
          muted: t.muted,
          soloed: false,
          armed: false,
          mixerChannelId: null,
        };
      }),
    ),
    channels: ok(
      p.channels.map((c, i) => ({
        id: `xyp3rn:channel:${c.id}`,
        index: i,
        name: c.name,
        kind: c.plugin.kind === 'sampler' ? ('sampler' as const) : ('generator' as const),
        targetMixerChannelId: mixerId(c.insert),
        muted: c.muted,
        soloed: c.solo,
        volumeNormalized: c.volume,
        panNormalized: c.pan,
      })),
    ),
    mixerChannels: ok(mixerChannels),
    buses: ok([
      {
        id: mixerId(0),
        mixerChannelId: mixerId(0),
        name: 'Master',
        role: 'master' as const,
        sourceIds: p.mixer.flatMap((ins, i) => (i > 0 && ins.to_master ? [mixerId(i)] : [])),
        destinationId: null,
      },
    ]),
    routing: ok(routing),
    plugins: ok(plugins),
    automationLanes: { status: 'unsupported', reason: 'automation clips not mapped by this adapter yet' },
    audioClips: ok(
      p.clips.flatMap((c, i) =>
        c.source.type === 'audio'
          ? [{ id: `xyp3rn:clip:${i}`, name: `Audio ${i}`, trackId: `xyp3rn:track:${c.track}`, sourcePath: null, startBeats: beats(c.start), lengthBeats: beats(c.len), gainDb: c.gain, muted: c.muted }]
          : [],
      ),
    ),
    midiClips: ok(
      p.clips.flatMap((c, i) =>
        c.source.type === 'pattern'
          ? [{ id: `xyp3rn:clip:${i}`, name: `Pattern ${c.source.index ?? '?'}`, trackId: `xyp3rn:track:${c.track}`, channelId: null, patternId: `xyp3rn:pattern:${c.source.index}`, startBeats: beats(c.start), lengthBeats: beats(c.len), noteCount: null }]
          : [],
      ),
    ),
    markers: ok(
      p.markers.map((m, i) => ({ id: `xyp3rn:marker:${i}`, name: m.name, positionBeats: beats(m.tick), kind: m.kind === 'loop' ? ('loop_end' as const) : ('marker' as const) })),
    ),
    regions: { status: 'unsupported', reason: 'XYP3RN DAW has markers, not regions' },
    stateDigest: '',
  };
  return { ...snapshot, stateDigest: computeSnapshotDigest(snapshot) };
};

// ─── Adapter ───────────────────────────────────────────────────────────────

export type Xyp3rnDawAdapterOptions = {
  readonly port?: number | undefined;
  readonly host?: string | undefined;
  readonly adapterId?: string | undefined;
  readonly requestTimeoutMs?: number | undefined;
};

type Session = {
  readonly connectionId: string;
  readonly instance: DawInstance;
  lastSnapshot: DawStateSnapshot;
  readonly listeners: Set<(e: DawAdapterPushEvent) => void>;
};

export class Xyp3rnDawAdapter implements DawAdapter {
  readonly manifest: DawAdapterManifest;
  readonly #client: Xyp3rnControlClient;
  readonly #timeoutMs: number;
  readonly #port: number;
  readonly #sessions = new Map<string, Session>();
  /** Fetched once per connect: the tables are static per DAW build. */
  #tables: Xyp3rnPluginTables | null = null;
  /** `engine.version`; null for builds without it, which the version manager keeps observe-only. */
  #hello: { readonly version: string; readonly protocol: number } | null = null;

  constructor(options: Xyp3rnDawAdapterOptions = {}) {
    this.#port = options.port ?? XYP3RN_DEFAULT_PORT;
    this.#timeoutMs = options.requestTimeoutMs ?? 5_000;
    this.#client = new Xyp3rnControlClient(this.#port, options.host);
    this.#client.onClose = (reason) => {
      for (const [sessionId, s] of this.#sessions) for (const l of s.listeners) l({ kind: 'disconnected', sessionId, reason });
    };
    this.manifest = {
      adapterId: options.adapterId ?? 'xyp3rn-daw',
      displayName: 'XYP3RN DAW (LoopCraft control channel)',
      hostKind: 'xyp3rn_daw',
      isSimulated: false,
      minSupportedHostVersion: '0.1.0',
      maxTestedHostVersion: '0.99.0',
      minApiVersion: 1,
      transportKind: 'socket_ipc',
      capabilities: XYP3RN_CAPABILITIES,
    };
  }

  getCapabilities(): readonly DawCapability[] {
    return this.manifest.capabilities;
  }

  #instance(reachable: boolean): DawInstance {
    return {
      id: `xyp3rn-daw-${this.#port}`,
      adapterId: this.manifest.adapterId,
      hostKind: 'xyp3rn_daw',
      hostName: 'XYP3RN DAW',
      edition: 'open source',
      version: this.#hello?.version ?? 'unknown',
      apiVersion: this.#hello ? String(this.#hello.protocol) : 'unknown',
      processId: null,
      transportKind: 'socket_ipc',
      reachable,
      isSimulated: false,
      discoveredAt: new Date().toISOString(),
    };
  }

  #provenance(instance: DawInstance, evidence: string, freshness: DawObservationProvenance['freshness'] = 'observed'): DawObservationProvenance {
    return { observedAt: new Date().toISOString(), dawId: instance.id, adapterId: this.manifest.adapterId, hostVersion: instance.version, sourceEvidence: evidence, freshness };
  }

  async #inspect(sessionId: string, instance: DawInstance): Promise<DawStateSnapshot> {
    const raw = await this.#client.call<Xyp3rnInspect>('engine.inspect', {}, this.#timeoutMs);
    return mapXyp3rnInspect(sessionId, this.#provenance(instance, `engine.inspect on 127.0.0.1:${this.#port}`), raw, this.#tables);
  }

  async #readVersion(): Promise<void> {
    this.#hello = await this.#client.call<{ version: string; protocol: number }>('engine.version', {}, this.#timeoutMs).catch(() => null);
  }

  #session(sessionId: string): Session {
    const s = this.#sessions.get(sessionId);
    if (!s) throw new DawBrainError('DAW_SESSION_NOT_FOUND', `XYP3RN DAW session not found: "${sessionId}"`);
    return s;
  }

  async discover(): Promise<readonly DawInstance[]> {
    try {
      await this.#client.open(750);
      await this.#readVersion();
      return [this.#instance(true)];
    } catch {
      return [];
    }
  }

  async connect(): Promise<{ instance: DawInstance; connection: DawConnection; initialSnapshot: DawStateSnapshot }> {
    await this.#client.open();
    await this.#readVersion();
    const instance = this.#instance(true);
    const sessionId = `xyp-sess-${randomUUID().slice(0, 8)}`;
    const connectionId = `xyp-conn-${randomUUID().slice(0, 8)}`;
    // Older DAW builds answer "unknown method": parameters then stay unavailable and writes are refused.
    this.#tables = await this.#client.call<Xyp3rnPluginTables>('engine.plugins', {}, this.#timeoutMs).catch(() => null);
    const initialSnapshot = await this.#inspect(sessionId, instance);
    this.#sessions.set(sessionId, { connectionId, instance, lastSnapshot: initialSnapshot, listeners: new Set() });
    const now = new Date().toISOString();
    return {
      instance,
      initialSnapshot,
      connection: {
        connectionId,
        instanceId: instance.id,
        adapterId: this.manifest.adapterId,
        sessionId,
        status: 'connected_read_only',
        activePermissionTier: 'observe',
        versionCompatibility: 'compatible',
        connectedAt: now,
        lastHeartbeatAt: now,
        lastRttMs: 0,
        consecutiveFailures: 0,
      },
    };
  }

  async disconnect(connectionId: string): Promise<void> {
    for (const [id, s] of this.#sessions) if (s.connectionId === connectionId) this.#sessions.delete(id);
    if (this.#sessions.size === 0) await this.#client.close();
  }

  async healthCheck(connectionId?: string): Promise<DawHealthReport> {
    const s = [...this.#sessions.values()].find((x) => !connectionId || x.connectionId === connectionId);
    const instance = s?.instance ?? this.#instance(false);
    const start = Date.now();
    try {
      await this.#client.call('engine.inspect', {}, 1_500);
      const rttMs = Date.now() - start;
      return { adapterId: this.manifest.adapterId, healthy: true, reachable: true, rttMs, degradedReason: null, missingPrerequisites: [], provenance: this.#provenance(instance, `engine.inspect answered in ${rttMs}ms`) };
    } catch (err) {
      const reason = (err as Error).message;
      return {
        adapterId: this.manifest.adapterId,
        healthy: false,
        reachable: false,
        rttMs: Date.now() - start,
        degradedReason: reason,
        missingPrerequisites: [`XYP3RN DAW running with \`loopcraft --control ${this.#port}\``],
        provenance: this.#provenance(instance, 'control channel unreachable', 'stale'),
      };
    }
  }

  async observe(sessionId: string): Promise<DawStateSnapshot> {
    const s = this.#session(sessionId);
    s.lastSnapshot = await this.#inspect(sessionId, s.instance);
    for (const l of s.listeners) l({ kind: 'snapshot_delta', sessionId, snapshot: s.lastSnapshot });
    return s.lastSnapshot;
  }

  /** The DAW has no push channel: listeners fire whenever observe() or execute() reads a fresh snapshot. */
  subscribe(sessionId: string, listener: (event: DawAdapterPushEvent) => void): () => void {
    const s = this.#session(sessionId);
    s.listeners.add(listener);
    return () => s.listeners.delete(listener);
  }

  async validateCommand(command: DawCommand, current?: DawStateSnapshot): Promise<DawCommandValidationResult> {
    const capId = KIND_TO_CAPABILITY[command.kind];
    const declared = this.manifest.capabilities.find((c) => c.capabilityId === command.capabilityId);
    if (!capId || capId !== command.capabilityId || !declared || declared.supportLevel !== 'SUPPORTED') {
      return { valid: false, capabilitySupported: false, reason: `XYP3RN DAW does not support "${command.kind}" via "${command.capabilityId}"` };
    }
    const snap = current ?? this.#sessions.get(command.sessionId)?.lastSnapshot;
    if (!snap) return { valid: false, capabilitySupported: true, reason: `No snapshot for session "${command.sessionId}"` };

    if (command.kind === 'transport.control') {
      const t = snap.transport;
      return { valid: true, capabilitySupported: true, reason: 'transport', normalizedBeforeState: { playing: t.playing, bpm: t.tempo.bpm, positionBeats: t.songPositionBeats } };
    }
    if (command.kind === 'mixer.volume_pan_mute') {
      const ch = snap.mixerChannels.status === 'available' ? snap.mixerChannels.value.find((m) => m.id === command.targetRef) : undefined;
      if (!ch) return { valid: false, capabilitySupported: true, reason: `Mixer insert not found: "${command.targetRef}"` };
      return { valid: true, capabilitySupported: true, reason: 'mixer insert', normalizedBeforeState: { targetRef: ch.id, volumeDb: ch.volumeDb, volumeNormalized: ch.volumeNormalized, panNormalized: ch.panNormalized, muted: ch.muted, soloed: ch.soloed } };
    }
    if (command.kind === 'plugin.bypass') {
      const fx = snap.plugins.status === 'available' ? snap.plugins.value.find((p) => p.id === command.targetRef) : undefined;
      if (!fx) return { valid: false, capabilitySupported: true, reason: `Effect slot not found: "${command.targetRef}"` };
      if (typeof command.params.bypassed !== 'boolean') return { valid: false, capabilitySupported: true, reason: 'params.bypassed must be boolean' };
      return { valid: true, capabilitySupported: true, reason: 'effect slot', normalizedBeforeState: { pluginId: fx.id, bypassed: fx.bypassed } };
    }
    if (command.kind === 'plugin.param_write') {
      const fx = snap.plugins.status === 'available' ? snap.plugins.value.find((p) => p.id === command.targetRef) : undefined;
      if (!fx) return { valid: false, capabilitySupported: true, reason: `Effect slot not found: "${command.targetRef}"` };
      if (fx.parameters.status !== 'available') return { valid: false, capabilitySupported: true, reason: `Parameters unavailable: ${fx.parameters.reason}` };
      const { paramId, paramIndex, valueNormalized } = command.params;
      const param = fx.parameters.value.find((d) => d.id === paramId || d.index === paramIndex);
      if (!param) return { valid: false, capabilitySupported: true, reason: `No parameter ${JSON.stringify(paramId ?? paramIndex)} on ${fx.name}; have: ${fx.parameters.value.map((d) => d.id).join(', ')}` };
      if (typeof valueNormalized !== 'number' || !(valueNormalized >= 0 && valueNormalized <= 1)) {
        return { valid: false, capabilitySupported: true, reason: 'params.valueNormalized must be a number in 0..1' };
      }
      return { valid: true, capabilitySupported: true, reason: 'effect parameter', normalizedBeforeState: { pluginId: fx.id, paramId: param.id, paramIndex: param.index, valueNormalized: param.valueNormalized, displayValue: param.displayValue } };
    }
    return { valid: true, capabilitySupported: true, reason: 'project save', normalizedBeforeState: { targetRef: command.targetRef } };
  }

  /** The table row of the parameter a `plugin.param_write` addresses. */
  #paramDesc(command: DawCommand, before: Readonly<Record<string, unknown>>): Xyp3rnPluginTables[string][number] | undefined {
    const snap = this.#sessions.get(command.sessionId)?.lastSnapshot;
    const kind = snap?.plugins.status === 'available' ? snap.plugins.value.find((x) => x.id === command.targetRef)?.name : undefined;
    return kind ? this.#tables?.[kind]?.find((x) => x.id === before.paramId) : undefined;
  }

  /** The DAW command calls (`engine.execute`) one OS command turns into. */
  #plan(command: DawCommand, before: Readonly<Record<string, unknown>>): Array<{ command: string; params: Record<string, unknown> }> {
    const p = command.params;
    const num = (k: string): number | undefined => (typeof p[k] === 'number' && Number.isFinite(p[k]) ? (p[k] as number) : undefined);
    const ids = command.targetRef.split(':').map(Number);

    if (command.kind === 'transport.control') {
      const calls: Array<{ command: string; params: Record<string, unknown> }> = [];
      const bpm = num('bpm');
      if (bpm !== undefined) calls.push({ command: 'transport.tempo', params: { bpm } });
      const pos = num('positionBeats');
      if (pos !== undefined) calls.push({ command: 'transport.seek', params: { tick: Math.max(0, Math.round(pos * XYP3RN_PPQ)) } });
      const action = p.action;
      if (action === 'play' || action === 'stop' || action === 'toggle') calls.push({ command: `transport.${action}`, params: {} });
      return calls;
    }
    if (command.kind === 'mixer.volume_pan_mute') {
      const insert = ids[2] as number;
      const set: Record<string, unknown> = { insert };
      const db = num('volumeDb');
      const delta = num('deltaDb');
      const norm = num('volumeNormalized');
      if (db !== undefined) set.volume = fromDb(db);
      else if (delta !== undefined && typeof before.volumeDb === 'number') set.volume = fromDb(before.volumeDb + delta);
      else if (norm !== undefined) set.volume = Math.max(0, Math.min(1, norm)) * 2;
      const pan = num('panNormalized');
      if (pan !== undefined) set.pan = Math.max(-1, Math.min(1, pan));
      if (typeof p.muted === 'boolean') set.muted = p.muted;
      if (typeof p.soloed === 'boolean') set.solo = p.soloed;
      return Object.keys(set).length > 1 ? [{ command: 'mixer.set', params: set }] : [];
    }
    if (command.kind === 'plugin.bypass') {
      return [{ command: 'mixer.effect', params: { insert: ids[2], slot: ids[3], enabled: !p.bypassed } }];
    }
    if (command.kind === 'plugin.param_write') {
      const d = this.#paramDesc(command, before);
      if (!d) return [];
      const raw = d.min + (p.valueNormalized as number) * (d.max - d.min);
      return [{ command: 'mixer.effect', params: { insert: ids[2], slot: ids[3], param: d.id, value: d.choices.length ? Math.round(raw) : raw } }];
    }
    return [{ command: 'file.save', params: typeof p.path === 'string' ? { path: p.path } : {} }];
  }

  async execute(command: DawCommand, current: DawStateSnapshot): Promise<DawCommandResult> {
    const s = this.#sessions.get(command.sessionId);
    const base = { commandId: command.commandId, sessionId: command.sessionId, capabilityId: command.capabilityId, correlationId: command.correlationId };
    const refuse = (status: 'unsupported' | 'failed', code: 'DAW_CAPABILITY_UNSUPPORTED' | 'DAW_INVALID_COMMAND' | 'DAW_HOST_OFFLINE', message: string, beforeState: Readonly<Record<string, unknown>> | null = null): DawCommandResult => ({
      ...base,
      ok: false,
      status,
      stateFreshness: 'unknown',
      beforeState,
      afterState: null,
      verifiedByReadback: false,
      rollbackSupported: false,
      provenance: { ...current.provenance, observedAt: new Date().toISOString(), sourceEvidence: `XYP3RN DAW refusal (${command.capabilityId})` },
      evidence: [message],
      error: { code, message },
    });

    const val = await this.validateCommand(command, current);
    if (!val.valid) return refuse(val.capabilitySupported ? 'failed' : 'unsupported', val.capabilitySupported ? 'DAW_INVALID_COMMAND' : 'DAW_CAPABILITY_UNSUPPORTED', val.reason);
    if (!s) return refuse('failed', 'DAW_INVALID_COMMAND', `XYP3RN DAW session not found: "${command.sessionId}"`);

    const before = val.normalizedBeforeState ?? {};
    const calls = this.#plan(command, before);
    if (calls.length === 0) return refuse('failed', 'DAW_INVALID_COMMAND', `No change requested in params for "${command.kind}"`, before);

    const evidence: string[] = [];
    try {
      for (const c of calls) {
        await this.#client.call('engine.execute', c, command.timeoutMs ?? this.#timeoutMs);
        evidence.push(`engine.execute ${c.command} ${JSON.stringify(c.params)}`);
      }
    } catch (err) {
      return refuse('failed', (err as DawBrainError).code === 'DAW_HOST_OFFLINE' ? 'DAW_HOST_OFFLINE' : 'DAW_INVALID_COMMAND', (err as Error).message, before);
    }

    const after = await this.observe(command.sessionId);
    const readback = (await this.validateCommand(command, after)).normalizedBeforeState ?? null;
    const declared = this.manifest.capabilities.find((c) => c.capabilityId === command.capabilityId);
    // What was asked for must read back. Play/stop lags the audio thread by a frame and save
    // leaves nothing in the snapshot, so those are reported unverified rather than guessed.
    const sent = calls[0]?.params ?? {};
    const close = (a: unknown, b: unknown): boolean => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 1e-3;
    const verified =
      readback !== null &&
      (command.kind === 'mixer.volume_pan_mute'
        ? (sent.volume === undefined || close(readback.volumeNormalized, (sent.volume as number) / 2)) &&
          (sent.pan === undefined || close(readback.panNormalized, sent.pan)) &&
          (sent.muted === undefined || readback.muted === sent.muted) &&
          (sent.solo === undefined || readback.soloed === sent.solo)
        : command.kind === 'plugin.bypass'
          ? readback.bypassed === command.params.bypassed
          : command.kind === 'plugin.param_write'
            ? (() => {
                // Compare with what was sent: a stepped parameter snaps to the nearest choice.
                const d = this.#paramDesc(command, before);
                return d !== undefined && close(readback.valueNormalized, norm(sent.value as number, d.min, d.max));
              })()
          : command.kind === 'transport.control'
            ? typeof command.params.bpm === 'number' && close(readback.bpm, command.params.bpm)
            : false);
    if (!verified) evidence.push('readback did not confirm the requested state');
    return {
      ...base,
      ok: true,
      status: 'succeeded',
      stateFreshness: 'applied',
      beforeState: before,
      afterState: readback,
      verifiedByReadback: verified,
      rollbackSupported: declared?.rollbackSupported ?? false,
      provenance: { ...after.provenance, sourceEvidence: `engine.execute + engine.inspect readback (${command.capabilityId})`, freshness: 'applied' },
      evidence,
    };
  }
}
