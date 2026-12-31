import { apiPost, apiDelete, API_BASE_URL } from './apiClient';

export async function createRideShare(rideId: string): Promise<string | null> {
  const result = await apiPost<{ trackingPath: string; expiresAt: string }>(
    `/rides/${encodeURIComponent(rideId)}/track/`, {}
  );
  if (!result.fromDb || !result.data?.trackingPath) return null;
  const apiOrigin = new URL(API_BASE_URL).origin;
  const url = new URL(result.data.trackingPath, apiOrigin);
  return url.origin === apiOrigin ? url.toString() : null;
}

export async function revokeRideShare(rideId: string): Promise<boolean> {
  const result = await apiDelete<{ success: boolean }>(`/rides/${encodeURIComponent(rideId)}/track/`);
  return result.fromDb && !!result.data?.success;
}
