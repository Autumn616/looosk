import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgliteExecutor } from '../../src/lib/postgresPool.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { WorkspaceDriveRepository } from '../../src/lib/workspaceDriveRepository.ts';
import {
  createDriveFolderRegistry,
  type DriveFolderRegistryRecord,
} from '../../src/lib/driveFolderRegistry.ts';
import {
  createFullServerCloudByosTransport,
  createServerByosBroker,
} from '../../src/lib/serverByosBroker.ts';
import { createGoogleByosTokenStore } from '../../src/lib/googleByosTokens.ts';
import {
  ARCHIVE_CHECKSUMS_PATH,
  ARCHIVE_MANIFEST_PATH,
  ARCHIVE_MODULES,
  ARCHIVE_SCHEMA_PATH,
  createCloudArchiveEngine,
  Stage1RecoveryError,
  type CloudArchiveManifest,
  type CompleteWorkspaceArchiveDocument,
} from '../../src/lib/cloudArchiveEngine.ts';
import { createStage2DriveSyncEngine } from '../../src/lib/stage2DriveSyncEngine.ts';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter.ts';
import { createSyncSseBroker } from '../../src/lib/syncSseBroker.ts';
import { WorkspaceSyncController } from '../../src/lib/syncClient.ts';
import { createEmptyWorkspaceSnapshot } from '../../src/lib/pgCrmMapper.ts';

function sha256(input: Uint8Array | Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function buildValidStage1ArchiveFiles(workspaceId: string, archiveId = 'arch_v1_109_test') {
  const snapshot = createEmptyWorkspaceSnapshot(workspaceId, '2026-01-01T00:00:00.000Z');
  snapshot.contacts = [
    {
      id: 'cnt_s1_1',
      name: 'Legacy Contact',
      email: 'legacy@example.com',
      createdAt: '2026-01-01T00:00:00.000Z',
    } as never,
  ];
  const customRoles = [
    { id: 'role_1', name: 'Sales', permissions: {} },
  ] as unknown as CompleteWorkspaceArchiveDocument['customRoles'];

  const files = new Map<string, Uint8Array>();
  const checksumEntries: Record<
    string,
    {
      path: string;
      compressedBytes: number;
      uncompressedBytes: number;
      gzipSha256: string;
      uncompressedSha256: string;
      recordCount: number;
    }
  > = {};
  const modulePaths: Record<string, string> = {};
  const moduleCounts: Record<string, number> = {};
  let totalActiveRecords = 0;

  for (const mod of ARCHIVE_MODULES) {
    const items =
      mod === 'customRoles'
        ? (customRoles as unknown as Array<Record<string, unknown>>)
        : ((snapshot as unknown as Record<string, Array<Record<string, unknown>>>)[mod] ?? []);
    const modPath = `${mod}_data.jsonl.gz`;
    modulePaths[mod] = modPath;
    moduleCounts[mod] = items.length;
    totalActiveRecords += items.length;
    const raw = Buffer.from(items.map((x) => JSON.stringify(x)).join('\n'), 'utf8');
    const gz = new Uint8Array(gzipSync(raw));
    files.set(modPath, gz);
    checksumEntries[modPath] = {
      path: modPath,
      compressedBytes: gz.byteLength,
      uncompressedBytes: raw.byteLength,
      gzipSha256: sha256(gz),
      uncompressedSha256: sha256(raw),
      recordCount: items.length,
    };
  }

  const snapshotPath = 'crm_snapshot_v001.json.gz';
  const doc: CompleteWorkspaceArchiveDocument = {
    schemaVersion: 2,
    archiveId,
    workspaceId,
    manifestVersion: 1,
    watermarkSeq: 109,
    createdAt: '2026-01-01T00:00:00.000Z',
    snapshot,
    customRoles,
    tombstones: [],
  };
  const snapRaw = Buffer.from(JSON.stringify(doc), 'utf8');
  const snapGz = new Uint8Array(gzipSync(snapRaw));
  files.set(snapshotPath, snapGz);
  checksumEntries[snapshotPath] = {
    path: snapshotPath,
    compressedBytes: snapGz.byteLength,
    uncompressedBytes: snapRaw.byteLength,
    gzipSha256: sha256(snapGz),
    uncompressedSha256: sha256(snapRaw),
    recordCount: totalActiveRecords,
  };

  const schemaRaw = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      workspaceId,
      archiveId,
      modules: ARCHIVE_MODULES,
      createdAt: '2026-01-01T00:00:00.000Z',
    }),
    'utf8'
  );
  files.set(ARCHIVE_SCHEMA_PATH, new Uint8Array(schemaRaw));

  const checksumsRaw = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      archiveId,
      workspaceId,
      watermarkSeq: 109,
      createdAt: '2026-01-01T00:00:00.000Z',
      files: checksumEntries,
    }),
    'utf8'
  );
  files.set(ARCHIVE_CHECKSUMS_PATH, new Uint8Array(checksumsRaw));

  const manifestWithoutChecksum: Omit<CloudArchiveManifest, 'manifestChecksum'> = {
    schemaVersion: 2,
    app: 'Veylo CRM',
    archiveId,
    workspaceId,
    provider: 'google-drive',
    manifestVersion: 1,
    watermarkSeq: 109,
    snapshotPath,
    checksumsPath: ARCHIVE_CHECKSUMS_PATH,
    schemaPath: ARCHIVE_SCHEMA_PATH,
    modulePaths,
    counts: {
      totalActiveRecords,
      tombstones: 0,
      modules: moduleCounts,
      attachmentRefs: 0,
    },
    snapshotSha256: sha256(snapGz),
    checksumsSha256: sha256(checksumsRaw),
    createdAt: '2026-01-01T00:00:00.000Z',
    verifiedAt: '2026-01-01T00:00:00.000Z',
  };
  const manifest: CloudArchiveManifest = {
    ...manifestWithoutChecksum,
    manifestChecksum: sha256(JSON.stringify(manifestWithoutChecksum)),
  };
  files.set(ARCHIVE_MANIFEST_PATH, new Uint8Array(Buffer.from(JSON.stringify(manifest), 'utf8')));

  return { files, manifest, totalActiveRecords };
}

describe('Stage 1 / Stage 2 registry isolation, degraded restore reporting, and scheduler telemetry', () => {
  const WS = 'ws_s1s2_iso_1';
  const ADMIN_UID = 'uid_admin_iso_1';
  const STAFF_UID = 'uid_staff_iso_1';
  const STAGE1_ROOT_ID = 'fld_s1_root';
  const ADMIN_ROOT_ID = 'fld_s2_admin_root';
  const ADMIN_CRM_ID = 'fld_s2_admin_crm';
  const STAGE1_MANIFEST_ID = 'fil_s1_manifest';
  const STAGE2_FILE_ID = 'fil_s2_att_1';
  const FOREIGN_FILE_ID = 'fil_foreign_999';

  let pgliteDb: PGlite;
  let pg: ReturnType<typeof createPgliteExecutor>;
  let syncHub: ReturnType<typeof createPostgresSyncHub>;
  let driveRepo: WorkspaceDriveRepository;

  beforeAll(async () => {
    pgliteDb = new PGlite();
    pg = createPgliteExecutor(pgliteDb);
    await runPostgresSyncMigrations(pg);
    syncHub = createPostgresSyncHub(pg);
    driveRepo = new WorkspaceDriveRepository(pg);

    await driveRepo.upsertConnection({
      workspaceId: WS,
      googleAccountId: 'admin@example.com',
      rootFolderId: STAGE1_ROOT_ID,
      workspaceRootFolderId: STAGE1_ROOT_ID,
      membersFolderId: 'fld_s2_members',
      connectionStatus: 'ready',
      connectedByUserId: ADMIN_UID,
    });
    await driveRepo.upsertMemberFolder({
      workspaceId: WS,
      userId: ADMIN_UID,
      memberRole: 'company_admin',
      memberRootFolderId: ADMIN_ROOT_ID,
      crmFolderId: ADMIN_CRM_ID,
      provisionStatus: 'completed',
      accessStatus: 'active',
    });
    await driveRepo.registerDriveFile({
      workspaceId: WS,
      ownerUid: ADMIN_UID,
      memberFolderId: ADMIN_ROOT_ID,
      parentFolderId: ADMIN_CRM_ID,
      subfolderKind: 'crm',
      driveFileId: STAGE2_FILE_ID,
      originalFilename: 'deal_brief.pdf',
      contentType: 'application/pdf',
      sizeBytes: 12,
      sourceCategory: 'attachment',
      isShared: false,
    });
  });

  afterAll(async () => {
    await pgliteDb.close();
  });

  it('isolates Stage 2 transport from legacy Stage 1 canonicalFileIds while preserving Stage 1 parent verification and PG attachment checks', async () => {
    const store = new Map<string, DriveFolderRegistryRecord>();
    const registry = createDriveFolderRegistry({
      backend: {
        name: 'test-memory',
        get: async (wsId) => store.get(wsId) ?? null,
        set: async (rec) => {
          store.set(rec.workspaceId, rec);
        },
        delete: async (wsId) => {
          store.delete(wsId);
        },
      },
    });
    await registry.saveRecord({
      workspaceId: WS,
      adminUid: ADMIN_UID,
      provider: 'google-drive',
      driveAccountEmail: 'admin@example.com',
      rootFolderId: STAGE1_ROOT_ID,
      rootFolderName: 'Veylo CRM',
      rootMimeType: 'application/vnd.google-apps.folder',
      rootParentId: null,
      registryVersion: 2,
      hierarchyMode: 'two_level',
      connectionStatus: 'connected',
      verificationStatus: 'verified',
      workspaceFolderId: null,
      sharedWorkspaceFolderId: null,
      adminFolderId: ADMIN_ROOT_ID,
      adminFolderMeta: null,
      memberFolderIds: { [ADMIN_UID]: ADMIN_ROOT_ID },
      memberFolderMeta: {},
      canonicalFileIds: {},
      subfolders: {},
      status: 'healthy',
      repairReason: null,
      duplicateRootFolderIds: [],
      lastVerifiedAtIso: new Date().toISOString(),
      updatedAtIso: new Date().toISOString(),
    });
    await registry.recordCanonicalFileId({
      workspaceId: WS,
      uid: 'workspace',
      relativePath: ARCHIVE_MANIFEST_PATH,
      fileId: STAGE1_MANIFEST_ID,
      parentFolderId: STAGE1_ROOT_ID,
      mimeType: 'application/json',
    });

    const manifestBytes = JSON.stringify({ ok: true });
    let manifestParent = STAGE1_ROOT_ID;
    const requestedUrls: string[] = [];

    const driveFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes(`/files/${STAGE1_ROOT_ID}?`)) {
        return new Response(
          JSON.stringify({
            id: STAGE1_ROOT_ID,
            name: 'Veylo CRM',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
          }),
          { status: 200 }
        );
      }
      if (url.includes(`/files/${STAGE1_MANIFEST_ID}?alt=media`)) {
        return new Response(manifestBytes, { status: 200 });
      }
      if (url.includes(`/files/${STAGE1_MANIFEST_ID}?`)) {
        return new Response(
          JSON.stringify({
            id: STAGE1_MANIFEST_ID,
            name: ARCHIVE_MANIFEST_PATH,
            mimeType: 'application/json',
            parents: [manifestParent],
            trashed: false,
            version: '1',
          }),
          { status: 200 }
        );
      }
      if (url.includes(`/files/${STAGE2_FILE_ID}?alt=media`)) {
        return new Response('pdf-bytes-ok', {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        });
      }
      if (url.includes(`/files/${STAGE2_FILE_ID}`) && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (url.includes('/files?q=')) {
        const decoded = decodeURIComponent(url);
        if (decoded.includes(`'${ADMIN_CRM_ID}' in parents`) && decoded.includes('crm_manifest.json')) {
          return new Response(
            JSON.stringify({
              files: [{ id: 'fil_s2_should_not_pollute_s1', name: 'crm_manifest.json' }],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    // 1. Direct Stage 2 transport must NEVER read or pollute legacy canonicalFileIds
    const stage2Transport = createFullServerCloudByosTransport({
      workspaceId: WS,
      provider: 'google-drive',
      accessToken: 'tok_test',
      fetchImpl: driveFetch,
      folderRegistry: registry,
      stage2RootFolderId: ADMIN_CRM_ID,
      stage2MemberRootFolderId: ADMIN_ROOT_ID,
      stage2OwnerUid: ADMIN_UID,
      stage2DriveRepository: driveRepo,
    });

    const stage2Read = await stage2Transport.readFile(ARCHIVE_MANIFEST_PATH);
    expect(stage2Read).toBeNull();
    expect(requestedUrls.some((u) => u.includes(`/files/${STAGE1_MANIFEST_ID}?`))).toBe(false);

    // Writing or deleting via Stage 2 transport must NEVER overwrite or delete Stage 1 canonicalFileIds
    await stage2Transport.writeFileConditional('contacts_s2.json', '{"id":"c1"}', null).catch(() => undefined);
    await stage2Transport.deleteFile('contacts_s2.json').catch(() => undefined);

    const afterEntry = await registry.getCanonicalFileId({
      workspaceId: WS,
      uid: 'workspace',
      relativePath: ARCHIVE_MANIFEST_PATH,
    });
    expect(afterEntry?.fileId).toBe(STAGE1_MANIFEST_ID);
    expect(afterEntry?.parentFolderId).toBe(STAGE1_ROOT_ID);

    // 2. Stage 2 attachment download resolves via PG workspace_drive_files & blocks foreign IDs
    const downloaded = await stage2Transport.downloadBinaryStream!({
      externalId: STAGE2_FILE_ID,
      relativePath: 'deal_brief.pdf',
    });
    expect(downloaded.arrayBufferFallback).toBeTypeOf('function');
    expect(Buffer.from(await downloaded.arrayBufferFallback!()).toString('utf8')).toBe('pdf-bytes-ok');

    await expect(
      stage2Transport.downloadBinaryStream!({
        externalId: FOREIGN_FILE_ID,
        relativePath: 'foreign.pdf',
      })
    ).rejects.toMatchObject({ code: 'workspace_mismatch' });

    await expect(
      stage2Transport.deleteBinaryFile!({
        externalId: FOREIGN_FILE_ID,
        relativePath: 'foreign.pdf',
      })
    ).rejects.toMatchObject({ code: 'workspace_mismatch' });

    // 3. Dedicated Stage 1 transport still resolves original manifest & rejects wrong parent
    const tokenStore = createGoogleByosTokenStore({
      encryptionSecret: crypto.randomBytes(32).toString('hex'),
    });
    await tokenStore.saveToken({
      uid: ADMIN_UID,
      workspaceId: WS,
      provider: 'google-drive',
      email: 'admin@example.com',
      accessToken: 'tok_test',
      refreshToken: 'ref_test',
      accessTokenExpiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
    });
    const broker = createServerByosBroker({
      tokenStore,
      folderRegistry: registry,
      oauthFetch: driveFetch,
      getStage2DriveRepository: () => driveRepo,
    });

    const stage1Conn = await broker.resolveLegacyStage1Transport(WS);
    expect(stage1Conn?.rootFolderId).toBe(STAGE1_ROOT_ID);
    const s1Manifest = await stage1Conn!.transport.readFile(ARCHIVE_MANIFEST_PATH);
    expect(s1Manifest?.content).toBe(manifestBytes);

    manifestParent = ADMIN_CRM_ID; // Wrong parent for Stage 1 manifest!
    await expect(broker.resolveLegacyStage1Transport(WS)).rejects.toMatchObject({
      code: 'DRIVE_IDENTITY_MISMATCH',
    });
  });

  it('preserves Stage 1 historical archive recovery validation and snapshot-only collection fallback', async () => {
    const WS_S1 = 'ws_s1_recovery_preserve';
    const { files } = buildValidStage1ArchiveFiles(WS_S1);

    const makeBroker = (fileMap: Map<string, Uint8Array>) => ({
      resolveActiveCloudConnection: async () => null,
      resolveLegacyStage1Transport: async () => ({
        provider: 'google-drive' as const,
        rootFolderId: 'fld_hist_root',
        layoutMode: 'two_level' as const,
        identitySource: 'firestore' as const,
        transport: {
          providerId: 'google-drive' as const,
          listFiles: async () => [],
          readFile: async (rel: string) => {
            const bytes = fileMap.get(rel);
            return bytes ? { content: Buffer.from(bytes).toString('utf8') } : null;
          },
          writeFileConditional: async () => {
            throw new Error('Recovery must never write to Google Drive');
          },
          deleteFile: async () => {
            throw new Error('Recovery must never delete from Google Drive');
          },
        },
      }),
      uploadBinaryBuffer: async () => {
        throw new Error('Recovery must never upload');
      },
      downloadBinaryBuffer: async (_t: unknown, rel: string) => fileMap.get(rel) ?? null,
    });

    // Valid archive passes
    const okEngine = createCloudArchiveEngine({
      executor: pg,
      syncHub,
      cloudBroker: makeBroker(new Map(files)),
    });
    const okRes = await okEngine.loadVerifiedStage1RecoverySnapshot(WS_S1);
    expect(okRes?.source).toBe('stage1_archive');
    expect(okRes?.watermarkSeq).toBe(109);
    expect(okRes?.snapshot.contacts).toHaveLength(1);

    // Corrupted manifest fails safely
    const badManifest = new Map(files);
    badManifest.set(ARCHIVE_MANIFEST_PATH, new Uint8Array(Buffer.from('{not-json', 'utf8')));
    await expect(
      createCloudArchiveEngine({ executor: pg, syncHub, cloudBroker: makeBroker(badManifest) })
        .loadVerifiedStage1RecoverySnapshot(WS_S1)
    ).rejects.toThrow(Stage1RecoveryError);

    // Missing collection archive fails safely
    const missingCol = new Map(files);
    missingCol.delete('contacts_data.jsonl.gz');
    await expect(
      createCloudArchiveEngine({ executor: pg, syncHub, cloudBroker: makeBroker(missingCol) })
        .loadVerifiedStage1RecoverySnapshot(WS_S1)
    ).rejects.toMatchObject({ code: 'STAGE1_FILES_MISSING' });

    // Corrupted checksum fails safely
    const badChecksum = new Map(files);
    badChecksum.set('contacts_data.jsonl.gz', new Uint8Array(gzipSync(Buffer.from('{"id":"tampered"}', 'utf8'))));
    await expect(
      createCloudArchiveEngine({ executor: pg, syncHub, cloudBroker: makeBroker(badChecksum) })
        .loadVerifiedStage1RecoverySnapshot(WS_S1)
    ).rejects.toMatchObject({ code: 'STAGE1_CHECKSUM_FAILED' });

    // Invalid JSONL fails safely
    const badJsonlRaw = Buffer.from('{not-valid-jsonl', 'utf8');
    const badJsonlGz = new Uint8Array(gzipSync(badJsonlRaw));
    const badJsonlMap = new Map(files);
    badJsonlMap.set('contacts_data.jsonl.gz', badJsonlGz);
    const parsedChecksums = JSON.parse(Buffer.from(files.get(ARCHIVE_CHECKSUMS_PATH)!).toString('utf8'));
    parsedChecksums.files['contacts_data.jsonl.gz'] = {
      path: 'contacts_data.jsonl.gz',
      compressedBytes: badJsonlGz.byteLength,
      uncompressedBytes: badJsonlRaw.byteLength,
      gzipSha256: sha256(badJsonlGz),
      uncompressedSha256: sha256(badJsonlRaw),
      recordCount: 1,
    };
    const updatedChecksumsBuf = Buffer.from(JSON.stringify(parsedChecksums), 'utf8');
    badJsonlMap.set(ARCHIVE_CHECKSUMS_PATH, new Uint8Array(updatedChecksumsBuf));
    const parsedMan = JSON.parse(Buffer.from(files.get(ARCHIVE_MANIFEST_PATH)!).toString('utf8'));
    const { manifestChecksum: _mc, ...manRest } = {
      ...parsedMan,
      checksumsSha256: sha256(updatedChecksumsBuf),
    };
    badJsonlMap.set(
      ARCHIVE_MANIFEST_PATH,
      new Uint8Array(Buffer.from(JSON.stringify({ ...manRest, manifestChecksum: sha256(JSON.stringify(manRest)) }), 'utf8'))
    );
    await expect(
      createCloudArchiveEngine({ executor: pg, syncHub, cloudBroker: makeBroker(badJsonlMap) })
        .loadVerifiedStage1RecoverySnapshot(WS_S1)
    ).rejects.toMatchObject({ code: 'STAGE1_CHECKSUM_FAILED' });

    // Snapshot-only corruption falls back cleanly to verified collection archives
    const badSnapOnly = new Map(files);
    badSnapOnly.set('crm_snapshot_v001.json.gz', new Uint8Array(Buffer.from('corrupt-gzip', 'utf8')));
    const fallbackRes = await createCloudArchiveEngine({
      executor: pg,
      syncHub,
      cloudBroker: makeBroker(badSnapOnly),
    }).loadVerifiedStage1RecoverySnapshot(WS_S1);
    expect(fallbackRes?.source).toBe('stage1_archive_collections');
    expect(fallbackRes?.collectionFallbackUsed).toBe(true);
    expect(fallbackRes?.snapshot.contacts).toHaveLength(1);
  });

  it('surfaces degraded restore cloudError safely in API and WorkspaceSyncController without masking valid PG data', async () => {
    const WS_DEG = 'ws_restore_degraded_1';
    await syncHub.commitOperation({
      workspaceId: WS_DEG,
      operationId: 'op_deg_1',
      actorUid: ADMIN_UID,
      actorName: 'Admin',
      module: 'contacts',
      recordId: 'cnt_deg_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'cnt_deg_1', name: 'Safe PG Contact' },
      clientCreatedAt: new Date().toISOString(),
      idempotencyKey: 'idem_deg_1',
    });

    const failingDriveEngine = createCloudArchiveEngine({
      executor: pg,
      syncHub,
      cloudBroker: {
        resolveActiveCloudConnection: async () => ({
          provider: 'google-drive',
          transport: {
            providerId: 'google-drive',
            listFiles: async () => [],
            readFile: async () => {
              const { ByosTransportError } = await import('../../src/lib/byosPartitionEngine.ts');
              throw new ByosTransportError(
                'conflict',
                'DRIVE_FOLDER_REPAIR_REQUIRED: Registered Drive file fil_secret_id_12345 is not in folder.'
              );
            },
            writeFileConditional: async () => ({}),
            deleteFile: async () => {},
          },
        }),
        uploadBinaryBuffer: async () => ({}),
        downloadBinaryBuffer: async () => null,
      },
    });

    const degradedRes = await failingDriveEngine.restoreWorkspaceForCaller({
      workspaceId: WS_DEG,
      caller: { uid: ADMIN_UID, role: 'company_admin' },
      forceFullSnapshot: true,
    });
    expect(degradedRes.degraded).toBe(true);
    expect(degradedRes.restoreStatus).toBe('postgres_only_degraded');
    expect(degradedRes.cloudError?.code).toBe('conflict');
    expect(degradedRes.cloudError?.message).not.toContain('fil_secret_id_12345');
    expect(degradedRes.snapshot?.contacts).toHaveLength(1);

    // Express router returns degraded: true alongside PG snapshot
    const app = express();
    app.use(express.json());
    app.use(
      createSyncApiRouter({
        isValidWorkspaceId: () => true,
        verifyWorkspaceCaller: async () =>
          ({
            caller: { uid: ADMIN_UID, email: 'admin@example.com' },
            teamCaller: { role: 'company_admin', isMaster: false },
          }) as never,
        syncHub,
        archiveEngine: failingDriveEngine,
        sseBroker: createSyncSseBroker(),
        postgresConfigured: true,
        postgresConfigError: null,
        getEffectivePermissions: async () => ({} as never),
        enforcePaidPass: false,
      })
    );
    const routeRes = await request(app).get(`/api/workspaces/${WS_DEG}/sync/restore`);
    expect(routeRes.status).toBe(200);
    expect(routeRes.body.degraded).toBe(true);
    expect(routeRes.body.cloudError?.code).toBe('conflict');
    expect(routeRes.body.restoreStatus).toBe('postgres_only_degraded');

    // Empty snapshot with no Drive archive reports postgres_only, not verified_drive
    const WS_EMPTY = 'ws_restore_empty_1';
    const emptyEngine = createCloudArchiveEngine({
      executor: pg,
      syncHub,
      cloudBroker: {
        resolveActiveCloudConnection: async () => null,
        uploadBinaryBuffer: async () => ({}),
        downloadBinaryBuffer: async () => null,
      },
    });
    const emptyRes = await emptyEngine.restoreWorkspaceForCaller({
      workspaceId: WS_EMPTY,
      caller: { uid: ADMIN_UID, role: 'company_admin' },
      forceFullSnapshot: true,
    });
    expect(emptyRes.degraded).toBe(false);
    expect(emptyRes.restoreStatus).toBe('postgres_only');

    // Controller preserves cloudError + restoreDegraded on HTTP 200
    const uiStates: Array<{ restoreDegraded?: boolean; cloudError?: { code: string; message: string } | null }> = [];
    const ctrl = new WorkspaceSyncController({
      workspaceId: WS_DEG,
      workspaceKey: WS_DEG,
      directPostgresMode: true,
      storageProvider: 'google-drive',
      getAuthHeaders: async () => ({ Authorization: 'Bearer test' }),
      fetchImpl: async () =>
        new Response(JSON.stringify(routeRes.body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      onRemoteStateApplied: () => {},
      onSyncUiStateChange: (ui) => {
        uiStates.push({ restoreDegraded: ui.restoreDegraded, cloudError: ui.cloudError });
      },
    });
    await ctrl.initializeAndRestore();
    const st = ctrl.getState();
    expect(st.postgresAvailable).toBe(true);
    expect(st.restoreError).toBeNull();
    expect(st.restoreDegraded).toBe(true);
    expect(st.restoreStatus).toBe('postgres_only_degraded');
    expect(st.cloudError?.code).toBe('conflict');
    expect(uiStates.at(-1)?.restoreDegraded).toBe(true);
    expect(uiStates.at(-1)?.cloudError?.code).toBe('conflict');
    ctrl.destroy();

    // Empty PostgreSQL snapshot WITH Drive failure reports postgres_only_degraded + sanitized cloudError
    const emptyDriveFailRes = await failingDriveEngine.restoreWorkspaceForCaller({
      workspaceId: 'ws_empty_drive_fail_1',
      caller: { uid: ADMIN_UID, role: 'company_admin' },
      forceFullSnapshot: true,
    });
    expect(emptyDriveFailRes.snapshot?.contacts).toHaveLength(0);
    expect(emptyDriveFailRes.degraded).toBe(true);
    expect(emptyDriveFailRes.restoreStatus).toBe('postgres_only_degraded');
    expect(emptyDriveFailRes.cloudError?.code).toBe('conflict');
    expect(emptyDriveFailRes.cloudError?.message).not.toContain('fil_secret_id_12345');

    // Successful Drive recovery returns verified_drive with degraded: false and cloudError: null
    const WS_DRIVE_OK = 'ws_restore_drive_ok_1';
    const { files: okFiles } = buildValidStage1ArchiveFiles(WS_DRIVE_OK, 'arch_ok_1');
    const okDriveEngine = createCloudArchiveEngine({
      executor: pg,
      syncHub,
      cloudBroker: {
        resolveActiveCloudConnection: async () => ({
          provider: 'google-drive',
          transport: {
            providerId: 'google-drive',
            listFiles: async () => [],
            readFile: async (rel: string) => {
              const bytes = okFiles.get(rel);
              return bytes ? { content: Buffer.from(bytes).toString('utf8') } : null;
            },
            writeFileConditional: async () => ({}),
            deleteFile: async () => {},
          },
        }),
        uploadBinaryBuffer: async () => ({}),
        downloadBinaryBuffer: async (_t: unknown, rel: string) => okFiles.get(rel) ?? null,
      },
    });
    const okRestoreRes = await okDriveEngine.restoreWorkspaceForCaller({
      workspaceId: WS_DRIVE_OK,
      caller: { uid: ADMIN_UID, role: 'company_admin' },
      forceFullSnapshot: true,
    });
    expect(okRestoreRes.degraded).toBe(false);
    expect(okRestoreRes.restoreStatus).toBe('verified_drive');
    expect(okRestoreRes.cloudError).toBeNull();
    expect(okRestoreRes.snapshot?.contacts).toHaveLength(1);

    const okCtrl = new WorkspaceSyncController({
      workspaceId: WS_DRIVE_OK,
      workspaceKey: WS_DRIVE_OK,
      directPostgresMode: true,
      storageProvider: 'google-drive',
      getAuthHeaders: async () => ({ Authorization: 'Bearer test' }),
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true, ...okRestoreRes }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      onRemoteStateApplied: () => {},
      onSyncUiStateChange: () => {},
    });
    await okCtrl.initializeAndRestore();
    expect(okCtrl.getState().restoreStatus).toBe('verified_drive');
    expect(okCtrl.getState().restoreDegraded).toBe(false);
    expect(okCtrl.getState().cloudError).toBeNull();
    okCtrl.destroy();

    // CrmWorkspace renders the degraded Drive warning banner strictly to Admins when degraded + cloudError is present
    const crmWsSource = fs.readFileSync(
      path.join(process.cwd(), 'src/components/CrmWorkspace.tsx'),
      'utf8'
    );
    expect(crmWsSource).toContain('data-testid="drive-degraded-banner"');
    expect(crmWsSource).toMatch(/effectiveIsAdmin\s*&&[\s\S]*syncUiState\.restoreDegraded\s*&&[\s\S]*syncUiState\.cloudError/);
  });

  it('tracks Stage 2 scheduler telemetry accurately and restricts diagnostics endpoint to Admins', async () => {
    let clock = Date.parse('2026-06-01T12:00:00.000Z');
    let failNext = false;
    let holdCycle = false;
    let releaseCycle!: () => void;

    const engine = createStage2DriveSyncEngine({
      executor: pg,
      repository: driveRepo,
      syncHub,
      nowMs: () => clock,
      pollIntervalMs: 30_000,
      getAccessToken: async () => ({ accessToken: 'tok', email: 'admin@example.com' }),
    });

    const origList = engine.listWorkspacesWithPendingDriveSync.bind(engine);
    engine.listWorkspacesWithPendingDriveSync = async (limit?: number) => {
      if (holdCycle) {
        await new Promise<void>((resolve) => {
          releaseCycle = resolve;
        });
      }
      if (failNext) {
        const err = new Error('sensitive db password leak') as Error & { code?: string };
        err.code = 'DRIVE_TIMEOUT';
        throw err;
      }
      return origList(limit);
    };

    expect(engine.getSchedulerTelemetry().schedulerActive).toBe(false);
    engine.startBackgroundScheduler();
    expect(engine.getSchedulerTelemetry().schedulerActive).toBe(true);
    engine.startBackgroundScheduler();
    expect(engine.getSchedulerTelemetry().schedulerActive).toBe(true);

    holdCycle = true;
    const cyclePromise = engine.runPendingSyncCycle();
    expect(engine.getSchedulerTelemetry().runningCycle).toBe(true);
    holdCycle = false;
    releaseCycle();
    await cyclePromise;
    expect(engine.getSchedulerTelemetry().runningCycle).toBe(false);
    expect(engine.getSchedulerTelemetry().lastCycleSucceededAt).toBe('2026-06-01T12:00:00.000Z');
    expect(engine.getSchedulerTelemetry().lastCycleErrorCode).toBeNull();

    clock += 60_000;
    failNext = true;
    await expect(engine.runPendingSyncCycle()).rejects.toThrow();
    const afterFail = engine.getSchedulerTelemetry();
    expect(afterFail.lastCycleFailedAt).toBe('2026-06-01T12:01:00.000Z');
    expect(afterFail.lastCycleErrorCode).toBe('DRIVE_TIMEOUT');
    expect(afterFail.runningCycle).toBe(false);

    engine.stopBackgroundScheduler();
    expect(engine.getSchedulerTelemetry().schedulerActive).toBe(false);
    engine.startBackgroundScheduler();
    expect(engine.getSchedulerTelemetry().schedulerActive).toBe(true);
    engine.stopBackgroundScheduler();

    const app = express();
    app.use(express.json());
    app.use(
      createSyncApiRouter({
        isValidWorkspaceId: () => true,
        verifyWorkspaceCaller: async (req, res, _wsId, opts) => {
          const role = req.headers['x-role'];
          if (!role) {
            res.status(401).json({ error: 'Unauthorized' });
            return null;
          }
          const isAdm = role === 'admin';
          if (opts?.requireCompanyAdmin && !isAdm) {
            res.status(403).json({ error: 'Forbidden' });
            return null;
          }
          return {
            caller: { uid: isAdm ? ADMIN_UID : STAFF_UID, email: 'u@example.com' },
            teamCaller: { role: isAdm ? 'company_admin' : 'company_staff', isMaster: false },
          } as never;
        },
        syncHub,
        archiveEngine: null,
        sseBroker: createSyncSseBroker(),
        stage2DriveSyncEngine: engine,
        postgresConfigured: true,
        postgresConfigError: null,
        getEffectivePermissions: async () => ({} as never),
        enforcePaidPass: false,
      })
    );

    const adminStatus = await request(app)
      .get(`/api/workspaces/${WS}/sync/drive-status`)
      .set('x-role', 'admin');
    expect(adminStatus.status).toBe(200);
    expect(adminStatus.body.scheduler?.lastCycleErrorCode).toBe('DRIVE_TIMEOUT');

    const staffStatus = await request(app)
      .get(`/api/workspaces/${WS}/sync/drive-status`)
      .set('x-role', 'staff');
    expect(staffStatus.status).toBe(200);
    expect(staffStatus.body.scheduler).toBeUndefined();

    const adminDiag = await request(app)
      .get(`/api/workspaces/${WS}/sync/diagnostics`)
      .set('x-role', 'admin');
    expect(adminDiag.status).toBe(200);
    expect(adminDiag.body.scheduler?.pollIntervalMs).toBe(30_000);
    expect(adminDiag.body.scheduler?.lastCycleErrorCode).toBe('DRIVE_TIMEOUT');

    const staffDiag = await request(app)
      .get(`/api/workspaces/${WS}/sync/diagnostics`)
      .set('x-role', 'staff');
    expect(staffDiag.status).toBe(403);

    const unauthStatus = await request(app).get(`/api/workspaces/${WS}/sync/drive-status`);
    expect(unauthStatus.status).toBe(401);

    const unauthDiag = await request(app).get(`/api/workspaces/${WS}/sync/diagnostics`);
    expect(unauthDiag.status).toBe(401);
  });
});
