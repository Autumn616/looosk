/**
 * Validated configuration for PostgreSQL-to-Google-Drive inactivity persistence.
 *
 * Uses a single authoritative environment variable:
 *   VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES
 *
 * Rules:
 * - Default when unset/empty: 240 minutes (4 hours)
 * - Valid values: strictly positive integers only (1, 3, 5, 15, 60, 240, ...)
 * - Invalid values (0, negative, decimals, text, malformed): fail startup immediately
 */

export const DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES = 240;
export const DRIVE_PERSISTENCE_ENV_KEY = 'VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES';

export interface DrivePersistenceIdleConfig {
  idleMinutes: number;
  idleMs: number;
  source: 'env' | 'default';
}

export class DrivePersistenceConfigError extends Error {
  readonly code = 'INVALID_DRIVE_PERSISTENCE_IDLE_MINUTES';
  constructor(message: string) {
    super(message);
    this.name = 'DrivePersistenceConfigError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function resolveDrivePersistenceIdleConfig(
  env: Record<string, string | undefined> = process.env
): DrivePersistenceIdleConfig {
  const raw = env[DRIVE_PERSISTENCE_ENV_KEY];
  if (raw === undefined || raw.trim() === '') {
    return {
      idleMinutes: DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES,
      idleMs: DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES * 60 * 1000,
      source: 'default',
    };
  }

  const trimmed = raw.trim();
  // Strictly positive integer digits only — rejects 0, negatives, decimals, exponents, text, spaces
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new DrivePersistenceConfigError(
      `Invalid ${DRIVE_PERSISTENCE_ENV_KEY} value "${raw}". Must be a positive integer (e.g., 1, 3, 5, 15, 60, 240). Startup aborted.`
    );
  }

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new DrivePersistenceConfigError(
      `Invalid ${DRIVE_PERSISTENCE_ENV_KEY} value "${raw}". Must be a safe positive integer. Startup aborted.`
    );
  }

  return {
    idleMinutes: parsed,
    idleMs: parsed * 60 * 1000,
    source: 'env',
  };
}

export const STAGE2_CACHE_EVICTION_ENABLED_ENV_KEY = 'VEYLO_STAGE2_CACHE_EVICTION_ENABLED';

/**
 * Feature flag controlling automatic background PostgreSQL cache eviction after inactivity.
 * Defaults strictly to FALSE (OFF) until controlled live verification completes.
 */
export function resolveStage2CacheEvictionEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = env[STAGE2_CACHE_EVICTION_ENABLED_ENV_KEY];
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

export function formatIdleDurationLabel(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return `${DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES}m`;
  }
  const rounded = Math.round(minutes);
  if (rounded >= 60 && rounded % 60 === 0) {
    const hrs = rounded / 60;
    return hrs === 1 ? '1h' : `${hrs}h`;
  }
  return `${rounded}m`;
}
