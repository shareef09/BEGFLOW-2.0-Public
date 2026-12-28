import type {
  ActiveSessionDto,
  ApiErrorEnvelope,
  ApiSuccessEnvelope,
} from '../../shared/types/contracts.ts';

let csrfTokenInMemory = '';
let inflightRefresh: Promise<boolean> | null = null;

export function setCsrfToken(token: string): void {
  csrfTokenInMemory = token;
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const NO_REFRESH_PATHS = new Set([
  '/auth/login',
  '/auth/refresh',
  '/auth/logout',
  '/auth/logout-all',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/accept-invite',
  '/restaurants/onboard',
]);

async function trySilentRefresh(): Promise<boolean> {
  if (!inflightRefresh) {
    inflightRefresh = (async () => {
      try {
        const res = await fetch('/api/v1/auth/refresh', {
          method: 'POST',
          credentials: 'include',
        });
        if (!res.ok) return false;
        const json = (await res.json().catch(() => null)) as ApiSuccessEnvelope<ActiveSessionDto> | null;
        if (json && 'data' in json && json.data.csrfToken) {
          csrfTokenInMemory = json.data.csrfToken;
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        inflightRefresh = null;
      }
    })();
  }
  return inflightRefresh;
}

export async function apiRequest<T>(
  path: string,
  options: { method?: string; body?: unknown; skipAutoRefresh?: boolean } = {},
): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const runFetch = async () => {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfTokenInMemory) {
      headers['X-CSRF-Token'] = csrfTokenInMemory;
    }
    return fetch(`/api/v1${path}`, {
      method,
      credentials: 'include',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  };

  let res = await runFetch();

  if (
    res.status === 401 &&
    !options.skipAutoRefresh &&
    !NO_REFRESH_PATHS.has(path) &&
    !path.startsWith('/public/')
  ) {
    const refreshed = await trySilentRefresh();
    if (refreshed) {
      res = await runFetch();
    }
  }

  const json = (await res.json().catch(() => null)) as
    | ApiSuccessEnvelope<T>
    | ApiErrorEnvelope
    | null;

  if (!res.ok) {
    const errPayload = json && 'error' in json ? json.error : null;
    let message = errPayload?.message ?? `Request failed with status ${res.status}`;
    if (
      errPayload?.code === 'VALIDATION_ERROR' &&
      Array.isArray(errPayload.details) &&
      errPayload.details.length > 0
    ) {
      const first = errPayload.details[0] as { path?: string; message?: string };
      if (first?.message) {
        message = first.path ? `${first.path}: ${first.message}` : first.message;
      }
    }
    throw new ApiRequestError(
      res.status,
      errPayload?.code ?? `HTTP_${res.status}`,
      message,
      errPayload?.details,
    );
  }

  if (!json || !('data' in json)) {
    throw new ApiRequestError(res.status, 'INVALID_RESPONSE', 'Unexpected API response format.');
  }

  return json.data;
}
