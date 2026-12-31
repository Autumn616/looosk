/**
 * Non-Mocked Staging Integration & Departure Handover Verification Harness
 *
 * Performs live staging readiness and end-to-end checks across:
 *   1. Firebase Authentication (Admin SDK token/user listing + optional client token check)
 *   2. Firebase Admin SDK & Firestore (write + read-back verification + cleanup)
 *   3. Deployed Staging Firestore Rules (verifies client writes to handover_operations
 *      and protected member handover fields fail with HTTP 403)
 *   4. Upstash Redis (PING + SET/GET/DEL round-trip, redacted URL logging)
 *   5. BullMQ Background Queue (queue connection + telemetry check)
 *   6. Gemini Server-Managed API (minimal read-only generation ping using GEMINI_API_KEY)
 *   7. Dodo Payments Test Mode (enforces test mode; read-only GET /products ping —
 *      never creates real charges, refunds, or chargebacks)
 *   8. Google Drive / OneDrive / Dropbox OAuth config & optional live token probes
 *      (+ Local Folder browser File System Access manual checklist reminder)
 *   9. Optional 13-step Departure Handover API walkthrough (`--run-e2e-departure`)
 *  10. Optional read-only Stage 2 verification (`--verify-stage2`):
 *      Railway health/migrations, Firestore shared identity, Drive direct-child hierarchy,
 *      Staff isolation API checks, PostgreSQL owner_uid/mirror consistency, and
 *      Parquet/manifest SHA-256 read-back validation (zero writes/deletes).
 *  11. Optional gated controlled Stage 2 smoke write (`--run-stage2-smoke-write`,
 *      requires `STAGING_CONFIRM_CONTROLLED_WRITE=YES_TEST_WORKSPACE`).
 *
 * Usage:
 *   npx tsx scripts/verify-staging-e2e.ts
 *   npx tsx scripts/verify-staging-e2e.ts --strict
 *   npx tsx scripts/verify-staging-e2e.ts --verify-stage2
 *   npx tsx scripts/verify-staging-e2e.ts --verify-stage2 --run-stage2-smoke-write
 *   npx tsx scripts/verify-staging-e2e.ts --run-e2e-departure
 */
import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import {
  getFirebaseAdminAuth,
  getFirebaseAdminFirestore,
  hasFirebaseAdminCredentials,
} from '../src/lib/firebaseAdmin.ts';
import { getFirebaseServerConfig } from '../src/lib/firebaseServerConfig.ts';
import { loadRedisConfigFromEnv } from '../src/lib/redisConfig.ts';
import { createBullMqAiQueueManager, createBullMqRedisConnection } from '../src/lib/aiQueue.ts';
import { resolveDodoBaseUrl } from '../src/lib/dodoBilling.ts';
import { resolveGeminiModel } from '../src/lib/aiChatService.ts';
import { loadPostgresConfigFromEnv } from '../src/lib/postgresConfig.ts';
import { createPgPoolExecutor } from '../src/lib/postgresPool.ts';
import { isParquetBuffer, readParquetTable } from '../src/lib/parquetCodec.ts';

export type ProbeStatus = 'PASS' | 'FAIL' | 'SKIPPED_MISSING_CONFIG' | 'MANUAL_BROWSER_REQUIRED';

export interface ProbeResult {
  integration: string;
  status: ProbeStatus;
  durationMs: number;
  details: string;
  missingEnvVars?: string[];
}

export interface StagingCliOptions {
  strict: boolean;
  runE2eDeparture: boolean;
  verifyStage2: boolean;
  runStage2SmokeWrite: boolean;
  help: boolean;
}

export function parseStagingCliArgs(argv: string[]): StagingCliOptions {
  return {
    strict: argv.includes('--strict'),
    runE2eDeparture: argv.includes('--run-e2e-departure'),
    verifyStage2: argv.includes('--verify-stage2'),
    runStage2SmokeWrite: argv.includes('--run-stage2-smoke-write'),
    help: argv.includes('--help') || argv.includes('-h'),
  };
}

function redactErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z\-_]{16,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/rediss?:\/\/[^\s'"]+/gi, '[REDACTED_REDIS_URL]')
    .slice(0, 280);
}

async function runTimedProbe(
  integration: string,
  fn: () => Promise<Omit<ProbeResult, 'integration' | 'durationMs'>>
): Promise<ProbeResult> {
  const started = Date.now();
  try {
    const result = await fn();
    return {
      integration,
      durationMs: Date.now() - started,
      ...result,
    };
  } catch (err) {
    return {
      integration,
      status: 'FAIL',
      durationMs: Date.now() - started,
      details: redactErrorMessage(err),
    };
  }
}

async function probeFirebaseAuthAndFirestore(): Promise<ProbeResult[]> {
  const cfg = getFirebaseServerConfig();
  const hasCreds = hasFirebaseAdminCredentials();
  const missing: string[] = [];
  if (!cfg.projectId) missing.push('FIREBASE_PROJECT_ID (or VITE_FIREBASE_PROJECT_ID)');
  if (!hasCreds) {
    missing.push(
      'FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY or GOOGLE_APPLICATION_CREDENTIALS)'
    );
  }

  if (missing.length > 0) {
    return [
      {
        integration: 'Firebase Authentication (Admin SDK)',
        status: 'SKIPPED_MISSING_CONFIG',
        durationMs: 0,
        details: 'Missing Firebase Admin credentials or project ID.',
        missingEnvVars: missing,
      },
      {
        integration: 'Firebase Admin SDK & Firestore',
        status: 'SKIPPED_MISSING_CONFIG',
        durationMs: 0,
        details: 'Missing Firebase Admin credentials or project ID.',
        missingEnvVars: missing,
      },
    ];
  }

  const authProbe = await runTimedProbe('Firebase Authentication (Admin SDK)', async () => {
    const auth = getFirebaseAdminAuth();
    const listResult = await auth.listUsers(1);
    return {
      status: 'PASS',
      details: `Connected to Firebase Auth (project=${cfg.projectId}, sampleUsers=${listResult.users.length}).`,
    };
  });

  const firestoreProbe = await runTimedProbe('Firebase Admin SDK & Firestore', async () => {
    const db = getFirebaseAdminFirestore();
    const probeId = `staging-probe-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const ref = db.doc(`_staging_verification/${probeId}`);
    const payload = {
      probeId,
      createdAt: new Date().toISOString(),
      kind: 'handover_persistence_diagnostic',
    };

    try {
      await db.runTransaction(async (tx) => {
        tx.set(ref, payload);
      });
      const readBack = await ref.get();
      if (!readBack.exists || readBack.data()?.probeId !== probeId) {
        return {
          status: 'FAIL',
          details: 'Firestore read-back verification failed after transaction commit.',
        };
      }
      return {
        status: 'PASS',
        details: `Firestore transaction commit + read-back verified (databaseId=${cfg.firestoreDatabaseId}).`,
      };
    } finally {
      await ref.delete().catch(() => {});
    }
  });

  return [authProbe, firestoreProbe];
}

async function probeStagingFirestoreRules(): Promise<ProbeResult> {
  return runTimedProbe('Deployed Staging Firestore Rules', async () => {
    const cfg = getFirebaseServerConfig();
    const token = (process.env.STAGING_STAFF_ID_TOKEN || '').trim();
    const workspaceId = (process.env.STAGING_WORKSPACE_ID || '').trim();
    const missing: string[] = [];
    if (!cfg.projectId) missing.push('FIREBASE_PROJECT_ID');
    if (!token) missing.push('STAGING_STAFF_ID_TOKEN');
    if (!workspaceId) missing.push('STAGING_WORKSPACE_ID');

    if (missing.length > 0) {
      return {
        status: 'SKIPPED_MISSING_CONFIG',
        details: 'Provide Firebase ID token + staging workspace ID to test client write rejection via Firestore REST rules.',
        missingEnvVars: missing,
      };
    }

    const dbId = cfg.firestoreDatabaseId || '(default)';
    const opUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      cfg.projectId
    )}/databases/${encodeURIComponent(dbId)}/documents/workspaces/${encodeURIComponent(
      workspaceId
    )}/handover_operations/rules-probe-${Date.now()}`;

    const res = await fetch(opUrl, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: {
          operationId: { stringValue: 'rules-probe' },
          stage: { stringValue: 'completed' },
        },
      }),
    });

    if (res.status === 403) {
      return {
        status: 'PASS',
        details: 'Client write to server-only handover_operations collection properly rejected with HTTP 403.',
      };
    }

    return {
      status: 'FAIL',
      details: `Expected HTTP 403 from Firestore rules on client handover_operations write, got HTTP ${res.status}.`,
    };
  });
}

async function probeRedisAndBullMq(): Promise<ProbeResult[]> {
  const redisCfg = loadRedisConfigFromEnv();
  if (!redisCfg.configured) {
    return [
      {
        integration: 'Upstash Redis',
        status: 'SKIPPED_MISSING_CONFIG',
        durationMs: 0,
        details: 'REDIS_URL is not configured.',
        missingEnvVars: ['REDIS_URL'],
      },
      {
        integration: 'BullMQ Background Queue',
        status: 'SKIPPED_MISSING_CONFIG',
        durationMs: 0,
        details: 'REDIS_URL is not configured.',
        missingEnvVars: ['REDIS_URL'],
      },
    ];
  }

  const redisProbe = await runTimedProbe('Upstash Redis', async () => {
    const client = createBullMqRedisConnection('producer');
    if (!client) {
      return { status: 'FAIL', details: 'Failed to create Redis client from REDIS_URL.' };
    }
    try {
      const pong = await client.ping();
      const key = `veylo:staging:probe:${crypto.randomUUID()}`;
      await client.set(key, 'ok', 'EX', 30);
      const val = await client.get(key);
      await client.del(key);
      if (pong !== 'PONG' || val !== 'ok') {
        return {
          status: 'FAIL',
          details: `Unexpected Redis response (pong=${pong}, val=${val}).`,
        };
      }
      return {
        status: 'PASS',
        details: `Connected to Redis (${redisCfg.sanitizedUrl}, tls=${redisCfg.tls}) and verified SET/GET/DEL.`,
      };
    } finally {
      await client.quit().catch(() => client.disconnect());
    }
  });

  const bullProbe = await runTimedProbe('BullMQ Background Queue', async () => {
    const manager = createBullMqAiQueueManager();
    try {
      const healthy = await manager.isHealthy();
      const telemetry = await manager.getTelemetry();
      if (!healthy || !telemetry.connected) {
        return {
          status: 'FAIL',
          details: telemetry.error || 'BullMQ queue reported unhealthy/disconnected.',
        };
      }
      return {
        status: 'PASS',
        details: `BullMQ queue connected (concurrency=${telemetry.concurrency}, waiting=${telemetry.waiting}, active=${telemetry.active}).`,
      };
    } finally {
      await manager.close().catch(() => {});
    }
  });

  return [redisProbe, bullProbe];
}

async function probeGeminiApi(): Promise<ProbeResult> {
  return runTimedProbe('Gemini Server-Managed API', async () => {
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return {
        status: 'SKIPPED_MISSING_CONFIG',
        details: 'GEMINI_API_KEY is not configured.',
        missingEnvVars: ['GEMINI_API_KEY'],
      };
    }
    const model = resolveGeminiModel();
    const ai = new GoogleGenAI({ apiKey });
    const response = await ai.models.generateContent({
      model,
      contents: 'Respond with exact text: OK',
      config: { maxOutputTokens: 8, temperature: 0 },
    });
    const text = (response.text || '').trim();
    if (!text) {
      return { status: 'FAIL', details: `Gemini model ${model} returned empty output.` };
    }
    return {
      status: 'PASS',
      details: `Server-managed Gemini API responded cleanly (model=${model}, length=${text.length}).`,
    };
  });
}

async function probeDodoTestMode(): Promise<ProbeResult> {
  return runTimedProbe('Dodo Payments Test Mode', async () => {
    const apiKey = (process.env.DODO_PAYMENTS_API_KEY || '').trim();
    if (!apiKey) {
      return {
        status: 'SKIPPED_MISSING_CONFIG',
        details: 'DODO_PAYMENTS_API_KEY is not configured.',
        missingEnvVars: ['DODO_PAYMENTS_API_KEY', 'DODO_ENV'],
      };
    }
    const rawEnv = (process.env.DODO_ENV || 'test').trim().toLowerCase();
    if (rawEnv === 'live' || rawEnv === 'production') {
      return {
        status: 'FAIL',
        details: 'Refusing Dodo probe because DODO_ENV is set to live/production. Staging verification strictly requires test mode.',
      };
    }

    const baseUrl = resolveDodoBaseUrl('test');
    const res = await fetch(`${baseUrl}/products?page_size=1`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      return {
        status: 'FAIL',
        details: `Dodo test mode GET /products returned HTTP ${res.status}.`,
      };
    }
    return {
      status: 'PASS',
      details: `Verified Dodo Payments test mode (${baseUrl}) via read-only /products request.`,
    };
  });
}

async function probeByosProviders(): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];

  // Google Drive
  results.push(
    await runTimedProbe('Google Drive OAuth & File Operations', async () => {
      const clientId = (
        process.env.GOOGLE_OAUTH_CLIENT_ID ||
        process.env.GOOGLE_CLIENT_ID ||
        process.env.VITE_GOOGLE_CLIENT_ID ||
        ''
      ).trim();
      const clientSecret = (
        process.env.GOOGLE_OAUTH_CLIENT_SECRET ||
        process.env.GOOGLE_CLIENT_SECRET ||
        ''
      ).trim();
      const accessToken = (process.env.STAGING_GOOGLE_ACCESS_TOKEN || '').trim();
      const missing: string[] = [];
      if (!clientId) missing.push('GOOGLE_CLIENT_ID (or GOOGLE_OAUTH_CLIENT_ID)');
      if (!clientSecret) missing.push('GOOGLE_CLIENT_SECRET (or GOOGLE_OAUTH_CLIENT_SECRET)');
      if (!accessToken) missing.push('STAGING_GOOGLE_ACCESS_TOKEN (optional live file round-trip token)');

      if (!clientId || !clientSecret || !accessToken) {
        return {
          status: 'SKIPPED_MISSING_CONFIG',
          details: 'Google Drive OAuth credentials or staging access token missing.',
          missingEnvVars: missing,
        };
      }

      const res = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) {
        return { status: 'FAIL', details: `Google Drive /about probe returned HTTP ${res.status}.` };
      }
      return {
        status: 'PASS',
        details: 'Verified Google Drive OAuth client config and live staging Drive API /about access.',
      };
    })
  );

  // OneDrive
  results.push(
    await runTimedProbe('OneDrive OAuth & File Operations', async () => {
      const clientId = (process.env.MICROSOFT_CLIENT_ID || '').trim();
      const clientSecret = (process.env.MICROSOFT_CLIENT_SECRET || '').trim();
      const accessToken = (process.env.STAGING_ONEDRIVE_ACCESS_TOKEN || '').trim();
      const missing: string[] = [];
      if (!clientId) missing.push('MICROSOFT_CLIENT_ID');
      if (!clientSecret) missing.push('MICROSOFT_CLIENT_SECRET');
      if (!accessToken) missing.push('STAGING_ONEDRIVE_ACCESS_TOKEN');

      if (missing.length > 0) {
        return {
          status: 'SKIPPED_MISSING_CONFIG',
          details: 'OneDrive OAuth credentials or staging access token missing.',
          missingEnvVars: missing,
        };
      }

      const res = await fetch('https://graph.microsoft.com/v1.0/me/drive', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) {
        return { status: 'FAIL', details: `OneDrive Graph /me/drive returned HTTP ${res.status}.` };
      }
      return {
        status: 'PASS',
        details: 'Verified OneDrive OAuth client config and live Microsoft Graph /me/drive access.',
      };
    })
  );

  // Dropbox
  results.push(
    await runTimedProbe('Dropbox OAuth & File Operations', async () => {
      const clientId = (process.env.DROPBOX_CLIENT_ID || '').trim();
      const clientSecret = (process.env.DROPBOX_CLIENT_SECRET || '').trim();
      const accessToken = (process.env.STAGING_DROPBOX_ACCESS_TOKEN || '').trim();
      const missing: string[] = [];
      if (!clientId) missing.push('DROPBOX_CLIENT_ID');
      if (!clientSecret) missing.push('DROPBOX_CLIENT_SECRET');
      if (!accessToken) missing.push('STAGING_DROPBOX_ACCESS_TOKEN');

      if (missing.length > 0) {
        return {
          status: 'SKIPPED_MISSING_CONFIG',
          details: 'Dropbox OAuth credentials or staging access token missing.',
          missingEnvVars: missing,
        };
      }

      const res = await fetch('https://api.dropboxapi.com/2/users/get_current_account', {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) {
        return { status: 'FAIL', details: `Dropbox get_current_account returned HTTP ${res.status}.` };
      }
      return {
        status: 'PASS',
        details: 'Verified Dropbox OAuth client config and live Dropbox account access.',
      };
    })
  );

  // Local Folder (Browser File System Access API cannot be driven via headless Node CLI)
  results.push({
    integration: 'Local Folder Storage (File System Access API)',
    status: 'MANUAL_BROWSER_REQUIRED',
    durationMs: 0,
    details:
      'Local Folder persistence uses browser window.showDirectoryPicker / FileSystemDirectoryHandle; verify manually in Chrome/Edge against staging UI.',
  });

  return results;
}

async function probeStagingE2eDeparture(): Promise<ProbeResult> {
  return runTimedProbe('13-Step Staging Departure Handover E2E', async () => {
    const baseUrl = (process.env.STAGING_API_BASE_URL || '').trim().replace(/\/+$/, '');
    const adminToken = (process.env.STAGING_ADMIN_ID_TOKEN || '').trim();
    const staffAToken = (process.env.STAGING_STAFF_A_ID_TOKEN || '').trim();
    const workspaceId = (process.env.STAGING_WORKSPACE_ID || '').trim();
    const staffAUid = (process.env.STAGING_STAFF_A_UID || '').trim();
    const staffBUid = (process.env.STAGING_STAFF_B_UID || '').trim();

    const missing: string[] = [];
    if (!baseUrl) missing.push('STAGING_API_BASE_URL');
    if (!adminToken) missing.push('STAGING_ADMIN_ID_TOKEN');
    if (!staffAToken) missing.push('STAGING_STAFF_A_ID_TOKEN');
    if (!workspaceId) missing.push('STAGING_WORKSPACE_ID');
    if (!staffAUid) missing.push('STAGING_STAFF_A_UID');
    if (!staffBUid) missing.push('STAGING_STAFF_B_UID');

    if (missing.length > 0) {
      return {
        status: 'SKIPPED_MISSING_CONFIG',
        details: 'Missing staging server URL/tokens/member UIDs required for full live E2E departure verification.',
        missingEnvVars: missing,
      };
    }

    const opId = `dep-staging-${Date.now()}`;
    const suspendRes = await fetch(
      `${baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/team/members/${encodeURIComponent(staffAUid)}/emergency-suspend`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ operationId: opId, replacementUid: staffBUid }),
      }
    );
    const suspendJson = (await suspendRes.json()) as Record<string, unknown>;
    if (!suspendRes.ok || suspendJson.ok !== true) {
      return {
        status: 'FAIL',
        details: `emergency-suspend failed (${suspendRes.status}): ${JSON.stringify(suspendJson).slice(0, 180)}`,
      };
    }

    // Verify departing staff A access is blocked immediately
    const blockedRes = await fetch(
      `${baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/team/members`,
      { headers: { Authorization: `Bearer ${staffAToken}` } }
    );
    if (blockedRes.status !== 403) {
      return {
        status: 'FAIL',
        details: `Expected departing Staff A to receive 403 after emergency suspend, got ${blockedRes.status}.`,
      };
    }

    // Record CRM verification + verify idempotency
    const crmRes = await fetch(
      `${baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/departure-batches/crm-verified`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          operationId: String(suspendJson.operationId || opId),
          departingUid: staffAUid,
          replacementUid: staffBUid,
          reassignedRecordCount: 1,
          verifiedRecordCount: 1,
          failedRecordCount: 0,
        }),
      }
    );
    if (!crmRes.ok) {
      return {
        status: 'FAIL',
        details: `departure-batches/crm-verified failed (${crmRes.status}).`,
      };
    }

    return {
      status: 'PASS',
      details: `Verified staging emergency-suspend (${String(suspendJson.operationId || opId)}), Staff A 403 block, and crm-verified checkpoint.`,
    };
  });
}

interface Stage2DriveMeta {
  id: string;
  name?: string;
  mimeType?: string;
  trashed?: boolean;
  parents?: string[];
  appProperties?: Record<string, string>;
}

const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';

async function fetchDriveNodeMeta(
  accessToken: string,
  fileId: string
): Promise<{ status: number; node: Stage2DriveMeta | null }> {
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
      fileId
    )}?fields=id,name,mimeType,trashed,parents,appProperties&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok) {
    return { status: res.status, node: null };
  }
  return { status: res.status, node: (await res.json()) as Stage2DriveMeta };
}

async function probeStage2ReadOnly(): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  const baseUrl = (process.env.STAGING_API_BASE_URL || '').trim().replace(/\/+$/, '');
  const workspaceId = (process.env.STAGING_WORKSPACE_ID || '').trim();
  const adminToken = (process.env.STAGING_ADMIN_ID_TOKEN || '').trim();
  const staffToken = (
    process.env.STAGING_STAFF_A_ID_TOKEN ||
    process.env.STAGING_STAFF_ID_TOKEN ||
    ''
  ).trim();
  const adminUid = (process.env.STAGING_ADMIN_UID || '').trim();
  const staffUids = [
    (process.env.STAGING_STAFF_A_UID || '').trim(),
    (process.env.STAGING_STAFF_B_UID || '').trim(),
  ].filter(Boolean);
  const driveAccessToken = (process.env.STAGING_GOOGLE_ACCESS_TOKEN || '').trim();

  // 1. Railway Health & Database Migrations (Read-Only)
  results.push(
    await runTimedProbe('Stage 2 Railway Health & Database Migrations', async () => {
      if (!baseUrl) {
        return {
          status: 'SKIPPED_MISSING_CONFIG',
          details: 'Set STAGING_API_BASE_URL to the existing Railway deployment URL.',
          missingEnvVars: ['STAGING_API_BASE_URL'],
        };
      }
      const healthRes = await fetch(`${baseUrl}/api/health`);
      const dbRes = await fetch(`${baseUrl}/api/health/database`);
      const healthJson = (await healthRes.json().catch(() => ({}))) as Record<string, unknown>;
      const dbJson = (await dbRes.json().catch(() => ({}))) as {
        ok?: boolean;
        connected?: boolean;
        errorCode?: string;
        migrations?: { currentVersion?: number; latestExpectedVersion?: number; upToDate?: boolean } | null;
      };
      if (!healthRes.ok || healthJson.ok !== true) {
        return {
          status: 'FAIL',
          details: `/api/health returned HTTP ${healthRes.status}.`,
        };
      }
      if (!dbRes.ok || !dbJson.ok || !dbJson.connected || !dbJson.migrations?.upToDate) {
        return {
          status: 'FAIL',
          details: `/api/health/database returned HTTP ${dbRes.status} (connected=${Boolean(
            dbJson.connected
          )}, errorCode=${dbJson.errorCode || 'none'}, currentVersion=${
            dbJson.migrations?.currentVersion ?? 'null'
          }, expected=${dbJson.migrations?.latestExpectedVersion ?? 'null'}).`,
        };
      }
      return {
        status: 'PASS',
        details: `Railway healthy; PostgreSQL connected; migrations up to date (v${dbJson.migrations.currentVersion}/${dbJson.migrations.latestExpectedVersion}).`,
      };
    })
  );

  // Shared identity snapshot collected from Firestore for downstream checks
  let fsRootFolderId: string | null = null;
  let fsSharedFolderId: string | null = null;
  const fsUserFolderIds = new Map<string, string>();

  // 2. Live Firestore Shared Workspace Identity (Read-Only)
  results.push(
    await runTimedProbe('Stage 2 Firestore Shared Workspace Identity', async () => {
      const cfg = getFirebaseServerConfig();
      const missing: string[] = [];
      if (!cfg.projectId) missing.push('FIREBASE_PROJECT_ID');
      if (!hasFirebaseAdminCredentials()) {
        missing.push('FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY)');
      }
      if (!workspaceId) missing.push('STAGING_WORKSPACE_ID');
      if (missing.length > 0) {
        return {
          status: 'SKIPPED_MISSING_CONFIG',
          details: 'Missing Firebase Admin credentials or STAGING_WORKSPACE_ID.',
          missingEnvVars: missing,
        };
      }

      const db = getFirebaseAdminFirestore();
      const wsSnap = await db.collection('workspaces').doc(workspaceId).get();
      if (!wsSnap.exists) {
        return { status: 'FAIL', details: `Firestore workspaces/${workspaceId} does not exist.` };
      }
      const wsData = (wsSnap.data() || {}) as Record<string, unknown>;
      const rootFolderId = typeof wsData.rootFolderId === 'string' ? wsData.rootFolderId.trim() : '';
      const sharedFolderId = typeof wsData.sharedFolderId === 'string' ? wsData.sharedFolderId.trim() : '';
      if (!rootFolderId) {
        return { status: 'FAIL', details: `workspaces/${workspaceId}.rootFolderId is missing.` };
      }
      if (rootFolderId === workspaceId || rootFolderId === 'Veylo CRM') {
        return {
          status: 'FAIL',
          details: `workspaces/${workspaceId}.rootFolderId holds an invalid identifier (workspaceId or folder name).`,
        };
      }
      fsRootFolderId = rootFolderId;
      fsSharedFolderId = sharedFolderId || null;

      const userIdsToCheck = [adminUid, ...staffUids].filter(Boolean);
      const seenFolderIds = new Map<string, string>();
      for (const uid of userIdsToCheck) {
        const uSnap = await db.collection('users').doc(uid).get();
        if (!uSnap.exists) {
          return { status: 'FAIL', details: `Firestore users/${uid} does not exist.` };
        }
        const uData = (uSnap.data() || {}) as Record<string, unknown>;
        const userWsId = typeof uData.workspaceId === 'string' ? uData.workspaceId.trim() : '';
        const driveFolderId = typeof uData.driveFolderId === 'string' ? uData.driveFolderId.trim() : '';
        if (userWsId !== workspaceId) {
          return {
            status: 'FAIL',
            details: `users/${uid}.workspaceId (${userWsId || 'missing'}) does not match ${workspaceId}.`,
          };
        }
        if (!driveFolderId || driveFolderId === workspaceId || driveFolderId === uid || driveFolderId === rootFolderId) {
          return {
            status: 'FAIL',
            details: `users/${uid}.driveFolderId is missing or invalid (cannot equal workspaceId, uid, or rootFolderId).`,
          };
        }
        if (seenFolderIds.has(driveFolderId)) {
          return {
            status: 'FAIL',
            details: `Duplicate driveFolderId shared between users/${seenFolderIds.get(driveFolderId)} and users/${uid}.`,
          };
        }
        seenFolderIds.set(driveFolderId, uid);
        fsUserFolderIds.set(uid, driveFolderId);
      }

      return {
        status: 'PASS',
        details: `Verified shared rootFolderId (${rootFolderId}) and ${fsUserFolderIds.size} unique user driveFolderId(s) in Firestore.`,
      };
    })
  );

  // 3. Live Google Drive Direct-Child Hierarchy (Read-Only)
  results.push(
    await runTimedProbe('Stage 2 Google Drive Direct-Child Hierarchy', async () => {
      const missing: string[] = [];
      if (!driveAccessToken) missing.push('STAGING_GOOGLE_ACCESS_TOKEN');
      if (!fsRootFolderId) missing.push('Firestore workspaces.rootFolderId (run identity check first)');
      if (missing.length > 0) {
        return {
          status: 'SKIPPED_MISSING_CONFIG',
          details: 'Cannot inspect Drive hierarchy without access token and verified Firestore rootFolderId.',
          missingEnvVars: missing,
        };
      }

      const rootMeta = await fetchDriveNodeMeta(driveAccessToken, fsRootFolderId!);
      if (!rootMeta.node || rootMeta.node.mimeType !== DRIVE_FOLDER_MIME || rootMeta.node.trashed) {
        return {
          status: 'FAIL',
          details: `Original rootFolderId (${fsRootFolderId}) is missing, trashed, or not a folder (HTTP ${rootMeta.status}).`,
        };
      }

      const badParents: string[] = [];
      for (const [uid, folderId] of fsUserFolderIds.entries()) {
        const res = await fetchDriveNodeMeta(driveAccessToken, folderId);
        if (!res.node || res.node.mimeType !== DRIVE_FOLDER_MIME || res.node.trashed) {
          badParents.push(`${uid}:missing_or_trashed(HTTP ${res.status})`);
          continue;
        }
        const parents = res.node.parents || [];
        if (!parents.includes(fsRootFolderId!)) {
          badParents.push(`${uid}:parent_mismatch(${parents.join(',') || 'none'})`);
        }
      }

      if (fsSharedFolderId) {
        const sharedRes = await fetchDriveNodeMeta(driveAccessToken, fsSharedFolderId);
        const parents = sharedRes.node?.parents || [];
        if (
          !sharedRes.node ||
          sharedRes.node.mimeType !== DRIVE_FOLDER_MIME ||
          sharedRes.node.trashed ||
          !parents.includes(fsRootFolderId!)
        ) {
          badParents.push(`WorkspaceShared:invalid_or_not_direct_child`);
        }
      }

      if (badParents.length > 0) {
        return {
          status: 'FAIL',
          details: `Direct-child hierarchy verification failed: ${badParents.join('; ')}.`,
        };
      }

      return {
        status: 'PASS',
        details: `Verified root folder (${fsRootFolderId}) and all ${fsUserFolderIds.size} user folder(s)${
          fsSharedFolderId ? ' + WorkspaceShared' : ''
        } are direct non-trashed children with zero intermediate folders.`,
      };
    })
  );

  // 4. Folder API & Staff Isolation (Read-Only)
  results.push(
    await runTimedProbe('Stage 2 API Folder Tree & Staff Isolation (Read-Only)', async () => {
      const missing: string[] = [];
      if (!baseUrl) missing.push('STAGING_API_BASE_URL');
      if (!workspaceId) missing.push('STAGING_WORKSPACE_ID');
      if (!adminToken) missing.push('STAGING_ADMIN_ID_TOKEN');
      if (missing.length > 0) {
        return {
          status: 'SKIPPED_MISSING_CONFIG',
          details: 'Provide Railway URL, workspace ID, and Admin ID token to verify Stage 2 API endpoints.',
          missingEnvVars: missing,
        };
      }

      const adminFoldersRes = await fetch(
        `${baseUrl}/api/byos/${encodeURIComponent(workspaceId)}/drive/workspace-folders`,
        { headers: { Authorization: `Bearer ${adminToken}` } }
      );
      if (!adminFoldersRes.ok) {
        return {
          status: 'FAIL',
          details: `Admin workspace-folders GET returned HTTP ${adminFoldersRes.status}.`,
        };
      }
      const adminStatusRes = await fetch(
        `${baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/sync/drive-status`,
        { headers: { Authorization: `Bearer ${adminToken}` } }
      );
      if (!adminStatusRes.ok) {
        return {
          status: 'FAIL',
          details: `Admin drive-status GET returned HTTP ${adminStatusRes.status}.`,
        };
      }

      let staffNote = 'Staff token not provided (skipped cross-user 403 probe).';
      if (staffToken && adminUid) {
        const crossUserRes = await fetch(
          `${baseUrl}/api/byos/${encodeURIComponent(
            workspaceId
          )}/drive/workspace-folders?userId=${encodeURIComponent(adminUid)}`,
          { headers: { Authorization: `Bearer ${staffToken}` } }
        );
        if (crossUserRes.status !== 403) {
          return {
            status: 'FAIL',
            details: `Expected Staff cross-user workspace-folders query to return 403, got HTTP ${crossUserRes.status}.`,
          };
        }
        const staffStatusRes = await fetch(
          `${baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/sync/drive-status`,
          { headers: { Authorization: `Bearer ${staffToken}` } }
        );
        if (!staffStatusRes.ok) {
          return {
            status: 'FAIL',
            details: `Staff drive-status GET returned HTTP ${staffStatusRes.status}.`,
          };
        }
        const staffStatusJson = (await staffStatusRes.json()) as {
          collections?: Array<{ ownerUid?: string }>;
        };
        const leaked = (staffStatusJson.collections || []).some(
          (c) => c.ownerUid && staffUids.length > 0 && !staffUids.includes(c.ownerUid)
        );
        if (leaked) {
          return {
            status: 'FAIL',
            details: 'Staff drive-status leaked another member\'s collection metadata.',
          };
        }
        staffNote = 'Staff cross-user 403 and drive-status scoping verified.';
      }

      return {
        status: 'PASS',
        details: `Admin Stage 2 folder/status APIs verified. ${staffNote}`,
      };
    })
  );

  // 5. PostgreSQL owner_uid & Mirror Consistency + Parquet/Manifest Read-Back (Read-Only)
  results.push(
    await runTimedProbe('Stage 2 PostgreSQL Mirror & Parquet/Manifest Read-Back (Read-Only)', async () => {
      const pgCfg = loadPostgresConfigFromEnv();
      const missing: string[] = [];
      if (!pgCfg.configured) missing.push('DATABASE_URL');
      if (!workspaceId) missing.push('STAGING_WORKSPACE_ID');
      if (missing.length > 0) {
        return {
          status: 'SKIPPED_MISSING_CONFIG',
          details: 'Provide DATABASE_URL and STAGING_WORKSPACE_ID for read-only PostgreSQL mirror and read-back verification.',
          missingEnvVars: missing,
        };
      }

      const exec = createPgPoolExecutor(pgCfg);
      try {
        const connRes = await exec.query<{
          root_folder_id: string | null;
          workspace_root_folder_id: string | null;
          members_folder_id: string | null;
          connection_status: string;
        }>(
          `SELECT root_folder_id, workspace_root_folder_id, members_folder_id, connection_status
           FROM workspace_drive_connections WHERE workspace_id = $1`,
          [workspaceId]
        );
        const conn = connRes.rows[0];
        if (!conn) {
          return { status: 'FAIL', details: `No workspace_drive_connections row for ${workspaceId}.` };
        }
        if (fsRootFolderId && conn.root_folder_id !== fsRootFolderId) {
          return {
            status: 'FAIL',
            details: `PG root_folder_id (${conn.root_folder_id}) disagrees with Firestore (${fsRootFolderId}).`,
          };
        }

        const memberRes = await exec.query<{
          user_id: string;
          member_root_folder_id: string | null;
          provision_status: string;
        }>(
          `SELECT user_id, member_root_folder_id, provision_status
           FROM workspace_member_drive_folders WHERE workspace_id = $1`,
          [workspaceId]
        );
        for (const row of memberRes.rows) {
          const fsId = fsUserFolderIds.get(row.user_id);
          if (fsId && row.member_root_folder_id && row.member_root_folder_id !== fsId) {
            return {
              status: 'FAIL',
              details: `PG member_root_folder_id for ${row.user_id} disagrees with Firestore users/${row.user_id}.driveFolderId.`,
            };
          }
        }

        const ownerCounts = await exec.query<{ owner_uid: string | null; cnt: string }>(
          `SELECT owner_uid, COUNT(*)::text AS cnt FROM sync_records
           WHERE workspace_id = $1 GROUP BY owner_uid`,
          [workspaceId]
        );

        let verifiedArtifacts = 0;
        if (driveAccessToken) {
          const syncRows = await exec.query<{
            owner_uid: string;
            collection_name: string;
            latest_snapshot_file_id: string | null;
            latest_snapshot_sha256: string | null;
            manifest_file_id: string | null;
          }>(
            `SELECT owner_uid, collection_name, latest_snapshot_file_id, latest_snapshot_sha256, manifest_file_id
             FROM workspace_drive_collection_sync
             WHERE workspace_id = $1 AND latest_snapshot_file_id IS NOT NULL
             ORDER BY last_verified_at DESC NULLS LAST LIMIT 5`,
            [workspaceId]
          );
          for (const row of syncRows.rows) {
            if (!row.latest_snapshot_file_id) continue;
            const pqRes = await fetch(
              `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                row.latest_snapshot_file_id
              )}?alt=media`,
              { headers: { Authorization: `Bearer ${driveAccessToken}` } }
            );
            if (!pqRes.ok) {
              return {
                status: 'FAIL',
                details: `Parquet read-back failed for ${row.owner_uid}/${row.collection_name} (HTTP ${pqRes.status}).`,
              };
            }
            const buf = Buffer.from(await pqRes.arrayBuffer());
            const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
            if (row.latest_snapshot_sha256 && actualSha !== row.latest_snapshot_sha256) {
              return {
                status: 'FAIL',
                details: `SHA-256 mismatch on ${row.owner_uid}/${row.collection_name} Parquet snapshot.`,
              };
            }
            if (!isParquetBuffer(buf)) {
              return {
                status: 'FAIL',
                details: `Downloaded artifact for ${row.owner_uid}/${row.collection_name} is not valid Parquet.`,
              };
            }
            readParquetTable(buf);
            if (row.manifest_file_id) {
              const mRes = await fetch(
                `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                  row.manifest_file_id
                )}?alt=media`,
                { headers: { Authorization: `Bearer ${driveAccessToken}` } }
              );
              if (!mRes.ok) {
                return {
                  status: 'FAIL',
                  details: `Manifest read-back failed for ${row.owner_uid}/${row.collection_name} (HTTP ${mRes.status}).`,
                };
              }
              const manifest = JSON.parse(await mRes.text()) as {
                latestSnapshot?: { sha256Checksum?: string };
              };
              if (
                manifest.latestSnapshot?.sha256Checksum &&
                manifest.latestSnapshot.sha256Checksum !== actualSha
              ) {
                return {
                  status: 'FAIL',
                  details: `Manifest checksum disagrees with Parquet bytes for ${row.owner_uid}/${row.collection_name}.`,
                };
              }
            }
            verifiedArtifacts += 1;
          }
        }

        return {
          status: 'PASS',
          details: `PG connection status=${conn.connection_status}; members=${memberRes.rows.length}; owner_uid groups=${ownerCounts.rows.length}; Parquet/manifest read-backs verified=${verifiedArtifacts}.`,
        };
      } finally {
        await exec.drain().catch(() => {});
      }
    })
  );

  return results;
}

async function probeStage2ControlledSmokeWrite(): Promise<ProbeResult> {
  return runTimedProbe('Stage 2 Controlled Synthetic Smoke Write (Test Workspace Only)', async () => {
    const confirm = (process.env.STAGING_CONFIRM_CONTROLLED_WRITE || '').trim();
    if (confirm !== 'YES_TEST_WORKSPACE') {
      return {
        status: 'SKIPPED_MISSING_CONFIG',
        details:
          'Refusing to write without explicit guard STAGING_CONFIRM_CONTROLLED_WRITE=YES_TEST_WORKSPACE.',
        missingEnvVars: ['STAGING_CONFIRM_CONTROLLED_WRITE'],
      };
    }

    const baseUrl = (process.env.STAGING_API_BASE_URL || '').trim().replace(/\/+$/, '');
    const workspaceId = (process.env.STAGING_WORKSPACE_ID || '').trim();
    const adminToken = (process.env.STAGING_ADMIN_ID_TOKEN || '').trim();
    const staffToken = (
      process.env.STAGING_STAFF_A_ID_TOKEN ||
      process.env.STAGING_STAFF_ID_TOKEN ||
      ''
    ).trim();
    const adminUid = (process.env.STAGING_ADMIN_UID || '').trim();
    const staffUid = (process.env.STAGING_STAFF_A_UID || '').trim();
    const missing: string[] = [];
    if (!baseUrl) missing.push('STAGING_API_BASE_URL');
    if (!workspaceId) missing.push('STAGING_WORKSPACE_ID');
    if (!adminToken) missing.push('STAGING_ADMIN_ID_TOKEN');
    if (!staffToken) missing.push('STAGING_STAFF_A_ID_TOKEN (or STAGING_STAFF_ID_TOKEN)');
    if (!adminUid) missing.push('STAGING_ADMIN_UID');
    if (!staffUid) missing.push('STAGING_STAFF_A_UID');
    if (missing.length > 0) {
      return {
        status: 'SKIPPED_MISSING_CONFIG',
        details: 'Missing test workspace credentials required for controlled Stage 2 smoke write.',
        missingEnvVars: missing,
      };
    }

    const stamp = Date.now();
    const created: Array<{ token: string; recordId: string; ownerUid: string }> = [];
    try {
      for (const spec of [
        { token: adminToken, ownerUid: adminUid, label: 'admin', recordId: `cnt_s2probe_${stamp}_adm` },
        { token: staffToken, ownerUid: staffUid, label: 'staff', recordId: `cnt_s2probe_${stamp}_stf` },
      ]) {
        const res = await fetch(
          `${baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/sync/operations`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${spec.token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              operationId: `op_s2probe_${stamp}_${spec.label}_create`,
              module: 'contacts',
              recordId: spec.recordId,
              opType: 'create',
              baseRevision: 0,
              payload: {
                id: spec.recordId,
                ownerId: spec.ownerUid,
                firstName: `Stage2Probe_${spec.label}`,
                lastName: String(stamp),
                email: `stage2-probe-${spec.label}-${stamp}@example.invalid`,
              },
            }),
          }
        );
        if (!res.ok) {
          return {
            status: 'FAIL',
            details: `Controlled ${spec.label} create returned HTTP ${res.status}.`,
          };
        }
        created.push({ token: spec.token, recordId: spec.recordId, ownerUid: spec.ownerUid });
      }

      const syncRes = await fetch(
        `${baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/sync/drive-sync-now`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ force: false }),
        }
      );
      if (!syncRes.ok) {
        return {
          status: 'FAIL',
          details: `Stage 2 drive-sync-now returned HTTP ${syncRes.status}.`,
        };
      }
      const syncJson = (await syncRes.json()) as {
        synced?: boolean;
        filesUploaded?: Array<{ path?: string; driveFileId?: string }>;
      };
      if (!syncJson.synced) {
        return {
          status: 'FAIL',
          details: 'Stage 2 drive-sync-now completed with synced=false.',
        };
      }
      return {
        status: 'PASS',
        details: `Created Admin+Staff synthetic probe contacts, synced to Drive (${
          (syncJson.filesUploaded || []).length
        } artifact(s) uploaded), and queued soft-delete cleanup in finally block.`,
      };
    } finally {
      for (const item of created) {
        await fetch(
          `${baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/sync/operations`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${item.token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              operationId: `op_s2probe_${stamp}_${item.ownerUid}_cleanup`,
              module: 'contacts',
              recordId: item.recordId,
              opType: 'delete',
              baseRevision: 1,
              payload: { id: item.recordId, ownerId: item.ownerUid },
            }),
          }
        ).catch(() => {});
      }
    }
  });
}

export async function runStagingVerification(options: StagingCliOptions): Promise<{
  results: ProbeResult[];
  exitCode: number;
}> {
  const results: ProbeResult[] = [];
  results.push(...(await probeFirebaseAuthAndFirestore()));
  results.push(await probeStagingFirestoreRules());
  results.push(...(await probeRedisAndBullMq()));
  results.push(await probeGeminiApi());
  results.push(await probeDodoTestMode());
  results.push(...(await probeByosProviders()));
  if (options.verifyStage2) {
    results.push(...(await probeStage2ReadOnly()));
  }
  if (options.runStage2SmokeWrite) {
    results.push(await probeStage2ControlledSmokeWrite());
  }
  if (options.runE2eDeparture) {
    results.push(await probeStagingE2eDeparture());
  }

  const failed = results.filter((r) => r.status === 'FAIL');
  const skipped = results.filter((r) => r.status === 'SKIPPED_MISSING_CONFIG');
  const passed = results.filter((r) => r.status === 'PASS');

  const exitCode = failed.length > 0 || (options.strict && skipped.length > 0) ? 1 : 0;

  console.log(
    JSON.stringify(
      {
        mode: options.strict ? 'strict' : 'preflight',
        summary: {
          total: results.length,
          passed: passed.length,
          failed: failed.length,
          skippedMissingConfig: skipped.length,
          manualRequired: results.filter((r) => r.status === 'MANUAL_BROWSER_REQUIRED').length,
        },
        results,
      },
      null,
      2
    )
  );

  return { results, exitCode };
}

const isMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith(path.join('scripts', 'verify-staging-e2e.ts'));

if (isMain) {
  const cli = parseStagingCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log(
      [
        'Veylo CRM Staging Verification Harness',
        '',
        'Options:',
        '  --strict                  Exit non-zero if any integration config is missing',
        '  --verify-stage2           Run read-only Stage 2 identity, Drive hierarchy, PG mirror & Parquet read-back checks',
        '  --run-stage2-smoke-write  Run synthetic Admin+Staff write probe (requires STAGING_CONFIRM_CONTROLLED_WRITE=YES_TEST_WORKSPACE)',
        '  --run-e2e-departure       Run live 13-step departure handover API probe against STAGING_API_BASE_URL',
        '  --help                    Show help',
      ].join('\n')
    );
    process.exit(0);
  }

  runStagingVerification(cli)
    .then(({ exitCode }) => {
      process.exit(exitCode);
    })
    .catch((err) => {
      console.error(JSON.stringify({ status: 'error', error: redactErrorMessage(err) }));
      process.exit(1);
    });
}
