/**
 * KeralaGo Push & Sound Notification Service (expo-notifications)
 *
 * - Configures foreground notification banners + sound
 * - Creates Android channels:
 *     1. `ride-updates` (MAX importance + sound + vibration for Ride Accepted, Driver Arrived, OTP)
 *     2. `promo-offers` (DEFAULT importance for Discounts & Events)
 * - Registers Expo Push Token with Django backend (/api/customer/push-token/)
 * - Plays an immediate chime + local notification when a ride is accepted or driver arrives
 */

import { Platform } from 'react-native';
import * as Device from 'expo-device';
import Constants from 'expo-constants';
import { apiPost } from './apiClient';

let Notifications: typeof import('expo-notifications') | null = null;
if (Platform.OS !== 'web') {
  try {
    Notifications = require('expo-notifications');
    Notifications?.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowAlert: true,
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: true,
      }),
    });
  } catch (err) {
    console.warn('[PushNotifications] expo-notifications unavailable:', err);
  }
}

/**
 * Plays a pleasant two-tone Uber-style chime on Web using Web Audio API.
 * On native Android/iOS, `sound: 'default'` in the notification plays the system chime.
 */
export function playRideAlertChime(): void {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return;
  try {
    const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = [587.33, 880.0]; // D5 -> A5 crisp chime
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.14);
      gain.gain.setValueAtTime(0.18, now + i * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.14 + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.14);
      osc.stop(now + i * 0.14 + 0.26);
    });
  } catch {}
}

/**
 * Sets up Android notification channels and registers the Expo Push Token with backend.
 */
export async function registerForPushNotificationsAsync(): Promise<string | null> {
  if (Platform.OS === 'web') {
    try {
      if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'default') {
        await Notification.requestPermission();
      }
    } catch {}
    return null;
  }

  if (!Notifications) return null;

  try {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('ride-offers', {
        name: 'Incoming Ride Offers',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 300, 200, 300],
        lightColor: '#10B981',
        sound: 'default',
      });

      await Notifications.setNotificationChannelAsync('ride-updates', {
        name: 'Ride Updates & OTP Alerts',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 250, 200, 250],
        lightColor: '#10B981',
        sound: 'default',
      });

      await Notifications.setNotificationChannelAsync('promo-offers', {
        name: 'Discounts & Events',
        importance: Notifications.AndroidImportance.DEFAULT,
        sound: 'default',
      });
    }

    if (!Device.isDevice) {
      return null;
    }

    const { status: existingStatus } = await Notifications.getPermissionsAsync();
    let finalStatus = existingStatus;
    if (existingStatus !== 'granted') {
      const { status } = await Notifications.requestPermissionsAsync();
      finalStatus = status;
    }
    if (finalStatus !== 'granted') {
      return null;
    }

    const projectId =
      Constants?.expoConfig?.extra?.eas?.projectId ||
      (Constants as any)?.easConfig?.projectId;

    const tokenRes = await Notifications.getExpoPushTokenAsync(
      projectId ? { projectId } : undefined
    );
    const token = tokenRes?.data;

    if (token) {
      await apiPost('/customer/push-token/', { push_token: token });
      return token;
    }
  } catch (err) {
    console.warn('[PushNotifications] Registration skipped:', err);
  }
  return null;
}

/**
 * Triggers an immediate local notification with sound (for foreground ride accepted / driver arrived + OTP).
 */
export async function triggerRideNotification(params: {
  title: string;
  body: string;
  data?: Record<string, any>;
  channelId?: 'ride-offers' | 'ride-updates' | 'promo-offers';
}): Promise<void> {
  playRideAlertChime();

  if (Platform.OS === 'web') {
    try {
      if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
        new Notification(params.title, {
          body: params.body,
          tag: String(params.data?.rideId || 'keralago-ride'),
        });
      }
    } catch {}
    return;
  }

  if (!Notifications) return;

  try {
    await Notifications.scheduleNotificationAsync({
      content: {
        title: params.title,
        body: params.body,
        sound: 'default',
        data: params.data || {},
        ...(Platform.OS === 'android' ? { channelId: params.channelId || 'ride-updates' } : {}),
      },
      trigger: null,
    });
  } catch (err) {
    console.warn('[PushNotifications] Local notification failed:', err);
  }
}
