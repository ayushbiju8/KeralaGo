/**
 * Encrypted Session Persistence for Tazki
 *
 * - On iOS / Android: uses `expo-secure-store` (Keychain / EncryptedSharedPreferences)
 * - On Web: credentials remain in memory only (no script-readable persistent tokens)
 */

import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import type { User } from '../types/user';

const TOKEN_KEY = 'keralago_auth_token';
const USER_KEY = 'keralago_auth_user';
const REFRESH_KEY = 'tazki_refresh_token';
const SESSION_KEY = 'tazki_verified_session_v1';
const LANDING_SEEN_KEY = 'tazki_landing_seen';

type Session = { token: string | null; refresh: string | null; user: User | null };
const emptySession = (): Session => ({ token: null, refresh: null, user: null });
let writeQueue = Promise.resolve();

function eraseLegacyWeb(): void {
  if (typeof window === 'undefined') return;
  for (const key of [TOKEN_KEY, USER_KEY, REFRESH_KEY, SESSION_KEY]) window.localStorage.removeItem(key);
}

async function eraseLegacyNative(): Promise<void> {
  for (const key of [TOKEN_KEY, USER_KEY, REFRESH_KEY]) await SecureStore.deleteItemAsync(key);
}

async function readNative(): Promise<Session> {
  const raw = await SecureStore.getItemAsync(SESSION_KEY);
  return raw ? JSON.parse(raw) as Session : emptySession();
}

export function saveAuthSession(token: string | null, user: User | null, refresh?: string | null): Promise<void> {
  writeQueue = writeQueue.then(async () => {
    if (Platform.OS === 'web') {
      eraseLegacyWeb();
      return;
    }
    const credential = refresh !== undefined ? refresh : (await readNative()).refresh;
    if (!token || !user || !credential) {
      await SecureStore.deleteItemAsync(SESSION_KEY);
    } else {
      await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify({ token, refresh: credential, user }));
    }
    await eraseLegacyNative();
  }).catch(() => { /* failure to persist does not widen privileges */ });
  return writeQueue;
}

export async function loadAuthSession(): Promise<Session> {
  try {
    await writeQueue;
    if (Platform.OS === 'web') {
      eraseLegacyWeb();
      return emptySession();
    }
    return await readNative();
  } catch {
    return emptySession();
  }
}

export function clearAuthSession(): Promise<void> {
  return saveAuthSession(null, null, null);
}

export async function saveLandingSeen(): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(LANDING_SEEN_KEY, '1');
      }
      return;
    }
    await SecureStore.setItemAsync(LANDING_SEEN_KEY, '1');
  } catch (err) {
    console.warn('[sessionStorage] Failed to save landing state:', err);
  }
}

export async function loadLandingSeen(): Promise<boolean> {
  try {
    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined') {
        return window.localStorage.getItem(LANDING_SEEN_KEY) === '1';
      }
      return false;
    }
    const val = await SecureStore.getItemAsync(LANDING_SEEN_KEY);
    return val === '1';
  } catch (err) {
    console.warn('[sessionStorage] Failed to load landing state:', err);
    return false;
  }
}
