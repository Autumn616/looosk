import { describe, expect, it, vi } from 'vitest';
import { WorkspaceSyncController } from '../../src/lib/syncClient.ts';
import type { WorkspaceSyncUiState } from '../../src/types/crm.ts';

describe('SyncClient & Folder Recovery UI Verification', () => {
  it('deduplicates concurrent manual triggerArchiveNow calls into a single request', async () => {
    let archiveCallCount = 0;
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/archive-now')) {
        archiveCallCount += 1;
        await new Promise((r) => setTimeout(r, 50));
        return new Response(
          JSON.stringify({
            ok: true,
            stage: 2,
            synced: true,
            syncedOpsCount: 1,
            filesUploaded: [{ path: 'manifest.json' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true, status: 'synced' }), { status: 200 });
    });

    const emittedStates: WorkspaceSyncUiState[] = [];
    const controller = new WorkspaceSyncController({
      workspaceId: 'ws_ui_1',
      workspaceKey: 'ws_ui_1',
      storageProvider: 'google-drive',
      getAuthHeaders: async () => ({ Authorization: 'Bearer token_123' }),
      onRemoteStateApplied: () => undefined,
      onSyncUiStateChange: (st) => emittedStates.push(st),
      fetchImpl: mockFetch as unknown as typeof fetch,
      directPostgresMode: true,
    });

    // Fire two calls concurrently
    const [res1, res2] = await Promise.all([
      controller.triggerArchiveNow(),
      controller.triggerArchiveNow(),
    ]);

    expect(archiveCallCount).toBe(1);
    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);
    expect(res1.message).toBe(res2.message);
  });

  it('guarantees archivalStatus resets to idle and cleans up state after error or network failure', async () => {
    let lastState: any = null;
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/archive-now')) {
        return new Response('Internal Server Error', { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const controller = new WorkspaceSyncController({
      workspaceId: 'ws_ui_2',
      workspaceKey: 'ws_ui_2',
      storageProvider: 'google-drive',
      getAuthHeaders: async () => ({ Authorization: 'Bearer token_123' }),
      onRemoteStateApplied: () => undefined,
      onSyncUiStateChange: (st) => {
        lastState = st;
      },
      fetchImpl: mockFetch as unknown as typeof fetch,
      directPostgresMode: true,
    });

    const res = await controller.triggerArchiveNow();
    expect(res.ok).toBe(false);
    expect(lastState?.status).not.toBe('archiving');
  });

  it('times out and safely cleans up when manualSyncTimeoutMs expires without hanging', async () => {
    let lastState: any = null;
    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/archive-now')) {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal) {
            signal.addEventListener('abort', () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const controller = new WorkspaceSyncController({
      workspaceId: 'ws_ui_timeout',
      workspaceKey: 'ws_ui_timeout',
      storageProvider: 'google-drive',
      getAuthHeaders: async () => ({ Authorization: 'Bearer token_123' }),
      onRemoteStateApplied: () => undefined,
      onSyncUiStateChange: (st) => {
        lastState = st;
      },
      fetchImpl: mockFetch as unknown as typeof fetch,
      directPostgresMode: true,
      manualSyncTimeoutMs: 50,
    });

    const res = await controller.triggerArchiveNow();
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/timed out.*safely saved in PostgreSQL/i);
    expect(lastState?.status).not.toBe('archiving');
  });

  it('surfaces repaired folders clearly in user feedback when Contacts folder was restored', async () => {
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/archive-now')) {
        return new Response(
          JSON.stringify({
            ok: true,
            stage: 2,
            synced: true,
            syncedOpsCount: 2,
            filesUploaded: [{ path: 'manifest.json' }, { path: 'contacts.parquet' }],
            repairedFolders: [{ folderName: 'Contacts', action: 'recreated' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const controller = new WorkspaceSyncController({
      workspaceId: 'ws_ui_repaired',
      workspaceKey: 'ws_ui_repaired',
      storageProvider: 'google-drive',
      getAuthHeaders: async () => ({ Authorization: 'Bearer token_123' }),
      onRemoteStateApplied: () => undefined,
      onSyncUiStateChange: () => undefined,
      fetchImpl: mockFetch as unknown as typeof fetch,
      directPostgresMode: true,
    });

    const res = await controller.triggerArchiveNow();
    expect(res.ok).toBe(true);
    expect(res.message).toMatch(/Contacts folder restored.*Synchronization complete/i);
  });

  it('surfaces clear messages on 401 reconnect required and 409 duplicate folders detected', async () => {
    // 401 test
    const mockFetch401 = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/archive-now')) {
        return new Response(
          JSON.stringify({
            ok: false,
            errorCode: 'DRIVE_RECONNECT_REQUIRED',
            reconnectRequired: true,
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const controller401 = new WorkspaceSyncController({
      workspaceId: 'ws_ui_401',
      workspaceKey: 'ws_ui_401',
      storageProvider: 'google-drive',
      getAuthHeaders: async () => ({ Authorization: 'Bearer token_123' }),
      onRemoteStateApplied: () => undefined,
      onSyncUiStateChange: () => undefined,
      fetchImpl: mockFetch401 as unknown as typeof fetch,
      directPostgresMode: true,
    });

    const res401 = await controller401.triggerArchiveNow();
    expect(res401.ok).toBe(false);
    expect(res401.message).toMatch(/authorization expired.*reconnect/i);

    // 409 duplicate folder test
    const mockFetch409 = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/archive-now')) {
        return new Response(
          JSON.stringify({
            ok: false,
            errorCode: 'DUPLICATE_DRIVE_FOLDERS_DETECTED',
            errorMessage: 'Multiple existing Contacts folders were found.',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const controller409 = new WorkspaceSyncController({
      workspaceId: 'ws_ui_409',
      workspaceKey: 'ws_ui_409',
      storageProvider: 'google-drive',
      getAuthHeaders: async () => ({ Authorization: 'Bearer token_123' }),
      onRemoteStateApplied: () => undefined,
      onSyncUiStateChange: () => undefined,
      fetchImpl: mockFetch409 as unknown as typeof fetch,
      directPostgresMode: true,
    });

    const res409 = await controller409.triggerArchiveNow();
    expect(res409.ok).toBe(false);
    expect(res409.message).toMatch(/resolve duplicates in Google Drive/i);
  });

  it('pullFromGoogleDrive times out gracefully and informs user data in PostgreSQL was not altered', async () => {
    const mockFetch = vi.fn().mockImplementation(async (_url, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal) {
          signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }
      });
    });

    const controller = new WorkspaceSyncController({
      workspaceId: 'ws_ui_pull_timeout',
      workspaceKey: 'ws_ui_pull_timeout',
      storageProvider: 'google-drive',
      getAuthHeaders: async () => ({ Authorization: 'Bearer token_123' }),
      onRemoteStateApplied: () => undefined,
      onSyncUiStateChange: () => undefined,
      fetchImpl: mockFetch as unknown as typeof fetch,
      directPostgresMode: true,
      manualSyncTimeoutMs: 50,
    });

    await expect(controller.pullFromGoogleDrive()).rejects.toThrow(
      /Google Drive pull timed out.*PostgreSQL workspace data was not altered/i
    );
  });
});
