import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Xyp3rnControlClient, Xyp3rnDawAdapter, type Xyp3rnInspect } from '../../core/daw-adapters/xyp3rn-daw/index.ts';
import { DawGatewayController, setDawGatewayController } from '../../core/gateway/daw-gateway.ts';
import { Os3JarvisRuntime } from '../../core/gateway/jarvis-runtime.ts';
import { startOs3GatewayServer } from '../../core/gateway/server.ts';
import { openRuntimeDb } from '../../core/sqlite/client.ts';
import { VaultEngine } from '../../core/vault-engine/engine.ts';
import { provisionOs3Vault } from '../../core/vault-engine/vault-foundation.ts';

/**
 * Live OS → XYP3RN DAW run through the real HTTP gateway (temp vault).
 * Opt-in: start `loopcraft --demo --control <port>` and set XYP_LIVE_DAW_PORT=<port>.
 */
const PORT = Number(process.env.XYP_LIVE_DAW_PORT ?? 0);
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterAll(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

describe.skipIf(!PORT)('XYP3RN DAW live through the OS gateway', () => {
  it('connect → lease → propose → human approve → executed in DAW → rollback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xyp3rn-live-gw-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const repoRoot = resolve(import.meta.dirname, '..', '..');
    const vaultRoot = join(dir, 'vault');
    await provisionOs3Vault({ vaultRoot, repoRoot });
    const db = openRuntimeDb(join(dir, 'os3.sqlite'));
    cleanups.push(() => db.close());
    const vault = new VaultEngine({ vaultRoot, db });
    await vault.scanVault({ full: true });
    const runtime = new Os3JarvisRuntime({ vault, db, repoRoot });
    setDawGatewayController(runtime, new DawGatewayController(runtime, { adapters: [new Xyp3rnDawAdapter({ port: PORT })] }));
    const server = await startOs3GatewayServer(runtime, { host: '127.0.0.1', port: 0 });
    cleanups.push(() => server.close());

    const daw = new Xyp3rnControlClient(PORT);
    cleanups.push(() => daw.close());
    const insert1 = async () => (await daw.call<Xyp3rnInspect>('engine.inspect')).project.mixer[1]!;
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`${server.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };

    const before = await insert1();
    const conn = await post('/api/daw/connections/connect', { adapterId: 'xyp3rn-daw', actor: 'operator-ui' });
    expect(conn.status, JSON.stringify(conn.json)).toBe(200);
    const sessionId = conn.json.session.sessionId as string;

    const lease = await post('/api/daw/sessions/lease', { sessionId, grantedBy: 'blago-operator', allowedTargets: ['xyp3rn:mixer:1'] });
    expect(lease.status, JSON.stringify(lease.json)).toBe(200);

    const prop = await post('/api/daw/commands/propose', {
      sessionId,
      kind: 'mixer.volume_pan_mute',
      capabilityId: 'daw.mixer.fader_pan_mute',
      targetRef: 'xyp3rn:mixer:1',
      params: { muted: !before.muted, deltaDb: -1.5 },
      leaseId: lease.json.lease.id,
    });
    expect(prop.status, JSON.stringify(prop.json)).toBe(200);

    const decide = await post('/api/daw/commands/decide', { approvalId: prop.json.approvalId, decision: 'approved', approver: 'blago-operator', reason: 'live e2e', confirmDangerous: true });
    expect(decide.status, JSON.stringify(decide.json)).toBe(200);
    expect(decide.json.executionResult?.ok, JSON.stringify(decide.json)).toBe(true);
    const changed = await insert1();
    expect(changed.muted).toBe(!before.muted);
    expect(20 * Math.log10(changed.volume)).toBeCloseTo(20 * Math.log10(before.volume) - 1.5, 2);

    const rb = await post('/api/daw/commands/rollback', { receiptId: decide.json.executionResult.receiptId, actor: 'blago-operator', reason: 'live e2e revert' });
    expect(rb.status, JSON.stringify(rb.json)).toBe(200);
    const restored = await insert1();
    expect(restored.muted).toBe(before.muted);
    expect(restored.volume).toBeCloseTo(before.volume, 4);
  }, 30_000);
});
