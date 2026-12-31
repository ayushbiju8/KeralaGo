/**
 * Tazki API Client
 * Configured to connect to the local Django backend with automatic fallback.
 */

import { Platform } from 'react-native';
import Constants from 'expo-constants';
import type { User } from '../types/user';

function getApiBaseUrl(): string {
  const configured = process.env.EXPO_PUBLIC_API_URL?.trim().replace(/\/$/, '');
  if (configured) return /^https:\/\//i.test(configured) || (__DEV__ && /^http:\/\//i.test(configured)) ? configured : '';
  // Published builds never fall back to a production domain or a developer LAN.
  if (!__DEV__) return '';
  if (Platform.OS === 'web') return 'http://127.0.0.1:8000/api';
  const hostUri = Constants.expoConfig?.hostUri || (Constants as any).expoGoConfig?.debuggerHost;
  const ip = hostUri ? hostUri.split(':')[0] : null;
  if (ip && ip !== 'localhost' && ip !== '127.0.0.1') return `http://${ip}:8000/api`;
  return Platform.OS === 'android' ? 'http://10.0.2.2:8000/api' : 'http://127.0.0.1:8000/api';
}

export const API_BASE_URL = getApiBaseUrl();

function formatFriendlyHttpError(status: number, detail?: string): string {
  if (detail && detail.trim().length > 0) return detail;
  if (status >= 500) return 'Our servers are temporarily busy. Please try again in a moment.';
  if (status === 401 || status === 403) return 'Your session has expired. Please sign in again.';
  if (status === 404) return 'This service is temporarily unavailable. Please try again.';
  if (status === 409) return 'You already have an active ride in progress.';
  return 'Something went wrong. Please try again.';
}

async function extractErrorMessage(response: Response): Promise<string> {
  try {
    const body = await response.json();
    const detail = body?.error || body?.detail || body?.message;
    if (typeof detail === 'string' && detail.trim()) return detail;
  } catch {}
  return formatFriendlyHttpError(response.status);
}

export interface ApiResponse<T> {
  data: T | null;
  error: string | null;
  fromDb: boolean;
}

let currentAuthToken: string | null = null;
let currentRefreshToken: string | null = null;
let authEpoch = 0;
type Credentials = { token: string; refresh_token: string; user: User };
let sessionListener: ((credentials: Credentials | null) => void) | null = null;
let refreshPromise: Promise<boolean> | null = null;

export function setAuthToken(token: string | null): void {
  // An explicit account/role transition is not a refresh. Requests from the
  // previous context may never be replayed in this new context.
  if (token !== currentAuthToken) authEpoch++;
  currentAuthToken = token;
}

export function getAuthToken(): string | null {
  return currentAuthToken;
}

export function setRefreshToken(token: string | null): void {
  currentRefreshToken = token;
}

export function getRefreshToken(): string | null {
  return currentRefreshToken;
}

export function setSessionListener(listener: ((credentials: Credentials | null) => void) | null): void {
  sessionListener = listener;
}

export async function refreshAuthSession(): Promise<boolean> {
  if (refreshPromise) return refreshPromise;
  const credential = currentRefreshToken;
  const epoch = authEpoch;
  if (!credential || !API_BASE_URL) return false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  refreshPromise = (async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/auth/refresh/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ refresh_token: credential }),
        signal: controller.signal,
      });
      if (currentRefreshToken !== credential || epoch !== authEpoch) return false;
      if (response.status === 401 || response.status === 403) {
        authEpoch++;
        currentAuthToken = null;
        currentRefreshToken = null;
        sessionListener?.(null);
        return false;
      }
      if (!response.ok) return false;
      const data = await response.json() as Credentials;
      if (!data.token || !data.refresh_token || !data.user) return false;
      if (currentRefreshToken !== credential || epoch !== authEpoch) return false;
      currentAuthToken = data.token;
      currentRefreshToken = data.refresh_token;
      sessionListener?.(data);
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

/** Retry exactly once after a pre-handler authentication rejection. */
export async function authenticatedFetch(url: string, options: RequestInit): Promise<Response> {
  if (!API_BASE_URL || !url.startsWith(`${API_BASE_URL}/`)) throw new Error('Backend is not configured or the request destination is invalid.');
  const oldToken = currentAuthToken;
  const epoch = authEpoch;
  const ensureSameContext = () => { if (epoch !== authEpoch) throw new Error('Your session changed. Please try again.'); };
  const headers = new Headers(options.headers);
  if (oldToken) headers.set('Authorization', `Bearer ${oldToken}`);
  let response = await fetch(url, { ...options, headers });
  ensureSameContext();
  if (response.status !== 401 || !oldToken || !currentRefreshToken) return response;
  if (oldToken === currentAuthToken && !await refreshAuthSession()) return response;
  ensureSameContext();
  if (!currentAuthToken) return response;
  headers.set('Authorization', `Bearer ${currentAuthToken}`);
  response = await fetch(url, { ...options, headers });
  ensureSameContext();
  return response;
}

function getHeaders(extraHeaders?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    ...(extraHeaders || {}),
  };
  if (currentAuthToken) {
    headers['Authorization'] = `Bearer ${currentAuthToken}`;
  }
  return headers;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 45000; // Allow time for Render free-tier cold starts

export async function apiGet<T>(endpoint: string, fallbackData: T): Promise<ApiResponse<T>> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DEFAULT_REQUEST_TIMEOUT_MS);
  try {
    const response = await authenticatedFetch(`${API_BASE_URL}${endpoint}`, {
      method: 'GET',
      headers: getHeaders(),
      signal: controller.signal,
    });

    if (response.ok) {
      let data: any = null;
      try {
        data = await response.json();
      } catch {
        data = { success: true };
      }
      return { data, error: null, fromDb: true };
    } else {
      const friendlyError = await extractErrorMessage(response);
      return {
        data: fallbackData,
        error: friendlyError,
        fromDb: false,
      };
    }
  } catch (err: any) {
    return {
      data: fallbackData,
      error: err?.message || 'Network request failed',
      fromDb: false,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function apiPost<T>(endpoint: string, body: any): Promise<ApiResponse<T>> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DEFAULT_REQUEST_TIMEOUT_MS);
  try {
    const response = await authenticatedFetch(`${API_BASE_URL}${endpoint}`, {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (response.ok) {
      const data = await response.json();
      return { data, error: null, fromDb: true };
    } else {
      const friendlyError = await extractErrorMessage(response);
      return {
        data: null,
        error: friendlyError,
        fromDb: false,
      };
    }
  } catch (err: any) {
    return {
      data: null,
      error: err?.message || 'Network request failed',
      fromDb: false,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function apiPatch<T>(endpoint: string, body: any): Promise<ApiResponse<T>> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DEFAULT_REQUEST_TIMEOUT_MS);
  try {
    const response = await authenticatedFetch(`${API_BASE_URL}${endpoint}`, {
      method: 'PATCH',
      headers: getHeaders(),
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (response.ok) {
      const data = await response.json();
      return { data, error: null, fromDb: true };
    } else {
      const friendlyError = await extractErrorMessage(response);
      return {
        data: null,
        error: friendlyError,
        fromDb: false,
      };
    }
  } catch (err: any) {
    return {
      data: null,
      error: err?.message || 'Network request failed',
      fromDb: false,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function apiDelete<T>(endpoint: string): Promise<ApiResponse<T>> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DEFAULT_REQUEST_TIMEOUT_MS);
  try {
    const response = await authenticatedFetch(`${API_BASE_URL}${endpoint}`, {
      method: 'DELETE',
      headers: getHeaders(),
      signal: controller.signal,
    });

    if (response.ok) {
      const data = await response.json();
      return { data, error: null, fromDb: true };
    } else {
      const friendlyError = await extractErrorMessage(response);
      return {
        data: null,
        error: friendlyError,
        fromDb: false,
      };
    }
  } catch (err: any) {
    return {
      data: null,
      error: err?.message || 'Network request failed',
      fromDb: false,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}
