import crypto from 'node:crypto';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_URL: z.string().optional().default(''),
  CORS_ALLOWED_ORIGINS: z.string().optional().default(''),
  DATABASE_URL: z.string().optional().default(''),
  MIGRATOR_DATABASE_URL: z.string().optional().default(''),
  QR_SIGNING_SECRET: z.string().optional().default(''),
  QR_SIGNING_KEY_ID: z.string().min(1).max(16).default('v1'),
  CSRF_SIGNING_SECRET: z.string().optional().default(''),
  RATE_LIMIT_HMAC_SECRET: z.string().optional().default(''),
  COOKIE_SECURE: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  CASHFREE_ENV: z.enum(['SANDBOX', 'PRODUCTION']).default('SANDBOX'),
  CASHFREE_CLIENT_ID: z.string().optional().default(''),
  CASHFREE_CLIENT_SECRET: z.string().optional().default(''),
  CASHFREE_WEBHOOK_SECRET: z.string().optional().default(''),
  CASHFREE_API_VERSION: z.string().default('2025-01-01'),
  CASHFREE_SUPPORTED_COUNTRIES: z.string().optional().default('IN'),
  CASHFREE_SUPPORTED_CURRENCIES: z.string().optional().default('INR'),
  CASHFREE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(8000),
  CASHFREE_RETURN_URL_BASE: z.string().optional().default(''),
  STRIPE_ENV: z.enum(['SANDBOX', 'PRODUCTION']).default('SANDBOX'),
  STRIPE_SECRET_KEY: z.string().optional().default(''),
  STRIPE_WEBHOOK_SECRET: z.string().optional().default(''),
  STRIPE_API_VERSION: z.string().default('2025-02-24.acacia'),
  STRIPE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(8000),
  STRIPE_RETURN_URL_BASE: z.string().optional().default(''),
  STRIPE_SUPPORTED_COUNTRIES: z.string().optional().default(''),
  STRIPE_SUPPORTED_CURRENCIES: z.string().optional().default(''),
  ADYEN_ENV: z.enum(['SANDBOX', 'PRODUCTION']).default('SANDBOX'),
  ADYEN_API_KEY: z.string().optional().default(''),
  ADYEN_MERCHANT_ACCOUNT: z.string().optional().default(''),
  ADYEN_HMAC_KEY: z.string().optional().default(''),
  ADYEN_LIVE_ENDPOINT_URL_PREFIX: z.string().optional().default(''),
  ADYEN_API_VERSION: z.string().default('v71'),
  ADYEN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(8000),
  ADYEN_RETURN_URL_BASE: z.string().optional().default(''),
  ADYEN_SUPPORTED_COUNTRIES: z.string().optional().default(''),
  ADYEN_SUPPORTED_CURRENCIES: z.string().optional().default(''),
  PAYPAL_ENV: z.enum(['SANDBOX', 'PRODUCTION']).default('SANDBOX'),
  PAYPAL_CLIENT_ID: z.string().optional().default(''),
  PAYPAL_CLIENT_SECRET: z.string().optional().default(''),
  PAYPAL_WEBHOOK_ID: z.string().optional().default(''),
  PAYPAL_MERCHANT_ID: z.string().optional().default(''),
  PAYPAL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(8000),
  PAYPAL_RETURN_URL_BASE: z.string().optional().default(''),
  PAYPAL_SUPPORTED_COUNTRIES: z.string().optional().default(''),
  PAYPAL_SUPPORTED_CURRENCIES: z.string().optional().default(''),
  BACKUP_STORAGE_PROVIDER: z.enum(['local_encrypted', 's3_compatible_tbd']).default('local_encrypted'),
  BACKUP_LOCAL_DIR: z.string().optional().default(''),
  BACKUP_ENCRYPTION_KEY: z.string().optional().default(''),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  throw new Error(`Invalid environment configuration: ${parsed.error.message}`);
}

const raw = parsed.data;
const isProduction = raw.NODE_ENV === 'production';

// Ephemeral in-memory fallback keys keep dev preview running without hardcoded secrets.
// In production, missing signing secrets must fail fast.
function resolveSecret(envValue: string, label: string): string {
  if (envValue.length >= 32) {
    return envValue;
  }
  if (isProduction) {
    throw new Error(`${label} must be set to a random string of at least 32 characters in production.`);
  }
  return crypto.randomBytes(32).toString('base64url');
}

const allowedOrigins = new Set<string>(
  [
    ...raw.CORS_ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean),
    raw.APP_URL.trim(),
  ].filter(Boolean),
);

function parseIsoCodeList(value: string, length: 2 | 3): readonly string[] {
  const regex = length === 2 ? /^[A-Z]{2}$/ : /^[A-Z]{3}$/;
  return Object.freeze(
    value
      .split(',')
      .map((c) => c.trim().toUpperCase())
      .filter((c) => regex.test(c)),
  );
}

const cashfreeSupportedCountries = parseIsoCodeList(raw.CASHFREE_SUPPORTED_COUNTRIES, 2);
const cashfreeSupportedCurrencies = parseIsoCodeList(raw.CASHFREE_SUPPORTED_CURRENCIES, 3);
const stripeSupportedCountries = parseIsoCodeList(raw.STRIPE_SUPPORTED_COUNTRIES, 2);
const stripeSupportedCurrencies = parseIsoCodeList(raw.STRIPE_SUPPORTED_CURRENCIES, 3);
const adyenSupportedCountries = parseIsoCodeList(raw.ADYEN_SUPPORTED_COUNTRIES, 2);
const adyenSupportedCurrencies = parseIsoCodeList(raw.ADYEN_SUPPORTED_CURRENCIES, 3);
const paypalSupportedCountries = parseIsoCodeList(raw.PAYPAL_SUPPORTED_COUNTRIES, 2);
const paypalSupportedCurrencies = parseIsoCodeList(raw.PAYPAL_SUPPORTED_CURRENCIES, 3);

function parseOptionalHttpUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'https:' || u.protocol === 'http:') {
      return u.toString().replace(/\/+$/, '');
    }
    return null;
  } catch {
    return null;
  }
}

const resolvedCashfreeWebhookSecret = raw.CASHFREE_WEBHOOK_SECRET || raw.CASHFREE_CLIENT_SECRET;

export const env = Object.freeze({
  nodeEnv: raw.NODE_ENV,
  isProduction,
  port: raw.PORT,
  appUrl: raw.APP_URL,
  allowedOrigins,
  databaseUrl: raw.DATABASE_URL,
  migratorDatabaseUrl: raw.MIGRATOR_DATABASE_URL,
  qrSigningSecret: resolveSecret(raw.QR_SIGNING_SECRET, 'QR_SIGNING_SECRET'),
  qrSigningKeyId: raw.QR_SIGNING_KEY_ID,
  csrfSigningSecret: resolveSecret(raw.CSRF_SIGNING_SECRET, 'CSRF_SIGNING_SECRET'),
  rateLimitHmacSecret: resolveSecret(raw.RATE_LIMIT_HMAC_SECRET, 'RATE_LIMIT_HMAC_SECRET'),
  cookieSecure: isProduction ? true : raw.COOKIE_SECURE,
  cashfree: Object.freeze({
    env: raw.CASHFREE_ENV,
    clientId: raw.CASHFREE_CLIENT_ID,
    clientSecret: raw.CASHFREE_CLIENT_SECRET,
    webhookSecret: resolvedCashfreeWebhookSecret,
    apiVersion: raw.CASHFREE_API_VERSION,
    supportedCountries: Object.freeze(
      cashfreeSupportedCountries.length > 0 ? [...cashfreeSupportedCountries] : ['IN'],
    ),
    supportedCurrencies: Object.freeze(
      cashfreeSupportedCurrencies.length > 0 ? [...cashfreeSupportedCurrencies] : ['INR'],
    ),
    timeoutMs: raw.CASHFREE_TIMEOUT_MS,
    returnUrlBase: parseOptionalHttpUrl(raw.CASHFREE_RETURN_URL_BASE),
    configured: Boolean(raw.CASHFREE_CLIENT_ID && raw.CASHFREE_CLIENT_SECRET),
    webhookConfigured: Boolean(resolvedCashfreeWebhookSecret),
  }),
  stripe: Object.freeze({
    env: raw.STRIPE_ENV,
    secretKey: raw.STRIPE_SECRET_KEY,
    webhookSecret: raw.STRIPE_WEBHOOK_SECRET,
    apiVersion: raw.STRIPE_API_VERSION,
    timeoutMs: raw.STRIPE_TIMEOUT_MS,
    returnUrlBase: parseOptionalHttpUrl(raw.STRIPE_RETURN_URL_BASE),
    supportedCountries: stripeSupportedCountries,
    supportedCurrencies: stripeSupportedCurrencies,
    configured: Boolean(raw.STRIPE_SECRET_KEY),
    webhookConfigured: Boolean(raw.STRIPE_WEBHOOK_SECRET),
  }),
  adyen: Object.freeze({
    env: raw.ADYEN_ENV,
    apiKey: raw.ADYEN_API_KEY,
    merchantAccount: raw.ADYEN_MERCHANT_ACCOUNT,
    hmacKey: raw.ADYEN_HMAC_KEY,
    liveEndpointUrlPrefix: raw.ADYEN_LIVE_ENDPOINT_URL_PREFIX.trim(),
    apiVersion: raw.ADYEN_API_VERSION.trim(),
    timeoutMs: raw.ADYEN_TIMEOUT_MS,
    returnUrlBase: parseOptionalHttpUrl(raw.ADYEN_RETURN_URL_BASE),
    supportedCountries: adyenSupportedCountries,
    supportedCurrencies: adyenSupportedCurrencies,
    configured: Boolean(raw.ADYEN_API_KEY && raw.ADYEN_MERCHANT_ACCOUNT),
    webhookConfigured: Boolean(raw.ADYEN_HMAC_KEY),
  }),
  paypal: Object.freeze({
    env: raw.PAYPAL_ENV,
    clientId: raw.PAYPAL_CLIENT_ID,
    clientSecret: raw.PAYPAL_CLIENT_SECRET,
    webhookId: raw.PAYPAL_WEBHOOK_ID,
    merchantId: raw.PAYPAL_MERCHANT_ID.trim(),
    timeoutMs: raw.PAYPAL_TIMEOUT_MS,
    returnUrlBase: parseOptionalHttpUrl(raw.PAYPAL_RETURN_URL_BASE),
    supportedCountries: paypalSupportedCountries,
    supportedCurrencies: paypalSupportedCurrencies,
    configured: Boolean(raw.PAYPAL_CLIENT_ID && raw.PAYPAL_CLIENT_SECRET),
    webhookConfigured: Boolean(raw.PAYPAL_WEBHOOK_ID),
  }),
  backupStorageProvider: raw.BACKUP_STORAGE_PROVIDER,
  backupLocalDir: raw.BACKUP_LOCAL_DIR.trim(),
  backupEncryptionKey: raw.BACKUP_ENCRYPTION_KEY.trim(),
  backupConfigured: raw.BACKUP_STORAGE_PROVIDER === 'local_encrypted' && Boolean(raw.BACKUP_LOCAL_DIR.trim()) && Boolean(raw.BACKUP_ENCRYPTION_KEY.trim()),
});
