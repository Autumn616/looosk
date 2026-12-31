import crypto from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DRIVE_FOLDER_MIME_TYPE,
  createDriveIdentityRegistry,
  type DriveIdentityFirestoreLike,
} from '../../src/lib/driveIdentityRegistry.ts';
import { isParquetBuffer, readParquetTable } from '../../src/lib/parquetCodec.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import type { PostgresExecutor, PostgresQueryable } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { createStage2DriveSyncEngine } from '../../src/lib/stage2DriveSyncEngine.ts';
import { createWorkspaceDriveProvisioner } from '../../src/lib/workspaceDriveProvisioner.ts';
import { WorkspaceDriveRepository } from '../../src/lib/workspaceDriveRepository.ts';

function createPgliteExecutor(db: PGlite): PostgresExecutor {
  const execOn =
    (target: Pick<PGlite, 'query'>): PostgresQueryable['query'] =>
    async <Row extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[]
    ) => {
      const res = await target.query<Row>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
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
    withAdvisoryLock: async <T>(_lockKey: string, fn: () => Promise<T>) => ({
      acquired: true,
      result: await fn(),
    }),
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

function createInMemoryFirestore() {
  const cols = new Map<string, Map<string, Record<string, unknown>>>();
  const getCol = (name: string) => {
    let m = cols.get(name);
    if (!m) {
      m = new Map();
      cols.set(name, m);
    }
    return m;
  };
  const db: DriveIdentityFirestoreLike = {
    collection(name: string) {
      return {
        doc(id: string) {
          return {
            async get() {
              const data = getCol(name).get(id);
              return { exists: Boolean(data), data: () => (data ? { ...data } : undefined) };
            },
            async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
              const col = getCol(name);
              const existing = col.get(id) ?? {};
              col.set(id, opts?.merge ? { ...existing, ...data } : { ...data });
            },
            async update(data: Record<string, unknown>) {
              const col = getCol(name);
              const existing = col.get(id) ?? {};
              col.set(id, { ...existing, ...data });
            },
          };
        },
      };
    },
  };
  return {
    db,
    seed: (col: string, id: string, data: Record<string, unknown>) => getCol(col).set(id, { ...data }),
    get: (col: string, id: string) => getCol(col).get(id) ?? null,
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

function createMockDrive() {
  let seq = 1;
  let corruptNextParquetRead = false;
  let failNextUploadStatus: number | null = null;
  const createdFolders: MockNode[] = [];
  const nodes = new Map<string, MockNode>();

  const seed = (node: MockNode) => nodes.set(node.id, { ...node, parents: [...node.parents] });

  const extractMultipart = (body: unknown): { meta: Record<string, unknown>; bytes: Buffer } => {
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
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method || 'GET').toUpperCase();
    const fileMatch = url.pathname.match(/\/drive\/v3\/files\/([^/]+)$/);

    if (fileMatch && method === 'GET' && url.searchParams.get('alt') === 'media') {
      const node = nodes.get(decodeURIComponent(fileMatch[1]));
      if (!node || node.trashed) return new Response('Not found', { status: 404 });
      let out = node.bytes ?? Buffer.alloc(0);
      if (corruptNextParquetRead && node.name.endsWith('.parquet')) {
        corruptNextParquetRead = false;
        out = Buffer.from(out);
        if (out.length > 0) out[0] ^= 0xff;
      }
      return new Response(new Uint8Array(out), { status: 200 });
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
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const patchUpload = url.pathname.match(/\/upload\/drive\/v3\/files\/([^/]+)$/);
    if (patchUpload && method === 'PATCH') {
      if (failNextUploadStatus !== null) {
        const st = failNextUploadStatus;
        failNextUploadStatus = null;
        return new Response(JSON.stringify({ error: { message: 'Injected failure' } }), { status: st });
      }
      const node = nodes.get(decodeURIComponent(patchUpload[1]));
      if (!node) return new Response('Not found', { status: 404 });
      if (url.searchParams.get('uploadType') === 'media') {
        const raw = init?.body;
        node.bytes = Buffer.isBuffer(raw) ? raw : raw instanceof Uint8Array ? Buffer.from(raw) : Buffer.from(String(raw ?? ''), 'utf8');
      } else {
        const { meta, bytes } = extractMultipart(init?.body);
        if (typeof meta.name === 'string') node.name = meta.name;
        node.bytes = bytes;
      }
      return new Response(JSON.stringify({ id: node.id, name: node.name, parents: node.parents }), { status: 200 });
    }

    if (url.pathname.endsWith('/upload/drive/v3/files') && method === 'POST') {
      if (failNextUploadStatus !== null) {
        const st = failNextUploadStatus;
        failNextUploadStatus = null;
        return new Response(JSON.stringify({ error: { message: 'Injected failure' } }), { status: st });
      }
      const { meta, bytes } = extractMultipart(init?.body);
      const id = `file_${seq++}`;
      const node: MockNode = {
        id,
        name: String(meta.name || id),
        mimeType: String(meta.mimeType || 'application/octet-stream'),
        parents: Array.isArray(meta.parents) ? meta.parents.map(String) : [],
        trashed: false,
        appProperties: meta.appProperties as Record<string, string> | undefined,
        bytes,
      };
      nodes.set(id, node);
      return new Response(JSON.stringify({ id, name: node.name, parents: node.parents }), { status: 200 });
    }

    if (url.pathname.endsWith('/drive/v3/files') && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      const id = `folder_${seq++}`;
      const node: MockNode = {
        id,
        name: String(body.name || id),
        mimeType: String(body.mimeType || DRIVE_FOLDER_MIME_TYPE),
        parents: Array.isArray(body.parents) ? body.parents.map(String) : [],
        trashed: false,
        appProperties: body.appProperties as Record<string, string> | undefined,
      };
      nodes.set(id, node);
      createdFolders.push(node);
      return new Response(JSON.stringify({ id, name: node.name, parents: node.parents }), { status: 200 });
    }

    if (url.pathname.endsWith('/drive/v3/files') && method === 'GET') {
      const q = parseQuery(url.searchParams.get('q') || '');
      const files = Array.from(nodes.values()).filter((n) => {
        if (n.trashed) return false;
        if (q.isFolder && n.mimeType !== DRIVE_FOLDER_MIME_TYPE) return false;
        if (q.name && n.name !== q.name) return false;
        if (q.parentId && !n.parents.includes(q.parentId)) return false;
        for (const [k, v] of q.appProps) {
          if (n.appProperties?.[k] !== v) return false;
        }
        return true;
      });
      return new Response(JSON.stringify({ files }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    return new Response(JSON.stringify({ error: `Unhandled: ${method} ${url.pathname}` }), { status: 500 });
  };

  const isDescendantOf = (nodeId: string, ancestorId: string): boolean => {
    let cur = nodes.get(nodeId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.parents.includes(ancestorId)) return true;
      if (!cur.parents[0]) return false;
      cur = nodes.get(cur.parents[0]);
    }
    return false;
  };

  return {
    nodes,
    createdFolders,
    seed,
    fetchImpl,
    isDescendantOf,
    corruptNextParquet: () => { corruptNextParquetRead = true; },
    failNextUpload: (st = 500) => { failNextUploadStatus = st; },
  };
}

const openExecutors: PostgresExecutor[] = [];
afterEach(async () => {
  while (openExecutors.length > 0) {
    await openExecutors.pop()?.drain().catch(() => undefined);
  }
});

async function setup() {
  const workspaceId = 'workspace_abc123';
  const adminUid = 'admin_uid_001';
  const staffUid1 = 'staff_uid_001';
  const staffUid2 = 'staff_uid_002';
  const origRootId = 'orig_veylo_crm_root_id';

  const db = new PGlite();
  const executor = createPgliteExecutor(db);
  openExecutors.push(executor);
  await runPostgresSyncMigrations(executor);

  const fsStore = createInMemoryFirestore();
  const identityRegistry = createDriveIdentityRegistry(() => fsStore.db);
  const repository = new WorkspaceDriveRepository(executor);
  const mockDrive = createMockDrive();
  const syncHub = createPostgresSyncHub(executor);

  mockDrive.seed({
    id: origRootId,
    name: 'Veylo CRM',
    mimeType: DRIVE_FOLDER_MIME_TYPE,
    parents: [],
    trashed: false,
  });

  mockDrive.seed({
    id: 'decoy_duplicate_root',
    name: 'Veylo CRM',
    mimeType: DRIVE_FOLDER_MIME_TYPE,
    parents: [],
    trashed: false,
  });

  const provisioner = createWorkspaceDriveProvisioner({
    repository,
    fetchImpl: mockDrive.fetchImpl,
    withPgAdvisoryLock: executor.withAdvisoryLock,
    identityRegistry,
  });

  const makeEngine = () =>
    createStage2DriveSyncEngine({
      executor,
      repository,
      syncHub,
      identityRegistry,
      fetchImpl: mockDrive.fetchImpl,
      getAccessToken: async () => ({ accessToken: 'tok_live_mock', email: 'owner@company.test' }),
    });

  return { workspaceId, adminUid, staffUid1, staffUid2, origRootId, executor, fsStore, identityRegistry, repository, mockDrive, provisioner, syncHub, makeEngine };
}

describe('Final Shared Workspace Drive Identity & Direct-Child Hierarchy', () => {
  it('places Admin and Staff folders directly under original rootFolderId (no Users/Members/Workspace_ intermediates), shares workspaceId & rootFolderId, and stores unique driveFolderIds + roles in Firestore', async () => {
    const env = await setup();
    const { workspaceId, adminUid, staffUid1, staffUid2, origRootId, fsStore, mockDrive, provisioner } = env;

    fsStore.seed('workspaces', workspaceId, {
      workspaceId,
      rootFolderId: origRootId,
    });

    const adminProv = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId,
      adminUid,
      googleAccountId: 'owner@company.test',
      accessToken: 'tok',
      legacyRootFolderId: origRootId,
    });

    const forbiddenNames = mockDrive.createdFolders.map((f) => f.name);
    expect(forbiddenNames).not.toContain('Users');
    expect(forbiddenNames).not.toContain('Members');
    expect(forbiddenNames.some((n) => n.startsWith('Workspace_'))).toBe(false);

    expect(adminProv.connection.rootFolderId).toBe(origRootId);
    expect(adminProv.connection.workspaceRootFolderId).toBe(origRootId);
    expect(adminProv.connection.membersFolderId).toBe(origRootId);
    const adminDriveFolderId = adminProv.adminFolder.memberRootFolderId!;
    expect(mockDrive.nodes.get(adminDriveFolderId)?.parents).toEqual([origRootId]);

    const fsAdmin = fsStore.get('users', adminUid);
    expect(fsAdmin?.workspaceId).toBe(workspaceId);
    expect(fsAdmin?.role).toBe('admin');
    expect(fsAdmin?.driveFolderId).toBe(adminDriveFolderId);
    expect(fsAdmin?.driveFolderId).not.toBe(workspaceId);
    expect(fsAdmin?.driveFolderId).not.toBe(adminUid);

    const [s1a, s1b] = await Promise.all([
      provisioner.provisionMemberFolder({ workspaceId, userId: staffUid1, role: 'company_staff', accessToken: 'tok' }),
      provisioner.provisionMemberFolder({ workspaceId, userId: staffUid1, role: 'company_staff', accessToken: 'tok' }),
    ]);
    expect(s1a.memberFolder.memberRootFolderId).toBe(s1b.memberFolder.memberRootFolderId);

    const s2 = await provisioner.provisionMemberFolder({
      workspaceId,
      userId: staffUid2,
      role: 'company_staff',
      accessToken: 'tok',
    });

    const staff1FolderId = s1a.memberFolder.memberRootFolderId!;
    const staff2FolderId = s2.memberFolder.memberRootFolderId!;
    expect(new Set([adminDriveFolderId, staff1FolderId, staff2FolderId]).size).toBe(3);

    expect(mockDrive.nodes.get(staff1FolderId)?.parents).toEqual([origRootId]);
    expect(mockDrive.nodes.get(staff2FolderId)?.parents).toEqual([origRootId]);
    expect(s1a.workspaceRootFolderId).toBe(origRootId);
    expect(s2.workspaceRootFolderId).toBe(origRootId);

    expect(fsStore.get('users', staffUid1)?.workspaceId).toBe(workspaceId);
    expect(fsStore.get('users', staffUid1)?.role).toBe('staff');
    expect(fsStore.get('users', staffUid1)?.driveFolderId).toBe(staff1FolderId);
    expect(fsStore.get('users', staffUid2)?.driveFolderId).toBe(staff2FolderId);

    const rec = await provisioner.reconcileWorkspaceFolders({ workspaceId, accessToken: 'tok' });
    expect(rec.ok).toBe(true);
    expect(rec.issues).toEqual([]);
  });

  it('reuses a single existing direct-child folder when Firestore mapping is missing, and fails closed when duplicate matching folders exist', async () => {
    const env = await setup();
    const { workspaceId, adminUid, staffUid1, staffUid2, origRootId, fsStore, mockDrive, provisioner } = env;

    fsStore.seed('workspaces', workspaceId, { workspaceId, rootFolderId: origRootId });
    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId,
      adminUid,
      googleAccountId: 'owner@company.test',
      accessToken: 'tok',
      legacyRootFolderId: origRootId,
    });

    mockDrive.seed({
      id: 'existing_staff1_folder_id',
      name: `Staff_${staffUid1}`,
      mimeType: DRIVE_FOLDER_MIME_TYPE,
      parents: [origRootId],
      trashed: false,
    });
    const res1 = await provisioner.provisionMemberFolder({
      workspaceId,
      userId: staffUid1,
      role: 'company_staff',
      accessToken: 'tok',
    });
    expect(res1.memberFolder.memberRootFolderId).toBe('existing_staff1_folder_id');
    expect(fsStore.get('users', staffUid1)?.driveFolderId).toBe('existing_staff1_folder_id');

    mockDrive.seed({
      id: 'dup_staff2_a',
      name: `Staff_${staffUid2}`,
      mimeType: DRIVE_FOLDER_MIME_TYPE,
      parents: [origRootId],
      trashed: false,
    });
    mockDrive.seed({
      id: 'dup_staff2_b',
      name: `Staff_${staffUid2}`,
      mimeType: DRIVE_FOLDER_MIME_TYPE,
      parents: [origRootId],
      trashed: false,
    });
    await expect(
      provisioner.provisionMemberFolder({
        workspaceId,
        userId: staffUid2,
        role: 'company_staff',
        accessToken: 'tok',
      })
    ).rejects.toThrow(/Multiple existing/i);
  });

  it('rejects storing workspaceId or firebaseUid as driveFolderId, and isolates Staff files and owner_uid Stage 2 Parquet uploads', async () => {
    const env = await setup();
    const { workspaceId, adminUid, staffUid1, staffUid2, origRootId, fsStore, identityRegistry, mockDrive, provisioner, syncHub, executor } = env;

    await expect(
      identityRegistry.recordUserDriveIdentity({ firebaseUid: staffUid1, workspaceId, driveFolderId: workspaceId })
    ).rejects.toThrow(/workspaceId/i);
    await expect(
      identityRegistry.recordUserDriveIdentity({ firebaseUid: staffUid1, workspaceId, driveFolderId: staffUid1 })
    ).rejects.toThrow(/Firebase UID/i);

    fsStore.seed('workspaces', workspaceId, { workspaceId, rootFolderId: origRootId });
    const adminProv = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId,
      adminUid,
      googleAccountId: 'owner@company.test',
      accessToken: 'tok',
      legacyRootFolderId: origRootId,
    });
    const s1Prov = await provisioner.provisionMemberFolder({
      workspaceId,
      userId: staffUid1,
      role: 'company_staff',
      accessToken: 'tok',
    });
    await provisioner.provisionMemberFolder({
      workspaceId,
      userId: staffUid2,
      role: 'company_staff',
      accessToken: 'tok',
    });

    const staff1File = await provisioner.uploadFileToAuthorizedSubfolder({
      workspaceId,
      authenticatedUserId: staffUid1,
      subfolder: 'attachments',
      filename: 'proposal.pdf',
      contentType: 'application/pdf',
      bytes: Buffer.from('staff1-secret'),
      accessToken: 'tok',
    });
    const adminFile = await provisioner.uploadFileToAuthorizedSubfolder({
      workspaceId,
      authenticatedUserId: adminUid,
      subfolder: 'attachments',
      filename: 'proposal.pdf',
      contentType: 'application/pdf',
      bytes: Buffer.from('admin-secret'),
      accessToken: 'tok',
    });
    expect(staff1File.driveFileId).not.toBe(adminFile.driveFileId);
    expect(mockDrive.isDescendantOf(staff1File.driveFileId, s1Prov.memberFolder.memberRootFolderId!)).toBe(true);
    expect(mockDrive.isDescendantOf(adminFile.driveFileId, adminProv.adminFolder.memberRootFolderId!)).toBe(true);

    await expect(
      provisioner.downloadAuthorizedFile({
        workspaceId,
        authenticatedUserId: staffUid2,
        isWorkspaceAdmin: false,
        driveFileId: staff1File.driveFileId,
        accessToken: 'tok',
      })
    ).rejects.toThrow(/private|Forbidden/i);

    await syncHub.commitOperation({
      workspaceId,
      operationId: 'op_admin_ct',
      module: 'contacts',
      recordId: 'ct_admin_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'ct_admin_1', firstName: 'AdminLead', ownerUid: adminUid },
      actorUid: adminUid,
    });
    await syncHub.commitOperation({
      workspaceId,
      operationId: 'op_staff1_ct',
      module: 'contacts',
      recordId: 'ct_staff1_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'ct_staff1_1', firstName: 'StaffLead', ownerUid: staffUid1 },
      actorUid: staffUid1,
    });

    mockDrive.corruptNextParquet();
    const failEngine = env.makeEngine();
    const failSync = await failEngine.syncWorkspaceNow({ workspaceId, force: true });
    expect(failSync.synced).toBe(false);
    expect(failSync.failedCollections.length).toBeGreaterThanOrEqual(1);

    const recoverEngine = env.makeEngine();
    const okSync = await recoverEngine.syncWorkspaceNow({ workspaceId, force: true });
    expect(okSync.synced).toBe(true);
    expect(failSync.syncedOpsCount + okSync.syncedOpsCount).toBe(2);

    const allUploaded = [...failSync.filesUploaded, ...okSync.filesUploaded];
    const adminParquet = allUploaded.find(
      (f) => f.path.endsWith('.parquet') && mockDrive.isDescendantOf(f.driveFileId, adminProv.adminFolder.memberRootFolderId!)
    );
    const staff1Parquet = allUploaded.find(
      (f) => f.path.endsWith('.parquet') && mockDrive.isDescendantOf(f.driveFileId, s1Prov.memberFolder.memberRootFolderId!)
    );
    expect(adminParquet).toBeTruthy();
    expect(staff1Parquet).toBeTruthy();
    expect(adminParquet!.driveFileId).not.toBe(staff1Parquet!.driveFileId);
    expect(mockDrive.isDescendantOf(adminParquet!.driveFileId, 'decoy_duplicate_root')).toBe(false);

    const buf = mockDrive.nodes.get(staff1Parquet!.driveFileId)!.bytes!;
    expect(isParquetBuffer(buf)).toBe(true);
    const table = await readParquetTable(buf);
    expect(table.rows.length).toBe(1);
    expect(String(table.rows[0]?.data_json)).toContain('StaffLead');
    expect(crypto.createHash('sha256').update(buf).digest('hex')).toBe(staff1Parquet!.sha256);

    const ops = await executor.query<{ drive_sync_status: string }>(
      `SELECT drive_sync_status FROM sync_operations WHERE workspace_id = $1`,
      [workspaceId]
    );
    expect(ops.rows.every((r) => r.drive_sync_status === 'synced')).toBe(true);
  });
});
