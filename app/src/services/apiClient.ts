/**
 * KeralaGO API Client
 * Configured to connect to the local Django backend with automatic fallback.
 */

import { Platform } from 'react-native';
import Constants from 'expo-constants';

function getApiBaseUrl(): string {
  if (Platform.OS === 'web') {
    return process.env.EXPO_PUBLIC_API_URL || 'http://127.0.0.1:8000/api';
  }

  // If explicit environment URL is configured and not pointing to localhost, use it
  const envUrl = process.env.EXPO_PUBLIC_API_URL;
  if (envUrl && !envUrl.includes('localhost') && !envUrl.includes('127.0.0.1')) {
    return envUrl;
  }

  // Detect host IP from Expo debugger connection (points to the computer's LAN IP)
  const hostUri = Constants.expoConfig?.hostUri || (Constants as any).expoGoConfig?.debuggerHost;
  const ip = hostUri ? hostUri.split(':')[0] : null;

  if (ip && ip !== 'localhost' && ip !== '127.0.0.1') {
    return `http://${ip}:8000/api`;
  }

  if (!__DEV__) {
    return 'https://keralago-backend.onrender.com/api';
  }

  // Default to developer machine's LAN IP for physical device in Expo Go
  return 'http://10.39.207.29:8000/api';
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

export function setAuthToken(token: string | null): void {
  currentAuthToken = token;
}

export function getAuthToken(): string | null {
  return currentAuthToken;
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
    const response = await fetch(`${API_BASE_URL}${endpoint}`, {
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
    const response = await fetch(`${API_BASE_URL}${endpoint}`, {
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
    const response = await fetch(`${API_BASE_URL}${endpoint}`, {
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
    const response = await fetch(`${API_BASE_URL}${endpoint}`, {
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
