/**
 * Tazki Core Services: Connects Expo screens directly to the local Django/PostgreSQL database
 */

import { apiGet, apiPost, apiPatch, apiDelete } from './apiClient';

export interface BackendTripItem {
  id: string;
  db_id?: string;
  timeAgo: string;
  pickup: string;
  dropoff: string;
  fare: string;
  status: 'completed' | 'cancelled';
  vehicleType: string;
  driverName: string;
  distance: string;
  duration: string;
  driverRating?: number;
  carPlate?: string;
  paymentMethod?: string;
}

export interface CustomerDashboardResponse {
  profile: any;
  wallet: any;
  savedLocations: any[];
  categories: any[];
  trips: BackendTripItem[];
  source: string;
}

export async function fetchCustomerTrips(status: 'all' | 'completed' | 'cancelled' = 'all'): Promise<{ trips: BackendTripItem[]; isLiveDb: boolean }> {
  const result = await apiGet<BackendTripItem[]>(`/customer/trips/?status=${status}`, []);
  return {
    trips: result.data || [],
    isLiveDb: result.fromDb,
  };
}

export async function fetchCustomerDashboard(): Promise<{ data: CustomerDashboardResponse | null; isLiveDb: boolean }> {
  const emptyDashboard: CustomerDashboardResponse = {
    profile: null,
    wallet: { balance: 0, cashbackEarned: 0, greenEcoKm: 0, paymentOptions: [], transactions: [] },
    savedLocations: [],
    categories: [],
    trips: [],
    source: 'Live Database',
  };
  const result = await apiGet<CustomerDashboardResponse>('/customer/dashboard/', emptyDashboard);
  return {
    data: result.data || emptyDashboard,
    isLiveDb: result.fromDb,
  };
}

export async function updateCustomerProfile(payload: {
  name?: string;
  email?: string;
  gender?: 'MALE' | 'FEMALE' | 'OTHER';
  quietRide?: boolean;
  acPreferred?: boolean;
  cashlessOnly?: boolean;
}) {
  return apiPatch('/customer/profile/update/', payload);
}

export interface FareQuote {
  categoryId: string;
  categoryName: string;
  estimatedFare: number;
  discount: number;
  quoteId: string;
  expiresAt: string;
  routeSource: 'GOOGLE_ROUTES' | 'ESTIMATED_DEV';
}

export async function estimateFares(pickupLat: number, pickupLng: number, destLat: number, destLng: number, category?: string, couponCode?: string) {
  return apiPost<{ distanceKm: number; durationMinutes: number; estimates: FareQuote[] }>('/rides/estimate-fare/', {
    pickup_lat: pickupLat,
    pickup_lng: pickupLng,
    dest_lat: destLat,
    dest_lng: destLng,
    category,
    couponCode,
  });
}

export async function applyCoupon(code: string, fare: number) {
  return apiPost<{ valid: boolean; code: string; title: string; discount: number; finalFare: number; message: string }>('/rides/apply-coupon/', {
    code,
    fare,
  });
}

export async function requestRide(payload: {
  category: string;
  pickup: { title?: string; address: string; lat: number; lng: number };
  destination: { title?: string; address: string; lat: number; lng: number };
  quoteId: string;
  paymentMethod?: string;
  couponCode?: string;
}) {
  return apiPost<any>('/rides/request/', payload);
}

export async function fetchRideDetail(rideId: string) {
  return apiGet<any>(`/rides/${rideId}/`, null);
}

export async function cancelRide(rideId: string, reason: string) {
  return apiPost<any>(`/rides/${rideId}/cancel/`, { reason });
}

export async function submitReview(rating: number, comment: string, rideId?: string) {
  return apiPost<any>('/reviews/submit/', {
    ...(rideId ? { ride_id: rideId } : {}),
    rating,
    comment,
  });
}

export async function triggerSOS(latitude: number, longitude: number, message?: string, rideId?: string | null, accuracyMeters?: number | null) {
  return apiPost<{ success: boolean; alertId: string; dispatchConfirmed: false }>('/support/sos/', { latitude, longitude, message, rideId, accuracyMeters });
}

export async function submitSupportTicket(subject: string, category: string, description: string) {
  return apiPost<{ success: boolean; ticketId: string }>('/support/ticket/', { subject, category, description });
}

export async function fetchDriverDashboard() {
  return apiGet<any>('/driver/dashboard/', null);
}

export async function toggleDriverDuty() {
  return apiPost<{
    success: boolean;
    isOnline: boolean;
    status: string;
    onlineSecondsToday?: number;
    onlineHours?: string;
  }>('/driver/duty/toggle/', {});
}

export interface RideLocationPoint {
  title?: string;
  address: string;
  lat: number;
  lng: number;
}

export interface AvailableRideItem {
  dbId: string;
  rideId: string;
  pickup: RideLocationPoint;
  destination: RideLocationPoint;
  distanceToCustomerKm: number | null;
  tripDistanceKm: number;
  durationMins: number;
  grossFare: number;
  driverNetEarnings: number;
  paymentMethod: 'UPI' | 'CASH' | string;
  category: string;
  categoryName: string;
  customerName: string;
  createdAt: string;
}

export interface AvailableRidesResponse {
  isOnline: boolean;
  hasActiveRide: boolean;
  count: number;
  rides: AvailableRideItem[];
}

export interface AcceptRideResponse {
  success: boolean;
  rideId: string;
  dbId: string;
  status: string;
  driver?: any;
  acceptedAt?: string;
  message?: string;
  pickup?: RideLocationPoint;
  destination?: RideLocationPoint;
  distanceKm?: number;
  durationMins?: number;
  fare?: number;
  driverEarnings?: number;
  paymentMethod?: 'UPI' | 'CASH' | string;
  customer?: {
    name?: string;
    phone?: string;
    rating?: number;
    totalTrips?: number;
  };
}

export interface AcceptedRideState {
  dbId: string;
  rideId: string;
  pickup: RideLocationPoint;
  destination: RideLocationPoint;
  distanceKm: number;
  durationMins: number;
  fare: number;
  driverEarnings: number;
  distanceToCustomerKm?: number | null;
  paymentMethod?: 'UPI' | 'CASH' | string;
  category?: string;
  customer?: {
    name?: string;
    phone?: string;
    rating?: number;
    totalTrips?: number;
  };
}

export async function fetchAvailableRides(lat?: number, lng?: number) {
  const params =
    typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng)
      ? `?lat=${encodeURIComponent(String(lat))}&lng=${encodeURIComponent(String(lng))}`
      : '';
  const fallback: AvailableRidesResponse = {
    isOnline: false,
    hasActiveRide: false,
    count: 0,
    rides: [],
  };
  return apiGet<AvailableRidesResponse>(`/driver/available-rides/${params}`, fallback);
}

export async function acceptRide(rideId: string) {
  return apiPost<AcceptRideResponse>(`/rides/${rideId}/accept/`, {});
}

export async function rejectRide(rideId: string) {
  return apiPost<{ success?: boolean; message?: string }>(`/rides/${rideId}/reject/`, {});
}

export async function updateRideStatus(
  rideId: string,
  payload: {
    status: 'DRIVER_ARRIVED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';
    pin?: string;
    arrival_pin?: string;
    distance_km?: number;
    duration_minutes?: number;
  }
) {
  return apiPost<any>(`/rides/${rideId}/update-status/`, payload);
}

export async function fetchActiveRide() {
  return apiGet<{ activeRide: any | null }>('/rides/active/', { activeRide: null });
}

export async function fetchDriverTrips() {
  return apiGet<any[]>('/driver/trips/', []);
}

export async function fetchDriverEarnings() {
  return apiGet<any>('/driver/earnings/', null);
}

export async function fetchDriverVehicleDetails() {
  return apiGet<any>('/driver/vehicle/', null);
}

export async function updateDriverLocation(latitude: number, longitude: number, accuracy: number, timestamp: number) {
  return apiPost<any>('/driver/location/update/', { latitude, longitude, accuracy, timestamp });
}

export async function fetchNearbyDrivers(latitude: number, longitude: number, radiusKm: number = 2) {
  return apiGet<{ drivers: any[] }>(`/drivers/nearby/?lat=${latitude}&lng=${longitude}&radius=${radiusKm}`, { drivers: [] });
}

export async function checkBackendHealth(): Promise<boolean> {
  try {
    const res = await apiGet<{ status: string }>('/health/', { status: 'offline' });
    return res.fromDb && res.data?.status === 'online';
  } catch {
    return false;
  }
}
