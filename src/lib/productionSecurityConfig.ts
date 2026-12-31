/**
 * Production startup validation for mandatory security secrets.
 * Never logs, returns, or includes secret values in error messages.
 */

export const REQUIRED_PRODUCTION_SECRET_KEYS = [
  'MASTER_TOTP_SECRET',
  'MASTER_SESSION_SECRET',
  'BYOS_TOKEN_ENCRYPTION_KEY',
] as const;

export type RequiredProductionSecretKey = (typeof REQUIRED_PRODUCTION_SECRET_KEYS)[number];

export class ProductionSecretConfigError extends Error {
  readonly code = 'MISSING_PRODUCTION_SECRETS';
  readonly missingKeys: RequiredProductionSecretKey[];

  constructor(missingKeys: RequiredProductionSecretKey[]) {
    super(
      `Missing mandatory production secret environment variable(s): ${missingKeys.join(', ')}. Startup aborted.`
    );
    this.name = 'ProductionSecretConfigError';
    this.missingKeys = missingKeys;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function getMissingProductionSecretKeys(
  env: Record<string, string | undefined> = process.env
): RequiredProductionSecretKey[] {
  const missing: RequiredProductionSecretKey[] = [];
  for (const key of REQUIRED_PRODUCTION_SECRET_KEYS) {
    const val = env[key];
    if (typeof val !== 'string' || val.trim().length === 0) {
      missing.push(key);
    }
  }
  return missing;
}

export function validateProductionSecrets(
  env: Record<string, string | undefined> = process.env
): { enforced: boolean; missingKeys: RequiredProductionSecretKey[] } {
  const isProd = env.NODE_ENV === 'production';
  const missingKeys = getMissingProductionSecretKeys(env);
  if (isProd && missingKeys.length > 0) {
    throw new ProductionSecretConfigError(missingKeys);
  }
  return { enforced: isProd, missingKeys };
}
