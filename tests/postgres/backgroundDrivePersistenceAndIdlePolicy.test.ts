import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DRIVE_FOLDER_MIME_TYPE,
  createDriveIdentityRegistry,
  createInMemoryDriveIdentityFirestore,
} from '../../src/lib/driveIdentityRegistry.ts';
import {
  DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES,
  resolveDrivePersistenceIdleConfig,
} from '../../src/lib/drivePersistenceConfig.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import { createPgliteExecutor, type PostgresExecutor } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { createStage2DriveSyncEngine } from '../../src/lib/stage2DriveSyncEngine.ts';
import { createWorkspaceDriveProvisioner } from '../../src/lib/workspaceDriveProvisioner.ts';
import { WorkspaceDriveRepository } from '../../src/lib/workspaceDriveRepository.ts';

interface MockNode {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  appProperties?: Record<string, string>;
  bytes?: Buffer;
}

function createMockDrive() {
  let seq = 1;
  const nodes = new Map<string, MockNode>();

  const extractMultipart = (body: unknown): { meta: Record<string, unknown>; bytes: Buffer } => {
    const rawBuf = Buffer.isBuffer(body)
      ? body
      : body instanceof Uint8Array
        ? Buffer.from(body)
        : Buffer.from(String(body ?? ''), 'utf8');
    const raw = rawBuf.toString('latin1');
    const boundaryMatch = raw.match(/^--([^\r\n]+)/);
    if (!boundaryMatch) {
      return {
        meta: JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>,
        bytes: Buffer.alloc(0),
      };
    }
    const parts = raw.split(`--${boundaryMatch[1]}`).slice(1, -1);
    let meta: Record<string, unknown> = {};
    let foundMeta = false;
    let fileBytes = Buffer.alloc(0);
    for (const part of parts) {
      const idx = part.indexOf('\r\n\r\n');
      if (idx === -1) continue;
      const bodyStr = part.slice(idx + 4).replace(/\r\n$/, '');
      if (!foundMeta) {
        meta = JSON.parse(Buffer.from(bodyStr, 'latin1').toString('utf8')) as Record<string, unknown>;
        foundMeta = true;
      } else {
        fileBytes = Buffer.from(bodyStr, 'latin1');
      }
    }
    return { meta, bytes: fileBytes };
  };

  const parseQuery = (q: string) => {
    const name = q.match(/name\s*=\s*'([^']+)'/)?.[1];
    const parentId = q.match(/'([^']+)'\s+in\s+parents/)?.[1];
    const isFolder = q.includes(`mimeType = '${DRIVE_FOLDER_MIME_TYPE}'`);
    const appProps = Array.from(
      q.matchAll(/appProperties\s+has\s+\{\s*key='([^']+)'\s+and\s+value='([^']+)'\s*\}/g)
    ).map((m) => [m[1], m[2]] as const);
    return { name, parentId, isFolder, appProps };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    );
    const method = (init?.method || 'GET').toUpperCase();

    const fileMatch = url.pathname.match(/\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch && method === 'GET' && url.searchParams.get('alt') === 'media') {
      const node = nodes.get(decodeURIComponent(fileMatch[1]));
      if (!node || node.trashed) return new Response('Not found', { status: 404 });
      return new Response(new Uint8Array(node.bytes ?? Buffer.alloc(0)), { status: 200 });
    }
    if (fileMatch && method === 'GET') {
      const node = nodes.get(decodeURIComponent(fileMatch[1]));
      if (!node) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
      return new Response(
        JSON.stringify({
          id: node.id,
          name: node.name,
          mimeType: node.mimeType,
          trashed: node.trashed,
          parents: node.parents,
          appProperties: node.appProperties,
          size: String(node.bytes?.byteLength ?? 0),
          version: '1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const patchUpload = url.pathname.match(/\/upload\/drive\/v3\/files\/([^/]+)$/);
    if (patchUpload && method === 'PATCH') {
      const node = nodes.get(decodeURIComponent(patchUpload[1]));
      if (!node) return new Response('Not found', { status: 404 });
      if (url.searchParams.get('uploadType') === 'media') {
        const raw = init?.body;
        node.bytes = Buffer.isBuffer(raw)
          ? raw
          : raw instanceof Uint8Array
            ? Buffer.from(raw)
            : Buffer.from(String(raw ?? ''), 'utf8');
      } else {
        const { meta, bytes } = extractMultipart(init?.body);
        if (typeof meta.name === 'string') node.name = meta.name;
        node.bytes = bytes;
      }
      return new Response(JSON.stringify({ id: node.id, name: node.name, parents: node.parents }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/upload/drive/v3/files' && method === 'POST') {
      const { meta, bytes } = extractMultipart(init?.body);
      const id = `drv_file_${seq++}`;
      const node: MockNode = {
        id,
        name: String(meta.name || id),
        mimeType: 'application/octet-stream',
        parents: Array.isArray(meta.parents) ? (meta.parents as string[]) : [],
        trashed: false,
        appProperties: meta.appProperties as Record<string, string> | undefined,
        bytes,
      };
      nodes.set(id, node);
      return new Response(JSON.stringify({ id, name: node.name, parents: node.parents }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/drive/v3/files' && method === 'POST') {
      const meta = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      const id = `drv_fld_${seq++}`;
      const node: MockNode = {
        id,
        name: String(meta.name || id),
        mimeType: String(meta.mimeType || DRIVE_FOLDER_MIME_TYPE),
        parents: Array.isArray(meta.parents) ? (meta.parents as string[]) : [],
        trashed: false,
        appProperties: meta.appProperties as Record<string, string> | undefined,
      };
      nodes.set(id, node);
      return new Response(
        JSON.stringify({ id, name: node.name, mimeType: node.mimeType, parents: node.parents }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const parsed = parseQuery(q);
      const matches = Array.from(nodes.values()).filter((n) => {
        if (q.includes('trashed = false') && n.trashed) return false;
        if (parsed.isFolder && n.mimeType !== DRIVE_FOLDER_MIME_TYPE) return false;
        if (parsed.name && n.name !== parsed.name) return false;
        if (parsed.parentId && !n.parents.includes(parsed.parentId)) return false;
        for (const [k, v] of parsed.appProps) {
          if (n.appProperties?.[k] !== v) return false;
        }
        return true;
      });
      return new Response(
        JSON.stringify({
          files: matches.map((n) => ({
            id: n.id,
            name: n.name,
            mimeType: n.mimeType,
            trashed: n.trashed,
            parents: n.parents,
            appProperties: n.appProperties,
          })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ error: `Unhandled ${method} ${url.pathname}` }), {
      status: 404,
    });
  };

  return { nodes, fetchImpl };
}

const executors: PostgresExecutor[] = [];

afterEach(async () => {
  while (executors.length > 0) {
    const ex = executors.pop();
    if (ex) await ex.drain().catch(() => undefined);
  }
});

async function setup() {
  let clockMs = Date.parse('2026-12-31T10:00:00.000Z');
  const db = new PGlite();
  const executor = createPgliteExecutor(db);
  executors.push(executor);
  await runPostgresSyncMigrations(executor);
  const repository = new WorkspaceDriveRepository(executor);
  const syncHub = createPostgresSyncHub(executor);
  const fsStore = createInMemoryDriveIdentityFirestore();
  const identityRegistry = createDriveIdentityRegistry(() => fsStore);
  const drive = createMockDrive();
  const provisioner = createWorkspaceDriveProvisioner({
    repository,
    identityRegistry,
    fetchImpl: drive.fetchImpl,
  });
  const engine = createStage2DriveSyncEngine({
    executor,
    repository,
    syncHub,
    identityRegistry,
    getAccessToken: async () => ({ accessToken: 'tok_bg', email: 'admin@company.test' }),
    fetchImpl: drive.fetchImpl,
    nowMs: () => clockMs,
    autoCacheEvictionEnabled: true,
  });
  return {
    executor,
    repository,
    syncHub,
    identityRegistry,
    drive,
    provisioner,
    engine,
    advanceClockMs: (ms: number) => {
      clockMs += ms;
    },
    getClockIso: () => new Date(clockMs).toISOString(),
  };
}

describe('Background-Only Automatic Google Drive Persistence & 4-Hour Idle Policy', () => {
  it('defaults inactivity persistence policy to 4 hours (240 minutes)', () => {
    expect(DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES).toBe(240);
    expect(resolveDrivePersistenceIdleConfig({})).toEqual({
      idleMinutes: 240,
      idleMs: 4 * 60 * 60 * 1000,
      source: 'default',
    });
  });

  it('persists create/update/delete CRM operations automatically via background cycle, repairs missing folders, releases cache only after 4h verified idle, and auto-restores on return', async () => {
    const h = await setup();
    const wsId = 'ws_bg_auto';
    const adminUid = 'uid_admin_bg';
    const staffUid = 'uid_staff_bg';

    await h.provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'admin@company.test',
      accessToken: 'tok_bg',
    });
    await h.provisioner.provisionMemberFolder({
      workspaceId: wsId,
      userId: staffUid,
      role: 'company_staff',
      accessToken: 'tok_bg',
    });

    // Normal Admin + Staff CRM mutations (create/update/delete across multiple modules) — NO manual Sync button!
    await h.syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_c_1',
      idempotencyKey: 'op_c_1',
      actorUid: adminUid,
      actorName: 'Admin',
      module: 'contacts',
      recordId: 'ct_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'ct_1', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@acme.test', ownerUid: adminUid },
      clientCreatedAt: h.getClockIso(),
    });
    await h.syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_c_2',
      idempotencyKey: 'op_c_2',
      actorUid: adminUid,
      actorName: 'Admin',
      module: 'contacts',
      recordId: 'ct_1',
      opType: 'update',
      baseRevision: 1,
      payload: { id: 'ct_1', firstName: 'Ada', lastName: 'Byron', email: 'ada@acme.test', ownerUid: adminUid },
      clientCreatedAt: h.getClockIso(),
    });
    await h.syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_d_1',
      idempotencyKey: 'op_d_1',
      actorUid: staffUid,
      actorName: 'Staff',
      module: 'deals',
      recordId: 'dl_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'dl_1', title: 'Enterprise Renewal', value: 12000, stage: 'qualified', ownerUid: staffUid },
      clientCreatedAt: h.getClockIso(),
    });
    await h.syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_q_1',
      idempotencyKey: 'op_q_1',
      actorUid: adminUid,
      actorName: 'Admin',
      module: 'quotes',
      recordId: 'qt_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'qt_1', title: 'Q4 Proposal', ownerUid: adminUid },
      clientCreatedAt: h.getClockIso(),
    });
    await h.syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_q_del',
      idempotencyKey: 'op_q_del',
      actorUid: adminUid,
      actorName: 'Admin',
      module: 'quotes',
      recordId: 'qt_1',
      opType: 'delete',
      baseRevision: 1,
      payload: { id: 'qt_1', title: 'Q4 Proposal', ownerUid: adminUid },
      clientCreatedAt: h.getClockIso(),
    });

    // Background scheduler runs automatically (NO manual sync endpoint invoked)
    const results1 = await h.engine.runPendingSyncCycle();
    expect(results1).toHaveLength(1);
    expect(results1[0].failedCollections).toEqual([]);
    expect(results1[0].synced).toBe(true);
    expect(results1[0].syncedOpsCount).toBe(5);

    // Trash Admin's Contacts folder to prove automatic background folder repair on next mutation
    const contactsCol = await h.repository.getCollectionSync(wsId, adminUid, 'contacts');
    expect(contactsCol?.collectionFolderId).toBeTruthy();
    const oldContactsFolderId = contactsCol!.collectionFolderId!;
    h.drive.nodes.get(oldContactsFolderId)!.trashed = true;

    await h.syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_c_3',
      idempotencyKey: 'op_c_3',
      actorUid: adminUid,
      actorName: 'Admin',
      module: 'contacts',
      recordId: 'ct_2',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'ct_2', firstName: 'Grace', lastName: 'Hopper', email: 'grace@acme.test', ownerUid: adminUid },
      clientCreatedAt: h.getClockIso(),
    });

    const results2 = await h.engine.runPendingSyncCycle();
    expect(results2[0].failedCollections).toEqual([]);
    expect(results2[0].synced).toBe(true);
    const repairedContactsCol = await h.repository.getCollectionSync(wsId, adminUid, 'contacts');
    expect(repairedContactsCol?.collectionFolderId).toBeTruthy();
    expect(repairedContactsCol?.collectionFolderId).not.toBe(oldContactsFolderId);

    // Backdate last_accepted_change_at to simulate 3h59m elapsed -> MUST NOT release cache
    await h.executor.query(
      `UPDATE sync_workspace_state SET last_accepted_change_at = $2::timestamptz WHERE workspace_id = $1`,
      [wsId, new Date(Date.parse(h.getClockIso()) - (4 * 60 - 1) * 60_000).toISOString()]
    );
    await h.engine.runPendingSyncCycle();
    const before4h = await h.executor.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM sync_records WHERE workspace_id = $1`,
      [wsId]
    );
    expect(Number(before4h.rows[0].cnt)).toBeGreaterThan(0);

    // Backdate to 4h01m elapsed -> MUST release ONLY verified synced PG cache rows
    await h.executor.query(
      `UPDATE sync_workspace_state SET last_accepted_change_at = $2::timestamptz WHERE workspace_id = $1`,
      [wsId, new Date(Date.parse(h.getClockIso()) - (4 * 60 + 1) * 60_000).toISOString()]
    );
    await h.engine.runPendingSyncCycle();

    const after4hOps = await h.executor.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM sync_operations WHERE workspace_id = $1`,
      [wsId]
    );
    const after4hRecs = await h.executor.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM sync_records WHERE workspace_id = $1`,
      [wsId]
    );
    const wsStateAfter = await h.executor.query<{ archival_status: string }>(
      `SELECT archival_status FROM sync_workspace_state WHERE workspace_id = $1`,
      [wsId]
    );
    expect(Number(after4hOps.rows[0].cnt)).toBe(0);
    expect(Number(after4hRecs.rows[0].cnt)).toBe(0);
    expect(wsStateAfter.rows[0].archival_status).toBe('cache_released');

    // User returns -> automatic hydration restores records from Google Drive into PostgreSQL
    const hydration = await h.engine.ensureWorkspaceHydratedFromDrive({
      workspaceId: wsId,
      actorUid: adminUid,
      actorRole: 'company_admin',
    });
    expect(hydration.wasCacheReleased).toBe(true);
    expect(hydration.hydrated).toBe(true);
    expect(hydration.restoredCount).toBeGreaterThanOrEqual(2);

    const restoredRecs = await h.executor.query<{ module: string; record_id: string }>(
      `SELECT module, record_id FROM sync_records WHERE workspace_id = $1 AND is_deleted = FALSE ORDER BY record_id ASC`,
      [wsId]
    );
    expect(restoredRecs.rows.map((r) => r.record_id)).toEqual(
      expect.arrayContaining(['ct_1', 'ct_2', 'dl_1'])
    );
  });

  it('never releases unsynced PostgreSQL records even after more than 4 hours of inactivity', async () => {
    const h = await setup();
    const wsId = 'ws_bg_unsynced';
    const adminUid = 'uid_admin_u';

    await h.provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      accessToken: 'tok_bg',
    });

    await h.syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_unsynced_1',
      idempotencyKey: 'op_unsynced_1',
      actorUid: adminUid,
      actorName: 'Admin',
      module: 'contacts',
      recordId: 'ct_keep',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'ct_keep', firstName: 'Keep', lastName: 'Me', email: 'keep@acme.test', ownerUid: adminUid },
      clientCreatedAt: h.getClockIso(),
    });

    // Simulate 10 hours elapsed without sync verification
    await h.executor.query(
      `UPDATE sync_workspace_state SET last_accepted_change_at = $2::timestamptz WHERE workspace_id = $1`,
      [wsId, new Date(Date.parse(h.getClockIso()) - 10 * 60 * 60_000).toISOString()]
    );

    const release = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(release.released).toBe(false);
    expect(release.releasedOpsCount).toBe(0);
    expect(release.releasedRecordsCount).toBe(0);

    const stillThere = await h.executor.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM sync_records WHERE workspace_id = $1`,
      [wsId]
    );
    expect(Number(stillThere.rows[0].cnt)).toBe(1);
  });

  it('wires automatic nudgeWorkspaceSync on all write routes and auto-hydration on restore in syncApiRouter.ts', () => {
    const routerSrc = fs.readFileSync('src/lib/syncApiRouter.ts', 'utf8');
    const nudgeCalls = routerSrc.match(/nudgeWorkspaceSync\?\.\(workspaceId\)/g) ?? [];
    expect(nudgeCalls.length).toBeGreaterThanOrEqual(3); // /operations, /operations/batch, /imports/contacts
    expect(routerSrc).toContain('ensureWorkspaceHydratedFromDrive');
  });

  it('does NOT auto-evict verified PG cache rows during runPendingSyncCycle when feature flag is OFF (default)', async () => {
    const prevFlag = process.env.VEYLO_STAGE2_CACHE_EVICTION_ENABLED;
    delete process.env.VEYLO_STAGE2_CACHE_EVICTION_ENABLED;
    try {
      let clockMs = Date.parse('2026-12-31T10:00:00.000Z');
      const db = new PGlite();
      const executor = createPgliteExecutor(db);
      executors.push(executor);
      await runPostgresSyncMigrations(executor);
      const repository = new WorkspaceDriveRepository(executor);
      const syncHub = createPostgresSyncHub(executor);
      const fsStore = createInMemoryDriveIdentityFirestore();
      const identityRegistry = createDriveIdentityRegistry(() => fsStore);
      const drive = createMockDrive();
      const provisioner = createWorkspaceDriveProvisioner({
        repository,
        identityRegistry,
        fetchImpl: drive.fetchImpl,
      });
      const defaultEngine = createStage2DriveSyncEngine({
        executor,
        repository,
        syncHub,
        identityRegistry,
        getAccessToken: async () => ({ accessToken: 'tok_bg', email: 'admin@company.test' }),
        fetchImpl: drive.fetchImpl,
        nowMs: () => clockMs,
      });
      expect(defaultEngine.getSchedulerTelemetry().autoCacheEvictionEnabled).toBe(false);

      const wsId = 'ws_flag_off';
      const adminUid = 'uid_admin_off';
      await provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: wsId,
        adminUid,
        accessToken: 'tok_bg',
      });
      await syncHub.commitOperation({
        workspaceId: wsId,
        operationId: 'op_flag_off_1',
        idempotencyKey: 'op_flag_off_1',
        actorUid: adminUid,
        actorName: 'Admin',
        module: 'contacts',
        recordId: 'ct_flag_off',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'ct_flag_off', firstName: 'Safe', lastName: 'Flag', ownerUid: adminUid },
        clientCreatedAt: new Date(clockMs).toISOString(),
      });
      await defaultEngine.runPendingSyncCycle();

      // Advance well past 4 hours idle and run background cycle again
      clockMs += 6 * 60 * 60_000;
      await defaultEngine.runPendingSyncCycle();

      const kept = await executor.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM sync_records WHERE workspace_id = $1`,
        [wsId]
      );
      expect(Number(kept.rows[0].cnt)).toBe(1);
    } finally {
      if (prevFlag !== undefined) process.env.VEYLO_STAGE2_CACHE_EVICTION_ENABLED = prevFlag;
    }
  });

  it('classifies actual checkDbEligibility skip reasons as benign (no error telemetry) while surfacing real Drive verification failures', async () => {
    const h = await setup();
    const wsId = 'ws_benign_skip';
    const adminUid = 'uid_admin_benign';

    await h.provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      accessToken: 'tok_bg',
    });
    await h.syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_benign_1',
      idempotencyKey: 'op_benign_1',
      actorUid: adminUid,
      actorName: 'Admin',
      module: 'contacts',
      recordId: 'ct_benign_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'ct_benign_1', firstName: 'Grace', lastName: 'Hopper', ownerUid: adminUid },
      clientCreatedAt: h.getClockIso(),
    });
    await h.engine.runPendingSyncCycle();

    // Simulate race where listWorkspacesEligibleForCacheRelease selects wsId,
    // then restoration cooldown makes releaseInactiveSyncedCache skip benignly.
    h.advanceClockMs(60_000);
    await h.executor.query(
      `UPDATE sync_workspace_state
       SET last_accepted_change_at = $2::timestamptz,
           last_hydrated_at = $3::timestamptz
       WHERE workspace_id = $1`,
      [
        wsId,
        new Date(Date.parse(h.getClockIso()) - 5 * 60 * 60_000).toISOString(),
        h.getClockIso(),
      ]
    );
    const listSpy = vi
      .spyOn(h.engine, 'listWorkspacesEligibleForCacheRelease')
      .mockResolvedValueOnce([wsId]);
    const directSkip = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(directSkip.released).toBe(false);
    expect(directSkip.reason).toBe('restoration_cooldown_active');

    await h.engine.runPendingSyncCycle();
    listSpy.mockRestore();

    expect(h.engine.getSchedulerTelemetry().lastCacheReleaseErrorCode).toBeNull();
    expect(h.engine.getSchedulerTelemetry().lastCacheReleaseFailedAt).toBeNull();

    // Now trash the Drive Parquet snapshot, age workspace past 4h, and verify real failure IS surfaced
    const col = await h.repository.getCollectionSync(wsId, adminUid, 'contacts');
    expect(col?.latestSnapshotFileId).toBeTruthy();
    h.drive.nodes.get(col!.latestSnapshotFileId!)!.trashed = true;

    await h.executor.query(
      `UPDATE sync_workspace_state
       SET last_accepted_change_at = $2::timestamptz,
           last_hydrated_at = NULL
       WHERE workspace_id = $1`,
      [wsId, new Date(Date.parse(h.getClockIso()) - (4 * 60 + 5) * 60_000).toISOString()]
    );

    await h.engine.runPendingSyncCycle();
    expect(h.engine.getSchedulerTelemetry().lastCacheReleaseErrorCode).toBe(
      'DRIVE_FILE_MISSING_OR_TRASHED'
    );
    expect(h.engine.getSchedulerTelemetry().lastCacheReleaseFailedAt).toBeTruthy();

    const kept = await h.executor.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM sync_records WHERE workspace_id = $1`,
      [wsId]
    );
    expect(Number(kept.rows[0].cnt)).toBe(1);
  });
});
