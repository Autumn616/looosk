import crypto from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  DRIVE_FOLDER_MIME,
} from '../../src/lib/driveFolderRegistry.ts';
import {
  createDriveIdentityRegistry,
  createInMemoryDriveIdentityFirestore,
} from '../../src/lib/driveIdentityRegistry.ts';
import { isParquetBuffer, readParquetTable } from '../../src/lib/parquetCodec.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import type { PostgresExecutor, PostgresQueryable } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import {
  createStage2DriveSyncEngine,
  type Stage2CollectionManifest,
} from '../../src/lib/stage2DriveSyncEngine.ts';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter.ts';
import {
  WORKSPACE_ROOT_PARENT_NAME,
  createWorkspaceDriveProvisioner,
} from '../../src/lib/workspaceDriveProvisioner.ts';
import { WorkspaceDriveRepository } from '../../src/lib/workspaceDriveRepository.ts';

function createPgliteExecutor(db: PGlite): PostgresExecutor {
  const execOn =
    (target: Pick<PGlite, 'query'>): PostgresQueryable['query'] =>
    async <Row extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[]
    ) => {
      const res = await target.query<Row>(sql, params ? [...params] : undefined);
      return {
        rows: res.rows,
        rowCount: res.affectedRows ?? res.rows.length,
      };
    };

  const baseQuery = execOn(db);
  return {
    backendKind: 'pglite',
    isConfigured: () => true,
    query: baseQuery,
    transaction: async <T>(fn: (tx: PostgresQueryable) => Promise<T>): Promise<T> => {
      await db.exec('BEGIN');
      try {
        const result = await fn({ query: baseQuery });
        await db.exec('COMMIT');
        return result;
      } catch (err) {
        await db.exec('ROLLBACK');
        throw err;
      }
    },
    withAdvisoryLock: async <T>(_lockKey: string, fn: () => Promise<T>) => {
      const result = await fn();
      return { acquired: true, result };
    },
    healthCheck: async () => ({ ok: true, latencyMs: 1 }),
    getStats: () => ({
      backendKind: 'pglite',
      configured: true,
      connected: true,
      totalCount: 1,
      idleCount: 1,
      waitingCount: 0,
      lastError: null,
      lastHealthCheckAt: null,
      configSummary: {
        configured: true,
        host: 'pglite',
        port: null,
        database: 'memory',
        sanitizedUrl: 'pglite://memory',
        pool: {
          minConnections: 1,
          maxConnections: 1,
          idleTimeoutMs: 0,
          connectionTimeoutMs: 5000,
          statementTimeoutMs: 30000,
          queryTimeoutMs: 30000,
          sslMode: 'disable',
        },
      },
    }),
    drain: async () => {
      await db.close();
    },
  };
}

interface MockNode {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  appProperties?: Record<string, string>;
  bytes?: Buffer;
}

function createMockDriveServer() {
  let seq = 1;
  let createCalls = 0;
  let failUploadStatus: number | null = null;
  let failAuthStatus: number | null = null;
  const nodes = new Map<string, MockNode>();

  const seedNode = (node: MockNode) => {
    nodes.set(node.id, { ...node });
  };

  const listByName = (name: string) =>
    Array.from(nodes.values()).filter((n) => n.name === name && !n.trashed);

  const parseQuery = (q: string) => {
    const nameMatch = q.match(/name\s*=\s*'([^']+)'/);
    const parentMatch = q.match(/'([^']+)'\s+in\s+parents/);
    const isFolder = q.includes(`mimeType = '${DRIVE_FOLDER_MIME}'`);
    const appPropMatches = Array.from(
      q.matchAll(/appProperties\s+has\s+\{\s*key='([^']+)'\s+and\s+value='([^']+)'\s*\}/g)
    ).map((m) => [m[1], m[2]] as const);
    return {
      name: nameMatch?.[1],
      parentId: parentMatch?.[1],
      isFolder,
      appProps: appPropMatches,
    };
  };

  const extractMultipartUpload = (body: unknown): { meta: Record<string, unknown>; bytes: Buffer } => {
    const rawBuf = Buffer.isBuffer(body)
      ? body
      : body instanceof Uint8Array
        ? Buffer.from(body)
        : Buffer.from(String(body ?? ''), 'utf8');
    const raw = rawBuf.toString('latin1');
    const boundaryMatch = raw.match(/^--([^\r\n]+)/);
    if (!boundaryMatch) {
      return { meta: JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>, bytes: Buffer.alloc(0) };
    }
    const boundary = `--${boundaryMatch[1]}`;
    const parts = raw.split(boundary).slice(1, -1);
    let meta: Record<string, unknown> = {};
    let foundMeta = false;
    let fileBytes = Buffer.alloc(0);
    for (const part of parts) {
      const sepIdx = part.indexOf('\r\n\r\n');
      if (sepIdx === -1) continue;
      const bodyStr = part.slice(sepIdx + 4).replace(/\r\n$/, '');
      if (!foundMeta) {
        meta = JSON.parse(Buffer.from(bodyStr, 'latin1').toString('utf8')) as Record<string, unknown>;
        foundMeta = true;
      } else {
        fileBytes = Buffer.from(bodyStr, 'latin1');
      }
    }
    return { meta, bytes: fileBytes };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();

    if (failAuthStatus !== null) {
      return new Response(JSON.stringify({ error: { message: 'Token expired' } }), {
        status: failAuthStatus,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Download bytes: GET /drive/v3/files/:id?alt=media
    const fileMatch = url.pathname.match(/\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch && method === 'GET' && url.searchParams.get('alt') === 'media') {
      const id = decodeURIComponent(fileMatch[1]);
      const node = nodes.get(id);
      if (!node || node.trashed) {
        return new Response('Not found', { status: 404 });
      }
      return new Response(new Uint8Array(node.bytes ?? Buffer.alloc(0)), { status: 200 });
    }

    // Get metadata: GET /drive/v3/files/:id
    if (fileMatch && method === 'GET') {
      const id = decodeURIComponent(fileMatch[1]);
      const node = nodes.get(id);
      if (!node) {
        return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          id: node.id,
          name: node.name,
          mimeType: node.mimeType,
          trashed: node.trashed,
          parents: node.parents,
          appProperties: node.appProperties,
          size: String(node.bytes?.byteLength ?? 0),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Update file (multipart PATCH): PATCH /upload/drive/v3/files/:id
    const uploadPatchMatch = url.pathname.match(/\/upload\/drive\/v3\/files\/([^/]+)$/);
    if (uploadPatchMatch && method === 'PATCH') {
      if (failUploadStatus !== null) {
        return new Response(JSON.stringify({ error: { message: 'Forbidden' } }), {
          status: failUploadStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const id = decodeURIComponent(uploadPatchMatch[1]);
      const node = nodes.get(id);
      if (!node) return new Response('Not found', { status: 404 });
      if (url.searchParams.get('uploadType') === 'media') {
        const raw = init?.body;
        node.bytes = Buffer.isBuffer(raw)
          ? raw
          : raw instanceof Uint8Array
            ? Buffer.from(raw)
            : Buffer.from(String(raw ?? ''), 'utf8');
      } else {
        const { meta, bytes } = extractMultipartUpload(init?.body);
        if (typeof meta.name === 'string') node.name = meta.name;
        if (meta.appProperties && typeof meta.appProperties === 'object') {
          node.appProperties = {
            ...(node.appProperties || {}),
            ...(meta.appProperties as Record<string, string>),
          };
        }
        node.bytes = bytes;
      }
      return new Response(
        JSON.stringify({
          id: node.id,
          name: node.name,
          mimeType: node.mimeType,
          parents: node.parents,
          size: String(node.bytes?.byteLength ?? 0),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Create file (multipart POST): POST /upload/drive/v3/files
    if (url.pathname.endsWith('/upload/drive/v3/files') && method === 'POST') {
      if (failUploadStatus !== null) {
        return new Response(JSON.stringify({ error: { message: 'Forbidden' } }), {
          status: failUploadStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      createCalls += 1;
      const { meta, bytes } = extractMultipartUpload(init?.body);
      const id = `drv_file_${seq++}`;
      const node: MockNode = {
        id,
        name: String(meta.name || id),
        mimeType: String(meta.mimeType || 'application/octet-stream'),
        parents: Array.isArray(meta.parents) ? meta.parents.map(String) : ['root'],
        trashed: false,
        appProperties:
          meta.appProperties && typeof meta.appProperties === 'object'
            ? { ...(meta.appProperties as Record<string, string>) }
            : undefined,
        bytes,
      };
      nodes.set(id, node);
      return new Response(
        JSON.stringify({
          id: node.id,
          name: node.name,
          mimeType: node.mimeType,
          parents: node.parents,
          size: String(bytes.byteLength),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // List files: GET /drive/v3/files?q=...
    if (url.pathname.endsWith('/drive/v3/files') && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const parsed = parseQuery(q);
      const files = Array.from(nodes.values()).filter((n) => {
        if (n.trashed) return false;
        if (parsed.isFolder && n.mimeType !== DRIVE_FOLDER_MIME) return false;
        if (parsed.name && n.name !== parsed.name) return false;
        if (parsed.parentId && !n.parents.includes(parsed.parentId)) return false;
        for (const [k, v] of parsed.appProps) {
          if (n.appProperties?.[k] !== v) return false;
        }
        return true;
      });
      return new Response(
        JSON.stringify({
          files: files.map((f) => ({
            id: f.id,
            name: f.name,
            mimeType: f.mimeType,
            trashed: f.trashed,
            parents: f.parents,
            appProperties: f.appProperties,
          })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Create folder: POST /drive/v3/files
    if (url.pathname.endsWith('/drive/v3/files') && method === 'POST') {
      if (failUploadStatus !== null) {
        return new Response(JSON.stringify({ error: { message: 'Forbidden' } }), {
          status: failUploadStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      createCalls += 1;
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      const id = `drv_fld_${seq++}`;
      const node: MockNode = {
        id,
        name: String(body.name || id),
        mimeType: String(body.mimeType || DRIVE_FOLDER_MIME),
        parents: Array.isArray(body.parents) ? body.parents.map(String) : ['root'],
        trashed: false,
        appProperties:
          body.appProperties && typeof body.appProperties === 'object'
            ? { ...(body.appProperties as Record<string, string>) }
            : undefined,
      };
      nodes.set(id, node);
      return new Response(
        JSON.stringify({
          id: node.id,
          name: node.name,
          mimeType: node.mimeType,
          trashed: node.trashed,
          parents: node.parents,
          appProperties: node.appProperties,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(`Unhandled ${method} ${url.pathname}`, { status: 404 });
  };

  return {
    nodes,
    seedNode,
    listByName,
    fetchImpl,
    getCreateCalls: () => createCalls,
    setFailUploadStatus: (status: number | null) => {
      failUploadStatus = status;
    },
    setFailAuthStatus: (status: number | null) => {
      failAuthStatus = status;
    },
  };
}

async function setupTestApp() {
  const db = new PGlite();
  const executor = createPgliteExecutor(db);
  await runPostgresSyncMigrations(executor);
  const repo = new WorkspaceDriveRepository(executor);
  const syncHub = createPostgresSyncHub(executor);
  const mockDrive = createMockDriveServer();
  const fsDb = createInMemoryDriveIdentityFirestore();
  const identityRegistry = createDriveIdentityRegistry(() => fsDb);

  const ROOT_ID = 'root_veylo_crm_recovery';
  mockDrive.seedNode({
    id: ROOT_ID,
    name: 'Veylo CRM',
    mimeType: DRIVE_FOLDER_MIME,
    parents: ['root'],
    trashed: false,
    appProperties: {
      veyloScope: 'veylo_global_root',
      veyloNodeKey: 'veylo_root',
    },
  });

  const provisioner = createWorkspaceDriveProvisioner({
    repository: repo,
    fetchImpl: mockDrive.fetchImpl,
    identityRegistry,
    getLegacyRootFolderId: async () => ({
      rootFolderId: ROOT_ID,
      driveAccountEmail: 'owner@acme.test',
    }),
  });

  const syncEngine = createStage2DriveSyncEngine({
    repository: repo,
    executor,
    syncHub,
    fetchImpl: mockDrive.fetchImpl,
    identityRegistry,
    getAccessToken: async () => ({ accessToken: 'test_token', email: 'owner@acme.test' }),
  });

  const app = express();
  app.use(express.json());

  const router = createSyncApiRouter({
    isValidWorkspaceId: () => true,
    postgresExecutor: executor,
    syncHub,
    sseBroker: null,
    cloudArchiveEngine: null,
    stage2DriveSyncEngine: syncEngine,
    verifyWorkspaceCaller: async (
      req: express.Request,
      res: express.Response,
      _wsId: string,
      opts?: { requireCompanyAdmin?: boolean }
    ) => {
      const auth = req.headers.authorization || '';
      const uid = auth.includes('staff') ? 'staff_test_1' : 'admin_test_1';
      const isAdmin = uid === 'admin_test_1';
      if (opts?.requireCompanyAdmin && !isAdmin) {
        res.status(403).json({ error: 'Forbidden' });
        return null;
      }
      return {
        caller: { uid, email: isAdmin ? 'owner@acme.test' : 'staff@acme.test' },
        teamCaller: { uid, role: isAdmin ? 'company_admin' : 'company_staff', isMaster: false },
      };
    },
  } as unknown as Parameters<typeof createSyncApiRouter>[0]);

  app.use(router);

  return {
    executor,
    repo,
    syncHub,
    mockDrive,
    identityRegistry,
    provisioner,
    syncEngine,
    app,
    ROOT_ID,
  };
}

describe('Stage 2 Automatic Google Drive Folder Recovery & Stuck Sync Fixes', () => {
  it('Scenario 1: recreates manually deleted Contacts folder, restores collection hierarchy, read-back verifies parquet row count and SHA-256, and completes sync', async () => {
    const { app, executor, repo, syncHub, provisioner, mockDrive } = await setupTestApp();
    const wsId = 'ws_recovery_1';
    const adminUid = 'admin_test_1';

    // 1. Initial provision
    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'test_token',
    });

    // 2. Commit a contact
    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_contact_1',
      actorUid: adminUid,
      module: 'contacts',
      recordId: 'contact_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'contact_1', firstName: 'Alice', lastName: 'Smith', email: 'alice@acme.test' },
      clientCreatedAt: new Date().toISOString(),
    });

    // 3. First sync succeeds
    const firstSyncRes = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });
    expect(firstSyncRes.status).toBe(200);
    expect(firstSyncRes.body.synced).toBe(true);

    const firstColSync = await repo.getCollectionSync(wsId, adminUid, 'contacts');
    expect(firstColSync).not.toBeNull();
    const originalContactsFolderId = firstColSync!.collectionFolderId!;
    expect(originalContactsFolderId).toBeTruthy();

    // Verify parquet buffer and manifest exist
    const originalPqBytes = mockDrive.nodes.get(firstColSync!.latestSnapshotFileId!)?.bytes;
    expect(originalPqBytes).toBeDefined();
    expect(isParquetBuffer(originalPqBytes!)).toBe(true);
    const originalPq = readParquetTable(originalPqBytes!);
    expect(originalPq.rows).toHaveLength(1);

    // 4. USER MANUALLY DELETES THE CONTACTS FOLDER IN GOOGLE DRIVE
    mockDrive.nodes.delete(originalContactsFolderId);
    // Also delete child snapshots & journal folders that were inside it
    mockDrive.nodes.delete(firstColSync!.snapshotsFolderId!);
    mockDrive.nodes.delete(firstColSync!.journalFolderId!);

    // Commit a second contact in PostgreSQL
    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_contact_2',
      actorUid: adminUid,
      module: 'contacts',
      recordId: 'contact_2',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'contact_2', firstName: 'Bob', lastName: 'Jones', email: 'bob@acme.test' },
      clientCreatedAt: new Date().toISOString(),
    });

    // 5. User clicks Sync Now (`force: true`) — MUST NOT get stuck, MUST recreate Contacts and sync!
    const recoverySyncRes = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });

    expect(recoverySyncRes.status).toBe(200);
    expect(recoverySyncRes.body.synced).toBe(true);
    expect(recoverySyncRes.body.syncedOpsCount).toBeGreaterThanOrEqual(1);

    // Repaired folders are surfaced in response
    const repaired = recoverySyncRes.body.repairedFolders as Array<{ folderName: string; action: string }>;
    expect(repaired).toBeDefined();
    expect(repaired.some((r) => r.folderName === 'Contacts' && r.action === 'recreated')).toBe(true);

    // Check new collection sync record in PostgreSQL
    const updatedColSync = await repo.getCollectionSync(wsId, adminUid, 'contacts');
    expect(updatedColSync).not.toBeNull();
    expect(updatedColSync!.collectionFolderId).not.toBe(originalContactsFolderId);
    expect(updatedColSync!.syncStatus).toBe('synced');

    // Check new Contacts folder in mock Drive
    const newContactsFolder = mockDrive.nodes.get(updatedColSync!.collectionFolderId!);
    expect(newContactsFolder).toBeDefined();
    expect(newContactsFolder!.name).toBe('Contacts');
    expect(newContactsFolder!.trashed).toBe(false);

    // Read back fresh parquet table: must contain both Alice and Bob!
    const freshPqBytes = mockDrive.nodes.get(updatedColSync!.latestSnapshotFileId!)?.bytes;
    expect(freshPqBytes).toBeDefined();
    expect(isParquetBuffer(freshPqBytes!)).toBe(true);
    const freshTable = readParquetTable(freshPqBytes!);
    expect(freshTable.rows).toHaveLength(2);
    const emails = freshTable.rows.map((r) => r.email).sort();
    expect(emails).toEqual(['alice@acme.test', 'bob@acme.test']);

    // Check SHA-256 and row count in manifest
    const manifestBytes = mockDrive.nodes.get(updatedColSync!.manifestFileId!)?.bytes;
    expect(manifestBytes).toBeDefined();
    const manifest = JSON.parse(manifestBytes!.toString('utf8')) as Stage2CollectionManifest;
    const computedSha = crypto.createHash('sha256').update(freshPqBytes!).digest('hex');
    expect(manifest.latestSnapshot.sha256Checksum).toBe(computedSha);
    expect(manifest.latestSnapshot.recordCount).toBe(2);

    // Verify all PostgreSQL records remain preserved (zero data loss)
    const pgRecords = await executor.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM sync_records WHERE workspace_id = $1 AND module = 'contacts'`,
      [wsId]
    );
    expect(Number(pgRecords.rows[0].cnt)).toBe(2);
  });

  it('Scenario 2: recreates multiple deleted CRM collection folders (Deals, Companies, and OtherCollections/custom)', async () => {
    const { app, syncHub, repo, provisioner, mockDrive } = await setupTestApp();
    const wsId = 'ws_recovery_multi';
    const adminUid = 'admin_test_1';

    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'test_token',
    });

    // Seed deals and custom collection
    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_deal_1',
      actorUid: adminUid,
      module: 'deals',
      recordId: 'deal_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_1', title: 'Q1 Enterprise Deal', value: 50000 },
      clientCreatedAt: new Date().toISOString(),
    });
    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_custom_1',
      actorUid: adminUid,
      module: 'custom_widgets',
      recordId: 'widget_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'widget_1', name: 'SuperWidget', sku: 'SW-100' },
      clientCreatedAt: new Date().toISOString(),
    });

    // First sync
    const res1 = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });
    expect(res1.status).toBe(200);

    const dealCol = await repo.getCollectionSync(wsId, adminUid, 'deals');
    const customCol = await repo.getCollectionSync(wsId, adminUid, 'custom_widgets');
    expect(dealCol).not.toBeNull();
    expect(customCol).not.toBeNull();

    // User deletes Deals and the custom folder
    mockDrive.nodes.delete(dealCol!.collectionFolderId!);
    mockDrive.nodes.delete(customCol!.collectionFolderId!);

    // Sync Now
    const recoveryRes = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });
    expect(recoveryRes.status).toBe(200);
    expect(recoveryRes.body.synced).toBe(true);

    const repaired = recoveryRes.body.repairedFolders as Array<{ folderName: string }>;
    expect(repaired.some((r) => r.folderName === 'Deals')).toBe(true);
    expect(repaired.some((r) => r.folderName === 'custom_widgets')).toBe(true);

    const newDealCol = await repo.getCollectionSync(wsId, adminUid, 'deals');
    expect(newDealCol!.collectionFolderId).not.toBe(dealCol!.collectionFolderId);
    expect(mockDrive.nodes.get(newDealCol!.collectionFolderId!)).toBeDefined();
  });

  it('Scenario 3: recreates deleted Admin member folder and CRM folder, updating PG and Firestore users identity', async () => {
    const { app, syncHub, repo, provisioner, mockDrive, identityRegistry } = await setupTestApp();
    const wsId = 'ws_recovery_member';
    const adminUid = 'admin_test_1';

    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'test_token',
    });

    const memRec = await repo.getMemberFolder(wsId, adminUid);
    expect(memRec).not.toBeNull();
    const oldMemberRootId = memRec!.memberRootFolderId!;
    const oldCrmId = memRec!.crmFolderId!;

    // Delete Admin folder and CRM folder in Google Drive
    mockDrive.nodes.delete(oldMemberRootId);
    mockDrive.nodes.delete(oldCrmId);

    // Add a record and trigger sync
    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_c1',
      actorUid: adminUid,
      module: 'contacts',
      recordId: 'c1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'c1', firstName: 'Clara' },
      clientCreatedAt: new Date().toISOString(),
    });

    const res = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });

    expect(res.status).toBe(200);
    expect(res.body.synced).toBe(true);

    const updatedMember = await repo.getMemberFolder(wsId, adminUid);
    expect(updatedMember!.memberRootFolderId).not.toBe(oldMemberRootId);
    expect(updatedMember!.crmFolderId).not.toBe(oldCrmId);

    // Firestore identity updated with the new Drive folder ID
    const fsUser = await identityRegistry.getUserIdentity(adminUid);
    expect(fsUser?.driveFolderId).toBe(updatedMember!.memberRootFolderId);
  });

  it('Scenario 4: detects trashed folders as needing repair instead of writing into trashed nodes', async () => {
    const { app, syncHub, repo, provisioner, mockDrive } = await setupTestApp();
    const wsId = 'ws_trashed_recovery';
    const adminUid = 'admin_test_1';

    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'test_token',
    });

    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_t1',
      actorUid: adminUid,
      module: 'contacts',
      recordId: 'c_t1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'c_t1', firstName: 'TrashedTest' },
      clientCreatedAt: new Date().toISOString(),
    });

    await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });

    const col = await repo.getCollectionSync(wsId, adminUid, 'contacts');
    expect(col).not.toBeNull();
    // Mark Contacts folder as trashed in Google Drive
    mockDrive.nodes.get(col!.collectionFolderId!)!.trashed = true;

    const res = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });

    expect(res.status).toBe(200);
    expect(res.body.synced).toBe(true);
    const newCol = await repo.getCollectionSync(wsId, adminUid, 'contacts');
    expect(newCol!.collectionFolderId).not.toBe(col!.collectionFolderId);
    expect(mockDrive.nodes.get(newCol!.collectionFolderId!)!.trashed).toBe(false);
  });

  it('Scenario 5: fails closed (DRIVE_FOLDER_REPAIR_REQUIRED) when an intact folder has tampered appProperties or wrong parent', async () => {
    const { app, syncHub, repo, provisioner, mockDrive } = await setupTestApp();
    const wsId = 'ws_tampered';
    const adminUid = 'admin_test_1';

    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'test_token',
    });

    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_tamp',
      actorUid: adminUid,
      module: 'contacts',
      recordId: 'c_tamp',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'c_tamp', firstName: 'TamperTest' },
      clientCreatedAt: new Date().toISOString(),
    });

    await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });

    const col = await repo.getCollectionSync(wsId, adminUid, 'contacts');
    expect(col).not.toBeNull();
    // Tamper the appProperties of Contacts to point to a different workspace
    mockDrive.nodes.get(col!.collectionFolderId!)!.appProperties = {
      veyloWorkspaceId: 'other_workspace_rogue',
    };

    const res = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });

    expect(res.status).toBe(502);
    expect(res.body.failedCollections).toBeDefined();
    expect(res.body.failedCollections[0].error).toMatch(/appProperties check/i);
  });

  it('Scenario 6: fails closed with 409 DUPLICATE_DRIVE_FOLDERS_DETECTED when duplicate matching folders exist under the parent', async () => {
    const { app, syncHub, repo, provisioner, mockDrive } = await setupTestApp();
    const wsId = 'ws_dup';
    const adminUid = 'admin_test_1';

    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'test_token',
    });

    const memRec = await repo.getMemberFolder(wsId, adminUid);
    expect(memRec).not.toBeNull();
    // Seed two folders named "Contacts" under the CRM folder
    mockDrive.seedNode({
      id: 'dup_contacts_1',
      name: 'Contacts',
      mimeType: DRIVE_FOLDER_MIME,
      parents: [memRec!.crmFolderId!],
      trashed: false,
    });
    mockDrive.seedNode({
      id: 'dup_contacts_2',
      name: 'Contacts',
      mimeType: DRIVE_FOLDER_MIME,
      parents: [memRec!.crmFolderId!],
      trashed: false,
    });

    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_dup',
      actorUid: adminUid,
      module: 'contacts',
      recordId: 'c_dup',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'c_dup', firstName: 'DupTest' },
      clientCreatedAt: new Date().toISOString(),
    });

    const res = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });

    expect(res.status).toBe(409);
    expect(res.body.errorCode).toBe('DUPLICATE_DRIVE_FOLDERS_DETECTED');
  });

  it('Scenario 7: fails closed when workspace root "Veylo CRM" is missing or trashed and never creates a second root folder', async () => {
    const { app, syncHub, provisioner, mockDrive, ROOT_ID } = await setupTestApp();
    const wsId = 'ws_root_fail_closed';
    const adminUid = 'admin_test_1';

    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'test_token',
    });

    // Mark the Veylo CRM root as trashed
    mockDrive.nodes.get(ROOT_ID)!.trashed = true;

    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_rf',
      actorUid: adminUid,
      module: 'contacts',
      recordId: 'c_rf',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'c_rf', firstName: 'RootFailTest' },
      clientCreatedAt: new Date().toISOString(),
    });

    const createsBefore = mockDrive.getCreateCalls();
    const res = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });

    expect(res.status).toBe(409);
    expect(res.body.errorCode).toBe('DRIVE_FOLDER_REPAIR_REQUIRED');
    // Ensure no second root was created
    expect(mockDrive.listByName(WORKSPACE_ROOT_PARENT_NAME)).toHaveLength(0);
    expect(mockDrive.getCreateCalls()).toBe(createsBefore);
  });

  it('Scenario 8: idempotent rerun after recovery makes 0 create calls on Google Drive', async () => {
    const { app, syncHub, repo, provisioner, mockDrive } = await setupTestApp();
    const wsId = 'ws_idempotent';
    const adminUid = 'admin_test_1';

    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'test_token',
    });

    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_i1',
      actorUid: adminUid,
      module: 'contacts',
      recordId: 'c_i1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'c_i1', firstName: 'IdempotentTest' },
      clientCreatedAt: new Date().toISOString(),
    });

    // 1st sync
    await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });

    // Delete Contacts folder
    const col = await repo.getCollectionSync(wsId, adminUid, 'contacts');
    expect(col).not.toBeNull();
    mockDrive.nodes.delete(col!.collectionFolderId!);

    // 2nd sync: recovers and recreates
    const recRes = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });
    expect(recRes.status).toBe(200);

    const createsAfterRecovery = mockDrive.getCreateCalls();

    // 3rd sync: immediate rerun without edits — must be a clean 0-create no-op
    const rerunRes = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });

    expect(rerunRes.status).toBe(200);
    expect(rerunRes.body.synced).toBe(true);
    expect(rerunRes.body.syncedOpsCount).toBe(0);
    expect(mockDrive.getCreateCalls()).toBe(createsAfterRecovery);
  });

  it('Scenario 9: reconstructs changes.jsonl from PostgreSQL sync_operations history when old Drive journal was lost', async () => {
    const { app, syncHub, repo, provisioner, mockDrive } = await setupTestApp();
    const wsId = 'ws_journal_reconstruct';
    const adminUid = 'admin_test_1';

    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'test_token',
    });

    // 3 operations committed
    for (let i = 1; i <= 3; i++) {
      await syncHub.commitOperation({
        workspaceId: wsId,
        operationId: `op_hist_${i}`,
        actorUid: adminUid,
        module: 'contacts',
        recordId: `contact_h_${i}`,
        opType: 'create',
        baseRevision: 0,
        payload: { id: `contact_h_${i}`, firstName: `Contact_${i}` },
        clientCreatedAt: new Date().toISOString(),
      });
    }

    // Initial sync
    await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });

    const col = await repo.getCollectionSync(wsId, adminUid, 'contacts');
    expect(col).not.toBeNull();
    // Delete Contacts folder and journal file
    mockDrive.nodes.delete(col!.collectionFolderId!);
    mockDrive.nodes.delete(col!.journalFolderId!);

    // Run recovery sync
    const res = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });

    expect(res.status).toBe(200);
    expect(res.body.synced).toBe(true);

    const newCol = await repo.getCollectionSync(wsId, adminUid, 'contacts');
    expect(newCol).not.toBeNull();
    const newJournalBytes = mockDrive.nodes.get(newCol!.journalFileId!)?.bytes;
    expect(newJournalBytes).toBeDefined();

    const lines = newJournalBytes!.toString('utf8').trim().split('\n');
    expect(lines).toHaveLength(3);
    const parsedEntries = lines.map((l) => JSON.parse(l) as { operationId: string });
    expect(parsedEntries.map((e) => e.operationId)).toEqual([
      'op_hist_1',
      'op_hist_2',
      'op_hist_3',
    ]);
  });

  it('Scenario 10: uploadFileToAuthorizedSubfolder auto-repairs missing/trashed target Attachments folder and preserves file record', async () => {
    const { provisioner, repo, mockDrive } = await setupTestApp();
    const wsId = 'ws_upload_repair';
    const adminUid = 'admin_test_1';

    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'test_token',
    });

    const memberRec = await repo.getMemberFolder(wsId, adminUid);
    const attFolderId = memberRec!.attachmentsFolderId!;
    expect(attFolderId).toBeTruthy();

    // User manually deletes Attachments folder in Google Drive
    mockDrive.nodes.delete(attFolderId);

    // Upload attachment — must auto-repair Attachments folder and succeed
    const fileRec = await provisioner.uploadFileToAuthorizedSubfolder({
      workspaceId: wsId,
      authenticatedUserId: adminUid,
      subfolder: 'attachments',
      filename: 'invoice_1001.pdf',
      bytes: Buffer.from('%PDF-1.4 test invoice'),
      contentType: 'application/pdf',
      accessToken: 'test_token',
    });

    expect(fileRec).toBeDefined();
    expect(fileRec.parentFolderId).not.toBe(attFolderId);
    const newAttNode = mockDrive.nodes.get(fileRec.parentFolderId);
    expect(newAttNode).toBeDefined();
    expect(newAttNode!.name).toBe('Attachments');
    expect(newAttNode!.trashed).toBe(false);

    // Verify file record in PostgreSQL
    const files = await repo.listDriveFilesForWorkspace(wsId);
    expect(files.some((f) => f.driveFileId === fileRec.driveFileId)).toBe(true);
  });
});
