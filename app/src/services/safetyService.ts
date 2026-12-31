import { apiGet, apiPost } from './apiClient';
export type SosAlert = {
  id: string; rideId?: string; status: 'TRIGGERED' | 'ACKNOWLEDGED';
  latitude: string; longitude: string; accuracyMeters: string | number | null;
  message: string; createdAt: string; simulation: boolean;
};
export function fetchSafetyQueue(simulation: boolean) {
  return apiGet<{ alerts: SosAlert[] } | null>(`/admin/sos/?simulation=${simulation ? 'true' : 'false'}`, null);
}
export function transitionSafetyAlert(id: string, status: 'ACKNOWLEDGED' | 'RESOLVED', reason: string) {
  return apiPost<{ success: boolean; status: string }>(`/admin/sos/${id}/transition/`, { status, reason });
}
