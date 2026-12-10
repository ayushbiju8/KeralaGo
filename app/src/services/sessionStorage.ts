/**
 * Encrypted Session Persistence for KeralaGO
 *
 * - On iOS / Android: uses `expo-secure-store` (Keychain / EncryptedSharedPreferences)
 * - On Web: uses `window.localStorage`
 */

import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import type { User } from '../types/user';

const TOKEN_KEY = 'keralago_auth_token';
const USER_KEY = 'keralago_auth_user';
const LANDING_SEEN_KEY = 'tazki_landing_seen';

export async function saveAuthSession(token: string | null, user: User | null): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      if (typeof window === 'undefined') return;
      if (token) window.localStorage.setItem(TOKEN_KEY, token);
      else window.localStorage.removeItem(TOKEN_KEY);

      if (user) window.localStorage.setItem(USER_KEY, JSON.stringify(user));
      else window.localStorage.removeItem(USER_KEY);
      return;
    }

    if (token) await SecureStore.setItemAsync(TOKEN_KEY, token);
    else await SecureStore.deleteItemAsync(TOKEN_KEY);

    if (user) await SecureStore.setItemAsync(USER_KEY, JSON.stringify(user));
    else await SecureStore.deleteItemAsync(USER_KEY);
  } catch (err) {
    console.warn('[sessionStorage] Failed to save session:', err);
  }
}

export async function loadAuthSession(): Promise<{ token: string | null; user: User | null }> {
  try {
    let token: string | null = null;
    let rawUser: string | null = null;

    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined') {
        token = window.localStorage.getItem(TOKEN_KEY);
        rawUser = window.localStorage.getItem(USER_KEY);
      }
    } else {
      token = await SecureStore.getItemAsync(TOKEN_KEY);
      rawUser = await SecureStore.getItemAsync(USER_KEY);
    }

    const user: User | null = rawUser ? JSON.parse(rawUser) : null;
    return { token, user };
  } catch (err) {
    console.warn('[sessionStorage] Failed to load session:', err);
    return { token: null, user: null };
  }
}

export async function clearAuthSession(): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined') {
        window.localStorage.removeItem(TOKEN_KEY);
        window.localStorage.removeItem(USER_KEY);
      }
      return;
    }
    await SecureStore.deleteItemAsync(TOKEN_KEY);
    await SecureStore.deleteItemAsync(USER_KEY);
  } catch (err) {
    console.warn('[sessionStorage] Failed to clear session:', err);
  }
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
