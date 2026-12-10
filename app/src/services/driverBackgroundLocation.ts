/**
 * Background GPS Tracking Task for KeralaGO Driver Partners
 *
 * Uses `expo-task-manager` + `expo-location` so driver coordinates continue
 * streaming to Django & Telemetry Engine even when the driver switches to
 * Google Maps for turn-by-turn navigation.
 */

import { Platform } from 'react-native';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { apiPost } from './apiClient';
import telemetrySocket from './telemetrySocket';

export const DRIVER_BG_LOCATION_TASK = 'keralago-driver-bg-location';

let activeContext: {
  driverId: string;
  rideId: string | null;
  vehicleType: 'car' | 'auto' | 'bike';
} = {
  driverId: '',
  rideId: null,
  vehicleType: 'auto',
};

if (Platform.OS !== 'web') {
  try {
    if (!TaskManager.isTaskDefined(DRIVER_BG_LOCATION_TASK)) {
      TaskManager.defineTask(DRIVER_BG_LOCATION_TASK, async ({ data, error }: any) => {
        if (error || !data?.locations?.length) return;
        const latest = data.locations[data.locations.length - 1];
        const lat = latest?.coords?.latitude;
        const lng = latest?.coords?.longitude;
        if (typeof lat !== 'number' || typeof lng !== 'number') return;

        try {
          await apiPost('/driver/location/update/', {
            latitude: Number(lat.toFixed(6)),
            longitude: Number(lng.toFixed(6)),
          });
        } catch {}

        if (activeContext.driverId) {
          telemetrySocket.sendDriverPing({
            rideId: activeContext.rideId || 'idle',
            driverId: activeContext.driverId,
            latitude: lat,
            longitude: lng,
            category: activeContext.vehicleType,
          });
        }
      });
    }
  } catch (err) {
    console.warn('[DriverBackgroundLocation] Task define error:', err);
  }
}

export async function startDriverBackgroundLocation(params: {
  driverId: string;
  rideId?: string | null;
  vehicleType?: 'car' | 'auto' | 'bike';
}): Promise<void> {
  activeContext = {
    driverId: params.driverId,
    rideId: params.rideId ?? null,
    vehicleType: params.vehicleType || 'auto',
  };

  if (Platform.OS === 'web') return;

  try {
    const fg = await Location.requestForegroundPermissionsAsync();
    if (fg.status !== 'granted') return;

    const bg = await Location.requestBackgroundPermissionsAsync();
    if (bg.status !== 'granted') return;

    const alreadyStarted = await Location.hasStartedLocationUpdatesAsync(DRIVER_BG_LOCATION_TASK);
    if (alreadyStarted) return;

    await Location.startLocationUpdatesAsync(DRIVER_BG_LOCATION_TASK, {
      accuracy: Location.Accuracy.Balanced,
      timeInterval: 5000,
      distanceInterval: 15,
      showsBackgroundLocationIndicator: true,
      foregroundService: {
        notificationTitle: 'KeralaGO Driver Online',
        notificationBody: 'Sharing live GPS location for nearby ride requests.',
        notificationColor: '#10B981',
      },
    });
  } catch (err) {
    console.warn('[DriverBackgroundLocation] Start failed:', err);
  }
}

export async function stopDriverBackgroundLocation(): Promise<void> {
  if (Platform.OS === 'web') return;
  try {
    const started = await Location.hasStartedLocationUpdatesAsync(DRIVER_BG_LOCATION_TASK);
    if (started) {
      await Location.stopLocationUpdatesAsync(DRIVER_BG_LOCATION_TASK);
    }
  } catch (err) {
    console.warn('[DriverBackgroundLocation] Stop failed:', err);
  }
}
