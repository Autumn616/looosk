import fs from 'node:fs';
import express from 'express';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DRIVE_FOLDER_MIME_TYPE,
  createDriveIdentityRegistry,
  createInMemoryDriveIdentityFirestore,
} from '../../src/lib/driveIdentityRegistry.ts';
import {
  DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES,
  resolveDrivePersistenceIdleConfig,
} from '../../src/lib/drivePersistenceConfig.ts';
import {
  getPostgresMigrationStatus,
  runPostgresSyncMigrations,
} from '../../src/lib/postgresMigrations.ts';
import { createPgliteExecutor, type PostgresExecutor } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { createCloudArchiveEngine } from '../../src/lib/cloudArchiveEngine.ts';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter.ts';
import { createSyncSseBroker } from '../../src/lib/syncSseBroker.ts';
import {
  createStage2DriveSyncEngine,
  type Stage2DriveSyncEngine,
  type WorkspaceHydrationResult,
} from '../../src/lib/stage2DriveSyncEngine.ts';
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
  let manifestDownloads = 0;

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
      if (node.name === 'manifest.json') manifestDownloads += 1;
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

  return {
    nodes,
    fetchImpl,
    getManifestDownloads: () => manifestDownloads,
    resetManifestDownloads: () => {
      manifestDownloads = 0;
    },
  };
}

const executors: PostgresExecutor[] = [];
afterEach(async () => {
  while (executors.length > 0) {
    const ex = executors.pop();
    if (ex) await ex.drain().catch(() => undefined);
  }
});

async function setupWorkspaceHarness(options?: { idleCacheReleaseMs?: number }) {
  let clockMs = Date.parse('2026-12-31T10:00:00.000Z');
  const db = new PGlite();
  const executor = createPgliteExecutor(db);
  executors.push(executor);
  await runPostgresSyncMigrations(executor);
  const repository = new WorkspaceDriveRepository(executor);
  const syncHub = createPostgresSyncHub(executor, { nowMs: () => clockMs });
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
    getAccessToken: async () => ({ accessToken: 'tok_rem', email: 'admin@company.test' }),
    fetchImpl: drive.fetchImpl,
    nowMs: () => clockMs,
    idleCacheReleaseMs: options?.idleCacheReleaseMs,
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
    getClockMs: () => clockMs,
    getClockIso: () => new Date(clockMs).toISOString(),
    advanceClockMs: (ms: number) => {
      clockMs += ms;
    },
  };
}

async function seedAdminAndStaffWorkspace(
  h: Awaited<ReturnType<typeof setupWorkspaceHarness>>,
  wsId = 'ws_rem_1',
  adminUid = 'uid_admin_1',
  staffAUid = 'uid_staff_a',
  staffBUid = 'uid_staff_b'
) {
  await h.provisioner.provisionWorkspaceRootAndAdmin({
    workspaceId: wsId,
    adminUid,
    googleAccountId: 'admin@company.test',
    accessToken: 'tok_rem',
  });
  await h.provisioner.provisionMemberFolder({
    workspaceId: wsId,
    userId: staffAUid,
    role: 'company_staff',
    accessToken: 'tok_rem',
  });
  await h.provisioner.provisionMemberFolder({
    workspaceId: wsId,
    userId: staffBUid,
    role: 'company_staff',
    accessToken: 'tok_rem',
  });

  // Admin contact (visible to Admin) + Admin-only workspace settings singleton
  await h.syncHub.commitOperation({
    workspaceId: wsId,
    operationId: 'op_admin_ws',
    idempotencyKey: 'op_admin_ws',
    actorUid: adminUid,
    actorName: 'Admin',
    module: 'teamSettings',
    recordId: wsId,
    opType: 'create',
    baseRevision: 0,
    payload: { id: wsId, staffVisibilityMode: 'assigned', ownerUid: adminUid },
    clientCreatedAt: h.getClockIso(),
  });
  await h.syncHub.commitOperation({
    workspaceId: wsId,
    operationId: 'op_admin_ct',
    idempotencyKey: 'op_admin_ct',
    actorUid: adminUid,
    actorName: 'Admin',
    module: 'contacts',
    recordId: 'ct_admin_private',
    opType: 'create',
    baseRevision: 0,
    payload: { id: 'ct_admin_private', firstName: 'Admin', lastName: 'Secret', ownerId: adminUid, ownerUid: adminUid },
    clientCreatedAt: h.getClockIso(),
  });
  // Staff A deal
  await h.syncHub.commitOperation({
    workspaceId: wsId,
    operationId: 'op_staff_a_dl',
    idempotencyKey: 'op_staff_a_dl',
    actorUid: staffAUid,
    actorName: 'Staff A',
    module: 'deals',
    recordId: 'dl_staff_a',
    opType: 'create',
    baseRevision: 0,
    payload: { id: 'dl_staff_a', title: 'Staff A Deal', value: 5000, ownerId: staffAUid, ownerUid: staffAUid },
    clientCreatedAt: h.getClockIso(),
  });
  // Staff B contact (private to Staff B & Admin)
  await h.syncHub.commitOperation({
    workspaceId: wsId,
    operationId: 'op_staff_b_ct',
    idempotencyKey: 'op_staff_b_ct',
    actorUid: staffBUid,
    actorName: 'Staff B',
    module: 'contacts',
    recordId: 'ct_staff_b_private',
    opType: 'create',
    baseRevision: 0,
    payload: { id: 'ct_staff_b_private', firstName: 'StaffB', lastName: 'Private', ownerId: staffBUid, ownerUid: staffBUid },
    clientCreatedAt: h.getClockIso(),
  });

  const syncRes = await h.engine.syncWorkspaceNow({ workspaceId: wsId });
  expect(syncRes.synced).toBe(true);
  expect(syncRes.failedCollections).toEqual([]);
  return { wsId, adminUid, staffAUid, staffBUid };
}

describe('Stage 2 Remediation — Migration, Complete Collection Verification, Idle Cooldown & Scoped Restoration', () => {
  it('applies additive migration 010 idempotently with restoration tracking table and cooldown columns', async () => {
    const h = await setupWorkspaceHarness();
    const secondRun = await runPostgresSyncMigrations(h.executor);
    expect(secondRun.appliedVersions).toEqual([]);
    const status = await getPostgresMigrationStatus(h.executor);
    expect(status.currentVersion).toBeGreaterThanOrEqual(10);
    expect(status.upToDate).toBe(true);
    expect(status.missingTables).toEqual([]);
  });

  it('blocks cache release if ANY collection is missing a snapshot, pending, syncing, failed, unverified, behind watermark, has synthetic ID, or has missing/trashed Drive file', async () => {
    const h = await setupWorkspaceHarness();
    const { wsId, adminUid, staffAUid } = await seedAdminAndStaffWorkspace(h);
    // Advance genuinely past 4 hours
    h.advanceClockMs(4 * 60 * 60_000 + 60_000);

    // 1. One collection missing a snapshot row
    await h.executor.query(
      `UPDATE workspace_drive_collection_sync
       SET latest_snapshot_file_id = NULL
       WHERE workspace_id = $1 AND owner_uid = $2 AND collection_name = 'deals'`,
      [wsId, staffAUid]
    );
    let r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);
    expect(r.reason).toBe('unverified_collections_present');
    expect(r.unverifiedCollections).toContain(`${staffAUid}::deals`);

    // Restore valid ID by reading from saved drive node
    const dealsNode = Array.from(h.drive.nodes.values()).find(
      (n) => n.name.endsWith('.parquet') && n.appProperties?.veyloOwnerUid === staffAUid
    )!;
    expect(dealsNode).toBeTruthy();

    // 2. One collection has pending status
    await h.executor.query(
      `UPDATE workspace_drive_collection_sync
       SET latest_snapshot_file_id = $3, sync_status = 'pending'
       WHERE workspace_id = $1 AND owner_uid = $2 AND collection_name = 'deals'`,
      [wsId, staffAUid, dealsNode.id]
    );
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);
    expect(r.reason).toBe('unverified_collections_present');

    // 3. One collection has syncing status
    await h.executor.query(
      `UPDATE workspace_drive_collection_sync
       SET sync_status = 'syncing'
       WHERE workspace_id = $1 AND owner_uid = $2 AND collection_name = 'deals'`,
      [wsId, staffAUid]
    );
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);

    // 4. One collection has failed status
    await h.executor.query(
      `UPDATE workspace_drive_collection_sync
       SET sync_status = 'failed'
       WHERE workspace_id = $1 AND owner_uid = $2 AND collection_name = 'deals'`,
      [wsId, staffAUid]
    );
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);

    // 5. One collection has unverified timestamp
    await h.executor.query(
      `UPDATE workspace_drive_collection_sync
       SET sync_status = 'synced', last_verified_at = NULL
       WHERE workspace_id = $1 AND owner_uid = $2 AND collection_name = 'deals'`,
      [wsId, staffAUid]
    );
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);

    // 6. Collection watermark behind accepted record seq
    const realVerifiedAt = h.getClockIso();
    await h.executor.query(
      `UPDATE workspace_drive_collection_sync
       SET last_verified_at = $3::timestamptz, last_synced_seq = 0
       WHERE workspace_id = $1 AND owner_uid = $2 AND collection_name = 'deals'`,
      [wsId, staffAUid, realVerifiedAt]
    );
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);

    // 7. Synthetic / non-canonical Drive file ID rejected
    const wsStateBefore = await h.executor.query<{ drive_last_synced_seq: string | number }>(
      `SELECT drive_last_synced_seq FROM sync_workspace_state WHERE workspace_id = $1`,
      [wsId]
    );
    const maxSeq = Number(wsStateBefore.rows[0].drive_last_synced_seq);
    await h.executor.query(
      `UPDATE workspace_drive_collection_sync
       SET last_synced_seq = $3, latest_snapshot_file_id = 'fake_snap_id'
       WHERE workspace_id = $1 AND owner_uid = $2 AND collection_name = 'deals'`,
      [wsId, staffAUid, maxSeq]
    );
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);
    expect(r.reason).toBe('unverified_collections_present');

    // 8. Drive snapshot file trashed -> blocked!
    await h.executor.query(
      `UPDATE workspace_drive_collection_sync
       SET latest_snapshot_file_id = $3
       WHERE workspace_id = $1 AND owner_uid = $2 AND collection_name = 'deals'`,
      [wsId, staffAUid, dealsNode.id]
    );
    dealsNode.trashed = true;
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);
    expect(r.reason).toBe('drive_file_missing_or_trashed');

    // 9. Restore Drive file, corrupt manifest checksum -> blocked!
    dealsNode.trashed = false;
    const dealsCol = await h.repository.getCollectionSync(wsId, staffAUid, 'deals');
    const manifestNode = h.drive.nodes.get(dealsCol!.manifestFileId!)!;
    const origManifestBytes = Buffer.from(manifestNode.bytes!);
    manifestNode.bytes = Buffer.from(JSON.stringify({ tampered: true }), 'utf8');
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);
    expect(r.reason).toBe('manifest_verification_failed');
    manifestNode.bytes = origManifestBytes;

    // 10. One collection has pending/syncing/failed/unverified operation row -> blocked!
    await h.executor.query(
      `UPDATE sync_operations
       SET drive_sync_status = 'failed'
       WHERE workspace_id = $1 AND operation_id = 'op_admin_ct'`,
      [wsId]
    );
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);
    expect(r.reason).toBe('unsynced_operations_present');

    // 11. Restore op to synced, verify missing collection metadata blocks release
    await h.executor.query(
      `UPDATE sync_operations
       SET drive_sync_status = 'synced'
       WHERE workspace_id = $1 AND operation_id = 'op_admin_ct'`,
      [wsId]
    );
    await h.executor.query(
      `INSERT INTO sync_records (workspace_id, module, record_id, current_revision, owner_uid, data_json, field_revisions_json, is_deleted, last_seq_no, last_operation_id)
       VALUES ($1, 'quotes', 'qt_orphan', 1, $2, '{}'::jsonb, '{}'::jsonb, FALSE, 1, 'op_orphan')`,
      [wsId, adminUid]
    );
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);
    expect(r.reason).toBe('missing_required_collection_snapshot');
    await h.executor.query(`DELETE FROM sync_records WHERE workspace_id = $1 AND record_id = 'qt_orphan'`, [wsId]);

    // 12. Newer-than-watermark row intact & blocks release
    await h.executor.query(
      `INSERT INTO sync_records (workspace_id, module, record_id, current_revision, owner_uid, data_json, field_revisions_json, is_deleted, last_seq_no, last_operation_id)
       VALUES ($1, 'contacts', 'ct_newer', 1, $2, '{}'::jsonb, '{}'::jsonb, FALSE, $3, 'op_newer')`,
      [wsId, adminUid, maxSeq + 5]
    );
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);
    expect(r.reason).toBe('records_newer_than_watermark');
    await h.executor.query(`DELETE FROM sync_records WHERE workspace_id = $1 AND record_id = 'ct_newer'`, [wsId]);

    // 13. ALL required collections verified -> eligible cache release proceeds cleanly!
    const okRelease = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(okRelease.released).toBe(true);
    expect(okRelease.verifiedCollectionsCount).toBe(4);
    expect(okRelease.releasedOpsCount).toBe(4);
    expect(okRelease.releasedRecordsCount).toBe(4);
  });

  it('enforces post-restoration cooldown without forging last_accepted_change_at or re-releasing immediately on scheduler poll', async () => {
    expect(DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES).toBe(240);
    expect(resolveDrivePersistenceIdleConfig({ VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES: '5' }).idleMs).toBe(5 * 60_000);

    // Use a short configurable threshold (5 min) for fast exact timing verification
    const h = await setupWorkspaceHarness({ idleCacheReleaseMs: 5 * 60_000 });
    const { wsId, adminUid } = await seedAdminAndStaffWorkspace(h, 'ws_cooldown');

    const initialState = await h.executor.query<{ last_accepted_change_at: string }>(
      `SELECT last_accepted_change_at FROM sync_workspace_state WHERE workspace_id = $1`,
      [wsId]
    );
    const originalChangeAt = new Date(initialState.rows[0].last_accepted_change_at).toISOString();

    // Scheduler polling at +2m does NOT reset inactivity clock
    h.advanceClockMs(2 * 60_000);
    await h.engine.runPendingSyncCycle();
    let st = await h.executor.query<{ archival_status: string; last_accepted_change_at: string }>(
      `SELECT archival_status, last_accepted_change_at FROM sync_workspace_state WHERE workspace_id = $1`,
      [wsId]
    );
    expect(st.rows[0].archival_status).toBe('idle');
    expect(new Date(st.rows[0].last_accepted_change_at).toISOString()).toBe(originalChangeAt);

    // At +6m total (past 5m threshold), cache releases!
    h.advanceClockMs(4 * 60_000);
    await h.engine.runPendingSyncCycle();
    st = await h.executor.query<{ archival_status: string; last_accepted_change_at: string }>(
      `SELECT archival_status, last_accepted_change_at FROM sync_workspace_state WHERE workspace_id = $1`,
      [wsId]
    );
    expect(st.rows[0].archival_status).toBe('cache_released');

    // Admin returns -> full hydration succeeds WITHOUT faking last_accepted_change_at
    const hydration = await h.engine.ensureWorkspaceHydratedFromDrive({
      workspaceId: wsId,
      actorUid: adminUid,
      actorRole: 'company_admin',
    });
    expect(hydration.hydrated).toBe(true);
    expect(hydration.workspaceHydrationComplete).toBe(true);
    expect(hydration.hydrationStatus).toBe('complete');

    const afterHydrate = await h.executor.query<{
      archival_status: string;
      hydration_status: string;
      last_accepted_change_at: string;
      last_hydrated_at: string | null;
    }>(
      `SELECT archival_status, hydration_status, last_accepted_change_at, last_hydrated_at
       FROM sync_workspace_state WHERE workspace_id = $1`,
      [wsId]
    );
    expect(afterHydrate.rows[0].archival_status).toBe('idle');
    expect(afterHydrate.rows[0].hydration_status).toBe('complete');
    expect(new Date(afterHydrate.rows[0].last_accepted_change_at).toISOString()).toBe(originalChangeAt);
    expect(afterHydrate.rows[0].last_hydrated_at).toBeTruthy();

    // Immediately running scheduler ticks MUST NOT release cache again (cooldown active!)
    await h.engine.runPendingSyncCycle();
    const blocked = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(blocked.released).toBe(false);
    expect(blocked.reason).toBe('restoration_cooldown_active');

    // Advance 3m (still inside 5m cooldown) -> still retained
    h.advanceClockMs(3 * 60_000);
    await h.engine.runPendingSyncCycle();
    const stillIdle = await h.executor.query<{ archival_status: string }>(
      `SELECT archival_status FROM sync_workspace_state WHERE workspace_id = $1`,
      [wsId]
    );
    expect(stillIdle.rows[0].archival_status).toBe('idle');

    // Genuine user write resets inactivity clock even further
    await h.syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_genuine_after_restore',
      idempotencyKey: 'op_genuine_after_restore',
      actorUid: adminUid,
      actorName: 'Admin',
      module: 'contacts',
      recordId: 'ct_new_post_restore',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'ct_new_post_restore', firstName: 'Fresh', lastName: 'Lead', ownerId: adminUid, ownerUid: adminUid },
      clientCreatedAt: h.getClockIso(),
    });
    const syncAfterWrite = await h.engine.syncWorkspaceNow({ workspaceId: wsId });
    expect(syncAfterWrite.synced).toBe(true);

    // Advance 3m (past old hydration cooldown of 5m, but only 3m since genuine write!) -> MUST stay idle
    h.advanceClockMs(3 * 60_000);
    await h.engine.runPendingSyncCycle();
    const retainedAfterWrite = await h.executor.query<{ archival_status: string }>(
      `SELECT archival_status FROM sync_workspace_state WHERE workspace_id = $1`,
      [wsId]
    );
    expect(retainedAfterWrite.rows[0].archival_status).toBe('idle');
  });

  it('handles Staff-first restoration as partial (never marking workspace complete or leaking private data), then completes cleanly when Admin returns', async () => {
    const h = await setupWorkspaceHarness();
    const { wsId, adminUid, staffAUid, staffBUid } = await seedAdminAndStaffWorkspace(h, 'ws_staff_first');

    h.advanceClockMs(4 * 60 * 60_000 + 60_000);
    const released = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(released.released).toBe(true);

    // Staff A returns FIRST
    const staffAHydrate = await h.engine.ensureWorkspaceHydratedFromDrive({
      workspaceId: wsId,
      actorUid: staffAUid,
      actorRole: 'company_staff',
    });
    expect(staffAHydrate.wasCacheReleased).toBe(true);
    expect(staffAHydrate.hydrated).toBe(true);
    expect(staffAHydrate.scope).toBe('member_and_shared');
    expect(staffAHydrate.workspaceHydrationComplete).toBe(false);
    expect(staffAHydrate.hydrationStatus).toBe('partial');
    expect(staffAHydrate.pendingTasksCount).toBe(3); // admin teamSettings + admin contacts + staff B contacts

    // DB MUST contain ONLY Staff A's deal — ZERO Admin-only or Staff B records!
    const recsAfterStaffA = await h.executor.query<{ module: string; record_id: string }>(
      `SELECT module, record_id FROM sync_records WHERE workspace_id = $1 ORDER BY record_id ASC`,
      [wsId]
    );
    expect(recsAfterStaffA.rows).toEqual([{ module: 'deals', record_id: 'dl_staff_a' }]);

    // Workspace state MUST remain cache_released + partial (NOT idle/complete!)
    const stateMid = await h.executor.query<{ archival_status: string; hydration_status: string }>(
      `SELECT archival_status, hydration_status FROM sync_workspace_state WHERE workspace_id = $1`,
      [wsId]
    );
    expect(stateMid.rows[0]).toEqual({ archival_status: 'cache_released', hydration_status: 'partial' });

    // Staff A returning a second time skips redundant manifest downloads
    h.drive.resetManifestDownloads();
    const staffARepeat = await h.engine.ensureWorkspaceHydratedFromDrive({
      workspaceId: wsId,
      actorUid: staffAUid,
      actorRole: 'company_staff',
    });
    expect(staffARepeat.hydrated).toBe(true);
    expect(staffARepeat.workspaceHydrationComplete).toBe(false);
    expect(h.drive.getManifestDownloads()).toBe(0);

    // Admin returns -> full workspace hydration restores ALL remaining collections and marks workspace complete!
    const adminHydrate = await h.engine.ensureWorkspaceHydratedFromDrive({
      workspaceId: wsId,
      actorUid: adminUid,
      actorRole: 'company_admin',
    });
    expect(adminHydrate.hydrated).toBe(true);
    expect(adminHydrate.scope).toBe('workspace');
    expect(adminHydrate.workspaceHydrationComplete).toBe(true);
    expect(adminHydrate.hydrationStatus).toBe('complete');
    expect(adminHydrate.pendingTasksCount).toBe(0);
    expect(adminHydrate.failedTasksCount).toBe(0);

    const recsAfterAdmin = await h.executor.query<{ record_id: string }>(
      `SELECT record_id FROM sync_records WHERE workspace_id = $1 ORDER BY record_id ASC`,
      [wsId]
    );
    expect(recsAfterAdmin.rows.map((r) => r.record_id)).toEqual([
      'ct_admin_private',
      'ct_staff_b_private',
      'dl_staff_a',
      wsId,
    ]);

    const taskStatuses = await h.executor.query<{ owner_uid: string; status: string }>(
      `SELECT owner_uid, status FROM workspace_drive_restoration_tasks WHERE workspace_id = $1`,
      [wsId]
    );
    expect(taskStatuses.rows.every((t) => t.status === 'restored')).toBe(true);
    expect(taskStatuses.rows.some((t) => t.owner_uid === staffBUid)).toBe(true);
  });

  it('fails closed on missing Drive files during restoration (never marking complete or returning empty success)', async () => {
    const h = await setupWorkspaceHarness();
    const { wsId, adminUid } = await seedAdminAndStaffWorkspace(h, 'ws_missing_on_restore');
    h.advanceClockMs(4 * 60 * 60_000 + 60_000);
    const released = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(released.released).toBe(true);

    // Trash Admin's contacts snapshot AFTER release
    const col = await h.repository.getCollectionSync(wsId, adminUid, 'contacts');
    h.drive.nodes.get(col!.latestSnapshotFileId!)!.trashed = true;

    const failedHydrate = await h.engine.ensureWorkspaceHydratedFromDrive({
      workspaceId: wsId,
      actorUid: adminUid,
      actorRole: 'company_admin',
    });
    expect(failedHydrate.wasCacheReleased).toBe(true);
    expect(failedHydrate.hydrated).toBe(false);
    expect(failedHydrate.workspaceHydrationComplete).toBe(false);
    expect(failedHydrate.hydrationStatus).toBe('failed');
    expect(failedHydrate.errorCode).toBeTruthy();

    const st = await h.executor.query<{ archival_status: string; hydration_status: string }>(
      `SELECT archival_status, hydration_status FROM sync_workspace_state WHERE workspace_id = $1`,
      [wsId]
    );
    expect(st.rows[0].archival_status).toBe('cache_released');
    expect(st.rows[0].hydration_status).toBe('failed');
  });

  it('blocks cache release when a collection is missing from ALL THREE of collection_sync, sync_records, and sync_operations but exists in secondary registries', async () => {
    const h = await setupWorkspaceHarness();
    const { wsId, adminUid } = await seedAdminAndStaffWorkspace(h, 'ws_missing_all_three');
    h.advanceClockMs(4 * 60 * 60_000 + 60_000);

    // 1. Present ONLY in workspace_drive_files
    await h.executor.query(
      `INSERT INTO workspace_drive_files (
         workspace_id, owner_uid, parent_folder_id, subfolder_kind,
         drive_file_id, original_filename, source_category, is_shared
       ) VALUES ($1, $2, 'drv_fld_parent', 'crm', 'drv_manifest_ghost', 'manifest.json', 'crm_manifest_campaigns', FALSE)`,
      [wsId, adminUid]
    );
    let r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);
    expect(r.reason).toBe('missing_required_collection_snapshot');
    expect(r.missingCollections).toContain(`${adminUid}::campaigns`);
    await h.executor.query(
      `DELETE FROM workspace_drive_files WHERE workspace_id = $1 AND drive_file_id = 'drv_manifest_ghost'`,
      [wsId]
    );

    // 2. Present ONLY in workspace_drive_restoration_tasks
    await h.executor.query(
      `INSERT INTO workspace_drive_restoration_tasks (
         workspace_id, owner_uid, collection_name, status
       ) VALUES ($1, $2, 'quotes', 'pending')`,
      [wsId, adminUid]
    );
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);
    expect(r.reason).toBe('missing_required_collection_snapshot');
    expect(r.missingCollections).toContain(`${adminUid}::quotes`);
    await h.executor.query(
      `DELETE FROM workspace_drive_restoration_tasks WHERE workspace_id = $1 AND collection_name = 'quotes'`,
      [wsId]
    );

    // 3. Present ONLY in workspace_drive_folder_identities
    await h.executor.query(
      `INSERT INTO workspace_drive_folder_identities (
         workspace_id, folder_key, owner_uid, folder_type, drive_folder_id, folder_name
       ) VALUES ($1, $2, $3, 'crm_collection', 'drv_fld_ghost_pg', 'Activities')`,
      [wsId, `member:${adminUid}:crm:activities`, adminUid]
    );
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);
    expect(r.reason).toBe('missing_required_collection_snapshot');
    expect(r.missingCollections).toContain(`${adminUid}::activities`);
    await h.executor.query(
      `DELETE FROM workspace_drive_folder_identities WHERE workspace_id = $1 AND drive_folder_id = 'drv_fld_ghost_pg'`,
      [wsId]
    );

    // 4. Present ONLY in authoritative Firestore drive_folders registry
    await h.identityRegistry.recordFolderIdentity({
      workspaceId: wsId,
      ownerUid: adminUid,
      folderKey: `member:${adminUid}:crm:tasks`,
      folderType: 'crm_collection',
      driveFolderId: 'drv_fld_ghost_fs',
      folderName: 'Tasks',
    });
    r = await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId });
    expect(r.released).toBe(false);
    expect(r.reason).toBe('missing_required_collection_snapshot');
    expect(r.missingCollections).toContain(`${adminUid}::tasks`);
  });

  it('isolates Staff A and Staff B during sequential partial restorations until Admin completes the workspace', async () => {
    const h = await setupWorkspaceHarness();
    const { wsId, adminUid, staffAUid, staffBUid } = await seedAdminAndStaffWorkspace(h, 'ws_two_staff_seq');
    h.advanceClockMs(4 * 60 * 60_000 + 60_000);
    expect((await h.engine.releaseInactiveSyncedCache({ workspaceId: wsId })).released).toBe(true);

    // Staff A returns -> restores only Staff A's deal
    const hA = await h.engine.ensureWorkspaceHydratedFromDrive({
      workspaceId: wsId,
      actorUid: staffAUid,
      actorRole: 'company_staff',
    });
    expect(hA.workspaceHydrationComplete).toBe(false);
    expect(hA.hydrationStatus).toBe('partial');

    // Staff B returns -> restores only Staff B's contact; workspace MUST still be partial
    const hB = await h.engine.ensureWorkspaceHydratedFromDrive({
      workspaceId: wsId,
      actorUid: staffBUid,
      actorRole: 'company_staff',
    });
    expect(hB.hydrated).toBe(true);
    expect(hB.scope).toBe('member_and_shared');
    expect(hB.workspaceHydrationComplete).toBe(false);
    expect(hB.hydrationStatus).toBe('partial');
    expect(hB.pendingTasksCount).toBe(2); // Admin teamSettings + Admin contacts still pending

    const dbRecsAfterBothStaff = await h.executor.query<{ record_id: string }>(
      `SELECT record_id FROM sync_records WHERE workspace_id = $1 ORDER BY record_id ASC`,
      [wsId]
    );
    expect(dbRecsAfterBothStaff.rows.map((x) => x.record_id)).toEqual(['ct_staff_b_private', 'dl_staff_a']);

    // Admin completes remaining tasks
    const hAdmin = await h.engine.ensureWorkspaceHydratedFromDrive({
      workspaceId: wsId,
      actorUid: adminUid,
      actorRole: 'company_admin',
    });
    expect(hAdmin.workspaceHydrationComplete).toBe(true);
    expect(hAdmin.hydrationStatus).toBe('complete');
    expect(hAdmin.pendingTasksCount).toBe(0);
  });
});

describe('Stage 2 Remediation — Concurrent Restore Coordination, Conflict Nudge & UI Preservation', () => {
  it('deduplicates concurrent same-workspace hydrations, prevents auth leakage, cleans up failures for retry, and isolates different workspaces', async () => {
    const db = new PGlite();
    const executor = createPgliteExecutor(db);
    executors.push(executor);
    await runPostgresSyncMigrations(executor);
    const syncHub = createPostgresSyncHub(executor);
    const sseBroker = createSyncSseBroker();
    const archiveEngine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: {
        async resolveActiveCloudConnection() {
          return null;
        },
        async uploadBinaryBuffer() {
          return {};
        },
        async downloadBinaryBuffer() {
          return null;
        },
      },
    });

    const hydrationCalls: Array<{ workspaceId: string; actorUid: string; actorRole?: string }> = [];
    let failNextWs1 = false;

    const mockEngine = {
      async ensureWorkspaceHydratedFromDrive(params: {
        workspaceId: string;
        actorUid: string;
        actorRole?: string;
      }): Promise<WorkspaceHydrationResult> {
        hydrationCalls.push({
          workspaceId: params.workspaceId,
          actorUid: params.actorUid,
          actorRole: params.actorRole,
        });
        await new Promise((r) => setTimeout(r, 40));
        if (params.workspaceId === 'ws_1' && failNextWs1) {
          failNextWs1 = false;
          return {
            wasCacheReleased: true,
            hydrated: false,
            scope: 'workspace',
            workspaceHydrationComplete: false,
            hydrationStatus: 'failed',
            restoredCount: 0,
            pendingTasksCount: 1,
            failedTasksCount: 1,
            errorCode: 'DRIVE_TEMP_ERROR',
            errorMessage: 'Temporary Drive failure.',
          };
        }
        return {
          wasCacheReleased: true,
          hydrated: true,
          scope: params.actorRole === 'company_admin' ? 'workspace' : 'member_and_shared',
          workspaceHydrationComplete: params.actorRole === 'company_admin',
          hydrationStatus: params.actorRole === 'company_admin' ? 'complete' : 'partial',
          restoredCount: 2,
          pendingTasksCount: 0,
          failedTasksCount: 0,
        };
      },
      nudgeWorkspaceSync() {},
    } as unknown as Stage2DriveSyncEngine;

    const app = express();
    app.use(express.json());
    app.use(
      createSyncApiRouter({
        syncHub,
        sseBroker,
        archiveEngine,
        stage2DriveSyncEngine: mockEngine,
        postgresConfigured: true,
        postgresConfigError: null,
        enforcePaidPass: false,
        isValidWorkspaceId: (id) => id.startsWith('ws_'),
        verifyWorkspaceCaller: async (req) => {
          const roleHeader = String(req.headers['x-test-role'] || 'company_admin') as
            | 'company_admin'
            | 'company_staff';
          const uid = String(req.headers['x-test-uid'] || 'uid_admin');
          return {
            caller: { uid, email: `${uid}@test.dev` },
            idToken: 'tok',
            teamCaller: { uid, email: `${uid}@test.dev`, role: roleHeader },
          };
        },
        getEffectivePermissions: async () => ({} as never),
      })
    );

    // 1. Two concurrent Admin requests + 1 Staff request on ws_1 share ONE workspace hydration!
    // And independent ws_2 runs simultaneously without blocking.
    const [rAdmin1, rAdmin2, rStaff, rWs2] = await Promise.all([
      request(app).get('/api/workspaces/ws_1/sync/restore').set('x-test-uid', 'uid_admin').set('x-test-role', 'company_admin'),
      request(app).get('/api/workspaces/ws_1/sync/restore').set('x-test-uid', 'uid_admin').set('x-test-role', 'company_admin'),
      request(app).get('/api/workspaces/ws_1/sync/restore').set('x-test-uid', 'uid_staff').set('x-test-role', 'company_staff'),
      request(app).get('/api/workspaces/ws_2/sync/restore').set('x-test-uid', 'uid_other').set('x-test-role', 'company_admin'),
    ]);
    expect(rAdmin1.status).toBe(200);
    expect(rAdmin2.status).toBe(200);
    expect(rStaff.status).toBe(200);
    expect(rWs2.status).toBe(200);
    expect(hydrationCalls.filter((c) => c.workspaceId === 'ws_1')).toHaveLength(1);
    expect(hydrationCalls.filter((c) => c.workspaceId === 'ws_2')).toHaveLength(1);

    // 2. Failed hydration returns 503 (never empty 200 CRM), cleans up in-flight map, and retry succeeds!
    failNextWs1 = true;
    const failedResp = await request(app)
      .get('/api/workspaces/ws_1/sync/restore')
      .set('x-test-uid', 'uid_admin')
      .set('x-test-role', 'company_admin');
    expect(failedResp.status).toBe(503);
    expect(failedResp.body.code).toBe('DRIVE_TEMP_ERROR');

    const retryResp = await request(app)
      .get('/api/workspaces/ws_1/sync/restore')
      .set('x-test-uid', 'uid_admin')
      .set('x-test-role', 'company_admin');
    expect(retryResp.status).toBe(200);
    expect(retryResp.body.workspaceHydrationComplete).toBe(true);
  });

  it('nudges background sync after successful conflict resolution, skips nudge on failure, and ignores nudge throw', async () => {
    const db = new PGlite();
    const executor = createPgliteExecutor(db);
    executors.push(executor);
    await runPostgresSyncMigrations(executor);
    const syncHub = createPostgresSyncHub(executor);
    const sseBroker = createSyncSseBroker();
    const archiveEngine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: {
        async resolveActiveCloudConnection() {
          return null;
        },
        async uploadBinaryBuffer() {
          return {};
        },
        async downloadBinaryBuffer() {
          return null;
        },
      },
    });

    const nudged: string[] = [];
    let throwOnNudge = false;
    const mockEngine = {
      async ensureWorkspaceHydratedFromDrive(): Promise<WorkspaceHydrationResult> {
        return {
          wasCacheReleased: false,
          hydrated: false,
          scope: 'none',
          workspaceHydrationComplete: true,
          hydrationStatus: 'idle',
          restoredCount: 0,
          pendingTasksCount: 0,
          failedTasksCount: 0,
        };
      },
      nudgeWorkspaceSync(wsId: string) {
        nudged.push(wsId);
        if (throwOnNudge) throw new Error('scheduler unavailable');
      },
    } as unknown as Stage2DriveSyncEngine;

    // Seed a real conflict via stale baseRevision
    await syncHub.commitOperation({
      workspaceId: 'ws_conf',
      operationId: 'op_init',
      idempotencyKey: 'op_init',
      actorUid: 'u_admin',
      actorName: 'Admin',
      module: 'contacts',
      recordId: 'ct_conf',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'ct_conf', firstName: 'A', lastName: 'B' },
      clientCreatedAt: new Date().toISOString(),
    });
    await syncHub.commitOperation({
      workspaceId: 'ws_conf',
      operationId: 'op_v2',
      idempotencyKey: 'op_v2',
      actorUid: 'u_admin',
      actorName: 'Admin',
      module: 'contacts',
      recordId: 'ct_conf',
      opType: 'update',
      baseRevision: 1,
      payload: { id: 'ct_conf', firstName: 'Remote', lastName: 'B' },
      clientCreatedAt: new Date().toISOString(),
    });
    const staleRes = await syncHub.commitOperation({
      workspaceId: 'ws_conf',
      operationId: 'op_stale',
      idempotencyKey: 'op_stale',
      actorUid: 'u_admin',
      actorName: 'Admin',
      module: 'contacts',
      recordId: 'ct_conf',
      opType: 'update',
      baseRevision: 1,
      payload: { id: 'ct_conf', firstName: 'Local', lastName: 'B' },
      clientCreatedAt: new Date().toISOString(),
    });
    expect(staleRes.status).toBe('conflict');
    if (staleRes.status !== 'conflict') throw new Error('Expected conflict result');
    const conflictId = staleRes.conflict.conflictId;
    expect(conflictId).toBeTruthy();

    const app = express();
    app.use(express.json());
    app.use(
      createSyncApiRouter({
        syncHub,
        sseBroker,
        archiveEngine,
        stage2DriveSyncEngine: mockEngine,
        postgresConfigured: true,
        postgresConfigError: null,
        enforcePaidPass: false,
        isValidWorkspaceId: () => true,
        verifyWorkspaceCaller: async () => ({
          caller: { uid: 'u_admin', email: 'admin@test.dev' },
          idToken: 'tok',
          teamCaller: { uid: 'u_admin', email: 'admin@test.dev', role: 'company_admin' },
        }),
        getEffectivePermissions: async () => ({} as never),
      })
    );

    // 1. Non-existent conflict -> 404, MUST NOT nudge
    const missRes = await request(app)
      .post('/api/workspaces/ws_conf/sync/conflicts/no_such_conflict/resolve')
      .send({ strategy: 'keep_local' });
    expect(missRes.status).toBe(404);
    expect(nudged).toEqual([]);

    // 2. Valid conflict resolution -> commits AND nudges background sync (even if nudge throws!)
    throwOnNudge = true;
    const okRes = await request(app)
      .post(`/api/workspaces/ws_conf/sync/conflicts/${conflictId}/resolve`)
      .send({ strategy: 'keep_local' });
    expect(okRes.status).toBe(200);
    expect(okRes.body.ok).toBe(true);
    expect(nudged).toEqual(['ws_conf']);
  });

  it('serializes concurrent Staff-first and Admin /sync/restore calls so Admin completes full hydration without 503 contention', async () => {
    const db = new PGlite();
    const executor = createPgliteExecutor(db);
    executors.push(executor);
    await runPostgresSyncMigrations(executor);
    const syncHub = createPostgresSyncHub(executor);
    const sseBroker = createSyncSseBroker();
    const archiveEngine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: {
        async resolveActiveCloudConnection() {
          return null;
        },
        async uploadBinaryBuffer() {
          return {};
        },
        async downloadBinaryBuffer() {
          return null;
        },
      },
    });

    const callOrder: string[] = [];
    let overlap = false;
    let activeCount = 0;

    const mockEngine = {
      async ensureWorkspaceHydratedFromDrive(params: {
        actorRole?: string;
        actorUid: string;
      }): Promise<WorkspaceHydrationResult> {
        activeCount += 1;
        if (activeCount > 1) overlap = true;
        callOrder.push(`${params.actorRole}:${params.actorUid}`);
        await new Promise((r) => setTimeout(r, 30));
        activeCount -= 1;
        const isAdmin = params.actorRole === 'company_admin';
        return {
          wasCacheReleased: true,
          hydrated: true,
          scope: isAdmin ? 'workspace' : 'member_and_shared',
          workspaceHydrationComplete: isAdmin,
          hydrationStatus: isAdmin ? 'complete' : 'partial',
          restoredCount: 1,
          pendingTasksCount: isAdmin ? 0 : 1,
          failedTasksCount: 0,
        };
      },
      nudgeWorkspaceSync() {},
    } as unknown as Stage2DriveSyncEngine;

    const app = express();
    app.use(express.json());
    app.use(
      createSyncApiRouter({
        syncHub,
        sseBroker,
        archiveEngine,
        stage2DriveSyncEngine: mockEngine,
        postgresConfigured: true,
        postgresConfigError: null,
        enforcePaidPass: false,
        isValidWorkspaceId: () => true,
        verifyWorkspaceCaller: async (req) => {
          const role = String(req.headers['x-test-role'] || 'company_staff') as
            | 'company_admin'
            | 'company_staff';
          const uid = String(req.headers['x-test-uid'] || 'uid_staff');
          return {
            caller: { uid, email: `${uid}@test.dev` },
            idToken: 'tok',
            teamCaller: { uid, email: `${uid}@test.dev`, role },
          };
        },
        getEffectivePermissions: async () => ({} as never),
      })
    );

    const staffPromise = request(app)
      .get('/api/workspaces/ws_race/sync/restore')
      .set('x-test-uid', 'uid_staff')
      .set('x-test-role', 'company_staff');
    await new Promise((r) => setTimeout(r, 5));
    const adminPromise = request(app)
      .get('/api/workspaces/ws_race/sync/restore')
      .set('x-test-uid', 'uid_admin')
      .set('x-test-role', 'company_admin');

    const [staffResp, adminResp] = await Promise.all([staffPromise, adminPromise]);
    expect(staffResp.status).toBe(200);
    expect(staffResp.body.hydrationStatus).toBe('partial');
    expect(staffResp.body.workspaceHydrationComplete).toBe(false);
    expect(adminResp.status).toBe(200);
    expect(adminResp.body.hydrationStatus).toBe('complete');
    expect(adminResp.body.workspaceHydrationComplete).toBe(true);
    expect(overlap).toBe(false);
    expect(callOrder).toEqual(['company_staff:uid_staff', 'company_admin:uid_admin']);
  });

  it('preserves ALL existing manual Sync, Retry, Refresh, Archive, and Sign-out Connect & Sync UI controls', () => {
    const settingsSrc = fs.readFileSync('src/components/SettingsView.tsx', 'utf8');
    const syncControlSrc = fs.readFileSync('src/components/SyncStatusControl.tsx', 'utf8');
    const workspaceSrc = fs.readFileSync('src/components/CrmWorkspace.tsx', 'utf8');

    expect(settingsSrc).toContain('handleSettingsSyncNow');
    expect(settingsSrc).toContain('Sync Now');
    expect(syncControlSrc).toContain('data-testid="sync-retry-btn"');
    expect(syncControlSrc).toContain('data-testid="sync-archive-now-btn"');
    expect(syncControlSrc).toContain('Sync to Drive');
    expect(workspaceSrc).toContain('data-testid="signout-connect-sync-btn"');
    expect(workspaceSrc).toContain('Connect &amp; Sync Now');
  });
});
