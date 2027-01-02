import React, { useRef, useEffect } from 'react';
import {
  View,
  StyleSheet,
  Dimensions,
  Text,
  Platform,
  TouchableOpacity,
  ViewStyle,
  Animated,
  Image,
} from 'react-native';
import Icon from '../atoms/Icon';
import Typography from '../atoms/Typography';
import Constants from 'expo-constants';
import { Colors, Shadows, Radii } from '../../constants/theme';
import { useTheme } from '../../features/theme';
import { calculateDrivingRoute, reverseGeocode, RouteStep } from '../../services/googleMapsService';
import { decodePolyline } from '../../utils/decodePolyline';
import {
  MapView as NativeMapView,
  Marker as NativeMarker,
  Polyline as NativePolyline,
  PROVIDER_GOOGLE as NativeProviderGoogle,
} from './nativeMapModule';

const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get('window');

const GOOGLE_MAPS_API_KEY =
  process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY ||
  'AIzaSyAAvUnGPNnqkYWc6lUF4ktF6FF5KW66kZo';

const isExpoGo =
  Constants.executionEnvironment === 'storeClient' ||
  Constants.appOwnership === 'expo';

export interface LocationPoint {
  title: string;
  lat: number;
  lng: number;
  top?: number;
  left?: number;
  subtitle?: string;
  distanceKm?: number;
  durationMins?: number;
}

export const KNOWN_LOCATIONS: Record<string, LocationPoint> = {
  'Mar Athanasius College of Engineering': {
    title: 'Mar Athanasius College of Engineering',
    lat: 10.0538,
    lng: 76.6192,
    top: SCREEN_HEIGHT * 0.225,
    left: SCREEN_WIDTH * 0.38,
    subtitle: 'College Junction, Kothamangalam',
  },
  'M B Hostel': {
    title: 'M B Hostel',
    lat: 10.0570,
    lng: 76.6230,
    top: SCREEN_HEIGHT * 0.32,
    left: SCREEN_WIDTH * 0.60,
    subtitle: 'Near MACE, Kothamangalam',
  },
  'kattuchira': {
    title: 'kattuchira',
    lat: 10.0490,
    lng: 76.6260,
    top: SCREEN_HEIGHT * 0.40,
    left: SCREEN_WIDTH * 0.70,
    subtitle: 'College Road, Kothamangalam',
  },
  'Kozhippilly Junction': {
    title: 'Kozhippilly Junction',
    lat: 10.0610,
    lng: 76.6120,
    top: SCREEN_HEIGHT * 0.12,
    left: SCREEN_WIDTH * 0.25,
    subtitle: 'Aluva - Munnar Highway, Kothamangalam',
  },
  'St. George Basilica': {
    title: 'St. George Basilica',
    lat: 10.0630,
    lng: 76.6280,
    top: SCREEN_HEIGHT * 0.18,
    left: SCREEN_WIDTH * 0.75,
    subtitle: 'High School Rd, Kothamangalam',
  },
  'KSRTC Bus Stand': {
    title: 'KSRTC Bus Stand',
    lat: 10.0585,
    lng: 76.6210,
    top: SCREEN_HEIGHT * 0.15,
    left: SCREEN_WIDTH * 0.48,
    subtitle: 'Main KSRTC Terminal, Kothamangalam',
  },
  'Aluva Metro Station': {
    title: 'Aluva Metro Station',
    lat: 10.1098,
    lng: 76.3533,
    top: SCREEN_HEIGHT * 0.10,
    left: SCREEN_WIDTH * 0.18,
    subtitle: 'Kochi Metro Feeder Terminal, Aluva',
  },
};

export const findNearestOrFormatLocation = (lat: number, lng: number): LocationPoint => {
  let closestKey = '';
  let minDistance = Infinity;

  for (const [key, loc] of Object.entries(KNOWN_LOCATIONS)) {
    const dLat = loc.lat - lat;
    const dLng = loc.lng - lng;
    const dist = Math.sqrt(dLat * dLat + dLng * dLng);
    if (dist < minDistance) {
      minDistance = dist;
      closestKey = key;
    }
  }

  // If within ~500m of a known location, snap to landmark
  if (minDistance < 0.005 && closestKey) {
    const loc = KNOWN_LOCATIONS[closestKey];
    return {
      title: loc.title,
      subtitle: loc.subtitle || 'Kothamangalam',
      lat: loc.lat,
      lng: loc.lng,
      top: loc.top,
      left: loc.left,
    };
  }

  // If within ~1.5km of a known location, specify near landmark
  if (minDistance < 0.015 && closestKey) {
    return {
      title: `Near ${closestKey}`,
      subtitle: `Lat: ${lat.toFixed(4)}, Lng: ${lng.toFixed(4)}`,
      lat,
      lng,
      top: SCREEN_HEIGHT * 0.28,
      left: SCREEN_WIDTH * 0.55,
    };
  }

  return {
    title: 'Pinned Destination',
    subtitle: `Lat: ${lat.toFixed(4)}, Lng: ${lng.toFixed(4)}`,
    lat,
    lng,
    top: SCREEN_HEIGHT * 0.28,
    left: SCREEN_WIDTH * 0.55,
  };
};

/**
 * Fetches real driving route following actual roads from OSRM
 */
export const fetchRoadRoute = async (
  pLat: number,
  pLng: number,
  dLat: number,
  dLng: number
): Promise<{
  path: Array<{ lat: number; lng: number }>;
  distanceKm: number;
  durationMins: number;
  destStreet?: string;
} | null> => {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${pLng},${pLat};${dLng},${dLat}?overview=full&geometries=geojson`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const data = await res.json();
    if (data.code === 'Ok' && data.routes && data.routes.length > 0) {
      const route = data.routes[0];
      const coords: [number, number][] = route.geometry.coordinates;
      const path = coords.map(([lng, lat]) => ({ lat, lng }));
      const destStreet = data.waypoints?.[1]?.name?.trim();
      return {
        path,
        distanceKm: Math.round((route.distance / 1000) * 10) / 10,
        durationMins: Math.round(route.duration / 60),
        destStreet: destStreet || undefined,
      };
    }
  } catch (err) {
    console.warn('Real road route fetch error:', err);
  }
  return null;
};

export const getLocationPoint = (name?: string | null): LocationPoint => {
  if (!name) return KNOWN_LOCATIONS['Mar Athanasius College of Engineering'];
  if (KNOWN_LOCATIONS[name]) return KNOWN_LOCATIONS[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(KNOWN_LOCATIONS)) {
    if (key.toLowerCase().includes(lower) || lower.includes(key.toLowerCase())) {
      return KNOWN_LOCATIONS[key];
    }
  }
  return {
    title: name,
    lat: 10.0560,
    lng: 76.6220,
    top: SCREEN_HEIGHT * 0.32,
    left: SCREEN_WIDTH * 0.60,
    subtitle: 'Kothamangalam',
  };
};

export interface KeralaMapBackgroundProps {
  showVehicles?: boolean;
  activeDestination?: string | null;
  pickupLocation?: string;
  pickupCoords?: { lat: number; lng: number } | null;
  variant?: 'customer' | 'driver';
  height?: number;
  offsetY?: number;
  style?: ViewStyle;
  onLocatePress?: () => void;
  satellite?: boolean;
  onLayersPress?: () => void;
  onNavigatePress?: () => void;
  /** Callback triggered when user taps/pins a location on the map */
  onMapClick?: (point: LocationPoint) => void;
  /** Whether the map is in interactive pin-on-map mode */
  isPinMode?: boolean;
  /** Explicitly pinned dropoff point */
  pinnedPoint?: LocationPoint | null;
  destinationPoint?: LocationPoint | null;
  destinationCoords?: { lat: number; lng: number } | null;
  /** Live real-time driver GPS coordinates streaming from telemetry socket */
  driverCoords?: { lat: number; lng: number; bearing?: number; vehicleType?: 'car' | 'auto' | 'bike' } | null;
  /** Real-time active online drivers near customer */
  nearbyDrivers?: Array<{
    driverId: string;
    coordinate: { latitude: number; longitude: number };
    bearing?: number;
    category?: string;
  }>;
  /** Incrementing counter to smoothly re-center the map on pickup/current location */
  recenterTrigger?: number;
  /** Callback with live route distance, duration & turn-by-turn steps */
  onRouteInfo?: (info: { distanceKm: number; durationMins: number; steps?: RouteStep[] }) => void;
}

/**
 * Reusable Mini Vehicle Component for the Map Overlay
 */
const MapVehicle: React.FC<{
  type: 'car' | 'auto' | 'bike';
  rotation?: string;
  style?: any;
}> = ({ type, rotation = '0deg', style }) => {
  if (type === 'car') {
    return (
      <View style={[styles.vehicleContainer, { transform: [{ rotate: rotation }] }, style]}>
        <View style={styles.carBody}>
          <View style={styles.carWindshieldFront} />
          <View style={styles.carRoof} />
          <View style={styles.carWindshieldRear} />
        </View>
      </View>
    );
  }

  if (type === 'auto') {
    return (
      <View style={[styles.vehicleContainer, { transform: [{ rotate: rotation }] }, style]}>
        <View style={styles.autoBody}>
          <View style={styles.autoYellowRoof}>
            <View style={styles.autoWindshield} />
          </View>
          <View style={styles.autoGreenBase} />
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.vehicleContainer, { transform: [{ rotate: rotation }] }, style]}>
      <View style={styles.bikeBody}>
        <View style={styles.bikeWheelFront} />
        <View style={styles.bikeTank} />
        <View style={styles.bikeWheelRear} />
      </View>
    </View>
  );
};

// Lush Green Tazki Custom Google Maps Styling matching reference UI
const KERALA_MAP_STYLE = [
  { featureType: 'all', elementType: 'geometry', stylers: [{ color: '#F0F5F1' }] },
  { featureType: 'landscape.natural', elementType: 'geometry', stylers: [{ color: '#D7EEDF' }] },
  { featureType: 'poi.park', elementType: 'geometry', stylers: [{ color: '#CEEAD6' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#93C5FD' }] },
  { featureType: 'water', elementType: 'labels.text.fill', stylers: [{ color: '#2563EB' }] },
  { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#FFFFFF' }] },
  { featureType: 'road', elementType: 'geometry.stroke', stylers: [{ color: '#E2E8F0' }] },
  { featureType: 'road.highway', elementType: 'geometry', stylers: [{ color: '#F8FAFC' }] },
  { featureType: 'road.highway', elementType: 'geometry.stroke', stylers: [{ color: '#CBD5E1' }] },
  { featureType: 'poi', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
  { featureType: 'transit', elementType: 'all', stylers: [{ visibility: 'off' }] },
];

const KERALA_DARK_MAP_STYLE = [
  { featureType: 'all', elementType: 'geometry', stylers: [{ color: '#0B141A' }] },
  { featureType: 'all', elementType: 'labels.text.fill', stylers: [{ color: '#8696A0' }] },
  { featureType: 'all', elementType: 'labels.text.stroke', stylers: [{ color: '#0B141A' }] },
  { featureType: 'landscape.natural', elementType: 'geometry', stylers: [{ color: '#0F2621' }] },
  { featureType: 'poi.park', elementType: 'geometry', stylers: [{ color: '#102D27' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#0A2233' }] },
  { featureType: 'water', elementType: 'labels.text.fill', stylers: [{ color: '#53BDEB' }] },
  { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#1F2C34' }] },
  { featureType: 'road', elementType: 'geometry.stroke', stylers: [{ color: '#2A3942' }] },
  { featureType: 'road.highway', elementType: 'geometry', stylers: [{ color: '#233138' }] },
  { featureType: 'road.highway', elementType: 'geometry.stroke', stylers: [{ color: '#1F4E43' }] },
  { featureType: 'poi', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
  { featureType: 'transit', elementType: 'all', stylers: [{ visibility: 'off' }] },
];

/**
 * Molecule: KeralaMapBackground
 *
 * Real Live Google Map of Kothamangalam / Mar Athanasius College of Engineering:
 * - Direct Google Maps JavaScript SDK instance on Web for both Customer & Driver pages
 * - Interactive zooming, panning, and real-time street map rendering
 * - Prominent "Pickup Point >" callout with pin in customer mode
 * - Driver location beacon, Highway 85 / MACE landmarks & floating map controls in driver mode
 * - Stationed live vehicles (sedans, auto-rickshaws, bikes) on real streets
 * - Dynamic route polyline when selecting destinations
 */
const KeralaMapBackground: React.FC<KeralaMapBackgroundProps> = ({
  showVehicles = true,
  activeDestination,
  pickupLocation,
  pickupCoords = null,
  variant = 'customer',
  height: customHeight,
  offsetY = 0,
  style,
  onLocatePress,
  satellite = false,
  onLayersPress,
  onNavigatePress,
  onMapClick,
  isPinMode = false,
  pinnedPoint = null,
  destinationPoint = null,
  destinationCoords = null,
  driverCoords = null,
  nearbyDrivers = [],
  recenterTrigger = 0,
  onRouteInfo,
}) => {
  const { isDark } = useTheme();
  const onRouteInfoRef = useRef(onRouteInfo);
  onRouteInfoRef.current = onRouteInfo;
  const mapDivRef = useRef<any>(null);
  const nativeMapRef = useRef<any>(null);
  const googleMapInstance = useRef<any>(null);
  const [nativeRouteCoords, setNativeRouteCoords] = React.useState<Array<{ latitude: number; longitude: number }>>([]);
  const [nativeEncodedPolyline, setNativeEncodedPolyline] = React.useState<string>('');
  const lastIdleCoordsRef = useRef<{ lat: number; lng: number } | null>(null);
  const wasPinModeRef = useRef<boolean>(false);
  const pickupMarkerRef = useRef<any>(null);
  const destMarkerRef = useRef<any>(null);
  const driverMarkerRef = useRef<any>(null);
  const nearbyDriverMarkersRef = useRef<Map<string, any>>(new Map());
  const directionsServiceRef = useRef<any>(null);
  const directionsRendererRef = useRef<any>(null);
  const routePolylineRef = useRef<any>(null);
  const routeCasingPolylineRef = useRef<any>(null);
  const lastRouteKeyRef = useRef<string | null>(null);
  const mapClickListenerRef = useRef<any>(null);
  const etaWindowRef = useRef<any>(null);

  const isPinModeRef = useRef(isPinMode);
  isPinModeRef.current = isPinMode;

  const pinBounceAnim = useRef(new Animated.Value(0)).current;
  const pinShadowScale = useRef(new Animated.Value(1)).current;
  const pinShadowOpacity = useRef(new Animated.Value(0.7)).current;

  const liftPin = () => {
    Animated.parallel([
      Animated.timing(pinBounceAnim, {
        toValue: -18,
        duration: 140,
        useNativeDriver: true,
      }),
      Animated.timing(pinShadowScale, {
        toValue: 0.55,
        duration: 140,
        useNativeDriver: true,
      }),
      Animated.timing(pinShadowOpacity, {
        toValue: 0.35,
        duration: 140,
        useNativeDriver: true,
      }),
    ]).start();
  };

  const dropPin = () => {
    Animated.parallel([
      Animated.spring(pinBounceAnim, {
        toValue: 0,
        friction: 6,
        tension: 110,
        useNativeDriver: true,
      }),
      Animated.spring(pinShadowScale, {
        toValue: 1,
        friction: 6,
        tension: 110,
        useNativeDriver: true,
      }),
      Animated.timing(pinShadowOpacity, {
        toValue: 0.7,
        duration: 140,
        useNativeDriver: true,
      }),
    ]).start();
  };

  const isDriver = variant === 'driver';

  const projectCoords = (lat: number, lng: number) => {
    const cLat = pickupCoords?.lat || 10.0538;
    const cLng = pickupCoords?.lng || 76.6192;
    const dLat = lat - cLat;
    const dLng = lng - cLng;
    const scale = 14000;
    const x = SCREEN_WIDTH * 0.5 + dLng * scale;
    const y = SCREEN_HEIGHT * 0.38 - dLat * scale;
    return {
      top: Math.max(70, Math.min(SCREEN_HEIGHT * 0.68, y)),
      left: Math.max(20, Math.min(SCREEN_WIDTH - 60, x)),
    };
  };

  const effectivePickupCoords = pickupCoords || (isDriver && driverCoords ? { lat: driverCoords.lat, lng: driverCoords.lng } : null);
  const pickupPoint = effectivePickupCoords
    ? {
        title: pickupLocation || (isDriver ? 'Your Location' : 'Pickup Location'),
        lat: effectivePickupCoords.lat,
        lng: effectivePickupCoords.lng,
        top: SCREEN_HEIGHT * 0.38,
        left: SCREEN_WIDTH * 0.44,
      }
    : getLocationPoint(pickupLocation);

  const rawDest =
    pinnedPoint ||
    destinationPoint ||
    (destinationCoords
      ? {
          title: activeDestination || 'Destination',
          lat: destinationCoords.lat,
          lng: destinationCoords.lng,
          top: 0,
          left: 0,
        }
      : null) ||
    (activeDestination ? getLocationPoint(activeDestination) : null);

  const destPoint = rawDest
    ? {
        ...rawDest,
        top: rawDest.top || (rawDest.lat ? projectCoords(rawDest.lat, rawDest.lng).top : SCREEN_HEIGHT * 0.22),
        left: rawDest.left || (rawDest.lng ? projectCoords(rawDest.lat, rawDest.lng).left : SCREEN_WIDTH * 0.58),
      }
    : null;

  const clearRouteOverlays = () => {
    if (directionsRendererRef.current) {
      directionsRendererRef.current.setMap(null);
      directionsRendererRef.current = null;
    }
    if (routePolylineRef.current) {
      routePolylineRef.current.setMap(null);
      routePolylineRef.current = null;
    }
    if (routeCasingPolylineRef.current) {
      routeCasingPolylineRef.current.setMap(null);
      routeCasingPolylineRef.current = null;
    }
    if (destMarkerRef.current) {
      destMarkerRef.current.setMap(null);
      destMarkerRef.current = null;
    }
    if (etaWindowRef.current) {
      if (typeof etaWindowRef.current.setMap === 'function') {
        etaWindowRef.current.setMap(null);
      } else if (typeof etaWindowRef.current.close === 'function') {
        etaWindowRef.current.close();
      }
      etaWindowRef.current = null;
    }
  };

  // Sync Google Maps markers & route on activeDestination / pickupLocation change
  const syncGoogleMapRoute = () => {
    const google = (globalThis as any).google;
    if (!google?.maps || !googleMapInstance.current) return;

    const pLatLng = new google.maps.LatLng(pickupPoint.lat, pickupPoint.lng);

    // Current Location Pin: Sleek emerald radar beacon with compact rounded label
    const locBadgeText = isDriver ? 'YOU' : 'PICKUP';
    const userAvatarSvg = `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(`
<svg width="88" height="72" viewBox="0 0 88 72" fill="none" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <filter id="pillShadow" x="0" y="0" width="88" height="72" filterUnits="userSpaceOnUse">
      <feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#0F172A" flood-opacity="0.18"/>
    </filter>
  </defs>
  <g filter="url(#pillShadow)">
    <rect x="16" y="4" width="56" height="20" rx="10" fill="#0F4A2B"/>
    <text x="44" y="17" fill="#FFFFFF" font-size="8.5" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-weight="700" text-anchor="middle" letter-spacing="0.6">${locBadgeText}</text>
    <path d="M40 24 L44 28.5 L48 24 Z" fill="#0F4A2B"/>
  </g>
  <circle cx="44" cy="48" r="18" fill="#10B981" fill-opacity="0.16"/>
  <circle cx="44" cy="48" r="12.5" fill="#10B981" fill-opacity="0.28"/>
  <circle cx="44" cy="48" r="9" fill="#FFFFFF" filter="url(#pillShadow)"/>
  <circle cx="44" cy="48" r="6" fill="#0F4A2B"/>
  <circle cx="44" cy="48" r="2.2" fill="#34D399"/>
</svg>
`)}`;

    if (pickupMarkerRef.current) {
      pickupMarkerRef.current.setPosition(pLatLng);
    } else {
      pickupMarkerRef.current = new google.maps.Marker({
        position: pLatLng,
        map: googleMapInstance.current,
        title: isDriver ? 'Driver Location' : `You are here: ${pickupPoint.title}`,
        zIndex: 12,
        icon: {
          url: userAvatarSvg,
          scaledSize: new google.maps.Size(88, 72),
          anchor: new google.maps.Point(44, 48),
        },
      });
    }

    // ── Live Moving Driver Vehicle Marker from Telemetry WebSocket ──
    if (driverCoords && googleMapInstance.current) {
      const dPos = new google.maps.LatLng(driverCoords.lat, driverCoords.lng);
      const bearing = Math.round(driverCoords.bearing || 0);
      const driverVehicleSvg = `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(`
<svg width="44" height="44" viewBox="0 0 44 44" fill="none" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <filter id="carGlow" x="0" y="0" width="44" height="44" filterUnits="userSpaceOnUse">
      <feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#000000" flood-opacity="0.25"/>
    </filter>
  </defs>
  <g filter="url(#carGlow)" transform="rotate(${bearing}, 22, 22)">
    <circle cx="22" cy="22" r="19" fill="#10B981" fill-opacity="0.2"/>
    <rect x="13.5" y="7" width="17" height="30" rx="8.5" fill="#047857"/>
    <rect x="15" y="8.5" width="14" height="27" rx="7" fill="#10B981"/>
    <path d="M16 14 L28 14 L26 18 L18 18 Z" fill="#064E3B"/>
    <rect x="17" y="19.5" width="10" height="7" rx="2" fill="#F8FAFC"/>
    <path d="M17 28 L27 28 L26 31 L18 31 Z" fill="#064E3B"/>
    <circle cx="16" cy="8" r="1.5" fill="#FEF08A"/>
    <circle cx="28" cy="8" r="1.5" fill="#FEF08A"/>
  </g>
</svg>
`)}`;

      if (driverMarkerRef.current) {
        driverMarkerRef.current.setPosition(dPos);
        driverMarkerRef.current.setIcon({
          url: driverVehicleSvg,
          scaledSize: new google.maps.Size(44, 44),
          anchor: new google.maps.Point(22, 22),
        });
      } else {
        driverMarkerRef.current = new google.maps.Marker({
          position: dPos,
          map: googleMapInstance.current,
          title: 'Assigned Driver Vehicle',
          zIndex: 25,
          icon: {
            url: driverVehicleSvg,
            scaledSize: new google.maps.Size(44, 44),
            anchor: new google.maps.Point(22, 22),
          },
        });
      }
    } else if (driverMarkerRef.current) {
      driverMarkerRef.current.setMap(null);
      driverMarkerRef.current = null;
    }

    if (isPinMode) {
      lastRouteKeyRef.current = null;
      clearRouteOverlays();
      const justEnteredPinMode = !wasPinModeRef.current;
      wasPinModeRef.current = true;
      const isFromDragIdle =
        destPoint &&
        lastIdleCoordsRef.current &&
        Math.abs(destPoint.lat - lastIdleCoordsRef.current.lat) < 0.00001 &&
        Math.abs(destPoint.lng - lastIdleCoordsRef.current.lng) < 0.00001;

      if (!isFromDragIdle && (justEnteredPinMode || destPoint)) {
        const target = destPoint || pickupPoint;
        googleMapInstance.current.setCenter(new google.maps.LatLng(target.lat, target.lng));
        if (justEnteredPinMode) {
          googleMapInstance.current.setZoom(16);
        }
      }
      return;
    }
    wasPinModeRef.current = false;

    if (destPoint) {
      const dLatLng = new google.maps.LatLng(destPoint.lat, destPoint.lng);
      const routeKey = `${pickupPoint.lat.toFixed(3)},${pickupPoint.lng.toFixed(3)}->${destPoint.lat.toFixed(3)},${destPoint.lng.toFixed(3)}`;

      if (lastRouteKeyRef.current === routeKey && routePolylineRef.current && destMarkerRef.current) {
        destMarkerRef.current.setPosition(dLatLng);
        return;
      }

      lastRouteKeyRef.current = routeKey;
      clearRouteOverlays();

      const isSameLocation =
        Math.abs(pickupPoint.lat - destPoint.lat) < 0.0001 &&
        Math.abs(pickupPoint.lng - destPoint.lng) < 0.0001;

      // Sleek modern navigation destination pin with soft ground shadow
      const destinationSvg = `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(`
<svg width="42" height="54" viewBox="0 0 42 54" fill="none" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="destPinGrad" x1="21" y1="3" x2="21" y2="44" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#F43F5E"/>
      <stop offset="100%" stop-color="#BE123C"/>
    </linearGradient>
    <filter id="destShadow" x="0" y="0" width="42" height="54" filterUnits="userSpaceOnUse">
      <feDropShadow dx="0" dy="3" stdDeviation="2.5" flood-color="#0F172A" flood-opacity="0.22"/>
    </filter>
  </defs>
  <ellipse cx="21" cy="48.5" rx="7" ry="2.6" fill="#0F172A" fill-opacity="0.18"/>
  <g filter="url(#destShadow)">
    <path d="M21 3C12.16 3 5 10.16 5 19C5 30.25 18.65 42.9 20.32 44.38C20.71 44.72 21.29 44.72 21.68 44.38C23.35 42.9 37 30.25 37 19C37 10.16 29.84 3 21 3Z" fill="url(#destPinGrad)" stroke="#FFFFFF" stroke-width="2"/>
    <circle cx="21" cy="18.5" r="6.5" fill="#FFFFFF"/>
    <circle cx="21" cy="18.5" r="3" fill="#BE123C"/>
  </g>
</svg>
`)}`;

      destMarkerRef.current = new google.maps.Marker({
        position: dLatLng,
        map: googleMapInstance.current,
        title: `Dropoff: ${destPoint.title}`,
        animation: google.maps.Animation.DROP,
        zIndex: 12,
        icon: {
          url: destinationSvg,
          scaledSize: new google.maps.Size(40, 52),
          anchor: new google.maps.Point(20, 47),
        },
      });

      if (isSameLocation) {
        googleMapInstance.current.setCenter(pLatLng);
        googleMapInstance.current.setZoom(16);
        return;
      }

      // Immediately frame both pickup and destination so map animates without delay
      const safeBottomPadding = Math.min(Math.round(SCREEN_HEIGHT * 0.44), 310);
      const initialBounds = new google.maps.LatLngBounds();
      initialBounds.extend(pLatLng);
      initialBounds.extend(dLatLng);
      googleMapInstance.current.fitBounds(initialBounds, {
        top: 90,
        bottom: safeBottomPadding,
        left: 50,
        right: 50,
      });

      // Fetch actual real driving road route following real streets, curves & highways
      calculateDrivingRoute(
        { latitude: pickupPoint.lat, longitude: pickupPoint.lng },
        { latitude: destPoint.lat, longitude: destPoint.lng }
      ).then((routeInfo) => {
        if (routeInfo && (routeInfo.distanceKm || routeInfo.durationMins)) {
          onRouteInfoRef.current?.({
            distanceKm: routeInfo.distanceKm,
            durationMins: routeInfo.durationMins,
            steps: routeInfo.steps,
          });
        }
        if (!googleMapInstance.current) return;

        if (routePolylineRef.current) {
          routePolylineRef.current.setMap(null);
          routePolylineRef.current = null;
        }
        if (routeCasingPolylineRef.current) {
          routeCasingPolylineRef.current.setMap(null);
          routeCasingPolylineRef.current = null;
        }

        const roadPath =
          routeInfo && routeInfo.path && routeInfo.path.length > 1
            ? routeInfo.path
            : [
                { lat: pickupPoint.lat, lng: pickupPoint.lng },
                { lat: destPoint.lat, lng: destPoint.lng },
              ];

        // Clean white casing border for light, modern, floating route effect
        routeCasingPolylineRef.current = new google.maps.Polyline({
          path: roadPath,
          geodesic: true,
          strokeColor: '#FFFFFF',
          strokeOpacity: 0.95,
          strokeWeight: 7.5,
          map: googleMapInstance.current,
        });

        // Lighter, pleasing vibrant emerald route line matching Tazki theme
        routePolylineRef.current = new google.maps.Polyline({
          path: roadPath,
          geodesic: true,
          strokeColor: '#10B981',
          strokeOpacity: 1.0,
          strokeWeight: 4,
          map: googleMapInstance.current,
        });

        // Clean floating ETA pill above dropoff pin via Google Maps OverlayView (Zero white card / X button)
        if (routeInfo && (routeInfo.formattedDuration || routeInfo.durationMins)) {
          const durationStr = routeInfo.formattedDuration || `${routeInfo.durationMins} mins`;
          const distStr = `${routeInfo.distanceKm} km`;

          if (google.maps.OverlayView) {
            class EtaOverlay extends google.maps.OverlayView {
              private div: HTMLDivElement | null = null;
              private pos: any;

              constructor(pos: any) {
                super();
                this.pos = pos;
              }

              onAdd() {
                const div = document.createElement('div');
                div.style.position = 'absolute';
                div.style.pointerEvents = 'none';
                div.style.cursor = 'default';
                div.style.zIndex = '999';
                div.innerHTML = `
                  <div style="background:#0F172A;color:#FFFFFF;padding:5px 12px;border-radius:14px;font-family:system-ui,-apple-system,sans-serif;font-size:12px;font-weight:700;display:flex;align-items:center;gap:6px;box-shadow:0 4px 14px rgba(0,0,0,0.3);white-space:nowrap;border:1.5px solid rgba(255,255,255,0.25);transform:translate(-50%, -100%) translateY(-54px);">
                    <span style="color:#34D399;font-size:12px;line-height:1;">●</span>
                    <span>${durationStr}</span>
                    <span style="color:#94A3B8;font-size:11px;font-weight:600;">(${distStr})</span>
                  </div>
                `;
                this.div = div;
                const panes = this.getPanes();
                panes?.floatPane?.appendChild(div);
              }

              draw() {
                const projection = this.getProjection();
                if (!projection || !this.div) return;
                const pixel = projection.fromLatLngToDivPixel(this.pos);
                if (pixel) {
                  this.div.style.left = `${pixel.x}px`;
                  this.div.style.top = `${pixel.y}px`;
                }
              }

              onRemove() {
                if (this.div?.parentNode) {
                  this.div.parentNode.removeChild(this.div);
                  this.div = null;
                }
              }
            }

            const overlay = new EtaOverlay(dLatLng);
            overlay.setMap(googleMapInstance.current);
            etaWindowRef.current = overlay;
          }
        }

        // Refine Google Map bounds to show the entire real road route
        const bounds = new google.maps.LatLngBounds();
        roadPath.forEach((pt) => bounds.extend(new google.maps.LatLng(pt.lat, pt.lng)));
        googleMapInstance.current.fitBounds(bounds, {
          top: 90,
          bottom: safeBottomPadding,
          left: 50,
          right: 50,
        });
      });
    } else {
      lastRouteKeyRef.current = null;
      clearRouteOverlays();
      // In home/idle view: Center slightly south so the "You are here" pin sits in the visible upper half of screen
      const latOffset = 0.0035;
      googleMapInstance.current.setCenter(new google.maps.LatLng(pickupPoint.lat - latOffset, pickupPoint.lng));
      googleMapInstance.current.setZoom(16);
    }
  };

  const onMapClickRef = useRef(onMapClick);
  onMapClickRef.current = onMapClick;

  // Render live nearby active driver markers on Web Google Map
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const google = (window as any).google;
    if (!google || !googleMapInstance.current) return;

    const markersMap = nearbyDriverMarkersRef.current;
    const activeIds = new Set<string>();

    if (showVehicles) {
      nearbyDrivers.forEach((d) => {
        if (!d.coordinate) return;
        activeIds.add(d.driverId);
        const pos = new google.maps.LatLng(d.coordinate.latitude, d.coordinate.longitude);
        const angle = d.bearing || 0;
        const cat = String(d.category || 'car').toLowerCase();
        const isBike = cat.includes('bike');
        const vehicleBody = isBike
          ? `<rect x="15" y="8" width="6" height="20" rx="3" fill="#0F4A2B" stroke="#FFFFFF" stroke-width="1.5"/>
             <circle cx="18" cy="10" r="1.4" fill="#FEF08A"/>`
          : `<rect x="11" y="6" width="14" height="24" rx="5.5" fill="#0F4A2B" stroke="#FFFFFF" stroke-width="1.5"/>
             <path d="M13 11.5 L23 11.5 L21.8 15 L14.2 15 Z" fill="#A7F3D0"/>
             <rect x="13.5" y="16.5" width="9" height="6" rx="1.5" fill="#ECFDF5"/>`;
        const carSvg = `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(`
          <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 36 36">
            <g transform="rotate(${angle} 18 18)">
              ${vehicleBody}
            </g>
          </svg>
        `)}`;
        const existing = markersMap.get(d.driverId);
        if (existing) {
          existing.setPosition(pos);
          existing.setIcon({
            url: carSvg,
            scaledSize: new google.maps.Size(34, 34),
            anchor: new google.maps.Point(17, 17),
          });
        } else {
          const marker = new google.maps.Marker({
            position: pos,
            map: googleMapInstance.current,
            title: `${(d.category || 'cab').toUpperCase()} Partner`,
            zIndex: 18,
            icon: {
              url: carSvg,
              scaledSize: new google.maps.Size(34, 34),
              anchor: new google.maps.Point(17, 17),
            },
          });
          markersMap.set(d.driverId, marker);
        }
      });
    }

    for (const [id, marker] of markersMap.entries()) {
      if (!activeIds.has(id)) {
        marker.setMap(null);
        markersMap.delete(id);
      }
    }
  }, [nearbyDrivers, showVehicles]);

  // Initialize Live Google Map on Web
  useEffect(() => {
    if (Platform.OS !== 'web') return;

    // Inject clean styling for Google Maps InfoWindows (removes default white balloon & 'X' close button)
    const styleId = 'gm-clean-infowindow-style';
    if (typeof document !== 'undefined' && !document.getElementById(styleId)) {
      const styleEl = document.createElement('style');
      styleEl.id = styleId;
      styleEl.innerHTML = `
        .gm-style-iw-c {
          background: transparent !important;
          box-shadow: none !important;
          padding: 0 !important;
          border-radius: 0 !important;
        }
        .gm-style-iw-d {
          overflow: visible !important;
          padding: 0 !important;
        }
        .gm-style-iw-tc, .gm-ui-hover-effect {
          display: none !important;
        }
      `;
      document.head.appendChild(styleEl);
    }

    let isMounted = true;

    const initMap = () => {
      const google = (globalThis as any).google;
      if (!isMounted || !google?.maps?.Map || !mapDivRef.current) return;

      // Disarm legacy billing-gated Geocoder calls on window
      if (google.maps?.Geocoder) {
        google.maps.Geocoder.prototype.geocode = function (_req: any, cb: any) {
          if (typeof cb === 'function') cb([], 'OK');
          return Promise.resolve({ results: [] });
        };
      }

      try {
        if (!googleMapInstance.current) {
          const initialCenterLat =
            isDriver || isPinModeRef.current || destPoint
              ? pickupPoint.lat
              : pickupPoint.lat - 0.0035;
          googleMapInstance.current = new google.maps.Map(mapDivRef.current, {
            center: { lat: initialCenterLat, lng: pickupPoint.lng },
            zoom: 16,
            disableDefaultUI: true,
            zoomControl: false,
            mapTypeControl: false,
            scaleControl: false,
            streetViewControl: false,
            rotateControl: false,
            fullscreenControl: false,
            gestureHandling: 'greedy',
            styles: isDark ? KERALA_DARK_MAP_STYLE : KERALA_MAP_STYLE,
          });

          // Uber & Rapido center pin drag interaction: Lift pin while moving
          googleMapInstance.current.addListener('dragstart', () => {
            if (isPinModeRef.current) {
              liftPin();
            }
          });

          // Map idle: Drop pin and reverse-geocode the center location
          googleMapInstance.current.addListener('idle', async () => {
            if (isPinModeRef.current) {
              dropPin();
              const center = googleMapInstance.current.getCenter();
              if (!center) return;
              const lat = center.lat();
              const lng = center.lng();

              let fullAddress = '';
              try {
                fullAddress = await reverseGeocode({ latitude: lat, longitude: lng });
              } catch {}

              let title = 'Pinned Location';
              let subtitle = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
              if (fullAddress && !fullAddress.includes(lat.toFixed(4))) {
                const parts = fullAddress.split(',');
                title = parts[0]?.trim() || fullAddress;
                subtitle = parts.slice(1, 4).join(',').trim() || fullAddress;
              } else {
                const nearest = findNearestOrFormatLocation(lat, lng);
                title = nearest.title;
                subtitle = nearest.subtitle || subtitle;
              }

              let distanceKm: number | undefined;
              let durationMins: number | undefined;
              try {
                const routeData = await calculateDrivingRoute(
                  { latitude: pickupPoint.lat, longitude: pickupPoint.lng },
                  { latitude: lat, longitude: lng }
                );
                if (routeData) {
                  distanceKm = routeData.distanceKm;
                  durationMins = routeData.durationMins;
                }
              } catch {}

              lastIdleCoordsRef.current = { lat, lng };
              onMapClickRef.current?.({
                title,
                subtitle,
                lat,
                lng,
                distanceKm,
                durationMins,
              });
            }
          });

          // Click anywhere on map: Smoothly pan center to clicked point like Uber
          mapClickListenerRef.current = googleMapInstance.current.addListener('click', (event: any) => {
            if (!event?.latLng) return;
            if (isPinModeRef.current) {
              liftPin();
              googleMapInstance.current.panTo(event.latLng);
            }
          });

          syncGoogleMapRoute();
        }
      } catch (e) {
        console.warn('Google Maps initialization note:', e);
      }
    };

    const checkAndInit = () => {
      const g = (globalThis as any).google;
      if (g?.maps?.Map) {
        initMap();
      }
    };

    if (Platform.OS === 'web') {
      const google = (globalThis as any).google;
      if (google?.maps?.Map) {
        initMap();
      } else {
        const scriptId = 'google-maps-sdk-script';
        let script = document.getElementById(scriptId) as HTMLScriptElement;

        if (!script) {
          script = document.createElement('script');
          script.id = scriptId;
          script.src = `https://maps.googleapis.com/maps/api/js?key=${GOOGLE_MAPS_API_KEY}&libraries=places,geometry,marker`;
          script.async = true;
          script.defer = true;
          document.head.appendChild(script);
        }

        script.addEventListener('load', checkAndInit);

        // Safe polling in case script loaded before event listener was attached
        const pollInterval = setInterval(() => {
          if ((globalThis as any).google?.maps?.Map) {
            clearInterval(pollInterval);
            initMap();
          }
        }, 150);

        setTimeout(() => clearInterval(pollInterval), 8000);
      }
    }

    return () => {
      isMounted = false;
      if (mapClickListenerRef.current && (globalThis as any).google?.maps?.event) {
        (globalThis as any).google.maps.event.removeListener(mapClickListenerRef.current);
      }
      if (etaWindowRef.current) {
        if (typeof etaWindowRef.current.setMap === 'function') {
          etaWindowRef.current.setMap(null);
        } else if (typeof etaWindowRef.current.close === 'function') {
          etaWindowRef.current.close();
        }
        etaWindowRef.current = null;
      }
      if (directionsRendererRef.current) {
        directionsRendererRef.current.setMap(null);
        directionsRendererRef.current = null;
      }
      if (routePolylineRef.current) {
        routePolylineRef.current.setMap(null);
        routePolylineRef.current = null;
      }
      if (routeCasingPolylineRef.current) {
        routeCasingPolylineRef.current.setMap(null);
        routeCasingPolylineRef.current = null;
      }
      if (pickupMarkerRef.current) {
        pickupMarkerRef.current.setMap(null);
        pickupMarkerRef.current = null;
      }
      if (destMarkerRef.current) {
        destMarkerRef.current.setMap(null);
        destMarkerRef.current = null;
      }
      if (driverMarkerRef.current) {
        driverMarkerRef.current.setMap(null);
        driverMarkerRef.current = null;
      }
      for (const marker of nearbyDriverMarkersRef.current.values()) {
        marker.setMap(null);
      }
      nearbyDriverMarkersRef.current.clear();
    };
  }, []);

  // Update route, driver position and cursor on prop change
  useEffect(() => {
    if (googleMapInstance.current) {
      googleMapInstance.current.setOptions({
        draggableCursor: isPinMode ? 'crosshair' : null,
        styles: isDark ? KERALA_DARK_MAP_STYLE : KERALA_MAP_STYLE,
      });
    }
    syncGoogleMapRoute();
  }, [
    isDark,
    activeDestination,
    pickupLocation,
    pickupPoint.lat,
    pickupPoint.lng,
    destPoint?.lat ?? null,
    destPoint?.lng ?? null,
    isPinMode,
    driverCoords?.lat ?? null,
    driverCoords?.lng ?? null,
    driverCoords?.bearing ?? null,
    driverCoords?.vehicleType ?? null,
  ]);

  useEffect(() => {
    if (Platform.OS === 'web' && isDriver) {
      googleMapInstance.current?.setMapTypeId(satellite ? 'hybrid' : 'roadmap');
    }
  }, [satellite, isDriver]);

  // Smoothly re-center map when Locate Me button is pressed
  useEffect(() => {
    if (!recenterTrigger) return;
    if (Platform.OS !== 'web') {
      if (nativeMapRef.current) {
        const latOffset = isPinMode || isDriver || destPoint ? 0 : 0.0035;
        nativeMapRef.current.animateToRegion(
          {
            latitude: pickupPoint.lat - latOffset,
            longitude: pickupPoint.lng,
            latitudeDelta: 0.015,
            longitudeDelta: 0.015,
          },
          500
        );
      }
      return;
    }
    if (!googleMapInstance.current) return;
    const google = (globalThis as any).google;
    if (!google?.maps) return;
    const latOffset = isPinMode || isDriver || destPoint ? 0 : 0.0035;
    googleMapInstance.current.panTo(
      new google.maps.LatLng(pickupPoint.lat - latOffset, pickupPoint.lng)
    );
    googleMapInstance.current.setZoom(16);
  }, [recenterTrigger]);

  // Fetch real driving road route on mobile (Google Routes API / OSRM) for both NativeMapView and Static Map
  useEffect(() => {
    if (Platform.OS === 'web') return;
    if (!destPoint || isPinMode) {
      setNativeRouteCoords([]);
      setNativeEncodedPolyline('');
      return;
    }

    let active = true;
    (async () => {
      try {
        const res = await calculateDrivingRoute(
          { latitude: pickupPoint.lat, longitude: pickupPoint.lng },
          { latitude: destPoint.lat, longitude: destPoint.lng }
        );
        if (!active) return;
        if (res?.encodedPolyline) {
          onRouteInfoRef.current?.({
            distanceKm: res.distanceKm,
            durationMins: res.durationMins,
            steps: res.steps,
          });
          const decoded = decodePolyline(res.encodedPolyline);
          if (decoded.length > 0) {
            setNativeRouteCoords(decoded);
            setNativeEncodedPolyline(res.encodedPolyline);
            return;
          }
        }
      } catch {}

      try {
        const osrm = await fetchRoadRoute(pickupPoint.lat, pickupPoint.lng, destPoint.lat, destPoint.lng);
        if (!active) return;
        if (osrm?.path && osrm.path.length > 0) {
          onRouteInfoRef.current?.({
            distanceKm: osrm.distanceKm,
            durationMins: osrm.durationMins,
          });
          setNativeRouteCoords(osrm.path.map((pt) => ({ latitude: pt.lat, longitude: pt.lng })));
          return;
        }
      } catch {}

      if (active) {
        setNativeRouteCoords([
          { latitude: pickupPoint.lat, longitude: pickupPoint.lng },
          { latitude: destPoint.lat, longitude: destPoint.lng },
        ]);
      }
    })();

    return () => {
      active = false;
    };
  }, [pickupPoint.lat, pickupPoint.lng, destPoint?.lat, destPoint?.lng, isPinMode]);

  // Keep native map centered when GPS pickupCoords updates or destination changes
  useEffect(() => {
    if (Platform.OS === 'web' || !nativeMapRef.current || isExpoGo) return;
    if (destPoint && !isPinMode) {
      const coordsToFit =
        nativeRouteCoords.length >= 2
          ? [
              nativeRouteCoords[0],
              nativeRouteCoords[Math.floor(nativeRouteCoords.length / 2)],
              nativeRouteCoords[nativeRouteCoords.length - 1],
              { latitude: pickupPoint.lat, longitude: pickupPoint.lng },
              { latitude: destPoint.lat, longitude: destPoint.lng },
            ]
          : [
              { latitude: pickupPoint.lat, longitude: pickupPoint.lng },
              { latitude: destPoint.lat, longitude: destPoint.lng },
            ];
      nativeMapRef.current.fitToCoordinates(coordsToFit, {
        edgePadding: {
          top: 110,
          right: 50,
          bottom: Math.round(SCREEN_HEIGHT * 0.56),
          left: 50,
        },
        animated: true,
      });
    } else if (!isPinMode) {
      const latOffset = isDriver ? 0 : 0.0035;
      nativeMapRef.current.animateToRegion(
        {
          latitude: pickupPoint.lat - latOffset,
          longitude: pickupPoint.lng,
          latitudeDelta: 0.015,
          longitudeDelta: 0.015,
        },
        500
      );
    }
  }, [pickupPoint.lat, pickupPoint.lng, destPoint?.lat, destPoint?.lng, isPinMode, nativeRouteCoords.length]);

  return (
    <View
      style={[
        styles.container,
        customHeight ? { height: customHeight } : null,
        style,
      ]}
    >
      {/* ── Real Live Native Google Map on Mobile APK (Expo Go falls back to Static Map) ── */}
      {Platform.OS !== 'web' && NativeMapView && !isExpoGo ? (
        <NativeMapView
          ref={nativeMapRef}
          provider={Platform.OS === 'android' ? NativeProviderGoogle : undefined}
          customMapStyle={isDark ? KERALA_DARK_MAP_STYLE : KERALA_MAP_STYLE}
          style={[StyleSheet.absoluteFill, { zIndex: 2 }]}
          initialRegion={{
            latitude: pickupPoint?.lat ? pickupPoint.lat - 0.0035 : 10.0538,
            longitude: pickupPoint?.lng || 76.6192,
            latitudeDelta: 0.015,
            longitudeDelta: 0.015,
          }}
          mapType={satellite ? 'hybrid' : 'standard'}
          showsUserLocation={true}
          showsMyLocationButton={false}
          showsCompass={false}
          zoomEnabled={true}
          scrollEnabled={true}
          rotateEnabled={true}
          pitchEnabled={true}
          onRegionChangeComplete={async (region: any) => {
            if (!isPinModeRef.current || !region) return;
            const lat = region.latitude;
            const lng = region.longitude;
            lastIdleCoordsRef.current = { lat, lng };
            let fullAddress = '';
            try {
              fullAddress = await reverseGeocode({ latitude: lat, longitude: lng });
            } catch {}
            let title = 'Pinned Location';
            let subtitle = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
            if (fullAddress && !fullAddress.includes(lat.toFixed(4))) {
              const parts = fullAddress.split(',');
              title = parts[0]?.trim() || fullAddress;
              subtitle = parts.slice(1, 4).join(',').trim() || fullAddress;
            } else {
              const nearest = findNearestOrFormatLocation(lat, lng);
              title = nearest.title;
              subtitle = nearest.subtitle || subtitle;
            }
            let distanceKm: number | undefined;
            let durationMins: number | undefined;
            try {
              const routeData = await calculateDrivingRoute(
                { latitude: pickupPoint.lat, longitude: pickupPoint.lng },
                { latitude: lat, longitude: lng }
              );
              if (routeData) {
                distanceKm = routeData.distanceKm;
                durationMins = routeData.durationMins;
              }
            } catch {}
            onMapClickRef.current?.({
              title,
              subtitle,
              lat,
              lng,
              distanceKm,
              durationMins,
            });
          }}
        >
          {pickupPoint && (
            <NativeMarker
              coordinate={{ latitude: pickupPoint.lat, longitude: pickupPoint.lng }}
              title={pickupLocation || 'Pickup Point'}
              anchor={{ x: 0.5, y: 0.5 }}
              tracksViewChanges={false}
            >
              <View style={{ alignItems: 'center', justifyContent: 'center' }}>
                <View style={{
                  width: 30,
                  height: 30,
                  borderRadius: 15,
                  backgroundColor: 'rgba(16, 185, 129, 0.22)',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}>
                  <View style={{
                    width: 16,
                    height: 16,
                    borderRadius: 8,
                    backgroundColor: '#059669',
                    borderWidth: 3,
                    borderColor: '#FFFFFF',
                  }} />
                </View>
              </View>
            </NativeMarker>
          )}
          {destPoint && !isPinMode && (
            <NativeMarker
              coordinate={{ latitude: destPoint.lat, longitude: destPoint.lng }}
              title={destPoint.title || 'Destination'}
              anchor={{ x: 0.5, y: 1 }}
              tracksViewChanges={false}
            >
              <View style={{ alignItems: 'center' }}>
                <View style={{
                  backgroundColor: '#0F172A',
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 10,
                  marginBottom: 2,
                }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 10, fontWeight: '700' }} numberOfLines={1}>
                    {destPoint.title}
                  </Text>
                </View>
                <Icon library="Ionicons" name="location-sharp" size={34} color="#E11D48" />
              </View>
            </NativeMarker>
          )}
          {destPoint && !isPinMode && NativePolyline && (
            <>
              <NativePolyline
                coordinates={
                  nativeRouteCoords.length >= 2
                    ? nativeRouteCoords
                    : [
                        { latitude: pickupPoint.lat, longitude: pickupPoint.lng },
                        { latitude: destPoint.lat, longitude: destPoint.lng },
                      ]
                }
                strokeColor="#0F4A2B"
                strokeWidth={7}
                lineCap="round"
                lineJoin="round"
              />
              <NativePolyline
                coordinates={
                  nativeRouteCoords.length >= 2
                    ? nativeRouteCoords
                    : [
                        { latitude: pickupPoint.lat, longitude: pickupPoint.lng },
                        { latitude: destPoint.lat, longitude: destPoint.lng },
                      ]
                }
                strokeColor="#10B981"
                strokeWidth={4}
                lineCap="round"
                lineJoin="round"
              />
            </>
          )}
          {driverCoords && (
            <NativeMarker
              coordinate={{ latitude: driverCoords.lat, longitude: driverCoords.lng }}
              title="Driver"
              pinColor="#065F46"
            />
          )}
          {showVehicles &&
            nearbyDrivers.map((d) => (
              <NativeMarker
                key={d.driverId}
                coordinate={d.coordinate}
                title={d.category ? `${d.category.toUpperCase()} Driver` : 'Active Driver'}
                rotation={d.bearing || 0}
                pinColor="#0F4A2B"
              />
            ))}
        </NativeMapView>
      ) : Platform.OS !== 'web' ? (
        <View style={StyleSheet.absoluteFill}>
          <Image
            source={{
              uri: destPoint && destPoint.lat
                ? `https://maps.googleapis.com/maps/api/staticmap?size=600x1000&scale=2&maptype=roadmap&markers=color:0x10B981%7Clabel:P%7C${pickupPoint.lat},${pickupPoint.lng}&markers=color:0xDC2626%7Clabel:D%7C${destPoint.lat},${destPoint.lng}&path=${
                    nativeEncodedPolyline
                      ? `color:0x10B981FF%7Cweight:5%7Cenc:${encodeURIComponent(nativeEncodedPolyline)}`
                      : `color:0x10B981FF%7Cweight:5%7C${pickupPoint.lat},${pickupPoint.lng}%7C${destPoint.lat},${destPoint.lng}`
                  }&key=${GOOGLE_MAPS_API_KEY}`
                : `https://maps.googleapis.com/maps/api/staticmap?center=${pickupPoint.lat},${pickupPoint.lng}&zoom=15&size=600x1000&scale=2&maptype=roadmap&key=${GOOGLE_MAPS_API_KEY}`,
            }}
            style={StyleSheet.absoluteFill}
            resizeMode="cover"
          />
        </View>
      ) : (
        <>
          {/* ── Base Styled Terrain Background (Fallback / Web) ── */}
          <View style={styles.baseTerrain}>
            <View style={[styles.greenParcel, { top: SCREEN_HEIGHT * 0.04 + offsetY, left: -20, width: 150, height: 120, borderRadius: 32 }]} />
            <View style={[styles.greenParcel, { top: SCREEN_HEIGHT * 0.12 + offsetY, left: SCREEN_WIDTH * 0.22, width: 130, height: 100, borderRadius: 28 }]} />
            <View style={[styles.greenParcel, { top: SCREEN_HEIGHT * 0.22 + offsetY, left: SCREEN_WIDTH * 0.05, width: 140, height: 130, borderRadius: 32 }]} />
            <View style={[styles.riverCurveMain, { top: -20 + offsetY }]} />
            <View style={[styles.kozhippillyRoad, { top: SCREEN_HEIGHT * 0.10 + offsetY }]}>
              <Text style={styles.roadLabelText}>Kozhippilly - College Junction Rd</Text>
            </View>
            <View style={[styles.riverBridge, { top: SCREEN_HEIGHT * 0.14 + offsetY }]} />
            <View style={[styles.riverBankRoad, { top: -30 + offsetY }]} />
            <View style={[styles.roadResidential1, { top: SCREEN_HEIGHT * 0.16 + offsetY }]} />
            <View style={[styles.roadResidential2, { top: SCREEN_HEIGHT * 0.23 + offsetY }]} />
            <View style={[styles.roadResidential3, { top: SCREEN_HEIGHT * 0.28 + offsetY }]} />
          </View>

          {/* ── Real Live Google Map Container on Web ── */}
          {Platform.OS === 'web' && (
            <View
              ref={mapDivRef}
              style={styles.googleMapDiv}
            />
          )}
        </>
      )}

      {/* ── Uber & Rapido Fixed Interactive Center Pin ── */}
      {isPinMode && (
        <View pointerEvents="none" style={styles.centerPinContainer}>
          <Animated.View
            style={[
              styles.centerPinPill,
              { transform: [{ translateY: pinBounceAnim }] },
            ]}
          >
            <Text style={styles.centerPinPillText} numberOfLines={1}>
              {pinnedPoint?.title || 'Dropoff Location'}
            </Text>
            <View style={styles.centerPinPillPointer} />
          </Animated.View>

          <Animated.View
            style={[
              styles.centerPinIconWrap,
              { transform: [{ translateY: pinBounceAnim }] },
            ]}
          >
            <Icon library="Ionicons" name="location-sharp" size={46} color="#DC2626" />
            <View style={styles.centerPinHole} />
          </Animated.View>

          <Animated.View
            style={[
              styles.centerPinShadow,
              {
                transform: [{ scale: pinShadowScale }],
                opacity: pinShadowOpacity,
              },
            ]}
          />
        </View>
      )}

      {/* ── Overlaid Interactive Markers & Vehicle Layer ── */}
      <View style={styles.overlayLayer} pointerEvents="box-none">
        {/* Driver Mode: Floating Controls Only (No hardcoded MACE/car overlays) */}
        {isDriver && (
          <View style={[styles.floatingControlsColumn, { top: 42 + offsetY }]}>
              {onLocatePress && (
                <TouchableOpacity
                  style={styles.floatingMapBtn}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Center on my location"
                  onPress={onLocatePress}
                >
                  <Icon library="Ionicons" name="locate" size={20} color={Colors.primary} />
                </TouchableOpacity>
              )}

              {onLayersPress && (
                <TouchableOpacity
                  style={styles.floatingMapBtn}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Switch satellite view"
                  onPress={onLayersPress}
                >
                  <Icon library="Ionicons" name="layers-outline" size={20} color={Colors.primary} />
                </TouchableOpacity>
              )}

              {onNavigatePress && (
                <TouchableOpacity
                  style={styles.floatingMapBtn}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Directions to pickup areas"
                  onPress={onNavigatePress}
                >
                  <Icon library="Ionicons" name="navigate" size={20} color={Colors.primary} />
                </TouchableOpacity>
              )}
            </View>
        )}


      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#EDF3EE',
    overflow: 'hidden',
  },
  baseTerrain: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#EEF5EF',
    zIndex: 1,
  },
  googleMapDiv: {
    ...StyleSheet.absoluteFill,
    width: '100%',
    height: '100%',
    zIndex: 2,
  },
  overlayLayer: {
    ...StyleSheet.absoluteFill,
    zIndex: 3,
  },
  greenParcel: {
    position: 'absolute',
    backgroundColor: '#D7ECD9',
    opacity: 0.85,
  },
  riverCurveMain: {
    position: 'absolute',
    top: -20,
    right: -40,
    width: SCREEN_WIDTH * 0.42,
    height: SCREEN_HEIGHT * 0.65,
    backgroundColor: '#8BC4F2',
    borderTopLeftRadius: 180,
    borderBottomLeftRadius: 220,
    transform: [{ rotate: '12deg' }],
    opacity: 0.9,
  },
  kozhippillyRoad: {
    position: 'absolute',
    top: SCREEN_HEIGHT * 0.10,
    left: -40,
    width: SCREEN_WIDTH * 1.25,
    height: 18,
    backgroundColor: '#FFFFFF',
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: '#D1D5DB',
    transform: [{ rotate: '24deg' }],
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 2,
    ...Shadows.xs,
  },
  roadLabelText: {
    fontSize: 9.5,
    fontWeight: '600',
    color: '#64748B',
    letterSpacing: 0.2,
  },
  riverBridge: {
    position: 'absolute',
    top: SCREEN_HEIGHT * 0.14,
    right: SCREEN_WIDTH * 0.14,
    width: 28,
    height: 22,
    backgroundColor: '#CBD5E1',
    borderRadius: 3,
    borderLeftWidth: 2,
    borderRightWidth: 2,
    borderColor: '#94A3B8',
    transform: [{ rotate: '24deg' }],
    zIndex: 3,
  },
  riverBankRoad: {
    position: 'absolute',
    top: -30,
    right: SCREEN_WIDTH * 0.10,
    width: 14,
    height: SCREEN_HEIGHT * 0.65,
    backgroundColor: '#FFFFFF',
    borderLeftWidth: 1,
    borderRightWidth: 1,
    borderColor: '#D1D5DB',
    transform: [{ rotate: '16deg' }],
    zIndex: 2,
  },
  roadResidential1: {
    position: 'absolute',
    top: SCREEN_HEIGHT * 0.16,
    left: -20,
    width: SCREEN_WIDTH * 0.70,
    height: 10,
    backgroundColor: '#FFFFFF',
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: '#E2E8F0',
    transform: [{ rotate: '-32deg' }],
    zIndex: 1,
  },
  roadResidential2: {
    position: 'absolute',
    top: SCREEN_HEIGHT * 0.23,
    left: SCREEN_WIDTH * 0.12,
    width: SCREEN_WIDTH * 0.65,
    height: 11,
    backgroundColor: '#FFFFFF',
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: '#E2E8F0',
    transform: [{ rotate: '-28deg' }],
    zIndex: 1,
  },
  roadResidential3: {
    position: 'absolute',
    top: SCREEN_HEIGHT * 0.28,
    left: SCREEN_WIDTH * 0.05,
    width: SCREEN_WIDTH * 0.75,
    height: 12,
    backgroundColor: '#FFFFFF',
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: '#E2E8F0',
    transform: [{ rotate: '-25deg' }],
    zIndex: 1,
  },
  pickupPointRoot: {
    position: 'absolute',
    width: 140,
    alignItems: 'center',
    zIndex: 6,
    transform: [{ translateX: -70 }, { translateY: -74 }],
  },
  calloutPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#0F4A2B',
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 20,
    ...Shadows.md,
  },
  calloutText: {
    color: '#FFFFFF',
    fontSize: 11.5,
    fontWeight: '700',
    marginRight: 2,
  },
  calloutTriangle: {
    width: 0,
    height: 0,
    backgroundColor: 'transparent',
    borderStyle: 'solid',
    borderLeftWidth: 5,
    borderRightWidth: 5,
    borderTopWidth: 5,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
    borderTopColor: '#0F4A2B',
    marginBottom: 1,
  },
  pinSymbolWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
    height: 38,
    width: 38,
  },
  pinWhiteCircle: {
    position: 'absolute',
    top: 9,
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#FFFFFF',
  },
  pinGroundShadow: {
    width: 16,
    height: 4,
    borderRadius: 8,
    backgroundColor: 'rgba(15, 74, 43, 0.35)',
    marginTop: -3,
  },
  destinationMarkerRoot: {
    position: 'absolute',
    alignItems: 'center',
    zIndex: 7,
    transform: [{ translateX: -40 }, { translateY: -46 }],
  },
  destCalloutPill: {
    backgroundColor: '#DC2626',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 14,
    marginBottom: 2,
    ...Shadows.md,
  },
  destCalloutText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
  },
  vehicleContainer: {
    position: 'absolute',
    zIndex: 5,
  },
  carBody: {
    width: 16,
    height: 28,
    backgroundColor: '#FFFFFF',
    borderRadius: 4,
    borderWidth: 1,
    borderColor: '#94A3B8',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 2,
    ...Shadows.sm,
  },
  carWindshieldFront: {
    width: 10,
    height: 4,
    backgroundColor: '#334155',
    borderTopLeftRadius: 2,
    borderTopRightRadius: 2,
  },
  carRoof: {
    width: 11,
    height: 10,
    backgroundColor: '#F8FAFC',
  },
  carWindshieldRear: {
    width: 10,
    height: 3,
    backgroundColor: '#334155',
    borderBottomLeftRadius: 2,
    borderBottomRightRadius: 2,
  },
  autoBody: {
    width: 15,
    height: 24,
    borderRadius: 4,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#047857',
    ...Shadows.sm,
  },
  autoYellowRoof: {
    width: '100%',
    height: 11,
    backgroundColor: '#FACC15',
    alignItems: 'center',
    justifyContent: 'flex-start',
  },
  autoWindshield: {
    width: 10,
    height: 3,
    backgroundColor: '#1E293B',
    marginTop: 1,
    borderRadius: 1,
  },
  autoGreenBase: {
    width: '100%',
    height: 13,
    backgroundColor: '#059669',
  },
  bikeBody: {
    width: 7,
    height: 18,
    alignItems: 'center',
    justifyContent: 'space-between',
    ...Shadows.xs,
  },
  bikeWheelFront: {
    width: 4,
    height: 5,
    backgroundColor: '#1E293B',
    borderRadius: 2,
  },
  bikeTank: {
    width: 6,
    height: 7,
    backgroundColor: '#10B981',
    borderRadius: 2,
  },
  bikeWheelRear: {
    width: 4,
    height: 5,
    backgroundColor: '#1E293B',
    borderRadius: 2,
  },
  floatingControlsColumn: {
    position: 'absolute',
    right: 14,
    zIndex: 9,
    gap: 8,
  },
  floatingMapBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: Colors.white,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.md,
  },
  centerPinContainer: {
    position: 'absolute',
    top: '50%',
    left: '50%',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 35,
    transform: [{ translateX: -80 }, { translateY: -74 }],
    width: 160,
  },
  centerPinPill: {
    backgroundColor: '#0F172A',
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
    ...Shadows.md,
  },
  centerPinPillText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
    textAlign: 'center',
  },
  centerPinPillPointer: {
    position: 'absolute',
    bottom: -4,
    width: 0,
    height: 0,
    borderLeftWidth: 5,
    borderRightWidth: 5,
    borderTopWidth: 5,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
    borderTopColor: '#0F172A',
  },
  centerPinIconWrap: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  centerPinHole: {
    position: 'absolute',
    top: 13,
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#FFFFFF',
  },
  centerPinShadow: {
    width: 18,
    height: 6,
    borderRadius: 8,
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
    marginTop: -2,
  },
});

export default KeralaMapBackground;
