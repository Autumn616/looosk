import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  canCallerAccessLinkedEntity,
  filterVisibleFileLinksForCaller,
} from '../../src/lib/byosAttachmentPolicy.ts';
import { resolveStage2CacheEvictionEnabled } from '../../src/lib/drivePersistenceConfig.ts';
import {
  REQUIRED_PRODUCTION_SECRET_KEYS,
  validateProductionSecrets,
} from '../../src/lib/productionSecurityConfig.ts';
import {
  canAccessAssignedRecord,
  canDeleteSharedRecord,
  filterRecordsForStaffVisibility,
  getRecordAccessLevel,
} from '../../src/lib/rbac.ts';
import { filterSnapshotForCallerVisibility } from '../../src/lib/serverByosBroker.ts';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm.ts';

const staffCtx = {
  uid: 'uid_staff_a',
  email: 'staff@acme.test',
  emailVerified: true,
  systemRole: 'company_staff' as const,
  companyId: 'ws_iso',
  isMasterAdmin: false,
  isAdminStaff: false,
  isCompanyAdmin: false,
  isCompanyStaff: true,
};

describe('AUDIT.md Remediation Security, Config & Contract Tests', () => {
  describe('Step 1 — Fail-closed staff visibility defaults', () => {
    const records = [
      { id: 'r1', ownerId: 'uid_staff_a' },
      { id: 'r2', ownerId: 'uid_staff_b' },
      { id: 'r3', ownerId: 'uid_admin', sharedWithUids: ['uid_staff_a'] },
    ];

    it('defaults undefined or invalid staffVisibilityMode to assigned (fail-closed) in RBAC helpers', () => {
      for (const badMode of [undefined, 'invalid' as unknown as 'all']) {
        expect(filterRecordsForStaffVisibility(records, staffCtx, badMode).map((r) => r.id)).toEqual([
          'r1',
          'r3',
        ]);
        expect(canAccessAssignedRecord(staffCtx, 'uid_staff_b', badMode)).toBe(false);
        expect(canAccessAssignedRecord(staffCtx, 'uid_staff_a', badMode)).toBe(true);
        expect(getRecordAccessLevel(staffCtx, { ownerId: 'uid_staff_b' }, badMode)).toBe('none');
        expect(canDeleteSharedRecord(staffCtx, { ownerId: 'uid_staff_b' }, badMode)).toBe(false);
      }

      // Only explicit 'all' grants workspace-wide staff visibility
      expect(filterRecordsForStaffVisibility(records, staffCtx, 'all')).toHaveLength(3);
      expect(canAccessAssignedRecord(staffCtx, 'uid_staff_b', 'all')).toBe(true);
    });

    it('fails closed in BYOS attachment policy when staffVisibilityMode is missing or invalid', () => {
      const baseSnap: WorkspaceBackupSnapshot = {
        schemaVersion: 2,
        exportedAt: '2026-12-31T00:00:00.000Z',
        workspace: {
          id: 'ws_iso',
          name: 'Test Co',
          industry: '',
          currency: 'USD',
          monthlyGoal: 0,
          interfaceMode: 'complete',
          customStages: [],
          pipelines: [],
          customFields: [],
          dashboardLayout: [],
          // Intentionally omit staffVisibilityMode
          fileLinks: [
            {
              id: 'fl_own',
              name: 'own.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 100,
              provider: 'google-drive',
              externalId: 'drv_1',
              relativePath: 'Attachments/own.pdf',
              uploadedAt: '2026-12-31T00:00:00.000Z',
              ownerId: 'uid_staff_a',
              linkedEntityType: 'deal',
              linkedEntityId: 'dl_a',
            },
            {
              id: 'fl_other',
              name: 'secret.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 100,
              provider: 'google-drive',
              externalId: 'drv_2',
              relativePath: 'Attachments/secret.pdf',
              uploadedAt: '2026-12-31T00:00:00.000Z',
              ownerId: 'uid_staff_b',
              linkedEntityType: 'deal',
              linkedEntityId: 'dl_b',
            },
          ],
        },
        companies: [],
        contacts: [],
        deals: [
          {
            id: 'dl_a',
            title: 'Staff A Deal',
            value: 1000,
            stage: 'qualified',
            ownerId: 'uid_staff_a',
            createdAt: '2026-12-31T00:00:00.000Z',
          } as WorkspaceBackupSnapshot['deals'][number],
          {
            id: 'dl_b',
            title: 'Staff B Deal',
            value: 5000,
            stage: 'qualified',
            ownerId: 'uid_staff_b',
            createdAt: '2026-12-31T00:00:00.000Z',
          } as WorkspaceBackupSnapshot['deals'][number],
        ],
        activities: [],
        quotes: [],
        campaigns: [],
        automations: [],
        bookingLinks: [],
        teamMembers: [],
      };

      const caller = { uid: 'uid_staff_a', role: 'company_staff' as const };
      expect(canCallerAccessLinkedEntity(baseSnap, caller, 'deal', 'dl_b')).toBe(false);
      expect(canCallerAccessLinkedEntity(baseSnap, caller, 'deal', 'dl_a')).toBe(true);
      expect(filterVisibleFileLinksForCaller(baseSnap, caller).map((l) => l.id)).toEqual(['fl_own']);
    });

    it('fails closed to assigned in filterSnapshotForCallerVisibility across missing workspace, missing/undefined/invalid/assigned modes, and permits only explicit all', () => {
      const makeSnapshot = (
        workspaceOverride?: Record<string, unknown> | null
      ): WorkspaceBackupSnapshot => ({
        schemaVersion: 2,
        exportedAt: '2026-12-31T00:00:00.000Z',
        workspace: (workspaceOverride === null
          ? undefined
          : {
              id: 'ws_iso',
              name: 'Test Co',
              industry: '',
              currency: 'USD',
              monthlyGoal: 0,
              interfaceMode: 'complete',
              customStages: [],
              pipelines: [],
              customFields: [],
              dashboardLayout: [],
              ...workspaceOverride,
            }) as WorkspaceBackupSnapshot['workspace'],
        companies: [
          {
            id: 'co_a',
            name: 'Staff A Co',
            ownerId: 'uid_staff_a',
          } as WorkspaceBackupSnapshot['companies'][number],
          {
            id: 'co_b',
            name: 'Staff B Private Co',
            ownerId: 'uid_staff_b',
          } as WorkspaceBackupSnapshot['companies'][number],
        ],
        contacts: [
          {
            id: 'ct_a',
            firstName: 'Own',
            lastName: 'Contact',
            ownerId: 'uid_staff_a',
          } as WorkspaceBackupSnapshot['contacts'][number],
          {
            id: 'ct_shared',
            firstName: 'Shared',
            lastName: 'Contact',
            ownerId: 'uid_staff_b',
            sharedWithUids: ['uid_staff_a'],
          } as WorkspaceBackupSnapshot['contacts'][number],
          {
            id: 'ct_b',
            firstName: 'Private',
            lastName: 'StaffB',
            ownerId: 'uid_staff_b',
          } as WorkspaceBackupSnapshot['contacts'][number],
        ],
        deals: [
          {
            id: 'dl_a',
            title: 'Staff A Deal',
            value: 1000,
            stage: 'qualified',
            ownerId: 'uid_staff_a',
            createdAt: '2026-12-31T00:00:00.000Z',
          } as WorkspaceBackupSnapshot['deals'][number],
          {
            id: 'dl_b',
            title: 'Staff B Private Deal',
            value: 50000,
            stage: 'won',
            ownerId: 'uid_staff_b',
            createdAt: '2026-12-31T00:00:00.000Z',
          } as WorkspaceBackupSnapshot['deals'][number],
        ],
        activities: [
          {
            id: 'act_b',
            subject: 'Staff B Private Note',
            ownerId: 'uid_staff_b',
          } as unknown as WorkspaceBackupSnapshot['activities'][number],
        ],
        quotes: [],
        campaigns: [],
        automations: [],
        bookingLinks: [],
        teamMembers: [],
      });

      const staffCaller = { uid: 'uid_staff_a', role: 'company_staff' };

      const failClosedInputs: Array<{ label: string; snap: WorkspaceBackupSnapshot }> = [
        { label: 'missing workspace object', snap: makeSnapshot(null) },
        { label: 'missing staffVisibilityMode', snap: makeSnapshot({}) },
        { label: 'undefined staffVisibilityMode', snap: makeSnapshot({ staffVisibilityMode: undefined }) },
        { label: 'invalid staffVisibilityMode', snap: makeSnapshot({ staffVisibilityMode: 'everyone' }) },
        { label: 'explicit assigned mode', snap: makeSnapshot({ staffVisibilityMode: 'assigned' }) },
      ];

      for (const { snap } of failClosedInputs) {
        const filtered = filterSnapshotForCallerVisibility(snap, staffCaller);
        expect(filtered.companies.map((c) => c.id)).toEqual(['co_a']);
        expect(filtered.contacts.map((c) => c.id)).toEqual(['ct_a', 'ct_shared']);
        expect(filtered.deals.map((d) => d.id)).toEqual(['dl_a']);
        expect(filtered.activities).toEqual([]);
      }

      // Only explicit 'all' permits workspace-wide Staff visibility
      const allAllowed = filterSnapshotForCallerVisibility(
        makeSnapshot({ staffVisibilityMode: 'all' }),
        staffCaller
      );
      expect(allAllowed.companies.map((c) => c.id)).toEqual(['co_a', 'co_b']);
      expect(allAllowed.contacts.map((c) => c.id)).toEqual(['ct_a', 'ct_shared', 'ct_b']);
      expect(allAllowed.deals.map((d) => d.id)).toEqual(['dl_a', 'dl_b']);
      expect(allAllowed.activities.map((a) => a.id)).toEqual(['act_b']);
    });
  });

  describe('Step 5 — Automatic cache eviction feature flag defaults OFF', () => {
    it('stays OFF unless explicitly set to true or 1', () => {
      expect(resolveStage2CacheEvictionEnabled({})).toBe(false);
      expect(resolveStage2CacheEvictionEnabled({ VEYLO_STAGE2_CACHE_EVICTION_ENABLED: '' })).toBe(false);
      expect(resolveStage2CacheEvictionEnabled({ VEYLO_STAGE2_CACHE_EVICTION_ENABLED: 'false' })).toBe(false);
      expect(resolveStage2CacheEvictionEnabled({ VEYLO_STAGE2_CACHE_EVICTION_ENABLED: '0' })).toBe(false);
      expect(resolveStage2CacheEvictionEnabled({ VEYLO_STAGE2_CACHE_EVICTION_ENABLED: 'yes' })).toBe(false);
      expect(resolveStage2CacheEvictionEnabled({ VEYLO_STAGE2_CACHE_EVICTION_ENABLED: 'true' })).toBe(true);
      expect(resolveStage2CacheEvictionEnabled({ VEYLO_STAGE2_CACHE_EVICTION_ENABLED: 'TRUE' })).toBe(true);
      expect(resolveStage2CacheEvictionEnabled({ VEYLO_STAGE2_CACHE_EVICTION_ENABLED: '1' })).toBe(true);
    });
  });

  describe('Step 6 — Production secret validation (never prints values)', () => {
    it('fails loudly in production when any required secret is missing without leaking values', () => {
      expect(() =>
        validateProductionSecrets({ NODE_ENV: 'production' })
      ).toThrow(/MASTER_TOTP_SECRET.*MASTER_SESSION_SECRET.*BYOS_TOKEN_ENCRYPTION_KEY/);

      const sentinel = 'super-sensitive-value-never-log-me';
      let caughtMessage = '';
      try {
        validateProductionSecrets({
          NODE_ENV: 'production',
          MASTER_SESSION_SECRET: sentinel,
          MASTER_TOTP_SECRET: '   ',
          BYOS_TOKEN_ENCRYPTION_KEY: sentinel,
        });
      } catch (err) {
        caughtMessage = err instanceof Error ? err.message : String(err);
      }
      expect(caughtMessage).toContain('MASTER_TOTP_SECRET');
      expect(caughtMessage).not.toContain(sentinel);
    });

    it('passes in production when all mandatory secrets are configured and stays non-fatal in dev', () => {
      const ok = validateProductionSecrets({
        NODE_ENV: 'production',
        MASTER_TOTP_SECRET: 'configured-totp-secret-placeholder',
        MASTER_SESSION_SECRET: 'configured-session-secret-placeholder',
        BYOS_TOKEN_ENCRYPTION_KEY: 'configured-byos-key-placeholder',
      });
      expect(ok).toEqual({ enforced: true, missingKeys: [] });

      const dev = validateProductionSecrets({ NODE_ENV: 'development' });
      expect(dev.enforced).toBe(false);
      expect(dev.missingKeys).toEqual([...REQUIRED_PRODUCTION_SECRET_KEYS]);
    });
  });

  describe('Steps 1, 3, 6 & 8 — Source contracts & preservation of manual Sync controls', () => {
    it('removes insecure fallbackSecret/useSessionFallback bypasses while keeping manual Sync controls', () => {
      const serverSrc = fs.readFileSync('server.ts', 'utf8');
      const adminSrc = fs.readFileSync('src/components/AdminConsole.tsx', 'utf8');
      const routerSrc = fs.readFileSync('src/lib/syncApiRouter.ts', 'utf8');

      // Step 6: no fallbackSecret or useSessionFallback bypass anywhere in server.ts or AdminConsole.tsx
      expect(serverSrc).not.toContain('fallbackSecret');
      expect(serverSrc).not.toContain('useSessionFallback');
      expect(adminSrc).not.toContain('fallbackSecret');
      expect(adminSrc).not.toContain('useSessionFallback');

      // Step 1 & Step 8: indexed workspace settings & fileLinks lookups, fail-closed 'assigned'
      expect(serverSrc).toContain('syncHub.getLatestWorkspaceSettingsRecord(workspaceId)');
      expect(serverSrc).toContain("postgresSyncHub.listRecordsByModule(workspaceId, 'fileLinks')");
      expect(routerSrc).toContain("return resolved === 'all' ? 'all' : 'assigned'");

      // Step 3: team invite redeem fails loudly with retryable error on Drive provisioning failure
      expect(serverSrc).toContain('DRIVE_FOLDER_PROVISION_FAILED');
      expect(serverSrc).toContain('retryable: true');

      // Testing requirement: preserve manual Sync UI controls
      const syncCtrlSrc = fs.readFileSync('src/components/SyncStatusControl.tsx', 'utf8');
      const crmWsSrc = fs.readFileSync('src/components/CrmWorkspace.tsx', 'utf8');
      expect(syncCtrlSrc).toContain('sync-retry-btn');
      expect(syncCtrlSrc).toContain('sync-archive-now-btn');
      expect(crmWsSrc).toContain('signout-connect-sync-btn');
    });
  });
});
