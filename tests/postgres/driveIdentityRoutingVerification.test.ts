import crypto from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DRIVE_FOLDER_MIME_TYPE,
  DriveIdentityError,
  createDriveIdentityRegistry,
  createInMemoryDriveIdentityFirestore,
} from '../../src/lib/driveIdentityRegistry.ts';
import {
  createDriveFolderRegistry,
  type DriveFolderRegistryRecord,
} from '../../src/lib/driveFolderRegistry.ts';
import { createGoogleByosTokenStore } from '../../src/lib/googleByosTokens.ts';
import { readParquetTable } from '../../src/lib/parquetCodec.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import { createPgliteExecutor, type PostgresExecutor } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { createServerByosBroker } from '../../src/lib/serverByosBroker.ts';
import { createStage2DriveSyncEngine } from '../../src/lib/stage2DriveSyncEngine.ts';
import {
  createWorkspaceDriveProvisioner,
} from '../../src/lib/workspaceDriveProvisioner.ts';
import { WorkspaceDriveRepository } from '../../src/lib/workspaceDriveRepository.ts';

interface MockDriveNode {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  appProperties?: Record<string, string>;
  bytes?: Buffer;
}

interface RecordedDriveCall {
  method: string;
  pathname: string;
  query: string;
}

function createInstrumentedMockDrive() {
  let seq = 1;
  const nodes = new Map<string, MockDriveNode>();
  const createdFolders: MockDriveNode[] = [];
  const calls: RecordedDriveCall[] = [];

  const seed = (node: MockDriveNode) => {
    nodes.set(node.id, { ...node, parents: [...node.parents] });
  };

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
    const query = url.searchParams.toString();
    calls.push({ method, pathname: url.pathname, query });

    const fileMatch = url.pathname.match(/\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch && method === 'GET' && url.searchParams.get('alt') === 'media') {
      const id = decodeURIComponent(fileMatch[1]);
      const node = nodes.get(id);
      if (!node || node.trashed) return new Response('Not found', { status: 404 });
      return new Response(new Uint8Array(node.bytes ?? Buffer.alloc(0)), { status: 200 });
    }

    if (fileMatch && method === 'GET') {
      const id = decodeURIComponent(fileMatch[1]);
      const node = nodes.get(id);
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
      const id = decodeURIComponent(patchUpload[1]);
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
        const { meta, bytes } = extractMultipart(init?.body);
        if (typeof meta.name === 'string') node.name = meta.name;
        node.bytes = bytes;
      }
      return new Response(JSON.stringify({ id: node.id, name: node.name, parents: node.parents }), {
        status: 200,
      });
    }

    if (url.pathname.endsWith('/upload/drive/v3/files') && method === 'POST') {
      const { meta, bytes } = extractMultipart(init?.body);
      const id = `file_canonical_${seq++}`;
      const node: MockDriveNode = {
        id,
        name: String(meta.name || id),
        mimeType: String(meta.mimeType || 'application/octet-stream'),
        parents: Array.isArray(meta.parents) ? meta.parents.map(String) : [],
        trashed: false,
        appProperties: meta.appProperties as Record<string, string> | undefined,
        bytes,
      };
      nodes.set(id, node);
      return new Response(JSON.stringify({ id, name: node.name, parents: node.parents }), {
        status: 200,
      });
    }

    if (url.pathname.endsWith('/drive/v3/files') && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      const id = `folder_canonical_${seq++}`;
      const node: MockDriveNode = {
        id,
        name: String(body.name || id),
        mimeType: String(body.mimeType || DRIVE_FOLDER_MIME_TYPE),
        parents: Array.isArray(body.parents) ? body.parents.map(String) : [],
        trashed: false,
        appProperties: body.appProperties as Record<string, string> | undefined,
      };
      nodes.set(id, node);
      createdFolders.push(node);
      return new Response(JSON.stringify({ id, name: node.name, parents: node.parents }), {
        status: 200,
      });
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
      return new Response(JSON.stringify({ files }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: `Unhandled: ${method} ${url.pathname}` }), {
      status: 500,
    });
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

  return { nodes, createdFolders, calls, seed, fetchImpl, isDescendantOf };
}

const openExecutors: PostgresExecutor[] = [];
afterEach(async () => {
  while (openExecutors.length > 0) {
    await openExecutors.pop()?.drain().catch(() => undefined);
  }
});

async function setupHarness() {
  const workspaceId = 'ws_identity_routing_001';
  const adminUid = 'uid_admin_001';
  const staffUid = 'uid_staff_001';
  const rootFolderId = 'drive_root_veylo_crm_001';

  const db = new PGlite();
  const executor = createPgliteExecutor(db);
  openExecutors.push(executor);
  await runPostgresSyncMigrations(executor);

  const fsDb = createInMemoryDriveIdentityFirestore();
  const identityRegistry = createDriveIdentityRegistry(() => fsDb);
  const repository = new WorkspaceDriveRepository(executor);
  const syncHub = createPostgresSyncHub(executor);
  const mockDrive = createInstrumentedMockDrive();

  mockDrive.seed({
    id: rootFolderId,
    name: 'Veylo CRM',
    mimeType: DRIVE_FOLDER_MIME_TYPE,
    parents: [],
    trashed: false,
  });

  // Decoy second root folder named "Veylo" that must NEVER be touched or reused for Stage 2
  mockDrive.seed({
    id: 'drive_decoy_veylo_root',
    name: 'Veylo',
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

  const syncEngine = createStage2DriveSyncEngine({
    executor,
    repository,
    syncHub,
    identityRegistry,
    fetchImpl: mockDrive.fetchImpl,
    getAccessToken: async () => ({
      accessToken: 'admin_shared_workspace_oauth_token',
      email: 'admin@veylo.example',
    }),
  });

  return {
    workspaceId,
    adminUid,
    staffUid,
    rootFolderId,
    executor,
    fsDb,
    identityRegistry,
    repository,
    syncHub,
    mockDrive,
    provisioner,
    syncEngine,
  };
}

describe('Drive Unique Identity & File Routing Verification', () => {
  it('1-3: Never creates a second root when Firestore has canonical rootFolderId, provisions Staff_<uid> under existing root, and keeps Admin/Staff driveFolderIds distinct', async () => {
    const h = await setupHarness();
    // Seed ONLY Firestore workspace rootFolderId while PG workspace_drive_connections starts empty
    await h.fsDb
      .collection('workspaces')
      .doc(h.workspaceId)
      .set({ workspaceId: h.workspaceId, rootFolderId: h.rootFolderId });

    const adminProv = await h.provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: h.workspaceId,
      adminUid: h.adminUid,
      googleAccountId: 'admin@veylo.example',
      accessToken: 'admin_shared_workspace_oauth_token',
    });

    expect(adminProv.connection.rootFolderId).toBe(h.rootFolderId);
    expect(adminProv.connection.workspaceRootFolderId).toBe(h.rootFolderId);
    expect(
      h.mockDrive.createdFolders.some(
        (f) => f.name === 'Veylo CRM' || f.name === 'Veylo'
      )
    ).toBe(false);

    // Seed Firestore user membership without driveFolderId, then provision Staff folder under canonical root
    await h.fsDb
      .collection('users')
      .doc(h.staffUid)
      .set({ uid: h.staffUid, workspaceId: h.workspaceId });

    const staffProv = await h.provisioner.provisionMemberFolder({
      workspaceId: h.workspaceId,
      userId: h.staffUid,
      role: 'company_staff',
      accessToken: 'admin_shared_workspace_oauth_token',
    });

    const adminDriveFolderId = adminProv.adminFolder.memberRootFolderId!;
    const staffDriveFolderId = staffProv.memberFolder.memberRootFolderId!;

    expect(staffProv.workspaceRootFolderId).toBe(h.rootFolderId);
    expect(adminDriveFolderId).not.toBe(staffDriveFolderId);
    expect(h.mockDrive.nodes.get(adminDriveFolderId)?.parents).toEqual([h.rootFolderId]);
    expect(h.mockDrive.nodes.get(staffDriveFolderId)?.parents).toEqual([h.rootFolderId]);
    expect(h.mockDrive.nodes.get(staffDriveFolderId)?.name).toBe(`Staff_${h.staffUid}`);

    const fsAdmin = (await h.fsDb.collection('users').doc(h.adminUid).get()).data();
    const fsStaff = (await h.fsDb.collection('users').doc(h.staffUid).get()).data();
    expect(fsAdmin?.workspaceId).toBe(h.workspaceId);
    expect(fsStaff?.workspaceId).toBe(h.workspaceId);
    expect(fsAdmin?.driveFolderId).toBe(adminDriveFolderId);
    expect(fsStaff?.driveFolderId).toBe(staffDriveFolderId);
  });

  it('4-7: Routes Admin & Staff CRM contacts to distinct member CRM folders using Admin OAuth, retrieves by canonical Drive IDs only, and ignores identically named decoys', async () => {
    const h = await setupHarness();
    await h.fsDb
      .collection('workspaces')
      .doc(h.workspaceId)
      .set({ workspaceId: h.workspaceId, rootFolderId: h.rootFolderId });

    const adminProv = await h.provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: h.workspaceId,
      adminUid: h.adminUid,
      googleAccountId: 'admin@veylo.example',
      accessToken: 'admin_shared_workspace_oauth_token',
    });
    const staffProv = await h.provisioner.provisionMemberFolder({
      workspaceId: h.workspaceId,
      userId: h.staffUid,
      role: 'company_staff',
      accessToken: 'admin_shared_workspace_oauth_token',
    });

    const adminFolderId = adminProv.adminFolder.memberRootFolderId!;
    const staffFolderId = staffProv.memberFolder.memberRootFolderId!;
    const adminCrmFolderId = adminProv.adminFolder.crmFolderId!;
    const staffCrmFolderId = staffProv.memberFolder.crmFolderId!;

    // Commit one Admin contact & one Staff contact
    await h.syncHub.commitOperation({
      workspaceId: h.workspaceId,
      operationId: 'op_admin_contact_1',
      module: 'contacts',
      recordId: 'cnt_admin_only',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'cnt_admin_only', firstName: 'AdminOnlyLead', ownerUid: h.adminUid },
      actorUid: h.adminUid,
    });
    await h.syncHub.commitOperation({
      workspaceId: h.workspaceId,
      operationId: 'op_staff_contact_1',
      module: 'contacts',
      recordId: 'cnt_staff_only',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'cnt_staff_only', firstName: 'StaffOnlyLead', ownerUid: h.staffUid },
      actorUid: h.staffUid,
    });

    const syncRes = await h.syncEngine.syncWorkspaceNow({
      workspaceId: h.workspaceId,
      force: true,
    });
    expect(syncRes.synced).toBe(true);
    expect(syncRes.syncedOpsCount).toBe(2);

    const staffColSync = await h.repository.getCollectionSync(
      h.workspaceId,
      h.staffUid,
      'contacts'
    );
    const adminColSync = await h.repository.getCollectionSync(
      h.workspaceId,
      h.adminUid,
      'contacts'
    );
    expect(staffColSync?.latestSnapshotFileId).toBeTruthy();
    expect(adminColSync?.latestSnapshotFileId).toBeTruthy();
    expect(staffColSync?.latestSnapshotFileId).not.toBe(adminColSync?.latestSnapshotFileId);

    // Verify Admin Parquet contains ONLY Admin contact inside Admin_<uid>/CRM/contacts/
    const adminParquetBuf = h.mockDrive.nodes.get(adminColSync!.latestSnapshotFileId!)!.bytes!;
    const adminTable = await readParquetTable(adminParquetBuf);
    expect(adminTable.rows.map((r) => String(r.data_json)).join('|')).toContain('AdminOnlyLead');
    expect(adminTable.rows.map((r) => String(r.data_json)).join('|')).not.toContain('StaffOnlyLead');
    expect(
      h.mockDrive.isDescendantOf(adminColSync!.latestSnapshotFileId!, adminFolderId)
    ).toBe(true);
    expect(
      h.mockDrive.isDescendantOf(adminColSync!.latestSnapshotFileId!, staffFolderId)
    ).toBe(false);

    // Verify Staff Parquet contains ONLY Staff contact inside Staff_<uid>/CRM/contacts/
    const staffParquetBuf = h.mockDrive.nodes.get(staffColSync!.latestSnapshotFileId!)!.bytes!;
    const staffTable = await readParquetTable(staffParquetBuf);
    expect(staffTable.rows.map((r) => String(r.data_json)).join('|')).toContain('StaffOnlyLead');
    expect(staffTable.rows.map((r) => String(r.data_json)).join('|')).not.toContain('AdminOnlyLead');
    expect(
      h.mockDrive.isDescendantOf(staffColSync!.latestSnapshotFileId!, staffFolderId)
    ).toBe(true);
    expect(
      h.mockDrive.isDescendantOf(staffColSync!.latestSnapshotFileId!, adminFolderId)
    ).toBe(false);
    expect(
      h.mockDrive.isDescendantOf(staffColSync!.latestSnapshotFileId!, 'drive_decoy_veylo_root')
    ).toBe(false);

    // Upload identically-named attachment files for Staff & Admin
    const staffAtt = await h.provisioner.uploadFileToAuthorizedSubfolder({
      workspaceId: h.workspaceId,
      authenticatedUserId: h.staffUid,
      subfolder: 'attachments',
      filename: 'proposal.pdf',
      contentType: 'application/pdf',
      bytes: Buffer.from('staff-canonical-pdf'),
      accessToken: 'admin_shared_workspace_oauth_token',
    });
    // Seed arbitrary identically-named decoy files under Staff CRM, Attachments, and decoy root
    h.mockDrive.seed({
      id: 'decoy_manifest_file',
      name: 'manifest.json',
      mimeType: 'application/json',
      parents: [staffCrmFolderId],
      trashed: false,
      bytes: Buffer.from('{"decoy":true}'),
    });
    h.mockDrive.seed({
      id: 'decoy_parquet_file',
      name: 'contacts_part_0001.parquet',
      mimeType: 'application/octet-stream',
      parents: [adminCrmFolderId],
      trashed: false,
      bytes: Buffer.from('CORRUPT_DECOY_PARQUET'),
    });
    h.mockDrive.seed({
      id: 'decoy_proposal_pdf',
      name: 'proposal.pdf',
      mimeType: 'application/pdf',
      parents: [staffProv.memberFolder.attachmentsFolderId!],
      trashed: false,
      bytes: Buffer.from('DECOY_PDF_SHOULD_NEVER_DOWNLOAD'),
    });

    // Clear Drive call log before retrieval checks so we prove ZERO filename-search calls happen
    h.mockDrive.calls.length = 0;

    // 1) Attachment download uses canonical driveFileId and never reads decoy proposal.pdf
    const dl = await h.provisioner.downloadAuthorizedFile({
      workspaceId: h.workspaceId,
      authenticatedUserId: h.staffUid,
      isWorkspaceAdmin: false,
      driveFileId: staffAtt.driveFileId,
      accessToken: 'admin_shared_workspace_oauth_token',
    });
    expect((await dl.bytes()).toString('utf8')).toBe('staff-canonical-pdf');
    expect(
      h.mockDrive.calls.some(
        (c) => c.pathname === '/drive/v3/files' && decodeURIComponent(c.query).includes('proposal.pdf')
      )
    ).toBe(false);

    // 2) Delete PG synced records and run Stage 2 pull: restores strictly by canonical Drive IDs
    await h.executor.query(`DELETE FROM sync_records WHERE workspace_id = $1`, [h.workspaceId]);
    h.mockDrive.calls.length = 0;

    const pullRes = await h.syncEngine.pullFromGoogleDrive({
      workspaceId: h.workspaceId,
      actorUid: h.adminUid,
      actorRole: 'company_admin',
      isMaster: true,
      applyMode: 'apply',
      includeLegacyStage1: false,
    });
    expect(pullRes.errors).toEqual([]);
    expect(pullRes.restoredCount).toBe(2);

    // Assert Drive search-by-filename was NEVER executed for manifest/parquet during pull
    // (only folder appProperties discovery for CRM collection containers may run, never name= queries)
    const nameSearchQueries = h.mockDrive.calls.filter((c) => {
      if (c.pathname !== '/drive/v3/files' || c.method !== 'GET') return false;
      const decodedQ = decodeURIComponent(c.query);
      return /\bname\s*=/.test(decodedQ);
    });
    expect(nameSearchQueries).toEqual([]);
    expect(h.mockDrive.calls.some((c) => c.pathname.includes('decoy_manifest_file'))).toBe(false);
    expect(h.mockDrive.calls.some((c) => c.pathname.includes('decoy_parquet_file'))).toBe(false);

    const restoredRows = await h.executor.query<{ record_id: string; owner_uid: string }>(
      `SELECT record_id, owner_uid FROM sync_records WHERE workspace_id = $1 ORDER BY record_id ASC`,
      [h.workspaceId]
    );
    expect(restoredRows.rows).toEqual([
      { record_id: 'cnt_admin_only', owner_uid: h.adminUid },
      { record_id: 'cnt_staff_only', owner_uid: h.staffUid },
    ]);
  });

  it('8: Fails closed on Firestore vs PostgreSQL identity mismatch (rootFolderId and member driveFolderId)', async () => {
    const h = await setupHarness();
    await h.fsDb
      .collection('workspaces')
      .doc(h.workspaceId)
      .set({ workspaceId: h.workspaceId, rootFolderId: h.rootFolderId });

    await h.provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: h.workspaceId,
      adminUid: h.adminUid,
      googleAccountId: 'admin@veylo.example',
      accessToken: 'admin_shared_workspace_oauth_token',
    });

    // Inject conflicting PG rootFolderId vs Firestore rootFolderId directly
    await h.executor.query(
      `UPDATE workspace_drive_connections SET root_folder_id = $2 WHERE workspace_id = $1`,
      [h.workspaceId, 'drive_conflicting_root_id']
    );

    await expect(
      h.provisioner.provisionMemberFolder({
        workspaceId: h.workspaceId,
        userId: h.staffUid,
        role: 'company_staff',
        accessToken: 'admin_shared_workspace_oauth_token',
      })
    ).rejects.toThrowError(DriveIdentityError);

    const syncMismatch = await h.syncEngine.syncWorkspaceNow({
      workspaceId: h.workspaceId,
      force: true,
    });
    expect(syncMismatch.synced).toBe(false);
    expect(syncMismatch.errorCode).toBe('DRIVE_IDENTITY_MISMATCH');
    expect(syncMismatch.errorMessage).toMatch(/disagrees|mismatch/i);

    const pullMismatch = await h.syncEngine.pullFromGoogleDrive({
      workspaceId: h.workspaceId,
      actorUid: h.adminUid,
      actorRole: 'company_admin',
      isMaster: true,
      applyMode: 'apply',
      includeLegacyStage1: false,
    });
    expect(pullMismatch.errorCode).toBe('DRIVE_IDENTITY_MISMATCH');

    // Restore root_folder_id, provision Staff, then inject conflicting member driveFolderId in PG
    await h.executor.query(
      `UPDATE workspace_drive_connections SET root_folder_id = $2 WHERE workspace_id = $1`,
      [h.workspaceId, h.rootFolderId]
    );
    await h.provisioner.provisionMemberFolder({
      workspaceId: h.workspaceId,
      userId: h.staffUid,
      role: 'company_staff',
      accessToken: 'admin_shared_workspace_oauth_token',
    });
    await h.executor.query(
      `UPDATE workspace_member_drive_folders SET member_root_folder_id = $3 WHERE workspace_id = $1 AND user_id = $2`,
      [h.workspaceId, h.staffUid, 'drive_conflicting_staff_folder']
    );
    const staffPullMismatch = await h.syncEngine.pullFromGoogleDrive({
      workspaceId: h.workspaceId,
      actorUid: h.staffUid,
      actorRole: 'company_staff',
      isMaster: false,
      applyMode: 'apply',
      includeLegacyStage1: false,
    });
    expect(staffPullMismatch.errorCode).toBe('DRIVE_IDENTITY_MISMATCH');
  });

  it('9: Fails closed with DRIVE_FOLDER_REPAIR_REQUIRED when canonical root folder is missing or trashed (never creates a second root)', async () => {
    const h = await setupHarness();
    await h.fsDb
      .collection('workspaces')
      .doc(h.workspaceId)
      .set({ workspaceId: h.workspaceId, rootFolderId: h.rootFolderId });

    // Trash canonical root folder in Drive
    h.mockDrive.nodes.get(h.rootFolderId)!.trashed = true;

    await expect(
      h.provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: h.workspaceId,
        adminUid: h.adminUid,
        googleAccountId: 'admin@veylo.example',
        accessToken: 'admin_shared_workspace_oauth_token',
      })
    ).rejects.toMatchObject({ code: 'DRIVE_FOLDER_REPAIR_REQUIRED' });

    expect(h.mockDrive.createdFolders.length).toBe(0);

    // Also test deleted (404) canonical root folder
    h.mockDrive.nodes.delete(h.rootFolderId);
    await expect(
      h.provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: h.workspaceId,
        adminUid: h.adminUid,
        googleAccountId: 'admin@veylo.example',
        accessToken: 'admin_shared_workspace_oauth_token',
      })
    ).rejects.toMatchObject({ code: 'DRIVE_FOLDER_REPAIR_REQUIRED' });

    expect(h.mockDrive.createdFolders.length).toBe(0);
  });

  it('10: Enforces Stage 1 legacy archive vs Stage 2 folder isolation in ServerByosBroker', async () => {
    const h = await setupHarness();
    await h.fsDb
      .collection('workspaces')
      .doc(h.workspaceId)
      .set({ workspaceId: h.workspaceId, rootFolderId: h.rootFolderId });

    const adminProv = await h.provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: h.workspaceId,
      adminUid: h.adminUid,
      googleAccountId: 'admin@veylo.example',
      accessToken: 'admin_shared_workspace_oauth_token',
    });

    const stage1ManifestId = 'stage1_legacy_manifest_id_001';
    const regStore = new Map<string, DriveFolderRegistryRecord>();
    const folderRegistry = createDriveFolderRegistry({
      backend: {
        name: 'test-memory',
        get: async (wsId) => regStore.get(wsId) ?? null,
        set: async (rec) => {
          regStore.set(rec.workspaceId, rec);
        },
        delete: async (wsId) => {
          regStore.delete(wsId);
        },
      },
    });
    await folderRegistry.saveRecord({
      workspaceId: h.workspaceId,
      adminUid: h.adminUid,
      provider: 'google-drive',
      driveAccountEmail: 'admin@veylo.example',
      rootFolderId: h.rootFolderId,
      rootFolderName: 'Veylo CRM',
      rootMimeType: DRIVE_FOLDER_MIME_TYPE,
      rootParentId: null,
      registryVersion: 2,
      hierarchyMode: 'two_level',
      connectionStatus: 'connected',
      verificationStatus: 'verified',
      workspaceFolderId: null,
      sharedWorkspaceFolderId: null,
      adminFolderId: adminProv.adminFolder.memberRootFolderId,
      adminFolderMeta: null,
      memberFolderIds: { [h.adminUid]: adminProv.adminFolder.memberRootFolderId! },
      memberFolderMeta: {},
      canonicalFileIds: {},
      subfolders: {},
      status: 'healthy',
      repairReason: null,
      duplicateRootFolderIds: [],
      lastVerifiedAtIso: new Date().toISOString(),
      updatedAtIso: new Date().toISOString(),
    });
    await folderRegistry.recordCanonicalFileId({
      workspaceId: h.workspaceId,
      uid: 'workspace',
      relativePath: 'crm_manifest.json',
      fileId: stage1ManifestId,
      parentFolderId: h.rootFolderId,
      mimeType: 'application/json',
    });

    h.mockDrive.seed({
      id: stage1ManifestId,
      name: 'crm_manifest.json',
      mimeType: 'application/json',
      parents: [h.rootFolderId],
      trashed: false,
      bytes: Buffer.from('{"archiveId":"stage1_ok"}'),
    });

    const tokenStore = createGoogleByosTokenStore({
      encryptionSecret: crypto.randomBytes(32).toString('hex'),
    });
    await tokenStore.saveToken({
      uid: h.adminUid,
      workspaceId: h.workspaceId,
      provider: 'google-drive',
      email: 'admin@veylo.example',
      accessToken: 'admin_shared_workspace_oauth_token',
      refreshToken: 'ref_tok',
      accessTokenExpiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
    });

    const broker = createServerByosBroker({
      tokenStore,
      folderRegistry,
      oauthFetch: h.mockDrive.fetchImpl,
      getStage2DriveRepository: () => h.repository,
    });

    // Stage 2 active connection must resolve to Admin CRM folder and must NOT expose Stage 1 manifest
    const activeConn = await broker.resolveActiveCloudConnection(h.workspaceId);
    expect(activeConn).toBeTruthy();
    const s2Read = await activeConn!.transport.readFile('crm_manifest.json');
    expect(s2Read).toBeNull();

    // Stage 2 connection must NOT silently fall back to Stage 1 if connection is not ready
    await h.executor.query(
      `UPDATE workspace_drive_connections SET connection_status = 'needs_reconnect' WHERE workspace_id = $1`,
      [h.workspaceId]
    );
    expect(await broker.resolveActiveCloudConnection(h.workspaceId)).toBeNull();

    // Dedicated Stage 1 transport reads legacy manifest safely as read-only and blocks writes
    const s1Conn = await broker.resolveLegacyStage1Transport(h.workspaceId);
    expect(s1Conn?.rootFolderId).toBe(h.rootFolderId);
    const s1Manifest = await s1Conn!.transport.readFile('crm_manifest.json');
    expect(s1Manifest?.content).toBe('{"archiveId":"stage1_ok"}');
    await expect(
      s1Conn!.transport.writeFileConditional('crm_manifest.json', '{}', null)
    ).rejects.toThrow(/read-only/i);

    // If Stage 1 registry entry points into a Stage 2 Admin/CRM folder, resolveLegacyStage1Transport rejects it
    await folderRegistry.recordCanonicalFileId({
      workspaceId: h.workspaceId,
      uid: 'workspace',
      relativePath: 'crm_manifest.json',
      fileId: 'colliding_s2_manifest_id',
      parentFolderId: adminProv.adminFolder.crmFolderId!,
      mimeType: 'application/json',
    });
    h.mockDrive.seed({
      id: 'colliding_s2_manifest_id',
      name: 'crm_manifest.json',
      mimeType: 'application/json',
      parents: [adminProv.adminFolder.crmFolderId!],
      trashed: false,
      bytes: Buffer.from('{"collided":true}'),
    });
    await expect(broker.resolveLegacyStage1Transport(h.workspaceId)).rejects.toMatchObject({
      code: 'DRIVE_IDENTITY_MISMATCH',
    });
  });
});
