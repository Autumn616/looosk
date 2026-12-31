# Veylo CRM — Read-Only Codebase Audit

> Generated as a strictly read-only audit. No source files were modified. Secret values are never printed. Missing items are marked **not found**.

---

## 1. Stack, Versions, Folder Map & Run Commands

### Stack & Key Dependency Versions (`package.json:1-71`)
- **Runtime / Module system**: Node.js ESM (`"type": "module"`, `package.json:5`), TypeScript `^7.0.2` (`package.json:67`), `tsx` `^4.21.0` (`package.json:66`), `esbuild` `^0.25.0` (`package.json:64`).
- **Frontend**: React `^19.0.1` (`package.json:51-52`), Vite `^8.3.0` (`package.json:54`), `@vitejs/plugin-react` `^6.1.1` (`package.json:34`), Tailwind CSS `^4.3.3` + `@tailwindcss/vite` `^4.3.3` (`package.json:27,65`), `lucide-react` `^0.546.0` (`package.json:47`), `@tanstack/react-virtual` `^3.14.26` (`package.json:28`), `jspdf` `^4.2.1` + `jspdf-autotable` `^5.0.9` (`package.json:45-46`), `qrcode` `^1.5.4` (`package.json:50`), `@sqlite.org/sqlite-wasm` `^3.55.0-build1` (`package.json:26`).
- **Backend**: Express `^4.21.2` (`package.json:39`), `helmet` `^8.3.0` (`package.json:43`), `compression` `^1.8.2` (`package.json:36`), `express-rate-limit` `^8.7.5` (`package.json:40`), `zod` `^4.6.7` (`package.json:56`), `dotenv` `^17.2.3` (`package.json:37`), `nodemailer` `^10.6.3` (`package.json:48`).
- **Databases / Queues / Auth / AI**: `pg` `^8.23.1` (`package.json:49`), `@electric-sql/pglite` `^0.6.4` devDep (`package.json:59`), `ioredis` `^6.2.0` (`package.json:44`), `bullmq` `^6.7.16` (`package.json:35`), `firebase` `^13.2.0` (`package.json:41`), `firebase-admin` `^14.5.1` (`package.json:42`), `@google/genai` `^3.0.0` (`package.json:24`).
- **Testing / Linting**: `vitest` `^5.1.1` (`package.json:55`), `@playwright/test` `^1.65.1` (`package.json:25`), `supertest` `^7.3.2` (`package.json:53`), `eslint` `^10.14.0` (`package.json:38`), `@firebase/eslint-plugin-security-rules` `^0.0.2` (`package.json:23`).
- **Local Dev Postgres**: `postgres:16-alpine` (`docker-compose.postgres.yml:3`).
- **Package manager lockfile**: `bun.lock` (root directory).

### Top-Level Folder Map
- `server.ts` (15,984 lines) — Express server, auth/billing/OAuth/BYOS/team/calendar/webhooks/account routes, SPA serving, startup hooks; compiled to `server.js`.
- `index.html`, `admin.html` — dual Vite entry points (`vite.config.ts:57-60`).
- `src/App.tsx`, `src/main.tsx`, `src/admin.tsx`, `src/index.css` — client entry points.
- `src/components/` (70 files) — CRM views, modals, drawers, public pages, admin console, sync UI.
- `src/hooks/` (4 files) — `useCrmData.ts`, `useBackgroundJobs.ts`, `useAccessibleDialog.ts`, `usePerformanceMonitor.ts`.
- `src/lib/` (106 files) — Postgres pool/migrations/sync hub, Stage 1 & Stage 2 Drive engines, Parquet codec, Firebase/Firestore wrappers, RBAC, billing, AI queue, Redis pool/locks, SSE broker, OAuth/email/calendar/webhooks, security middleware.
- `src/types/crm.ts`, `src/utils/` (9 files), `src/config/`, `src/assets/` — shared types, helpers, assets.
- `src/workers/aiWorker.ts` (260 lines) — standalone BullMQ/AI job processor.
- `scripts/` — `backup-firestore.ts`, `verify-staging-e2e.ts`.
- `tests/` — `unit/` (63), `api/` (41), `postgres/` (14), `e2e/` (3), `load/` (3).
- `firestore.rules` (1,069 lines), `firestore.indexes.json`, `firebase.json`, `firebase-blueprint.json`, `firebase-applet-config.example.json`.
- `docs/` — `internal-aistudio-assets`, `internal-screenshots`; `public/` — favicons, logos, fonts, `site.webmanifest`.

### Run Commands (`package.json:6-21`)
| Script | Command |
|---|---|
| `dev` | `tsx server.ts` |
| `start` | `node server.js` |
| `worker:ai` | `tsx src/workers/aiWorker.ts` |
| `build:server` | `esbuild server.ts --bundle --platform=node --format=esm --packages=external --outfile=server.js` |
| `build` | `vite build && npm run build:server` |
| `preview` | `vite preview` |
| `clean` | `rm -rf dist server.js` |
| `lint` | `tsc --noEmit` |
| `test` | `vitest run` |
| `test:unit` | `vitest run tests/unit` |
| `test:api` | `vitest run tests/api` |
| `test:e2e` | `playwright test` |
| `test:load` | `node tests/load/concurrency-check.mjs` |
| `backup:firestore` | `tsx scripts/backup-firestore.ts` |

---

## 2. PostgreSQL

### Connection, Pool & ORM
- **ORM**: **not found**. Raw parameterized SQL via `pg` (`Pool`) (`src/lib/postgresPool.ts:2,12,213-223`). Test adapter wraps `@electric-sql/pglite` (`src/lib/postgresPool.ts:408-529`).
- **Config loader**: `loadPostgresConfigFromEnv` (`src/lib/postgresConfig.ts:340-414`) parses `DATABASE_URL` (`postgresql://` or `postgres://`), pool sizing (`PG_POOL_MIN`=2, `PG_POOL_MAX`=20, `PG_IDLE_TIMEOUT_MS`=30000, `PG_CONNECT_TIMEOUT_MS`=5000, `PG_STATEMENT_TIMEOUT_MS`=15000, `PG_QUERY_TIMEOUT_MS`=15000), and SSL mode (`src/lib/postgresConfig.ts:46-54,343-386`).
- **Supabase TLS enforcement**: Hosts matching `supabase.com`/`supabase.co` require `SUPABASE_CA_CERT_BASE64`, validated via `crypto.X509Certificate`, forcing `sslMode: 'verify-full'` (`src/lib/postgresConfig.ts:85-94,113-160,395-411`, `src/lib/postgresPool.ts:80-97`).
- **Advisory locks**: `pg_try_advisory_lock` / `pg_advisory_unlock` using SHA-256 hashed 2×`int4` keys (`src/lib/postgresPool.ts:71-78,306-340`).

### Migrations (`src/lib/postgresMigrations.ts:9-503`)
- Embedded SQL array `POSTGRES_SYNC_MIGRATIONS` (versions 1–8), tracked in `schema_migrations`, executed idempotently inside transactions on startup (`server.ts:2504-2545`, `src/lib/postgresMigrations.ts:455-503`).
- Versions:
  1. `001_initial_sync_hub` (`:11-148`)
  2. `002_incremental_dirty_age_and_stage` (`:150-170`)
  3. `003_migrate_ops_and_scheduler_to_postgres` (`:172-252`)
  4. `004_workspace_drive_folder_registry` (`:254-333`)
  5. `005_oauth_pending_states` (`:335-353`)
  6. `006_stage2_drive_sync_outbox` (`:355-408`)
  7. `007_stage2_sync_leases_and_other_folders` (`:410-424`)
  8. `008_drive_pull_audits` (`:426-452`)

### Row Level Security (RLS)
- **RLS**: **not found**. Zero `ROW LEVEL SECURITY`, `CREATE POLICY`, or `set_config` statements exist anywhere in `src/` or `server.ts`. All tenant isolation is application-layer via `WHERE workspace_id = $1`.

### Tables, Key Columns, ID Types, Workspace/Owner Columns & Foreign Keys (`src/lib/postgresMigrations.ts`)
*(All IDs are `TEXT` or `BIGSERIAL` — no native `UUID` columns anywhere.)*

| Table | Line | PK / ID Type | Workspace / Owner Columns | FKs | Key Columns |
|---|---|---|---|---|---|
| `schema_migrations` | `:459` | `version INTEGER` | none | none | `name`, `applied_at` |
| `sync_workspace_state` | `:14,153,358` | `workspace_id TEXT` | `workspace_id` | none | `next_seq_no BIGINT`, `last_accepted_seq_no`, `last_accepted_change_at`, `archive_due_at`, `archival_status`, `active_archive_id`, `active_archive_watermark`, `last_verified_*`, `schema_version`, `last_error`, `dirty_since_at`, `verified_sync_count`, `last_full_snapshot_*`, `last_module_checksums_json`, `current_sync_stage`, `current_sync_op_id`, `drive_sync_status`, `drive_sync_attempts`, `drive_next_retry_at`, `drive_last_error`, `drive_last_synced_seq` |
| `sync_operations` | `:36,368,413` | `id BIGSERIAL` | `workspace_id`, `actor_uid` | none | `operation_id`, `seq_no BIGINT`, `actor_name`, `module`, `record_id`, `op_type`, `base_revision`, `resulting_revision`, `payload_json JSONB`, `changed_fields_json JSONB`, `idempotency_key`, `status`, `archive_id`, `drive_verified_at`, `drive_sync_status`, `drive_sync_attempts`, `drive_next_retry_at`, `drive_last_error`, `drive_sync_started_at`, `drive_sync_lease_expires_at`, `drive_sync_lease_owner`; UNIQUE `(ws, op_id)`, `(ws, seq_no)`, `(ws, idem_key)` |
| `sync_records` | `:65` | `(workspace_id, module, record_id) TEXT` | `workspace_id`, `owner_uid TEXT` | none | `current_revision INT`, `data_json JSONB`, `field_revisions_json JSONB`, `is_deleted BOOL`, `deleted_at`, `last_seq_no BIGINT`, `last_operation_id`, `updated_at` |
| `sync_conflicts` | `:82` | `conflict_id TEXT` | `workspace_id`, `local_actor_uid`, `remote_actor_uid`, `resolved_by_uid` | none | `module`, `record_id`, `conflict_type`, `base_json`, `local_json`, `remote_json`, `conflicting_fields_json`, `local_op_id`, `remote_op_id`, `status`, `resolution_json`, `resolved_at` |
| `sync_archives` | `:104` | `archive_id TEXT` | `workspace_id` | none | `provider`, `manifest_version`, `watermark_seq BIGINT`, `op_count`, `record_count`, `tombstone_count`, `schema_version`, `manifest_sha256`, `checksums_json`, `drive_files_json`, `status`, `attempt_count`, `last_error`, `verified_at`, `cleaned_at` |
| `sync_consumer_cursors` | `:127` | `(workspace_id, consumer_id) TEXT` | `workspace_id`, `user_uid` | none | `last_acked_seq BIGINT`, `last_seen_at` |
| `sync_sse_tickets` | `:135` | `ticket_hash TEXT` | `workspace_id`, `user_uid` | none | `role`, `is_master BOOL`, `expires_at`, `consumed_at`, `created_at` |
| `feedback_reports` | `:175` | `id TEXT` | `workspace_id`, `user_id` | none | `status`, `admin_read BOOL`, `payload_json JSONB`, `created_at`, `updated_at` |
| `tally_support_receipts` | `:191` | `dedup_key TEXT` | none | none | `payload_json JSONB`, `received_at` |
| `tally_runtime_config` | `:198` | `config_key TEXT` | none | none | `payload_json JSONB`, `updated_at` |
| `system_announcements` | `:203` | `id TEXT` | none | none | `title`, `message`, `severity`, `active BOOL`, `created_at`, `updated_at` |
| `scheduler_links` | `:214` | `id TEXT` | `workspace_id` | none | `public_token UNIQUE`, `active BOOL`, `payload_json JSONB`, `updated_at` |
| `scheduler_bookings` | `:224` | `id TEXT` | `workspace_id` | none | `booking_link_id`, `manage_token_hash UNIQUE`, `idempotency_composite UNIQUE`, `start_iso`, `payload_json JSONB`, `updated_at` |
| `scheduler_sync_spool` | `:236` | `(workspace_id, booking_id) TEXT` | `workspace_id` | none | `payload_json JSONB`, `updated_at` |
| `calendar_oauth_tokens` | `:243` | `(workspace_id, storage_key) TEXT` | `workspace_id` | none | `provider`, `envelope_json JSONB`, `updated_at` |
| `workspace_drive_connections` | `:257` | `workspace_id TEXT` | `workspace_id`, `connected_by_user_id` | none | `google_account_id`, `root_folder_id`, `workspace_root_folder_id`, `members_folder_id`, `connection_status`, `encrypted_refresh_token_reference`, `last_error`, `connected_at`, `verified_at` |
| `workspace_member_drive_folders` | `:273,421` | `id BIGSERIAL` | `workspace_id`, `user_id` | `workspace_id → workspace_drive_connections` (`ON DELETE RESTRICT`) | `membership_id`, `member_role`, `member_root_folder_id`, `crm_folder_id`, `imports_folder_id`, `attachments_folder_id`, `exports_folder_id`, `documents_folder_id`, `other_collections_folder_id`, `provision_status`, `access_status`, `last_error`, `verified_at`, `revoked_at`; UNIQUE `(ws, user_id)` |
| `workspace_shared_drive_folders` | `:300` | `workspace_id TEXT` | `workspace_id` | `workspace_id → workspace_drive_connections` (`ON DELETE RESTRICT`) | `shared_root_folder_id`, `shared_files_folder_id`, `shared_documents_folder_id`, `verified_at` |
| `workspace_drive_files` | `:309` | `id BIGSERIAL` | `workspace_id`, `owner_uid` | `workspace_id → workspace_drive_connections` (`ON DELETE RESTRICT`) | `member_folder_id`, `parent_folder_id`, `subfolder_kind`, `drive_file_id`, `original_filename`, `content_type`, `size_bytes BIGINT`, `sha256_checksum`, `revision INT`, `source_category`, `is_shared BOOL`; UNIQUE `(ws, drive_file_id)` |
| `oauth_pending_states` | `:338` | `state_hash TEXT` | `workspace_id`, `uid` | none | `provider`, `code_verifier`, `redirect_uri`, `opener_origin`, `expires_at`, `consumed_at` |
| `workspace_drive_collection_sync` | `:378` | `(workspace_id, owner_uid, collection_name) TEXT` | `workspace_id`, `owner_uid` | `workspace_id → workspace_drive_connections` (`ON DELETE RESTRICT`) | `collection_folder_id`, `snapshots_folder_id`, `journal_folder_id`, `manifest_file_id`, `schema_file_id`, `latest_snapshot_*`, `previous_snapshots_json`, `journal_file_id`, `last_synced_seq`, `schema_version`, `sync_status`, `attempt_count`, `next_retry_at`, `last_error`, `last_verified_at` |
| `drive_pull_audits` | `:429` | `pull_id TEXT` | `workspace_id`, `actor_uid` | none | `actor_role`, `apply_mode`, `status`, `collections_checked`, `restored_count`, `skipped_identical_count`, `preserved_pg_count`, `conflict_count`, `tombstones_preserved_count`, `error_count`, `stage1_fallback_used BOOL`, `details_json JSONB`, `error_message`, `started_at`, `completed_at` |

---

## 3. API Endpoints Table

Total routes: **194** in `server.ts`, **14** in `src/lib/syncApiRouter.ts`, **8** in `src/lib/jobQueueRouter.ts` (mounted at `/api/jobs`), **11** in `src/lib/firestoreApi.ts` (mounted at `/api/firestore`).

### Global Middleware (`server.ts`)
- `app.use('/api', createApiRequestLogger(...))` (`server.ts:1395`)
- `app.use('/api', ...)` CORS allowlist, `Cache-Control: no-store`, rate limiting (`server.ts:1398-1465`)
- `app.use('/api/master', ...)` requires Master Admin Bearer token (when present) + `2FA` session cookie; returns `404` to non-masters and `401 TOTP_REQUIRED` when 2FA cookie missing (`server.ts:6629-6667`)

### Health, Config & Webhooks
| Method | Path | Location | Auth / Role | Storage Read/Written |
|---|---|---|---|---|
| POST | `/api/webhooks/dodo` | `server.ts:1718` | Dodo webhook HMAC signature | Firestore `processed_webhooks`, `workspaces`, `entitlements`, `payments`, `ai_*` |
| POST | `/api/integrations/tally/support-webhook` | `server.ts:1924` | `TALLY_SUPPORT_WEBHOOK_SECRET` | PG `tally_support_receipts` |
| GET | `/api/health` | `server.ts:2000` | Public | none |
| GET | `/api/health/database` | `server.ts:2031` | Public | PG `SELECT 1` + migration check |
| GET | `/api/runtime-config` | `server.ts:2082` | Public | env/config (public Firebase keys) |
| GET | `/api/config/support-widget` | `server.ts:2136` | Public | PG `tally_runtime_config` |
| GET | `/api/ready` | `server.ts:2197` | Public | PG/Redis readiness |
| GET | `/api/fx-rates` | `server.ts:2319` | Public (rate limited) | External FX fetch (4s timeout) |
| GET | `/api/system/announcements` | `server.ts:5125` | Public/session | PG `system_announcements` |
| GET | `/api/oauth/config` | `server.ts:7302` | Public/session | OAuth client ID presence flags |
| POST | `/api/contact` | `server.ts:5564` | Public | Email/contact handler |
| POST | `/api/webhooks/outbound/test`, `/api/webhooks/outbound/dispatch` | `server.ts:14264-14265` | Bearer + workspace | Outbound HTTP webhook (DNS/SSRF check) |

### Sync & Stage 2 Drive Engine (`src/lib/syncApiRouter.ts`, mounted at `server.ts:15683`)
| Method | Path | Location | Auth / Role | Tables Read/Written |
|---|---|---|---|---|
| GET | `/api/workspaces/:workspaceId/sync/status` | `syncApiRouter.ts:518` | Bearer workspace member (staff scoped) | `sync_workspace_state`, `sync_conflicts`, `sync_archives` |
| GET | `/api/workspaces/:workspaceId/sync/diagnostics` | `syncApiRouter.ts:627` | Bearer workspace member | `sync_workspace_state`, `sync_operations`, `sync_records`, `workspace_drive_*` |
| POST | `/api/workspaces/:workspaceId/sync/operations` | `syncApiRouter.ts:675` | Bearer workspace member + custom-role/owner checks | R/W `sync_workspace_state`, `sync_operations`, `sync_records`, `sync_conflicts`; nudges Stage 2 sync |
| POST | `/api/workspaces/:workspaceId/sync/operations/batch` | `syncApiRouter.ts:934` | Bearer workspace member + custom-role/owner checks | R/W `sync_workspace_state`, `sync_operations`, `sync_records`, `sync_conflicts`; nudges Stage 2 sync |
| POST | `/api/workspaces/:workspaceId/sync/imports/contacts` | `syncApiRouter.ts:1484` (+ limiter `server.ts:15682`) | Bearer workspace member | W `sync_operations`, `sync_records`, `sync_workspace_state` |
| GET | `/api/workspaces/:workspaceId/sync/restore` | `syncApiRouter.ts:2067` | Bearer workspace member | R `sync_workspace_state`, `sync_records`, `sync_operations`, `sync_conflicts`, `sync_consumer_cursors` |
| POST | `/api/workspaces/:workspaceId/sync/conflicts/:conflictId/resolve` | `syncApiRouter.ts:2159` | Bearer workspace member (staff scoped) | R/W `sync_conflicts`, `sync_records`, `sync_operations`, `sync_workspace_state` |
| POST | `/api/workspaces/:workspaceId/sync/sse-ticket` | `syncApiRouter.ts:2335` | Bearer workspace member | W `sync_sse_tickets` |
| GET | `/api/workspaces/:workspaceId/sync/events` | `syncApiRouter.ts:2366` | One-time SSE ticket | R/W `sync_sse_tickets` (consume); streams SSE |
| POST | `/api/workspaces/:workspaceId/sync/archive-now` | `syncApiRouter.ts:2463` | Bearer workspace member (Stage 1/2 guarded) | Triggers archive (Stage 1) or Stage 2 Drive sync |
| GET | `/api/workspaces/:workspaceId/sync/drive-status` | `syncApiRouter.ts:2570` | Bearer workspace member | R `workspace_drive_connections`, `workspace_drive_collection_sync`, `sync_operations` |
| POST | `/api/workspaces/:workspaceId/sync/drive-sync-now` | `syncApiRouter.ts:2606` | Bearer workspace member | Stage 2 Drive upload + R/W `sync_operations`, `workspace_drive_collection_sync` |
| POST | `/api/workspaces/:workspaceId/sync/drive-reconcile` | `syncApiRouter.ts:2667` | Bearer workspace member | Drive folder reconciliation; R/W `workspace_drive_*` |
| POST | `/api/workspaces/:workspaceId/sync/drive-pull` | `syncApiRouter.ts:2729` | Bearer workspace member | Pull Drive → PG; W `drive_pull_audits`, `sync_records`, `sync_operations` |
| GET | `/api/workspaces/:workspaceId/sync/folder-status` | `server.ts:5983` | Bearer workspace member | R Drive folder registry / PG |

### Auth, Workspaces, Invites, Team & Account
| Method | Path | Location | Auth / Role | Storage Read/Written |
|---|---|---|---|---|
| GET | `/api/auth/onboarding-state` | `server.ts:5798` | Bearer Firebase token | Firestore `users`, `user_memberships`, `workspaces`, `members` |
| POST | `/api/auth/revoke-all-sessions` | `server.ts:14566` | Bearer | Firebase Admin `revokeRefreshTokens` |
| POST | `/api/account/delete` | `server.ts:14275` | Bearer | Deletes Firebase/Firestore/BYOS token/workspace records |
| POST | `/api/workspaces/bootstrap` | `server.ts:6275` | Bearer | Firestore `workspaces`, `members`, `users` |
| POST | `/api/workspaces/:workspaceId/transfer-ownership` | `server.ts:6416` | Bearer owner/admin | Firestore `workspaces`, `members` |
| POST | `/api/workspaces/:workspaceId/purge-seeded` | `server.ts:3186` | Bearer | Purges seeded CRM data |
| POST | `/api/invites/create` | `server.ts:5748` | Bearer company admin | Firestore `inviteCodes`, `invite_directory` |
| POST | `/api/invites/redeem` | `server.ts:6059` | Bearer verified email (`server.ts:6071`) | Firestore invite/member + `stage2Provisioner.provisionMemberFolder` (`server.ts:6139`) |
| POST | `/api/invites/:inviteId/send-email` | `server.ts:11106` | Bearer | Sends invite email |
| POST | `/api/workspaces/:workspaceId/team/invites/:inviteId/send-email` | `server.ts:11107` | Bearer | Sends invite email |
| GET | `/api/workspaces/:workspaceId/team/seats` | `server.ts:12883` | Bearer member | Team/billing seats |
| GET | `/api/workspaces/:workspaceId/team/members` | `server.ts:12901` | Bearer member | Team roster |
| GET | `/api/workspaces/:workspaceId/team/my-permissions` | `server.ts:12935` | Bearer member | Effective permissions |
| POST | `/api/workspaces/:workspaceId/team/invites` | `server.ts:12955` | Bearer admin | Team hub invite |
| DELETE | `/api/workspaces/:workspaceId/team/invites/:inviteId` | `server.ts:12988` | Bearer admin | Revoke invite |
| POST | `/api/workspaces/:workspaceId/team/invites/redeem` | `server.ts:13010` | Bearer | Accepts invite + `stage2Provisioner.provisionMemberFolder` (`server.ts:13059`) |
| PATCH | `/api/workspaces/:workspaceId/team/members/:memberUid` | `server.ts:13082` | Bearer admin | Update member role/status |
| POST | `/api/workspaces/:workspaceId/team/members/:memberUid/emergency-suspend` | `server.ts:13134` | Bearer admin | Handover suspension saga |
| POST | `/api/workspaces/:workspaceId/team/members/:memberUid/complete-handover` | `server.ts:13244` | Bearer admin | Handover completion saga |
| GET/POST/DELETE | `/api/workspaces/:workspaceId/team/custom-roles[/:roleId]` | `server.ts:13413,13430,13481` | Bearer member/admin | Team hub custom roles (persisted in sync/BYOS) |
| GET/PUT | `/api/workspaces/:workspaceId/team/settings` | `server.ts:13515,13537` | Bearer member/admin | Team settings |
| GET/POST | `/api/workspaces/:workspaceId/team/shares[/:shareId/action]` | `server.ts:13581,13598,13646` | Bearer member | Record sharing |
| GET/POST/PATCH | `/api/workspaces/:workspaceId/team/assignments[/settings]` | `server.ts:13731,13748,13816` | Bearer member/admin | Lead assignment |
| GET/POST | `/api/workspaces/:workspaceId/team/transfers[/:transferId/(pull\|commit\|cancel)]` | `server.ts:13854,13871,13916,13934,14005` | Bearer member/admin | Ownership transfers |
| GET/POST | `/api/workspaces/:workspaceId/team/performance[/attest]` | `server.ts:14034,14100` | Bearer member | Performance stats |
| POST | `/api/workspaces/:workspaceId/reports/authorize-export` | `server.ts:14071` | Bearer member | Export authorization |

### BYOS, Google Drive & Legacy Migrations
| Method | Path | Location | Auth / Role | Storage Read/Written |
|---|---|---|---|---|
| GET | `/api/byos/google/auth-url` | `server.ts:7363` | `requirePaidWorkspaceAccess` | W PG `oauth_pending_states` (PKCE S256) |
| GET | `/api/byos/google/callback` (+ trailing `/`) | `server.ts:7873` | OAuth `state` + PKCE | Consumes `oauth_pending_states`; encrypts refresh token (`byos_tokens`); provisions folders |
| POST | `/api/byos/google/token` | `server.ts:7875` | Bearer | Returns short-lived access token or status |
| GET | `/api/byos/google/status` | `server.ts:8011` | Bearer | Token + connection status |
| POST | `/api/byos/google/disconnect` | `server.ts:8235` | Bearer | Deletes encrypted token & updates status |
| POST | `/api/byos/local-folder/connect` | `server.ts:11113` | `requirePaidWorkspaceAccess` | Legacy local-folder mode |
| POST | `/api/byos/:provider/disconnect` | `server.ts:11160` | Bearer | Disconnect provider |
| GET | `/api/byos/:workspaceId/status` | `server.ts:11215` | Bearer member | Workspace BYOS status |
| GET/PUT | `/api/workspaces/:workspaceId/byos/snapshot` | `server.ts:11353,11400` | Bearer member | Legacy Stage 1 snapshot broker |
| GET/POST/PATCH/DELETE | `/api/workspaces/:workspaceId/byos/files[...]` | `server.ts:11553,11600,11720,11771,11848,11903` | Bearer member | Attachment broker |
| GET | `/api/byos/:workspaceId/drive/folders` | `server.ts:14612` | Bearer member | Lists Drive folders |
| GET | `/api/byos/:workspaceId/drive/duplicates` | `server.ts:14633` | Bearer admin | Detects duplicate folders |
| POST | `/api/byos/:workspaceId/drive/folders/bind` | `server.ts:14658` | Bearer admin | Binds canonical root folder ID |
| GET | `/api/byos/:workspaceId/drive/workspace-folders` | `server.ts:14748` | Bearer member | Reads PG/Firestore workspace folder tree |
| GET | `/api/byos/:workspaceId/drive/member-folder` | `server.ts:14818` | Bearer member | Reads member folder mapping |
| POST | `/api/byos/:workspaceId/drive/provision-member` | `server.ts:14875` | Bearer admin | Calls `stage2Provisioner.provisionMemberFolder` (`:14941`) |
| POST | `/api/byos/:workspaceId/drive/reconcile` | `server.ts:14959` | Bearer admin | Reconciles Drive tree vs PG |
| POST | `/api/byos/:workspaceId/drive/provision-retry` | `server.ts:14997` | Bearer admin | Retries failed provisioning |
| POST | `/api/byos/:workspaceId/drive/upload` | `server.ts:15051` | Bearer member | Uploads file + registers in PG `workspace_drive_files` + Firestore |
| GET | `/api/byos/:workspaceId/drive/files` | `server.ts:15272` | Bearer member | Lists PG `workspace_drive_files` |
| GET/PATCH/DELETE | `/api/byos/:workspaceId/drive/files/:driveFileId[/download]` | `server.ts:15385,15436,15593` | Bearer member (ownership checked) | Drive file download/rename/delete |
| POST/GET | `/api/workspaces/:workspaceId/migrations/{start,active,:jobId/(export-page\|verify\|purge)}` | `server.ts:12012,12040,12056,12081,12116` | Bearer admin | Legacy Firestore→BYOS migration jobs |

### AI, Wallets & Departure Batches
| Method | Path | Location | Auth / Role | Storage Read/Written |
|---|---|---|---|---|
| GET | `/api/ai/status` | `server.ts:3358` | `authenticateAiCaller` | Firestore AI wallets/settings, BullMQ health |
| GET/POST | `/api/ai/jobs/:jobId[/(result\|ack\|cancel)]` | `server.ts:3433,3472,3519,3552` | `authenticateAiCaller` | Encrypted spool + BullMQ + Firestore reservations |
| POST | `/api/ai/{extract-crm,draft-outreach,deal-coach,generate-quote,generate-invoice,batch-wrapup,morning-briefing,lead-qualification,csv-mapping,chat}` | `server.ts:3902,3941,3969,3993,4020,4041,4068,4087,4106,4117` | `authenticateAiCaller` + credit check | Enqueues AI job (Gemini) + Firestore AI wallet/ledger |
| GET | `/api/ai/me/ledger` | `server.ts:4139` | `authenticateAiCaller` | Firestore `ai_credit_ledger` |
| GET/POST/PATCH | `/api/workspaces/:workspaceId/ai-wallets[...]` | `server.ts:4154,4282,4343,4406,4654` | Bearer member/admin | Firestore `ai_wallets`, `ai_user_wallets`, `ai_member_settings`, `ai_purchase_lots`, `ai_credit_ledger` |
| GET/POST | `/api/workspaces/:workspaceId/ai/{migration-audit,migrate-legacy-wallets}` | `server.ts:4226,4249` | Bearer admin | Firestore `ai_migration_audits` |
| POST | `/api/workspaces/:workspaceId/departure-batches/{ai-preview,crm-verified,ai-transfer}` | `server.ts:4446,4486,4535` | Bearer admin | Firestore `departure_batches`, `handover_operations`, AI lots |

### Billing, Feedback, Email, Calendar, Public Forms & Quotes
| Method | Path | Location | Auth / Role | Storage Read/Written |
|---|---|---|---|---|
| POST | `/api/billing/{create-checkout,dodo/checkout}` (+ `/api/checkout`) | `server.ts:5559-5561` | Bearer | Dodo checkout + Firestore `ai_checkout_intents` |
| POST | `/api/billing/{dodo/refund,refund}` | `server.ts:5622-5623` | Bearer/Master | Dodo refund + Firestore |
| POST | `/api/billing/{override-pass,sync-entitlements}` | `server.ts:5626,5681` | Bearer | Firestore `workspaces`, `entitlements` |
| GET/POST | `/api/feedback`, `/api/feedback/screenshots/:reportId` | `server.ts:6501,6526,6582` | Bearer | PG `feedback_reports` + encrypted screenshot |
| POST | `/api/email/smtp-send`, `/api/email/send` | `server.ts:4687,8901` | Paid workspace / Bearer | Nodemailer SMTP / Gmail API |
| GET/POST/DELETE | `/api/email/senders[...]` (incl. `/gmail/auth-url`, `/gmail/callback`) | `server.ts:8456,8476,8552,8712,8782,8815,8845,8871` | Bearer (callback via OAuth state) | Encrypted email sender store |
| GET/POST/PATCH/DELETE | `/api/calendar/google/*`, `/api/calendar/links/*`, `/api/calendar/bookings/*` | `server.ts:9313-10201` | Bearer (callback via state) | PG `calendar_oauth_tokens`, `scheduler_links`, `scheduler_bookings`, `scheduler_sync_spool` |
| GET/POST | `/api/public/scheduler/:token[...]` & `/booking/:manageToken[...]` | `server.ts:10225-10746` | Public token (rate limited) | PG `scheduler_links`, `scheduler_bookings`, `scheduler_sync_spool` |
| GET/PUT/DELETE | `/api/public/forms/:workspaceId/:formId` | `server.ts:12257,12279,12309` | GET public; PUT/DELETE Bearer | Encrypted TTL spool (not Firestore) |
| POST/GET | `/api/public/leads/:workspaceId[/(drain\|dlq\|:leadId/(ack\|nack))]` | `server.ts:12322,12354,12372,12397,12419` | POST public; rest Bearer | Encrypted TTL spool |
| POST/GET | `/api/workspaces/:workspaceId/quotes/:quoteId/{share,revoke,share-status}` | `server.ts:12432,12481,12503` | Bearer member | Encrypted TTL spool / quote share |
| GET/POST | `/api/public/quotes/:workspaceId/:token[/respond]` | `server.ts:12525,12545` | Public token | Encrypted TTL spool |
| GET/POST | `/api/workspaces/:workspaceId/quotes/pending-sync/drain`, `/:quoteId/pending-sync/ack` | `server.ts:12648,12661` | Bearer member | Encrypted TTL spool |

### Master Admin Console (`/api/master/*` — gated by `server.ts:6629`)
| Method | Path | Location | Auth / Role |
|---|---|---|---|
| GET/POST/DELETE | `/api/master/{2fa-setup,verify-2fa,session}` | `server.ts:4976,5004,5033,5045` | Master Bearer + TOTP / fallbackSecret (pre-cookie) |
| GET | `/api/master/{status,users,revenue,announcements,tally-config,feedback,ai/overview,ai/migration-audit}` | `server.ts:6669,6805,6828,6972,7092,7165,6681,6718` | Master Admin 2FA cookie |
| POST/PUT/DELETE | `/api/master/{ai/kill-switch,announcements[/:id],tally-config,feedback/:reportId/action,workspaces/:workspaceId/(migrate-ai-wallets\|gift-ai-credits\|plan-action\|entitlements/:entitlementId/cancel\|purge-seeded)}` | `server.ts:6699,6727,6752,6851,6911,6982,7032,7057,7114,7178` | Master Admin 2FA cookie |

### Sub-Routers
- **Job Queue Router** (`src/lib/jobQueueRouter.ts`, mounted at `/api/jobs`): `POST /guest-token` (`:283`), `POST /enqueue` (`:534`), `GET /` (`:627`), `GET /:jobId` (`:637`), `POST /:jobId/cancel` (`:655`), `POST /:jobId/pause` (`:673`), `POST /:jobId/resume` (`:691`), `POST /:jobId/mark-committed` (`:709`).
- **Firestore API Router** (`src/lib/firestoreApi.ts`, mounted at `/api/firestore`): `GET /admin/audit-logs` (`:798`), `GET/POST/PATCH/DELETE /workspaces/:workspaceId` (`:822,843,880,938`), `GET/POST/PATCH/PUT/DELETE /workspaces/:workspaceId/:collection[/:docId]` (`:990,1043,1096,1246,1247,1250`).

---

## 4. Auth, Roles & Invite Flow

### Authentication
- **Firebase Auth** (Google Sign-In / email-password) on client (`src/lib/firebase.ts:52-53`).
- **Backend token verification**: `verifyFirebaseIdTokenSmart` (`server.ts:39,2795`) via Firebase Admin SDK (`src/lib/firebaseAdmin.ts:80-84`), expecting `Authorization: Bearer <idToken>`.
- **Email verification & suspension**: Enforced in `firestore.rules:31-42`, `server.ts:6071-6077`, and RBAC helpers (`src/lib/rbac.ts`).
- **Master Admin auth**: Cryptographic custom claim `token.admin === true` + `email_verified == true` (`firestore.rules:36-38`, `src/lib/adminConfig.ts:93-105`), plus separate TOTP 2FA session cookie (`server.ts:4976-5045,6629-6667`).
  - Note: `src/lib/adminConfig.ts:5` still defines hardcoded `SUPER_ADMIN_EMAIL`, though `hasMasterAdminClaim()` checks the custom claim instead.
  - Note: Master Admin verify endpoints accept a `fallbackSecret` while `MASTER_TOTP_SECRET` is unset (`server.ts:4956-4957,5018,6868,6931`, `src/components/AdminConsole.tsx:1889-1906`).
- **Guest job token**: `POST /api/jobs/guest-token` (`src/lib/jobQueueRouter.ts:283`) signed with `VEYLO_JOB_TOKEN_SECRET` (ephemeral CSPRNG fallback in non-prod, `src/lib/jobQueueRouter.ts:40`).
- **SSE auth**: Short-lived single-use opaque ticket stored hashed in PG `sync_sse_tickets` (`syncApiRouter.ts:2335,2366`).

### Roles
- **Platform roles** (`firestore.rules:36-54`): `master_admin` (custom claim `admin == true`), `admin_staff` (`platform_admins/{uid}` doc with `role == 'admin_staff'` and `status == 'active'`).
- **Workspace roles** (`src/lib/rbac.ts:5-190`, `firestore.rules:92-136`): `company_admin`, `company_staff`.
- **Custom roles**: Enforced by `src/lib/customRoleEnforcement.ts` (`assertCustomRolePermission`, `assertSyncOwnershipChangePermission`, `assertCustomRoleSnapshotPermissions`) inside `syncApiRouter.ts:305-478`.
- **Staff visibility**: `staffVisibilityMode` (`'all'` | `'assigned'`) checked in `syncApiRouter.ts:385,414` and `src/lib/syncSseBroker.ts:32-40,102`. Private note fields `privateWorkspaceNotes` and `internalOwnerOnlyNotes` are stripped for staff (`syncSseBroker.ts:31,79`).

### Invite Flow
1. **Creation**: Admin calls `POST /api/invites/create` (`server.ts:5748`) or `POST /api/workspaces/:workspaceId/team/invites` (`server.ts:12955`). Firestore rules validate uppercase invite codes, matching `companyId`, `systemRole == 'company_staff'`, expiry, and `isCompanyAdmin(workspaceId)` (`firestore.rules:262-295,534-574,172-199`). Optional email via `POST /api/invites/:inviteId/send-email` (`server.ts:11106`).
2. **Redemption**: `POST /api/invites/redeem` (`server.ts:6059`) verifies bearer token + `emailVerified` + active status + workspace not suspended, then calls `stage2Provisioner.provisionMemberFolder({ workspaceId, userId: caller.uid, role: 'company_staff', accessToken })` (`server.ts:6139-6144`). If Drive is not yet connected, returns `pending_drive_connection` (`server.ts:6145-6149`).
3. **Alternate Team Hub redeem**: `POST /api/workspaces/:workspaceId/team/invites/redeem` (`server.ts:13010`) hydrates workspace, accepts invite (`:13042`), persists, then calls `stage2Provisioner.provisionMemberFolder` (`:13059-13064`) — catching and warning on provisioning error (`:13066-13068`).
4. **Platform Admin invites**: Separate flow under `platform_admin_invites/{inviteCode}` & `platform_admins/{adminUid}` (`firestore.rules:421-504`).

---

## 5. Firebase

### Services Used
- **Firebase Auth** (client SDK `src/lib/firebase.ts:2,52`, Admin SDK `src/lib/firebaseAdmin.ts:2,80-84`).
- **Cloud Firestore** (client SDK with `persistentLocalCache` + `persistentMultipleTabManager` `src/lib/firebase.ts:3-35`, Admin SDK `src/lib/firebaseAdmin.ts:3,86-95`). Default database ID hardcoded fallback: `'ai-studio-77d91966-e609-47d7-b3c0-d7cc09e0e0cc'` (`src/lib/firebaseClientConfig.ts:12`, `src/lib/firebaseServerConfig.ts:12`).
- **Firebase Storage / Functions / Hosting**: **not found** in `firebase.json:1-7` or code.

### Collections Referenced in Code & `firestore.rules`
- **Active SaaS / Identity / Auth**:
  - `workspaces/{workspaceId}` — `ownerId`, `ownerUid`, `ownerEmail`, `ownerName`, `name`, `companyId`, `storageProvider`, `suspended`, `plan`, `licenseStatus`, `baseSeats`, `extraSeats`, `licenseExpiresAt`, `licenseGraceEndsAt`, `activeEntitlementId`, `activatedAt`, `lastPaymentId`, `dodoSubscriptionId`, `activatedLicenseKey`, `activeMigrationJobId`, `migrationLockExpiresAt`, `aiFreeStarter*`, `aiWalletMigrationStatus`, `aiEnabled`, **`workspaceId`, `rootFolderId`, `workspaceFolderId`, `membersFolderId`, `sharedFolderId`, `driveConnectionStatus`, `driveAccountEmail`, `driveIdentityUpdatedAt`** (`firestore.rules:180-221`, `src/lib/driveIdentityRegistry.ts:468-486`).
  - `users/{userId}` — `uid`, `email`, `displayName`, `photoURL`, `providerId`, `emailVerified`, `defaultWorkspaceId`, **`workspaceId`, `driveFolderId`, `driveFolderUpdatedAt`** (`firestore.rules:353-371`, `src/lib/driveIdentityRegistry.ts:547-551`).
  - `user_memberships/{userUid}` — `uid`, `workspaceId`, `companyId`, `workspaceName`, `role`, `status`, `inviteCode`.
  - `invite_directory/{inviteCode}` — uppercase invite lookup (`allow list: if false`).
  - `platform_admin_invites/{inviteCode}`, `platform_admins/{adminUid}`, `licenses/{licenseId}`, `tenants_registry/{tenantId}`, `master_audit_logs/{logId}`, `platform_settings/{settingId}`.
- **Workspace Subcollections**:
  - `members/{memberUid}` (roster + server-only handover fields).
  - `inviteCodes/{inviteId}`, `handover_operations/{operationId}`, `migration_jobs/{jobId}`, `payments/{paymentId}`, `entitlements/{entitlementId}`, `departure_batches/{batchId}`.
  - `byos_tokens/{tokenId}` (server-only AES-256-GCM envelopes, `allow read, write: if false`).
  - `byos_folders/{folderDocId}` (server-only legacy folder registry, `allow read, write: if false`).
  - `ai_wallets/{memberUid}`, `ai_member_settings/{memberUid}`, `ai_reservations/{reservationId}`, `ai_credit_ledger/{ledgerId}`.
- **Global AI & Server-Only Collections**:
  - `ai_user_wallets/{uid}`, `free_entitlement_grants/{uid}`, `ai_purchase_lots/{lotId}`, `ai_credit_ledger/{ledgerId}` (owner read, no client write).
  - `ai_payment_grants`, `ai_checkout_intents`, `ai_refund_events`, `ai_handover_operations`, `ai_migration_audits` (deny all clients).
  - `workspace_drive_files/{driveFileId}` (deny all clients, `firestore.rules:322-324`).
  - `platform_config`, `scheduler_*`, `processed_webhooks`, `processedWebhooks` (deny all clients).
- **Blocked / Migrated Legacy Collections** (all `allow read, write: if false`):
  - All CRM business subcollections (`companies`, `contacts`, `deals`, `activities`, `campaigns`, `quotes`, `automations`, `bookingLinks`, `inbound_lead_queue`, `webhooks`, `webhookLogs`, `teamMembers`, `savedViews`, `fileLinks`, `customFields`, `pipelines`, `customStages`, `teamActivity`, `teamShares`, `ownershipTransfers`, `leadAssignments`, `teamSeats`, `teamSettings`, `teamNotifications`, `customRoles`, `teamCoordination`, `auditLogs`).
  - `byos_google_tokens`, `public_forms`, `system_announcements`, `feedback_reports`, `tally_support_receipts`, `tally_runtime_config`, `calendar_oauth_tokens`.
- **Referenced in code but without explicit match block** (covered by global default-deny `firestore.rules:6-8`): `microsoft_calendar_tokens`.

### Security Rules (`firestore.rules:1-1069`)
- Global default-deny (`firestore.rules:6-8`).
- Clients **cannot** create or modify Drive identity fields (`workspaceId`, `rootFolderId`, `workspaceFolderId`, `membersFolderId`, `sharedFolderId`, `driveConnectionStatus`, `driveAccountEmail`, `driveIdentityUpdatedAt` on `workspaces`, `firestore.rules:252-259,669-676`; `workspaceId`, `driveFolderId`, `driveFolderUpdatedAt` on `users`, `firestore.rules:604-606,613-615`).
- Clients **cannot** read or write `byos_tokens`, `byos_folders`, `workspace_drive_files`, or any CRM business subcollection.
- Clients **cannot** modify server-only handover fields on `members` (`firestore.rules:297-323,701,734`) or AI wallet/credit fields (`firestore.rules:246-251`).

---

## 6. Google Drive

### OAuth Flow & Scopes
- **Auth URL endpoint**: `GET /api/byos/google/auth-url` (`server.ts:7363-7461`), gated by `requirePaidWorkspaceAccess`.
- **PKCE & state**: Generates S256 `code_challenge`, persists `state_hash` + `code_verifier` in PG `oauth_pending_states` with 10-min TTL (`server.ts:7430-7455`).
- **OAuth parameters**: `access_type: 'offline'`, `prompt: 'consent'`, `include_granted_scopes: 'true'` (`server.ts:7449-7451`).
- **Scope**: `https://www.googleapis.com/auth/drive.file` only (`server.ts:7448`, `src/lib/firebase.ts:55-57`).
  - Separate optional scopes: Gmail (`gmail.send`, `gmail.readonly`, `userinfo.email` at `server.ts:8535-8537`), Calendar (`calendar.freebusy`, `calendar.events`, `calendar.calendarlist.readonly`, `userinfo.email` at `src/lib/googleCalendarService.ts:21-24`).
- **Callback**: `GET /api/byos/google/callback` (`server.ts:7463-7873`), consumes `oauth_pending_states`, stores encrypted refresh token; skips legacy `serverByosBroker.ensureRootAndAdminFolder` (`server.ts:7707`) when Stage 2 provisioner is active.

### Token Storage (`src/lib/googleByosTokens.ts`)
- **Encryption**: AES-256-GCM with `keyVersion` rotation (`src/lib/googleByosTokens.ts:58,195-252,620-632`), key derived from `BYOS_TOKEN_ENCRYPTION_KEY` (previous fallback secrets: `BYOS_TOKEN_ENCRYPTION_KEY_PREV`, `APP_SECRET`, `MASTER_SESSION_SECRET` at `:115-117`; throws in production if dedicated key missing at `:128-135`).
- **Storage backends** (`src/lib/googleByosTokens.ts:513-554`):
  1. Firestore `workspaces/{workspaceId}/byos_tokens/{safeStorageKey}` (default in prod / when Firebase Admin configured, `:538-547`).
  2. Local directory `BYOS_CREDENTIAL_STORE_DIR` (`:523-531`) or `.veylo-data/credentials` in non-prod (`:550-552`).
  3. In-memory map in tests (`:435-456,533-536`).
- Legacy top-level `byos_google_tokens` is purged best-effort on save/delete (`:458-484,695,763`).

### Folder Creation & Hierarchy (MISMATCH vs Target)
- **Target requested**: `Veylo CRM/Admin_<id>/` and `Veylo CRM/Invited/Staff_<id>/`.
- **Actual implemented (`src/lib/workspaceDriveProvisioner.ts`)**:
  - **Flat direct-child hierarchy** (`workspaceDriveProvisioner.ts:848-852`):
    ```
    Veylo CRM/                  (WORKSPACE_ROOT_PARENT_NAME = 'Veylo CRM', :21)
      Admin_<uid>/
      Staff_<uid>/
      WorkspaceShared/          (:23, SharedFiles/, SharedDocuments/, :36-42)
    ```
  - Explicitly **does not create** `Invited/`, `Members/`, `Users/`, or `Workspace_{workspaceId}/` intermediate folders (`:852`), unless a legacy nested ID was already bound (`:859-863`).
  - Inside each member folder, creates: `CRM/`, `Imports/`, `Attachments/`, `Exports/`, `Documents/` (`:25-34`).
- **Identity registry**: `src/lib/driveIdentityRegistry.ts` treats Firestore `workspaces/{workspaceId}` and `users/{uid}` as authoritative and cross-checks PG mirrors (`:763-783`).
- **Legacy folder registry still present**: `src/lib/driveFolderRegistry.ts:9,846` defines `My Drive / Veylo CRM / <ADMIN_FIREBASE_UID>`.

### Upload, Download & Verification
- **Stage 2 sync engine** (`src/lib/stage2DriveSyncEngine.ts`, 3,714 lines):
  - Encodes collection snapshots via custom pure-TS Apache Parquet v2 writer/reader (`src/lib/parquetCodec.ts:1-23`, ZSTD/GZIP/UNCOMPRESSED; single in-memory row group; **not yet verified with DuckDB/PyArrow/Polars**).
  - Uploads Parquet snapshot + JSON schema/manifest + JSONL journal to member `CRM/` folder based on `owner_uid`.
  - Reads back uploaded Parquet (`stage2DriveSyncEngine.ts:2012-2020`) and manifest (`:2205-2209`), verifies SHA-256 and decodes Parquet.
  - **CRITICAL**: Stage 2 does **NOT** delete `sync_operations` or `sync_records` rows from PostgreSQL after verified upload (only clears `archive_due_at`, `:2495`).
- **Stage 1 archive engine** (`src/lib/cloudArchiveEngine.ts`, 2,097 lines):
  - Uses `serverByosBroker` (`src/lib/serverByosBroker.ts:838,892`) — Google Drive v3 multipart upload & media upload (`drive.file`).
  - Calls `postgresSyncHub.ts:2301-2319` which **DOES** delete `sync_operations` and `sync_records` ≤ `watermarkSeq`, **EXCEPT** it explicitly throws `STAGE2_WORKSPACE_PROTECTED` (`postgresSyncHub.ts:2265-2269`) for any Stage 2 workspace.
- **Attachments / manual Drive files**: `/api/byos/:workspaceId/drive/upload` (`server.ts:15051`) and `/download` (`server.ts:15385`), indexed in both PG `workspace_drive_files` and Firestore `workspace_drive_files/{driveFileId}`.

---

## 7. Cron Jobs, Queues, Webhooks & Realtime

### Background Timers / Schedulers (no external cron/Cloud Scheduler config found)
| Timer / Scheduler | File:Line | Interval | Purpose |
|---|---|---|---|
| Stage 1 archive poller | `src/lib/cloudArchiveEngine.ts:605,1320` (started `server.ts:2787`) | Default `60_000 ms` | Polls workspaces due for Stage 1 archival |
| Stage 2 Drive sync poller | `src/lib/stage2DriveSyncEngine.ts:593,3690` (started `server.ts:2790`) | Default `30_000 ms` | Syncs pending Stage 2 outbox ops to Drive |
| Stage 2 sync nudge | `src/lib/stage2DriveSyncEngine.ts:3703-3710` | `setTimeout(..., 0)` | Immediate non-blocking trigger after writes |
| AI stale reservation sweeper | `server.ts:3295-3297` | `60_000 ms` | Refunds stale AI credit reservations (>3 min) |
| SSE heartbeat | `src/lib/syncSseBroker.ts:374,487` | Default `25_000 ms` | Keeps SSE streams alive |
| Redis pool idle pruner | `src/lib/redisPool.ts:337` | Configurable | Prunes idle Redis sockets |
| AI spool purge timer | `src/workers/aiWorker.ts:223` | Periodic | Purges expired AI result spool entries |
- **Idle threshold**: `VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES` defaults to **`3` minutes** (`src/lib/drivePersistenceConfig.ts:13-14`), NOT 4 hours. Must be positive integer or startup throws (`:45-56`).
- **External cron (e.g. `node-cron`, Cloud Scheduler YAML)**: **not found**.

### Queues
- **AI Job Queue (BullMQ + Redis)**: `src/lib/aiQueue.ts:300-582` creates BullMQ `Queue` and `Worker` over `ioredis` when `REDIS_URL` is configured (TLS auto-enabled for `rediss://`), with **in-memory fallback** (`mode: 'in_memory_fallback'`, `:58,546`). Worker entry point: `src/workers/aiWorker.ts` (`npm run worker:ai`).
- **Background Job Queue**: `src/lib/jobQueue.ts` (1,697 lines) + `src/lib/jobQueueRouter.ts` (732 lines) — handles client/server job lifecycle.

### Webhooks
- **Inbound Dodo Payments**: `POST /api/webhooks/dodo` (`server.ts:1718`), idempotent via Firestore `processed_webhooks`.
- **Inbound Tally Support**: `POST /api/integrations/tally/support-webhook` (`server.ts:1924`), deduplicated in PG `tally_support_receipts`.
- **Outbound Webhooks**: `POST /api/webhooks/outbound/{test,dispatch}` (`server.ts:14264-14265`), implemented in `src/lib/outboundWebhooks.ts:49-170` with syntax + DNS SSRF validation (`validateWebhookUrlSyntax`, `validateWebhookUrlWithDns`) and HMAC signing (`computeWebhookSignature`).

### Realtime
- **Server-Sent Events (SSE)**: `src/lib/syncSseBroker.ts` (`Content-Type: text/event-stream`, `:474`), ticketed via `POST /api/workspaces/:workspaceId/sync/sse-ticket` and consumed at `GET /api/workspaces/:workspaceId/sync/events`. In-memory client map per Node process (no Redis pub/sub fan-out found in `syncSseBroker.ts`).
- **Client SSE**: `EventSource` in `src/lib/syncClient.ts:328,2532` with auto-reconnect timer (`:2677`).
- **WebSockets (`ws` / `socket.io`)**: **not found**.

---

## 8. Frontend: Pages → Endpoints Called

Top-level routing in `src/App.tsx:6-82` (plus separate Vite entry `admin.html` → `src/admin.tsx`).

| Page / Component | File | Endpoints Called |
|---|---|---|
| Main CRM Workspace | `src/components/CrmWorkspace.tsx` | `/api/system/announcements`, delegates data/sync to `useCrmData` & `syncClient` |
| CRM Data Hook (core) | `src/hooks/useCrmData.ts` | `/api/invites/redeem`, `/api/invites/create`, `/api/workspaces/bootstrap`, `/api/master/session`, `/api/byos/local-folder/connect`, `/api/byos/local-folder/disconnect`, `/api/account/delete`, `/api/billing/sync-entitlements`, `/api/billing/override-pass`, `/api/workspaces/:ws/team/{seats,members,shares,...}` |
| Sync Client (core) | `src/lib/syncClient.ts` | `/api/workspaces/:ws/sync/{status,operations,operations/batch,restore,conflicts/:id/resolve,archive-now,drive-pull,sse-ticket,events}` |
| Auth Portal | `src/components/AuthPortal.tsx` | `/api/auth/onboarding-state` |
| Settings | `src/components/SettingsView.tsx` | `/api/auth/revoke-all-sessions` (plus BYOS/Google/sync via hooks) |
| AI Copilot / AI Workspace | `src/components/AiCopilotModal.tsx`, `src/components/VeyloAiWorkspaceView.tsx` | `/api/ai/chat`, `/api/ai/extract-crm` (via `aiJobClient.ts`: `/api/ai/{status,jobs/:id,draft-outreach,deal-coach,generate-quote,generate-invoice,batch-wrapup,morning-briefing,lead-qualification,csv-mapping,me/ledger}`) |
| AI Top-Up | `src/components/AiTopUpModal.tsx` | `/api/billing/create-checkout` (via `clientCheckout.ts`) |
| Team AI Allocation | `src/components/TeamAiAllocationPanel.tsx` | `/api/ai/status` |
| Contacts / Companies CSV | `src/components/ContactsView.tsx`, `ContactsCsvModal.tsx`, `CompaniesCsvModal.tsx` | `/api/ai/lead-qualification`, `/api/ai/csv-mapping` |
| Quotes / Record Drawer / Simple Workspace | `src/components/QuotesView.tsx`, `RecordDetailDrawer.tsx`, `SimpleWorkspaceView.tsx` | `/api/ai/{generate-invoice,generate-quote,deal-coach,draft-outreach,batch-wrapup}` |
| Email Senders | `src/lib/emailSendersClient.ts` | `/api/email/{senders,senders/smtp,senders/:id,send}`, `/api/invites/:id/send-email` |
| Scheduler | `src/lib/schedulerClient.ts` | `/api/calendar/google/{status,calendars,select,disconnect}`, `/api/calendar/{links,bookings}`, `/api/public/scheduler/*` |
| Background Jobs Hook | `src/hooks/useBackgroundJobs.ts` | `/api/jobs/guest-token`, `/api/jobs/enqueue` |
| Feedback & Support | `src/components/FeedbackView.tsx`, `SupportTallyWidget.tsx` | `/api/feedback`, `/api/config/support-widget` |
| Public Form Page | `src/components/PublicFormPage.tsx` | `/api/public/forms/:ws/:formId`, `/api/public/leads/:ws` |
| Public Quote Page | `src/components/PublicQuotePage.tsx` | `/api/public/quotes/:ws/:token` |
| Public Scheduler Page | `src/components/PublicSchedulerPage.tsx` | Uses `schedulerClient.ts` → `/api/public/scheduler/*` |
| Master Admin Console | `src/components/AdminConsole.tsx`, `MasterAiOperationsTab.tsx`, `MasterTallyConfigTab.tsx` | `/api/master/{2fa-setup,verify-2fa,session,status,users,feedback,announcements,ai/overview,ai/kill-switch,tally-config}`, `/api/firestore/admin/audit-logs` |

---

## 9. Environment Variable Names Only

*(Values omitted. Combined from `.env.example` and static scan of `server.ts`, `src/`, `scripts/`, `vite.config.ts`.)*

- **Database & Redis**: `DATABASE_URL`, `PG_CONNECT_TIMEOUT_MS`, `PG_IDLE_TIMEOUT_MS`, `PG_POOL_MAX`, `PG_POOL_MIN`, `PG_QUERY_TIMEOUT_MS`, `PG_SSL_MODE`, `PG_STATEMENT_TIMEOUT_MS`, `SUPABASE_CA_CERT_BASE64`, `REDIS_URL`, `REDIS_ACQUIRE_TIMEOUT_MS`, `REDIS_COMMAND_TIMEOUT_MS`, `REDIS_CONNECT_TIMEOUT_MS`, `REDIS_IDLE_TIMEOUT_MS`, `REDIS_MAX_WAIT_QUEUE`, `REDIS_POOL_MAX`, `REDIS_POOL_MIN`, `REDIS_TLS_REJECT_UNAUTHORIZED`.
- **Firebase / GCP**: `FIREBASE_API_KEY`, `FIREBASE_APP_ID`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_MEASUREMENT_ID`, `FIREBASE_MESSAGING_SENDER_ID`, `FIREBASE_PRIVATE_KEY`, `FIREBASE_PROJECT_ID`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `FIREBASE_STORAGE_BUCKET`, `FIRESTORE_DATABASE_ID`, `FIRESTORE_EMULATOR_HOST`, `GCLOUD_PROJECT`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `K_SERVICE`.
- **OAuth / Providers**: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `DROPBOX_CLIENT_ID`, `DROPBOX_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`.
- **Drive / BYOS / Persistence / Spool**: `VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES`, `BYOS_CREDENTIAL_STORE_DIR`, `BYOS_FOLDER_REGISTRY_DIR`, `BYOS_MIGRATION_STORE_DIR`, `BYOS_PROVIDER_MAX_CONCURRENCY`, `BYOS_PROVIDER_MAX_WAIT_QUEUE`, `BYOS_TOKEN_ENCRYPTION_KEY`, `BYOS_TOKEN_ENCRYPTION_KEY_PREV`, `BYOS_TOKEN_KEY_VERSION`, `VEYLO_SPOOL_DIR`, `VEYLO_SPOOL_MAX_BYTES`, `VEYLO_SPOOL_MAX_ENTRIES`, `VEYLO_SPOOL_SECRET`, `VEYLO_JOB_TOKEN_SECRET`, `BACKUP_OUTPUT_DIR`, `BACKUP_RETENTION_DAYS`.
- **AI / Worker**: `GEMINI_API_KEY`, `GEMINI_MODEL`, `AI_DISABLE_IN_PROCESS_WORKER`, `AI_QUEUE_CONCURRENCY`, `AI_STARTER_CREDITS`, `AI_WORKER_DRAIN_DELAY_SEC`, `AI_WORKER_STALLED_INTERVAL_MS`.
- **App / Security / Billing / Tally**: `APP_BASE_URL`, `APP_SECRET`, `APP_URL`, `APP_VERSION`, `ALLOWED_ORIGINS`, `CORS_ALLOWED_ORIGINS`, `DISABLE_HMR`, `LOG_REQUEST_BODY`, `LOG_RESPONSE_BODY`, `MASTER_SESSION_SECRET`, `MASTER_TOTP_SECRET`, `NODE_ENV`, `PORT`, `SHUTDOWN_DRAIN_TIMEOUT_MS`, `DODO_ENV`, `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`, `DODO_WEBHOOK_SECRET`, `DODO_DAYS_*` (`CUSTOM`, `ENTERPRISE`, `GROWTH`, `STARTER`, `TEAM`), `DODO_PRODUCT_*` (`AI_5`, `AI_10`, `AI_15`, `CUSTOM`, `ENTERPRISE`, `EXTRA_SEATS`, `GROWTH`, `SEAT_30D_1`, `SEAT_30D_5`, `SEAT_30D_10`, `SEAT_MULTI_1`, `SEAT_MULTI_5`, `SEAT_MULTI_10`, `STARTER`, `TEAM`), `TALLY_CONTACT_FORM_URL`, `TALLY_SUPPORT_FORM_URL`, `TALLY_SUPPORT_WEBHOOK_SECRET`.
- **Frontend (`VITE_*`)**: `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_APP_ID`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_DATABASE_ID`, `VITE_FIREBASE_MEASUREMENT_ID`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_GOOGLE_CLIENT_ID`, `VITE_MASTER_ADMIN_HOST`, `VITE_PLAN_*` (`CUSTOM`, `ENTERPRISE`, `GROWTH`, `STARTER`, `TEAM` × `BILLING`, `NAME`, `SEATS`), `VITE_PRICE_*` (`30_DAY`, `AI_5`, `AI_10`, `AI_15`, `ENTERPRISE_2Y`, `ENTERPRISE_4Y`, `GROWING_2Y`, `GROWING_3Y`, `SEAT_30D_1`, `SEAT_30D_5`, `SEAT_30D_10`, `SEAT_MULTI_1`, `SEAT_MULTI_5`, `SEAT_MULTI_10`, `STARTER_1Y`, `TEAM_2Y`).
- **Testing / Staging**: `VITEST`, `VITEST_WORKER_ID`, `STAGING_ADMIN_ID_TOKEN`, `STAGING_API_BASE_URL`, `STAGING_DROPBOX_ACCESS_TOKEN`, `STAGING_GOOGLE_ACCESS_TOKEN`, `STAGING_ONEDRIVE_ACCESS_TOKEN`, `STAGING_STAFF_A_ID_TOKEN`, `STAGING_STAFF_A_UID`, `STAGING_STAFF_B_UID`, `STAGING_STAFF_ID_TOKEN`, `STAGING_WORKSPACE_ID`.

---

## 10. Error Handling, Logging & Tests

### Error Handling & Logging
- **Request audit logger**: `createApiRequestLogger` (`src/lib/httpSecurityMiddleware.ts:84-153`, mounted `server.ts:1395`). Logs JSON `{ event: 'http_request', method, path, status, durationMs, ip, userId, workspaceId, userAgent }`. Query params in `SENSITIVE_QUERY_KEYS` (`token`, `code`, `state`, `secret`, `key`, etc.) are masked (`:4-47`). Body logging opt-in via `LOG_REQUEST_BODY` / `LOG_RESPONSE_BODY`, redacted via `redactSecretsForLog`.
- **Global Express error handler**: `createApiErrorHandler` (`src/lib/httpSecurityMiddleware.ts:164-210`, mounted `server.ts:15884`). Never leaks stack traces or internal errors in production; logs redacted error.
- **Postgres error classification**: `classifyPostgresError` (`src/lib/postgresPool.ts:99-197`) maps TLS/schema/auth/connection errors to `PostgresUnavailableError` (HTTP 503) with secret redaction.
- **Security headers**: `helmet` (`server.ts:1343`), `trust proxy = 1` (`server.ts:1178`), `compression` (`server.ts:1180`), explicit CORS allowlist with no wildcard `*` (`server.ts:1398-1428`).

### Tests
- **Vitest config** (`vitest.config.ts:7-15`): includes `tests/unit/**/*.test.ts`, `tests/api/**/*.test.ts`, `tests/postgres/**/*.test.ts`, `environment: 'node'`, `testTimeout: 15000`.
- **Playwright config** (`playwright.config.ts:3-17`): `testDir: './tests/e2e'`, `baseURL: 'http://localhost:3000'`, `fullyParallel: false`, `retries: 0`.
- **Test file counts**: `tests/unit/` = 63, `tests/api/` = 41, `tests/postgres/` = 14, `tests/e2e/` = 3, `tests/load/` = 3; plus 3 colocated `src/lib/*.test.ts` files (`customRoleEnforcement.test.ts`, `httpSecurityMiddleware.test.ts`, `seatDisplay.test.ts`).
- **Note**: Tests were **not executed** during this read-only audit.

---

## 11. Gaps vs Target Architecture

| Requirement | Status | Evidence |
|---|---|---|
| Multi-tenant CRM with workspace/owner columns | **partial** | `workspace_id` / `owner_uid` present on core PG tables (`postgresMigrations.ts:14-452`), **but no Postgres RLS** (`not found`). |
| Postgres is strictly a temporary cache | **missing / partial** | Permanent operational tables live in PG: `feedback_reports`, `tally_*`, `system_announcements`, `scheduler_*`, `calendar_oauth_tokens`, `oauth_pending_states`, `workspace_drive_*`, `drive_pull_audits` (`postgresMigrations.ts:175-452`). |
| Admin's Google Drive is primary persistent storage | **partial** | Stage 2 uploads Parquet/JSON/JSONL to admin's Drive (`stage2DriveSyncEngine.ts`), read-back verified (`:2012-2020,2205-2209`). Custom pure-TS Parquet writer not verified by DuckDB/PyArrow/Polars (`parquetCodec.ts:20-22`). |
| Idle **4h** threshold before export | **missing (mismatch)** | Default is **3 minutes** (`VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES`, `drivePersistenceConfig.ts:13-14`), not 4 hours. |
| Export → verify → **delete rows** from Postgres | **missing (for Stage 2)** | Stage 2 never runs `DELETE FROM sync_operations` / `sync_records` (only clears `archive_due_at`, `stage2DriveSyncEngine.ts:2495`). Stage 1 deletes rows (`postgresSyncHub.ts:2301-2319`) but explicitly throws `STAGE2_WORKSPACE_PROTECTED` on Stage 2 workspaces (`:2265-2269`). |
| Next use → reload from Drive into Postgres | **partial** | `POST /api/workspaces/:workspaceId/sync/drive-pull` (`syncApiRouter.ts:2729`) exists, and Stage 2 has pull recovery logic, but automatic cold-load after row eviction does not happen because Stage 2 never evicts rows. |
| Drive hierarchy `Veylo CRM/Admin_<id>/` and `Veylo CRM/Invited/Staff_<id>/` | **missing (mismatch)** | Code enforces a **flat** layout: `Veylo CRM/Admin_<uid>/` and `Veylo CRM/Staff_<uid>/` and explicitly forbids `Invited/`, `Members/`, `Users/`, `Workspace_{workspaceId}/` (`workspaceDriveProvisioner.ts:848-852`). |
| Folder IDs stored in Firebase Firestore | **done** | `workspaces/{workspaceId}` (`rootFolderId`, `workspaceFolderId`, `membersFolderId`, `sharedFolderId`, `driveConnectionStatus`, `driveAccountEmail`, `driveIdentityUpdatedAt`) & `users/{uid}` (`workspaceId`, `driveFolderId`, `driveFolderUpdatedAt`) locked server-only in `firestore.rules:252-259,604-615` and managed by `src/lib/driveIdentityRegistry.ts`. |

---

## 12. Risks (Data Loss, Cross-Tenant Leaks, Exposed Secrets)

### High / Data Loss & Architecture Drift
1. **Unbounded Postgres growth / unmet eviction contract**: Stage 2 never deletes `sync_operations` or `sync_records` after Drive verification (`stage2DriveSyncEngine.ts:2495`), and Stage 1 deletion is blocked for Stage 2 (`postgresSyncHub.ts:2265-2269`).
2. **Custom Parquet codec unverified externally**: `src/lib/parquetCodec.ts:20-22` implements Thrift Compact Protocol manually, buffers an entire single row group in memory (OOM risk on large tables), and explicitly warns that DuckDB/PyArrow/Polars verification has not been run.
3. **Dual legacy + Stage 2 paths**: `cloudArchiveEngine.ts`, `driveFolderRegistry.ts`, `serverByosBroker.ts`, and `stage2DriveSyncEngine.ts` coexist; misrouting or partial provisioning can leave records split across formats (`veylo-crm-data.json` vs Parquet/JSONL).
4. **In-memory fallback on AI queue & single-process SSE**: Without `REDIS_URL`, `aiQueue.ts:58,546` falls back to in-memory jobs (lost on restart). `syncSseBroker.ts` stores SSE clients in process memory (missed events across multi-instance deploys).
5. **Swallowed provisioning error on team invite redeem**: `server.ts:13066-13068` catches and warns on `provisionMemberFolder` failure instead of failing closed, allowing activated staff with no verified Drive folder mapping.
6. **Non-persistent local credential fallback**: If `BYOS_CREDENTIAL_STORE_DIR` is set or non-prod falls back to `.veylo-data/credentials` (`googleByosTokens.ts:523-552`), refresh tokens live on ephemeral container disk.

### High / Cross-Tenant & Authorization Risks
1. **No PostgreSQL RLS**: Zero database-level tenant isolation (`not found`); any single missed `WHERE workspace_id = $1` leaks cross-tenant data.
2. **`staffVisibilityMode` fails open to `'all'`**: In `server.ts:15698-15710`, `getWorkspaceStaffVisibilityMode()` scans all records from `lastSeqNo = 0` (`listRecordsSince(workspaceId, 0)`) and silently returns `'all'` on any error or when no `workspace` record exists in PG (e.g., if rows were evicted/archived!). That would expose all workspace records to staff set to `'assigned'` mode.
3. **Full-workspace scan in request path**: `listRecordsSince(workspaceId, 0)` at `server.ts:15701` also creates DoS/latency amplification on staff writes and SSE connects.
4. **Legacy `fallbackSecret` Master Admin auth path**: `server.ts:4956-4957,5018,6868,6931` and `AdminConsole.tsx:1889-1906` support a fallback secret (and preview fallback when both `MASTER_TOTP_SECRET` and `MASTER_SESSION_SECRET` are unset) — verify strictly disabled in production.
5. **All-in-one 15,984-line `server.ts`**: High surface area makes auth middleware omissions harder to audit (e.g., mixed public, Bearer, `requirePaidWorkspaceAccess`, and `/api/master` gating patterns).

### Secrets & Sensitive Data
1. **Hardcoded secrets scan**: No live API keys (`AIza...`, `sk-...`, `ghp_...`, private key PEM blocks) found in production code (two redacted test fixture matches in `src/lib/httpSecurityMiddleware.test.ts:57,74`).
2. **Test-only fallback encryption keys in production files**: `src/lib/googleByosTokens.ts:144`, `src/lib/googleCalendarService.ts:202`, `src/lib/feedbackService.ts:124` contain hardcoded test-only secret strings gated by test runtime checks; `googleByosTokens.ts:117` also retains legacy fallback env keys (`APP_SECRET`, `MASTER_SESSION_SECRET`) for decryption.
3. **Hardcoded dev DB password & email identifier**: `docker-compose.postgres.yml:8` contains a static local dev password (redacted); `src/lib/adminConfig.ts:5` hardcodes `SUPER_ADMIN_EMAIL`.
4. **No `VITE_` secret leaks found**: Only Firebase public web config, Google client ID, master admin hostname, and plan/price display values use `VITE_*`.
