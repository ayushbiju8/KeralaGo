/**
 * Tazki Real-Time Telemetry & Live Dispatch WebSocket Client
 *
 * Connects Expo frontend to the Node.js Telemetry Engine (Socket.IO).
 * Handles:
 * - Real-time driver GPS coordinate streaming and bearing interpolation.
 * - Live ride room channel subscriptions (ride:<rideId>).
 * - Instant dispatch notifications for drivers (driver:ride_offer).
 * - Immediate ride status synchronization (ACCEPTED, DRIVER_ARRIVED, IN_PROGRESS, COMPLETED).
 */

import { Platform } from 'react-native';
import Constants from 'expo-constants';
import { io, Socket } from 'socket.io-client';
import { apiPost, getAuthToken } from './apiClient';

function getTelemetryUrl(): string {
  const configured = process.env.EXPO_PUBLIC_TELEMETRY_URL?.trim().replace(/\/$/, '');
  if (configured) return /^https:\/\//i.test(configured) || (__DEV__ && /^http:\/\//i.test(configured)) ? configured : '';
  if (!__DEV__) return '';
  if (Platform.OS === 'web') return 'http://127.0.0.1:5001';
  const hostUri = Constants.expoConfig?.hostUri || (Constants as any).expoGoConfig?.debuggerHost;
  const ip = hostUri ? hostUri.split(':')[0] : null;
  if (ip && ip !== 'localhost' && ip !== '127.0.0.1') return `http://${ip}:5001`;
  return Platform.OS === 'android' ? 'http://10.0.2.2:5001' : 'http://127.0.0.1:5001';
}

export const TELEMETRY_SERVER_URL = getTelemetryUrl();

export interface DriverCoordinate {
  latitude: number;
  longitude: number;
}

export interface DriverLocationUpdate {
  driverId: string;
  rideId?: string;
  coordinate: DriverCoordinate;
  rawCoordinate?: DriverCoordinate;
  bearing?: number;
  speed?: number;
  isSnapped?: boolean;
  timestamp: number;
  interpolationDurationMs?: number;
}

export interface NearbyDriver {
  driverId: string;
  coordinate: DriverCoordinate;
  bearing?: number;
  speed?: number;
  category?: string;
  timestamp: number;
}

export interface RideStatusUpdate {
  rideId: string;
  status: 'REQUESTED' | 'ACCEPTED' | 'DRIVER_ARRIVED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';
  driverId?: string;
  driverName?: string;
  driver?: any;
  reason?: string;
  version?: string;
  timestamp?: number;
}

export interface IncomingRideOffer {
  rideId: string;
  displayId?: string;
  driverId?: string;
  paymentMethod?: string;
  pickup: {
    title?: string;
    address: string;
    lat: number;
    lng: number;
  };
  destination: {
    title?: string;
    address: string;
    lat: number;
    lng: number;
  };
  fare: number;
  grossFare?: number;
  driverNetEarnings?: number;
  distanceToCustomerKm?: number;
  category: string;
  distanceKm: number;
  durationMins: number;
  otpPin?: string;
  etaMinutes?: number;
  createdAt?: string;
  customerName?: string;
}

export interface RideTakenPayload {
  rideId: string;
  status?: string;
  driverId?: string | null;
  timestamp?: number;
}

class TelemetrySocketManager {
  private socket: Socket | null = null;
  private currentRideId: string | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;

  public connect(): Socket {
    if (this.socket && this.socket.connected) {
      return this.socket;
    }

    if (!this.socket) {
      this.socket = io(TELEMETRY_SERVER_URL || 'https://tazki-telemetry-not-configured.invalid', {
        transports: ['websocket', 'polling'],
        autoConnect: false,
        auth: (callback) => {
          // Ephemeral scoped ticket, not the application's access token.
          if (!getAuthToken() || (!__DEV__ && !TELEMETRY_SERVER_URL.startsWith('https://'))) {
            callback({ ticket: '' });
            return;
          }
          apiPost<{ ticket: string }>('/telemetry/ticket/', {})
            .then((res) => callback({ ticket: res.fromDb ? res.data?.ticket || '' : '' }))
            .catch(() => callback({ ticket: '' }));
        },
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1500,
        reconnectionDelayMax: 10000,
        timeout: 20000,
      });

      const scheduleRetry = () => {
        if (!TELEMETRY_SERVER_URL || !getAuthToken() || this.retry) return;
        this.retry = setTimeout(() => {
          this.retry = null;
          if (this.socket && getAuthToken() && !this.socket.connected) this.socket.connect();
        }, 5000);
      };
      this.socket.on('connect', () => {
        if (this.currentRideId) this.socket?.emit('ride:join', { rideId: this.currentRideId });
      });
      this.socket.on('connect_error', () => {
        scheduleRetry();
      });
      this.socket.on('disconnect', () => {
        scheduleRetry();
      });
      if (TELEMETRY_SERVER_URL && getAuthToken()) this.socket.connect();
    } else if (TELEMETRY_SERVER_URL && !this.socket.connected && getAuthToken() && !this.socket.active) {
      this.socket.connect();
    }

    return this.socket;
  }

  public disconnect(): void {
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
      this.currentRideId = null;
    }
  }

  /**
   * Join dedicated channel for a specific ride
   */
  public joinRide(rideId: string, _role: 'customer' | 'driver' = 'customer'): void {
    this.currentRideId = rideId;
    const s = this.connect();
    if (s.connected) s.emit('ride:join', { rideId });
  }

  /**
   * Leave dedicated ride channel
   */
  public leaveRide(rideId: string): void {
    if (this.socket && this.socket.connected) {
      this.socket.emit('ride:leave', { rideId });
    }
    if (this.currentRideId === rideId) {
      this.currentRideId = null;
    }
  }

  /**
   * Listen for real-time driver coordinates
   */
  public onDriverLocationUpdate(callback: (update: DriverLocationUpdate) => void): () => void {
    const s = this.connect();
    s.on('driver:location_update', callback);
    return () => {
      s.off('driver:location_update', callback);
    };
  }

  /**
   * Listen for live ride status changes
   */
  public onRideStatusUpdate(callback: (update: RideStatusUpdate) => void): () => void {
    const s = this.connect();
    const onCompleted = (data: any) => {
      callback({ rideId: data.rideId, status: 'COMPLETED' });
    };
    s.on('ride:status_update', callback);
    s.on('ride:completed', onCompleted);
    return () => {
      s.off('ride:status_update', callback);
      s.off('ride:completed', onCompleted);
    };
  }

  /**
   * Driver: Listen for incoming dispatch ride offers
   */
  public onIncomingRideOffer(callback: (offer: IncomingRideOffer) => void): () => void {
    const s = this.connect();
    s.on('driver:ride_offer', callback);
    return () => {
      s.off('driver:ride_offer', callback);
    };
  }

  /**
   * Driver: Listen for rides taken by another driver or cancelled
   */
  public onRideTaken(callback: (payload: RideTakenPayload) => void): () => void {
    const s = this.connect();
    s.on('driver:ride_taken', callback);
    return () => {
      s.off('driver:ride_taken', callback);
    };
  }

  /**
   * Listen for real-time ride chat messages
   */
  public onRideChatMessage(callback: (payload: { rideId: string; message: any }) => void): () => void {
    const s = this.connect();
    s.on('ride:chat_message', callback);
    return () => {
      s.off('ride:chat_message', callback);
    };
  }


}

export const telemetrySocket = new TelemetrySocketManager();
export default telemetrySocket;
