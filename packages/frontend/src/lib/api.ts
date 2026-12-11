import { z } from 'zod';
import { useAuthStore } from '@/stores/authStore';
import type { AuthResponse } from '@markettrader/shared';

const authUserSchema = z.object({
  id: z.string().min(1),
  username: z.string().min(1),
  groups: z.array(z.string()),
});
const authResponseSchema = z.object({
  token: z.string().min(1),
  user: authUserSchema,
});

/** Base URL prefix for backend requests; Vite proxies /api → http://localhost:3000. */
export const API_BASE = '/api';

/** Error thrown by {@link apiFetch} for non-2xx responses. Carries the parsed JSON body if any. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

type ApiOptions = Omit<RequestInit, 'body'> & {
  body?: unknown;
  /** Internal flag — set when we are already inside a refresh-retry attempt. */
  _retried?: boolean;
  /** When true, skip the auth header even if a token exists. */
  skipAuth?: boolean;
};

/**
 * Typed fetch wrapper that attaches the access token as a Bearer header,
 * sends cookies (for the refresh endpoint), and transparently retries once
 * after a 401 by hitting /auth/refresh. On refresh failure, clears the
 * auth store so the app routes back to /login.
 */
export async function apiFetch<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  return (await apiFetchWithStatus<T>(path, options)).data;
}

/**
 * {@link apiFetch} for routes whose 2xx status carries meaning (201 vs 202):
 * the same auth, refresh-and-retry and {@link ApiError} on a non-2xx, plus the status.
 */
export async function apiFetchWithStatus<T = unknown>(
  path: string,
  options: ApiOptions = {},
): Promise<{ status: number; data: T }> {
  const { body, headers, _retried, skipAuth, ...rest } = options;
  const token = useAuthStore.getState().token;

  const finalHeaders = new Headers(headers);
  if (body !== undefined) finalHeaders.set('Content-Type', 'application/json');
  if (token && !skipAuth) finalHeaders.set('Authorization', `Bearer ${token}`);

  const init: RequestInit = {
    ...rest,
    headers: finalHeaders,
    credentials: 'include',
  };
  if (body !== undefined) init.body = JSON.stringify(body);

  const res = await fetch(`${API_BASE}${path}`, init);

  if (res.status === 401 && !_retried && path !== '/auth/refresh' && !skipAuth) {
    const refreshed = await tryRefresh();
    if (refreshed) {
      return apiFetchWithStatus<T>(path, { ...options, _retried: true });
    }
  }

  if (!res.ok) {
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      // ignore — body may be empty
    }
    throw new ApiError(res.status, parsed, `${res.status} ${res.statusText}`);
  }

  if (res.status === 204) return { status: 204, data: undefined as T };
  return { status: res.status, data: (await res.json()) as T };
}

// Singleflight: collapse concurrent refresh attempts (e.g. several requests
// firing 401 in parallel) into one network call. Without this, only the first
// /auth/refresh rotates the cookie successfully; the rest get 401 back and
// clear the auth store, signing the user out mid-session.
let inflightRefresh: Promise<boolean> | null = null;

/**
 * Attempt to refresh the access token using the HttpOnly refresh cookie.
 * On success, writes the new token into the auth store and returns true.
 *
 * Defends against cross-session identity bleed: if a session was already
 * established and the refresh returns a *different* user (e.g. a previous
 * user's refresh cookie survived a sign-out), treats it as a failed refresh
 * and clears the store. Force re-auth is safer than silently impersonating
 * someone else.
 *
 * On failure, clears the auth store and returns false. Concurrent callers
 * share a single in-flight refresh.
 */
export async function tryRefresh(): Promise<boolean> {
  if (inflightRefresh) return inflightRefresh;
  inflightRefresh = doRefresh().finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}

async function doRefresh(): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
    });
    if (!res.ok) {
      useAuthStore.getState().clear();
      return false;
    }
    const parsed = authResponseSchema.safeParse(await res.json());
    if (!parsed.success) {
      useAuthStore.getState().clear();
      return false;
    }
    const data: AuthResponse = parsed.data;
    const previousUser = useAuthStore.getState().user;
    if (previousUser && previousUser.id !== data.user.id) {
      useAuthStore.getState().clear();
      return false;
    }
    useAuthStore.getState().setSession(data.token, data.user);
    return true;
  } catch {
    useAuthStore.getState().clear();
    return false;
  }
}
