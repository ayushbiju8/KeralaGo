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

function getTelemetryUrl(): string {
  if (Platform.OS === 'web') {
    return process.env.EXPO_PUBLIC_TELEMETRY_URL || 'http://localhost:5001';
  }

  const envUrl = process.env.EXPO_PUBLIC_TELEMETRY_URL;
  if (envUrl && !envUrl.includes('localhost') && !envUrl.includes('127.0.0.1')) {
    return envUrl;
  }

  const hostUri = Constants.expoConfig?.hostUri || (Constants as any).expoGoConfig?.debuggerHost;
  const ip = hostUri ? hostUri.split(':')[0] : null;

  if (ip && ip !== 'localhost' && ip !== '127.0.0.1') {
    return `http://${ip}:5001`;
  }

  if (!__DEV__) {
    return 'https://keralago-telemetry.onrender.com';
  }

  return 'http://10.179.113.29:5001';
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
  customerAvatar?: string | null;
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
  private currentRideRole: 'customer' | 'driver' = 'customer';
  private nearbySub: { latitude?: number; longitude?: number; radiusKm: number } | null = null;
  private driverReg: { driverId: string; category: string; isAvailable: boolean } | null = null;
  private isConnected = false;

  public connect(): Socket {
    if (this.socket && this.socket.connected) {
      return this.socket;
    }

    if (!this.socket) {
      this.socket = io(TELEMETRY_SERVER_URL, {
        transports: ['websocket', 'polling'],
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1500,
        reconnectionDelayMax: 10000,
        timeout: 20000,
      });

      this.socket.on('connect', () => {
        this.isConnected = true;
        console.log(`[TelemetryClient] Connected to ${TELEMETRY_SERVER_URL} (Socket ID: ${this.socket?.id})`);

        if (this.currentRideId) {
          this.socket?.emit('ride:join', { rideId: this.currentRideId, role: this.currentRideRole });
        }
        if (this.nearbySub) {
          this.socket?.emit('customer:subscribe_nearby', this.nearbySub);
        }
        if (this.driverReg) {
          this.socket?.emit('driver:register', this.driverReg);
        }
      });

      this.socket.on('connect_error', (err) => {
        this.isConnected = false;
        // Tolerate offline dev telemetry server gracefully
        console.warn(`[TelemetryClient] Connection note: ${err.message}`);
      });

      this.socket.on('disconnect', (reason) => {
        this.isConnected = false;
        console.log(`[TelemetryClient] Disconnected: ${reason}`);
      });
    } else if (!this.socket.connected) {
      this.socket.connect();
    }

    return this.socket;
  }

  public disconnect(): void {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
      this.isConnected = false;
      this.currentRideId = null;
      this.nearbySub = null;
      this.driverReg = null;
    }
  }

  /**
   * Join dedicated channel for a specific ride
   */
  public joinRide(rideId: string, role: 'customer' | 'driver' = 'customer'): void {
    this.currentRideId = rideId;
    this.currentRideRole = role;
    const s = this.connect();
    s.emit('ride:join', { rideId, role });
    console.log(`[TelemetryClient] Joining ride channel: ride:${rideId} (${role})`);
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
   * Customer: Subscribe to real-time nearby active drivers on the map
   */
  public subscribeNearbyDrivers(latitude?: number, longitude?: number, radiusKm = 15): void {
    this.nearbySub = { latitude, longitude, radiusKm };
    const s = this.connect();
    s.emit('customer:subscribe_nearby', { latitude, longitude, radiusKm });
  }

  public unsubscribeNearbyDrivers(): void {
    this.nearbySub = null;
    if (this.socket && this.socket.connected) {
      this.socket.emit('customer:unsubscribe_nearby');
    }
  }

  public onNearbyDriversSnapshot(callback: (payload: { drivers: NearbyDriver[] }) => void): () => void {
    const s = this.connect();
    s.on('drivers:nearby_snapshot', callback);
    return () => {
      s.off('drivers:nearby_snapshot', callback);
    };
  }

  public onNearbyDriverUpdate(callback: (driver: NearbyDriver) => void): () => void {
    const s = this.connect();
    s.on('drivers:nearby_update', callback);
    return () => {
      s.off('drivers:nearby_update', callback);
    };
  }

  public onNearbyDriverRemoved(callback: (payload: { driverId: string }) => void): () => void {
    const s = this.connect();
    s.on('driver:removed', callback);
    return () => {
      s.off('driver:removed', callback);
    };
  }

  /**
   * Driver: Register active duty channel
   */
  public registerDriver(driverId: string, category = 'auto', isAvailable = true): void {
    this.driverReg = { driverId, category, isAvailable };
    const s = this.connect();
    s.emit('driver:register', { driverId, category, isAvailable });
  }

  /**
   * Driver: Notify telemetry server when going offline
   */
  public sendDriverOffline(driverId: string): void {
    this.driverReg = null;
    if (this.socket && this.socket.connected) {
      this.socket.emit('driver:offline', { driverId });
    }
  }

  /**
   * Driver: Ping raw GPS coordinates to telemetry pipeline
   */
  public sendDriverPing(payload: {
    driverId: string;
    rideId?: string;
    latitude: number;
    longitude: number;
    bearing?: number;
    speed?: number;
    category?: string;
    isAvailable?: boolean;
  }): void {
    const s = this.connect();
    s.emit('driver:ping', {
      ...payload,
      timestamp: Date.now(),
    });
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
   * Driver: Accept a ride offer
   */
  public acceptRideOffer(rideId: string, driverId: string, driverName?: string, driver?: any): void {
    const s = this.connect();
    s.emit('driver:accept', { rideId, driverId, driverName, driver });
  }

  /**
   * Driver: Notify telemetry server upon ride completion so driver becomes available again
   */
  public completeRide(driverId: string, rideId?: string): void {
    const s = this.connect();
    s.emit('ride:complete', { driverId, rideId });
  }

  /**
   * Driver: Decline a ride offer
   */
  public declineRideOffer(rideId: string, driverId: string): void {
    const s = this.connect();
    s.emit('driver:decline', { rideId, driverId });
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

  /**
   * Send a chat message over WebSocket
   */
  public sendRideChatMessage(rideId: string, message: any): void {
    const s = this.connect();
    s.emit('ride:send_chat', { rideId, message });
  }
}

export const telemetrySocket = new TelemetrySocketManager();
export default telemetrySocket;
