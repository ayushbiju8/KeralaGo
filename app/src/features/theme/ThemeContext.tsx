import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import { Platform, useColorScheme } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { LightColors, DarkColors, ThemePalette } from '../../constants/theme';

export type ThemeMode = 'system' | 'light' | 'dark';

const THEME_STORAGE_KEY = 'tazki_theme_mode';

interface ThemeContextValue {
  themeMode: ThemeMode;
  isDark: boolean;
  colors: ThemePalette;
  setThemeMode: (mode: ThemeMode) => void;
  toggleDarkMode: () => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  themeMode: 'light',
  isDark: false,
  colors: LightColors,
  setThemeMode: () => {},
  toggleDarkMode: () => {},
});

async function readSavedThemeMode(): Promise<ThemeMode | null> {
  try {
    let raw: string | null = null;
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    } else {
      raw = await SecureStore.getItemAsync(THEME_STORAGE_KEY);
    }
    if (raw === 'light' || raw === 'dark') {
      return raw;
    }
  } catch {
    // Ignore storage read failures
  }
  return null;
}

async function persistThemeMode(mode: ThemeMode): Promise<void> {
  try {
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(THEME_STORAGE_KEY, mode);
    } else {
      await SecureStore.setItemAsync(THEME_STORAGE_KEY, mode);
    }
  } catch {
    // Ignore storage write failures
  }
}

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const systemScheme = useColorScheme();
  const [themeMode, setThemeModeState] = useState<ThemeMode>('light');

  useEffect(() => {
    let mounted = true;
    readSavedThemeMode().then((saved) => {
      if (mounted && saved) {
        setThemeModeState(saved);
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  const setThemeMode = useCallback((mode: ThemeMode) => {
    setThemeModeState(mode);
    void persistThemeMode(mode);
  }, []);

  const isDark = useMemo(() => {
    if (themeMode === 'dark') return true;
    if (themeMode === 'light') return false;
    return systemScheme === 'dark';
  }, [themeMode, systemScheme]);

  const toggleDarkMode = useCallback(() => {
    setThemeMode(isDark ? 'light' : 'dark');
  }, [isDark, setThemeMode]);

  const colors = useMemo<ThemePalette>(() => (isDark ? DarkColors : LightColors), [isDark]);

  const value = useMemo<ThemeContextValue>(
    () => ({ themeMode, isDark, colors, setThemeMode, toggleDarkMode }),
    [themeMode, isDark, colors, setThemeMode, toggleDarkMode],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
};

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}
