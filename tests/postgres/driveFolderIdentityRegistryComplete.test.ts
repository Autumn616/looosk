import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DRIVE_FOLDER_MIME_TYPE,
  DriveIdentityError,
  createDriveIdentityRegistry,
  createInMemoryDriveIdentityFirestore,
} from '../../src/lib/driveIdentityRegistry.ts';
import {
  getPostgresMigrationStatus,
  runPostgresSyncMigrations,
} from '../../src/lib/postgresMigrations.ts';
import { createPgliteExecutor, type PostgresExecutor } from '../../src/lib/postgresPool.ts';
import { createWorkspaceDriveProvisioner } from '../../src/lib/workspaceDriveProvisioner.ts';
import {
  WorkspaceDriveRepository,
  buildDriveFolderKey,
} from '../../src/lib/workspaceDriveRepository.ts';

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
  const createdFolders: MockNode[] = [];

  const seed = (node: MockNode) => {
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
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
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
      createdFolders.push(node);
      return new Response(JSON.stringify({ id, name: node.name, mimeType: node.mimeType, parents: node.parents }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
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

    return new Response(JSON.stringify({ error: `Unhandled ${method} ${url.pathname}` }), { status: 404 });
  };

  return { nodes, createdFolders, seed, fetchImpl };
}

const executors: PostgresExecutor[] = [];

afterEach(async () => {
  while (executors.length > 0) {
    const ex = executors.pop();
    if (ex) await ex.drain().catch(() => undefined);
  }
});

async function setup() {
  const db = new PGlite();
  const executor = createPgliteExecutor(db);
  executors.push(executor);
  await runPostgresSyncMigrations(executor);
  const repository = new WorkspaceDriveRepository(executor);
  const fsStore = createInMemoryDriveIdentityFirestore();
  const identityRegistry = createDriveIdentityRegistry(() => fsStore);
  const drive = createMockDrive();
  const provisioner = createWorkspaceDriveProvisioner({
    repository,
    identityRegistry,
    fetchImpl: drive.fetchImpl,
  });
  return { executor, repository, fsStore, identityRegistry, drive, provisioner };
}

describe('Complete Google Drive Folder Identity Registry & Cross-DB Sync', () => {
  it('applies migration 009 idempotently and registers workspace_drive_folder_identities', async () => {
    const { executor } = await setup();
    const status = await getPostgresMigrationStatus(executor);
    expect(status.currentVersion).toBeGreaterThanOrEqual(9);
    expect(status.requiredTablesPresent).toBe(true);
    expect(status.missingTables).toEqual([]);

    const second = await runPostgresSyncMigrations(executor);
    expect(second.appliedVersions).toEqual([]);
  });

  it('persists actual Drive IDs for workspace, shared subfolders, Admin/Staff subfolders, and drive_folders in both Firestore and PostgreSQL', async () => {
    const { repository, identityRegistry, drive, provisioner } = await setup();
    const wsId = 'ws_complete_1';
    const adminUid = 'uid_admin_1';
    const staffUid = 'uid_staff_1';

    const root = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'admin@company.test',
      accessToken: 'tok',
    });
    const staff = await provisioner.provisionMemberFolder({
      workspaceId: wsId,
      userId: staffUid,
      role: 'company_staff',
      accessToken: 'tok',
    });

    const fsWs = await identityRegistry.getWorkspaceIdentity(wsId);
    expect(fsWs?.rootFolderId).toBe(root.connection.rootFolderId);
    expect(fsWs?.sharedFolderId).toBe(root.sharedFolders.sharedRootFolderId);
    expect(fsWs?.sharedFilesFolderId).toBe(root.sharedFolders.sharedFilesFolderId);
    expect(fsWs?.sharedDocumentsFolderId).toBe(root.sharedFolders.sharedDocumentsFolderId);

    const fsAdmin = await identityRegistry.getUserIdentity(adminUid);
    expect(fsAdmin?.role).toBe('admin');
    expect(fsAdmin?.driveFolderId).toBe(root.adminFolder.memberRootFolderId);
    expect(fsAdmin?.crmFolderId).toBe(root.adminFolder.crmFolderId);
    expect(fsAdmin?.importsFolderId).toBe(root.adminFolder.importsFolderId);
    expect(fsAdmin?.attachmentsFolderId).toBe(root.adminFolder.attachmentsFolderId);
    expect(fsAdmin?.exportsFolderId).toBe(root.adminFolder.exportsFolderId);
    expect(fsAdmin?.documentsFolderId).toBe(root.adminFolder.documentsFolderId);

    const fsStaff = await identityRegistry.getUserIdentity(staffUid);
    expect(fsStaff?.role).toBe('staff');
    expect(fsStaff?.driveFolderId).toBe(staff.memberFolder.memberRootFolderId);
    expect(fsStaff?.attachmentsFolderId).toBe(staff.memberFolder.attachmentsFolderId);

    // Structured subcollection + PG table parity
    const fsFolders = await identityRegistry.listWorkspaceFolderIdentities(wsId);
    const pgFolders = await repository.listFolderIdentitiesForWorkspace(wsId);
    expect(fsFolders.length).toBeGreaterThanOrEqual(18);
    expect(pgFolders.length).toBe(fsFolders.length);

    for (const pgRec of pgFolders) {
      const fsRec = fsFolders.find((f) => f.folderKey === pgRec.folderKey);
      expect(fsRec).toBeTruthy();
      expect(fsRec?.driveFolderId).toBe(pgRec.driveFolderId);
      expect(fsRec?.driveFolderId).not.toBe(wsId);
      expect(fsRec?.driveFolderId).not.toBe(pgRec.ownerUid);
    }

    // Unified resolver returns exact canonical Drive IDs
    expect(await provisioner.resolveCanonicalFolderId({ workspaceId: wsId, folderType: 'shared_files' }))
      .toBe(root.sharedFolders.sharedFilesFolderId);
    expect(await provisioner.resolveCanonicalFolderId({ workspaceId: wsId, ownerUid: staffUid, folderType: 'attachments' }))
      .toBe(staff.memberFolder.attachmentsFolderId);

    // Second provisioning run is strictly idempotent (zero new Drive folders)
    const countBefore = drive.createdFolders.length;
    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      accessToken: 'tok',
    });
    expect(drive.createdFolders.length).toBe(countBefore);
  });

  it('recreates trashed subfolders, preserves previousDriveFolderId in both DBs, and routes new uploads to replacement folder ID', async () => {
    const { repository, identityRegistry, drive, provisioner } = await setup();
    const wsId = 'ws_repair_1';
    const adminUid = 'uid_admin_2';
    const staffUid = 'uid_staff_2';

    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      accessToken: 'tok',
    });
    const staff = await provisioner.provisionMemberFolder({
      workspaceId: wsId,
      userId: staffUid,
      role: 'company_staff',
      accessToken: 'tok',
    });
    const oldAttId = staff.memberFolder.attachmentsFolderId!;

    // Upload file inside original Staff Attachments
    const origUpload = await provisioner.uploadFileToAuthorizedSubfolder({
      workspaceId: wsId,
      authenticatedUserId: staffUid,
      subfolder: 'attachments',
      filename: 'old.txt',
      contentType: 'text/plain',
      bytes: Buffer.from('original'),
      accessToken: 'tok',
    });
    expect(origUpload.parentFolderId).toBe(oldAttId);

    // Trash Staff Attachments and original file
    drive.nodes.get(oldAttId)!.trashed = true;
    drive.nodes.get(origUpload.driveFileId)!.trashed = true;

    const repair = await provisioner.repairWorkspaceFolders({
      workspaceId: wsId,
      accessToken: 'tok',
      targetUserId: staffUid,
    });
    expect(repair.ok).toBe(true);
    expect(repair.repaired).toBe(true);
    expect(repair.inaccessibleFiles.some((f) => f.driveFileId === origUpload.driveFileId)).toBe(true);

    const newAttId = await provisioner.resolveCanonicalFolderId({
      workspaceId: wsId,
      ownerUid: staffUid,
      folderType: 'attachments',
    });
    expect(newAttId).toBeTruthy();
    expect(newAttId).not.toBe(oldAttId);

    // Both Firestore and PG retain previousDriveFolderId
    const key = buildDriveFolderKey(staffUid, 'attachments');
    const fsRec = await identityRegistry.getFolderIdentity(wsId, key);
    const pgRec = await repository.getFolderIdentity(wsId, key);
    expect(fsRec?.driveFolderId).toBe(newAttId);
    expect(fsRec?.previousDriveFolderId).toBe(oldAttId);
    expect(pgRec?.driveFolderId).toBe(newAttId);
    expect(pgRec?.previousDriveFolderId).toBe(oldAttId);

    // Old file record is preserved (not silently deleted)
    const oldFileStillListed = await repository.getDriveFileById(wsId, origUpload.driveFileId);
    expect(oldFileStillListed).toBeTruthy();

    // Subsequent upload routes strictly to the replacement folder ID
    const newUpload = await provisioner.uploadFileToAuthorizedSubfolder({
      workspaceId: wsId,
      authenticatedUserId: staffUid,
      subfolder: 'attachments',
      filename: 'new.txt',
      contentType: 'text/plain',
      bytes: Buffer.from('replacement'),
      accessToken: 'tok',
    });
    expect(newUpload.parentFolderId).toBe(newAttId);
  });

  it('repairs deleted SharedDocuments and CRM collection folders (including OtherCollections/quotes & campaigns) and records them in both DBs', async () => {
    const { repository, identityRegistry, drive, provisioner } = await setup();
    const wsId = 'ws_cols_1';
    const adminUid = 'uid_admin_3';

    const root = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      accessToken: 'tok',
    });

    const oldSharedDocsId = root.sharedFolders.sharedDocumentsFolderId!;
    drive.nodes.get(oldSharedDocsId)!.trashed = true;

    const repair = await provisioner.repairWorkspaceFolders({
      workspaceId: wsId,
      accessToken: 'tok',
      collections: ['contacts', 'companies', 'deals', 'activities', 'quotes', 'campaigns'],
    });
    expect(repair.ok).toBe(true);

    const newSharedDocsId = await provisioner.resolveCanonicalFolderId({
      workspaceId: wsId,
      folderType: 'shared_documents',
    });
    expect(newSharedDocsId).toBeTruthy();
    expect(newSharedDocsId).not.toBe(oldSharedDocsId);

    const fsWs = await identityRegistry.getWorkspaceIdentity(wsId);
    expect(fsWs?.sharedDocumentsFolderId).toBe(newSharedDocsId);

    for (const col of ['contacts', 'companies', 'deals', 'activities', 'quotes', 'campaigns']) {
      const key = buildDriveFolderKey(adminUid, `collection:${col}`);
      const fsCol = await identityRegistry.getFolderIdentity(wsId, key);
      const pgCol = await repository.getFolderIdentity(wsId, key);
      expect(fsCol?.driveFolderId).toBeTruthy();
      expect(pgCol?.driveFolderId).toBe(fsCol?.driveFolderId);
    }
  });

  it('detects cross-database mismatch between Firestore and PostgreSQL without silently overwriting', async () => {
    const { identityRegistry, repository, provisioner } = await setup();
    const wsId = 'ws_mismatch_1';
    const adminUid = 'uid_admin_4';

    const root = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      accessToken: 'tok',
    });

    // Inject stale PG value for shared_files
    await repository.upsertFolderIdentity({
      workspaceId: wsId,
      folderType: 'shared_files',
      driveFolderId: 'drv_stale_pg_id',
      parentFolderId: root.sharedFolders.sharedRootFolderId,
      folderName: 'SharedFiles',
    });

    await expect(
      provisioner.resolveCanonicalFolderId({
        workspaceId: wsId,
        folderType: 'shared_files',
      })
    ).rejects.toMatchObject({
      code: 'DRIVE_IDENTITY_MISMATCH',
    });

    // Original authoritative Firestore record remains untouched
    const fsSharedFiles = await identityRegistry.getFolderIdentity(
      wsId,
      buildDriveFolderKey(null, 'shared_files')
    );
    expect(fsSharedFiles?.driveFolderId).toBe(root.sharedFolders.sharedFilesFolderId);

    // Non-repair reconciliation reports cross-DB mismatch as issue
    await repository.upsertSharedFolders({
      workspaceId: wsId,
      sharedRootFolderId: root.sharedFolders.sharedRootFolderId!,
      sharedFilesFolderId: 'drv_stale_pg_id',
      sharedDocumentsFolderId: root.sharedFolders.sharedDocumentsFolderId!,
    });
    const rec = await provisioner.reconcileWorkspaceFolders({ workspaceId: wsId, accessToken: 'tok' });
    expect(rec.ok).toBe(false);
    expect(rec.issues.some((i) => /disagrees|mismatch/i.test(i.reason))).toBe(true);
  });

  it('preserves bound legacy nested Workspace_<id>/Members hierarchy without recreating root', async () => {
    const { repository, identityRegistry, drive, provisioner } = await setup();
    const wsId = 'ws_nested_legacy';
    const adminUid = 'uid_admin_nested';

    drive.seed({
      id: 'drv_root_n',
      name: 'Veylo CRM',
      mimeType: DRIVE_FOLDER_MIME_TYPE,
      parents: [],
      trashed: false,
    });
    drive.seed({
      id: 'drv_ws_n',
      name: `Workspace_${wsId}`,
      mimeType: DRIVE_FOLDER_MIME_TYPE,
      parents: ['drv_root_n'],
      trashed: false,
      appProperties: { veyloWorkspaceId: wsId, veyloNodeKey: `workspace:${wsId}` },
    });
    drive.seed({
      id: 'drv_members_n',
      name: 'Members',
      mimeType: DRIVE_FOLDER_MIME_TYPE,
      parents: ['drv_ws_n'],
      trashed: false,
      appProperties: { veyloWorkspaceId: wsId, veyloNodeKey: `workspace:${wsId}:members` },
    });

    await repository.upsertConnection({
      workspaceId: wsId,
      rootFolderId: 'drv_root_n',
      workspaceRootFolderId: 'drv_ws_n',
      membersFolderId: 'drv_members_n',
      connectionStatus: 'provisioning',
    });

    const prov = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      accessToken: 'tok',
    });

    expect(prov.connection.rootFolderId).toBe('drv_root_n');
    expect(prov.connection.workspaceRootFolderId).toBe('drv_ws_n');
    expect(prov.connection.membersFolderId).toBe('drv_members_n');
    expect(drive.nodes.get(prov.adminFolder.memberRootFolderId!)?.parents).toEqual(['drv_members_n']);
    expect(drive.nodes.get(prov.sharedFolders.sharedRootFolderId!)?.parents).toEqual(['drv_ws_n']);

    const fsWs = await identityRegistry.getWorkspaceIdentity(wsId);
    expect(fsWs?.workspaceFolderId).toBe('drv_ws_n');
    expect(fsWs?.membersFolderId).toBe('drv_members_n');
  });

  it('refuses automatic creation on missing/trashed root and blocks duplicate matching folders', async () => {
    const { drive, provisioner, identityRegistry } = await setup();
    const wsId = 'ws_fail_closed';
    const adminUid = 'uid_admin_fc';

    const root = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      accessToken: 'tok',
    });

    // Inject duplicate SharedFiles folder under WorkspaceShared
    drive.seed({
      id: 'drv_dup_sf',
      name: 'SharedFiles',
      mimeType: DRIVE_FOLDER_MIME_TYPE,
      parents: [root.sharedFolders.sharedRootFolderId!],
      trashed: false,
    });
    drive.nodes.get(root.sharedFolders.sharedFilesFolderId!)!.trashed = true;
    drive.seed({
      id: 'drv_dup_sf_2',
      name: 'SharedFiles',
      mimeType: DRIVE_FOLDER_MIME_TYPE,
      parents: [root.sharedFolders.sharedRootFolderId!],
      trashed: false,
    });

    const dupRepair = await provisioner.repairWorkspaceFolders({
      workspaceId: wsId,
      accessToken: 'tok',
    });
    expect(dupRepair.ok).toBe(false);
    expect(dupRepair.failedFolders.some((f) => f.code === 'DUPLICATE_DRIVE_FOLDERS_DETECTED')).toBe(true);

    // Trashed workspace root fails closed (no silent recreation)
    drive.nodes.get(root.connection.rootFolderId!)!.trashed = true;
    await expect(
      provisioner.repairWorkspaceFolders({ workspaceId: wsId, accessToken: 'tok' })
    ).rejects.toThrow();

    // Firestore rootFolderId was NOT silently overwritten
    const fsWs = await identityRegistry.getWorkspaceIdentity(wsId);
    expect(fsWs?.rootFolderId).toBe(root.connection.rootFolderId);
  });

  it('rejects client-editable access to new Drive identity fields and drive_folders in firestore.rules', () => {
    const rules = fs.readFileSync('firestore.rules', 'utf8');
    expect(rules).toContain("match /drive_folders/{folderKey}");
    expect(rules).toContain("allow read, write: if false;");
    expect(rules).toContain("!('sharedFilesFolderId' in changed)");
    expect(rules).toContain("!('sharedDocumentsFolderId' in changed)");
    expect(rules).toContain("!('crmFolderId' in incoming().diff(existing()).affectedKeys())");
    expect(rules).toContain("!('attachmentsFolderId' in incoming().diff(existing()).affectedKeys())");
    expect(rules).toContain("!('role' in incoming().diff(existing()).affectedKeys())");
  });

  it('serializes concurrent provisioning and keeps Admin/Staff folders strictly isolated', async () => {
    const { provisioner, drive } = await setup();
    const wsId = 'ws_conc_1';
    const adminUid = 'uid_admin_c';
    const staffUid = 'uid_staff_c';

    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      accessToken: 'tok',
    });

    const results = await Promise.allSettled([
      provisioner.provisionMemberFolder({ workspaceId: wsId, userId: staffUid, role: 'company_staff', accessToken: 'tok' }),
      provisioner.provisionMemberFolder({ workspaceId: wsId, userId: staffUid, role: 'company_staff', accessToken: 'tok' }),
    ]);
    const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof provisioner.provisionMemberFolder>>> => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    for (const r of rejected) {
      expect((r.reason as { code?: string })?.code).toBe('DRIVE_PROVISION_LOCK_BUSY');
    }
    if (fulfilled.length === 2) {
      expect(fulfilled[0].value.memberFolder.memberRootFolderId).toBe(
        fulfilled[1].value.memberFolder.memberRootFolderId
      );
    }

    const staffFolders = drive.createdFolders.filter((f) => f.name === `Staff_${staffUid}`);
    expect(staffFolders).toHaveLength(1);

    await expect(
      provisioner.resolveAuthorizedMemberSubfolder({
        workspaceId: wsId,
        authenticatedUserId: 'uid_outsider',
        requestedSubfolder: 'attachments',
      })
    ).rejects.toMatchObject({ status: 404 });

    expect(DriveIdentityError).toBeDefined();
  });
});
