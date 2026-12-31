import * as Location from 'expo-location';
import { GOOGLE_MAPS_API_KEY } from './googleMapsService';
import type { LatLng } from '../utils/decodePolyline';

export const placeQueries = {
  Fuel: 'petrol and diesel stations',
  CNG: 'CNG filling stations',
  Workshops: 'car repair workshops',
  'Car wash': 'car wash',
};
export type PlaceKind = keyof typeof placeQueries;

export interface NearbyPlace {
  id: string;
  name: string;
  address: string;
  km: number;
  location: LatLng;
}

interface PlaceResult {
  id: string;
  displayName?: { text: string };
  formattedAddress?: string;
  location?: LatLng;
  businessStatus?: string;
}

// Unlike the map preview, these actions must never substitute sample coordinates.
export async function currentPosition(): Promise<LatLng & { accuracyMeters: number | null }> {
  const permission = await Location.requestForegroundPermissionsAsync();
  if (!permission.granted) throw new Error('Location permission denied');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const position = await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Location timeout')), 12000);
      }),
    ]);
    const { latitude, longitude } = position.coords;
    if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) throw new Error('Invalid location');
    return { latitude, longitude, accuracyMeters: position.coords.accuracy };
  } finally {
    clearTimeout(timer);
  }
}

function distanceKm(a: LatLng, b: LatLng) {
  const rad = Math.PI / 180;
  const h = Math.sin((a.latitude - b.latitude) * rad / 2) ** 2 +
    Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) *
    Math.sin((a.longitude - b.longitude) * rad / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export async function findNearby(kind: PlaceKind, center: LatLng, controller: AbortController) {
  const radiusKm = 20;
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': GOOGLE_MAPS_API_KEY,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location,places.businessStatus',
      },
      body: JSON.stringify({
        textQuery: placeQueries[kind],
        locationBias: { circle: { center, radius: radiusKm * 1000 } },
        rankPreference: 'DISTANCE',
        languageCode: 'en',
      }),
    });
    if (!response.ok) throw new Error('Places unavailable');
    const data: { places?: PlaceResult[] } = await response.json();
    return (data.places ?? []).flatMap<NearbyPlace>(place => {
      if (!place.location || !place.displayName?.text || place.businessStatus?.startsWith('CLOSED')) return [];
      const km = distanceKm(center, place.location);
      return km <= radiusKm ? [{
        id: place.id, name: place.displayName.text, address: place.formattedAddress ?? '',
        location: place.location, km,
      }] : [];
    }).sort((a, b) => a.km - b.km);
  } finally {
    clearTimeout(timer);
  }
}
