import { useEmergency } from '../../hooks/useEmergency';
import { pickupAreas, useDriverActions } from '../../hooks/useDriverActions';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import * as Location from 'expo-location';
import { apiGet } from '../../services/apiClient';
import {
  updateRideStatus,
  updateDriverLocation,
  toggleDriverDuty as toggleDriverDutyApi,
  fetchActiveRide,
  fetchAvailableRides,
  acceptRide,
  rejectRide,
  cancelRide,
  AvailableRideItem,
  AcceptedRideState,
} from '../../services/tripService';
import { confirmCashCollection } from '../../services/paymentService';
import telemetrySocket, { IncomingRideOffer } from '../../services/telemetrySocket';
import { triggerRideNotification } from '../../services/pushNotifications';
import {
  startDriverBackgroundLocation,
  stopDriverBackgroundLocation,
} from '../../services/driverBackgroundLocation';
import {
  View,
  StyleSheet,
  ScrollView,
  ActivityIndicator,
  TextInput,
  TouchableOpacity,
  Alert,
  Image,
  Dimensions,
  Modal,
  Platform,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '../../hooks/useAuth';
import {
  Typography,
  Card,
  Divider,
  Icon,
  Button,
  Badge,
  ShimmerImage,
} from '../../components/atoms';
import {
  DriverHeroCarBanner,
  InfoRow,
  SegmentTabs,
  KeralaMapBackground,
  StatCardSkeleton,
  VehicleCardSkeleton,
} from '../../components/molecules';
import {
  BottomTabBar,
  BottomSheet,
  RideRequestModal,
  TabItem,
  ActionConfirmModal,
  DriverRegistrationModal,
} from '../../components/organisms';
import { useTheme } from '../../features/theme';
import type { SimulationStage } from '../../components/organisms/RideRequestModal';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';

const DRIVER_TABS: TabItem[] = [
  { id: 'home', label: 'Home', iconName: 'home', iconNameInactive: 'home-outline' },
  { id: 'earnings', label: 'Earnings', iconName: 'stats-chart', iconNameInactive: 'stats-chart-outline' },
  { id: 'bookings', label: 'Bookings', iconName: 'car-sport', iconNameInactive: 'car-sport-outline' },
  { id: 'profile', label: 'Profile', iconName: 'person', iconNameInactive: 'person-outline' },
];

const AUTO_VEHICLE_IMG = require('../../assets/services/auto.png');
const BIKE_VEHICLE_IMG = require('../../assets/services/bike.png');
const PINK_RIDE_VEHICLE_IMG = require('../../assets/services/pink_ride.png');
const SEDAN_VEHICLE_IMG = require('../../../assets/images/white_sedan.jpg');

function normalizeServiceKey(val?: string): string {
  const s = String(val || '').trim().toUpperCase();
  if (!s) return '';
  if (s.includes('BIKE') || s === 'MOTO') return 'BIKE';
  if (s.includes('AUTO')) return 'AUTO';
  if (s.includes('PINK')) return 'PINK';
  if (s.includes('SHARE')) return 'SHARE';
  if (s.includes('PACKAGE') || s.includes('PARCEL')) return 'PACKAGE';
  if (s.includes('RIDE') || s === 'STANDARD' || s === 'CAR' || s === 'CAB' || s === 'SEDAN' || s === 'HATCHBACK' || s === 'SUV') return 'RIDE';
  return s;
}

function getDriverVehicleThumbnail(category?: string, model?: string) {
  const combined = `${category || ''} ${model || ''}`.toLowerCase();
  if (combined.includes('auto') || combined.includes('bajaj') || combined.includes('rickshaw')) {
    return AUTO_VEHICLE_IMG;
  }
  if (combined.includes('bike') || combined.includes('scooter') || combined.includes('moto')) {
    return BIKE_VEHICLE_IMG;
  }
  if (combined.includes('pink')) {
    return PINK_RIDE_VEHICLE_IMG;
  }
  return SEDAN_VEHICLE_IMG;
}

export interface DriverHomePageProps {
  onNavigateTab?: (tabId: string) => void;
  onNavigateVehicleDetails?: () => void;
  activeTab?: string;
  initialActiveRide?: AcceptedRideState | null;
  onClearInitialActiveRide?: () => void;
}

const DriverHomePage: React.FC<DriverHomePageProps> = ({
  onNavigateTab,
  onNavigateVehicleDetails,
  activeTab: controlledActiveTab,
  initialActiveRide = null,
  onClearInitialActiveRide,
}) => {
  const {
    user,
    canSwitchRole,
    toggleRole,
    isDriverRegistrationOpen,
    openDriverRegistration,
    closeDriverRegistration,
  } = useAuth();
  const { colors } = useTheme();
  const [registrationPromptVisible, setRegistrationPromptVisible] = useState<boolean>(false);
  const promptedRegistrationRef = useRef<boolean>(false);
  const insets = useSafeAreaInsets();
  const { height: screenHeight } = Dimensions.get('window');

  const [internalTab, setInternalTab] = useState<string>('home');
  const activeTab = controlledActiveTab ?? internalTab;
  const [isMenuOpen, setIsMenuOpen] = useState<boolean>(false);
  const [driverNotifModalVisible, setDriverNotifModalVisible] = useState<boolean>(false);
  const [driverNotifications, setDriverNotifications] = useState<Array<{ id: string; type: string; title: string; body: string; badge?: string }>>([]);
  const [dismissedDriverNotifIds, setDismissedDriverNotifIds] = useState<string[]>(() => {
    if (Platform.OS === 'web' && typeof localStorage !== 'undefined') {
      try {
        const raw = localStorage.getItem('keralago_dismissed_notifs_driver');
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
    return [];
  });

  const handleDismissDriverNotif = (id: string) => {
    setDismissedDriverNotifIds((prev) => {
      const next = prev.includes(id) ? prev : [...prev, id];
      if (Platform.OS === 'web' && typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem('keralago_dismissed_notifs_driver', JSON.stringify(next));
        } catch {}
      }
      return next;
    });
    setDriverNotifications((prev) => prev.filter((n) => n.id !== id));
  };

  const handleClearAllDriverNotifs = () => {
    const allIds = driverNotifications.map((n) => n.id);
    if (allIds.length > 0) {
      setDismissedDriverNotifIds((prev) => {
        const next = Array.from(new Set([...prev, ...allIds]));
        if (Platform.OS === 'web' && typeof localStorage !== 'undefined') {
          try {
            localStorage.setItem('keralago_dismissed_notifs_driver', JSON.stringify(next));
          } catch {}
        }
        return next;
      });
    }
    setDriverNotifications([]);
    setDriverNotifModalVisible(false);
  };
  const [showIncomingModal, setShowIncomingModal] = useState<boolean>(false);
  const [modalInitialStage, setModalInitialStage] = useState<SimulationStage>('request');
  const [dashboardData, setDashboardData] = useState<any>(null);
  const [isOnline, setIsOnline] = useState<boolean>(false);
  const [dutyHydrated, setDutyHydrated] = useState<boolean>(false);
  const userToggledDutyRef = useRef<boolean>(false);
  const [isTogglingDuty, setIsTogglingDuty] = useState<boolean>(false);
  const [onlineSecondsToday, setOnlineSecondsToday] = useState<number>(0);
  const [progressModalVisible, setProgressModalVisible] = useState<boolean>(false);
  const [customGoal, setCustomGoal] = useState<number>(2000);
  const [driverNotice, setDriverNotice] = useState<string | null>(null);
  const [activeOffer, setActiveOffer] = useState<IncomingRideOffer | null>(null);
  const [activeRideDbId, setActiveRideDbId] = useState<string | null>(null);
  const [activeRideCustomer, setActiveRideCustomer] = useState<{
    name?: string;
    phone?: string;
    avatar?: string | null;
    rating?: number;
    totalTrips?: number;
  } | null>(null);
  const [driverCoordsState, setDriverCoordsState] = useState<{ lat: number; lng: number } | null>(null);
  const [recenterTrigger, setRecenterTrigger] = useState<number>(0);
  const [availableRides, setAvailableRides] = useState<AvailableRideItem[]>([]);
  const [completionToast, setCompletionToast] = useState<string | null>(null);

  const todayNet = dashboardData?.stats?.todayNet ?? (
    dashboardData?.stats?.todayEarnings ? parseFloat(String(dashboardData.stats.todayEarnings).replace(/[^0-9.]/g, '')) || 0 : 0
  );
  const targetEarnings = customGoal || dashboardData?.stats?.dailyTarget?.targetEarnings || 2000;
  const progressPercent = Math.min(100, Math.round((todayNet / targetEarnings) * 100));
  const remainingAmount = Math.max(0, targetEarnings - todayNet);
  const completedTrips = dashboardData?.stats?.completedTrips ?? 0;
  const onlineHours = useMemo(() => {
    const secs = Math.max(0, Math.floor(onlineSecondsToday));
    if (secs === 0) return dashboardData?.stats?.onlineHours || '0 min';
    if (secs < 60) return `${secs}s`;
    const mins = Math.floor(secs / 60);
    if (mins < 60) return `${mins} min`;
    return `${(secs / 3600).toFixed(1)} hrs`;
  }, [onlineSecondsToday, dashboardData?.stats?.onlineHours]);

  const loadDashboard = useCallback(async () => {
    const res = await apiGet<any>('/driver/dashboard/', null);
    if (res.data) {
      setDashboardData(res.data);
      if (typeof res.data?.stats?.onlineSecondsToday === 'number') {
        setOnlineSecondsToday(res.data.stats.onlineSecondsToday);
      }
      if (typeof res.data?.driver?.isOnline === 'boolean') {
        setIsOnline(res.data.driver.isOnline);
      }
      if (
        !driverCoordsRef.current &&
        typeof res.data?.currentLocation?.latitude === 'number' &&
        typeof res.data?.currentLocation?.longitude === 'number'
      ) {
        const loc = {
          lat: res.data.currentLocation.latitude,
          lng: res.data.currentLocation.longitude,
        };
        setDriverCoordsState((prev) => prev || loc);
      }
    }
  }, []);

  const loadAvailableRidesPreview = useCallback(async () => {
    const coords = driverCoordsRef.current;
    const res = await fetchAvailableRides(coords?.latitude, coords?.longitude);
    if (res.data && Array.isArray(res.data.rides)) {
      setAvailableRides(res.data.rides);
    }
  }, []);

  useEffect(() => {
    let isMounted = true;
    apiGet<any>('/driver/dashboard/', null)
      .then((res) => {
        if (!isMounted || !res.data) return;
        setDashboardData(res.data);
        if (res.data?.isDriver === false && !promptedRegistrationRef.current) {
          promptedRegistrationRef.current = true;
          openDriverRegistration();
        }
        if (typeof res.data?.stats?.onlineSecondsToday === 'number') {
          setOnlineSecondsToday(res.data.stats.onlineSecondsToday);
        }
        if (!userToggledDutyRef.current && typeof res.data?.driver?.isOnline === 'boolean') {
          setIsOnline(res.data.driver.isOnline);
        }
        if (
          typeof res.data?.currentLocation?.latitude === 'number' &&
          typeof res.data?.currentLocation?.longitude === 'number'
        ) {
          setDriverCoordsState((prev) =>
            prev || {
              lat: res.data.currentLocation.latitude,
              lng: res.data.currentLocation.longitude,
            },
          );
        }
      })
      .finally(() => {
        if (isMounted) {
          setDutyHydrated(true);
        }
      });
    return () => { isMounted = false; };
  }, []);

  // Hydrate in-flight active ride on mount ONLY if assigned to this driver
  useEffect(() => {
    if (!user?.id || initialActiveRide) return;
    let isMounted = true;
    fetchActiveRide().then((res) => {
      if (!isMounted) return;
      const ride = res.data?.activeRide;
      if (!ride) return;

      const status = String(ride.status || '').toUpperCase();
      const allowedStatuses = ['ACCEPTED', 'DRIVER_ARRIVED', 'IN_PROGRESS'];
      if (!allowedStatuses.includes(status)) return;
      if (!ride.driver?.id || ride.driver.id !== user.id) return;

      const stageMap: Record<string, SimulationStage> = {
        ACCEPTED: 'arriving',
        DRIVER_ARRIVED: 'arrived',
        IN_PROGRESS: 'on_trip',
      };
      const grossFare = Number(ride.fare ?? 120);
      const driverNet = Number(
        ride.driverNetEarnings ?? Math.round(grossFare * 0.85 * 100) / 100,
      );

      setActiveRideDbId(ride.dbId);
      setActiveOffer({
        rideId: ride.dbId,
        displayId: ride.id,
        pickup: ride.pickup,
        destination: ride.destination,
        fare: grossFare,
        grossFare,
        driverNetEarnings: driverNet,
        category: ride.vehicle?.category || 'auto',
        distanceKm: Number(ride.distanceKm ?? 3.5),
        durationMins: Number(ride.durationMinutes ?? 8),
        paymentMethod: ride.paymentMethod || 'CASH',
        customerName: ride.customer?.name,
        customerAvatar: ride.customer?.avatar,
      });
      setActiveRideCustomer(ride.customer || null);
      setModalInitialStage(stageMap[status] || 'arriving');
      setShowIncomingModal(true);
      telemetrySocket.joinRide(ride.dbId, 'driver');
    }).catch(() => {});

    return () => { isMounted = false; };
  }, [user?.id, initialActiveRide]);

  // Handle ride accepted from DriverTripsPage via DriverNavigator
  useEffect(() => {
    if (!initialActiveRide) return;
    setActiveRideDbId(initialActiveRide.dbId);
    setActiveOffer({
      rideId: initialActiveRide.dbId,
      displayId: initialActiveRide.rideId,
      pickup: initialActiveRide.pickup,
      destination: initialActiveRide.destination,
      fare: initialActiveRide.fare,
      grossFare: initialActiveRide.fare,
      driverNetEarnings: initialActiveRide.driverEarnings,
      distanceToCustomerKm: initialActiveRide.distanceToCustomerKm ?? undefined,
      category: initialActiveRide.category || 'auto',
      distanceKm: initialActiveRide.distanceKm,
      durationMins: initialActiveRide.durationMins,
      paymentMethod: initialActiveRide.paymentMethod || 'CASH',
      customerName: initialActiveRide.customer?.name,
      customerAvatar: initialActiveRide.customer?.avatar,
    });
    setActiveRideCustomer(initialActiveRide.customer || null);
    setModalInitialStage('arriving');
    setShowIncomingModal(true);
    telemetrySocket.joinRide(initialActiveRide.dbId, 'driver');
    onClearInitialActiveRide?.();
  }, [initialActiveRide, onClearInitialActiveRide]);

  useEffect(() => {
    if (!isOnline) return;
    const timer = setInterval(() => {
      setOnlineSecondsToday((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [isOnline]);

  const handleToggleDuty = async () => {
    if (isTogglingDuty) return;
    if (dashboardData?.accountStatus === 'SUSPENDED' || dashboardData?.accountStatus === 'DEACTIVATED') {
      Alert.alert(
        dashboardData.accountStatus === 'DEACTIVATED' ? 'Account Deactivated' : 'Account Suspended',
        dashboardData.suspensionReason || 'Your driver account has been restricted by Tazki Admin.',
      );
      return;
    }
    if (dashboardData && dashboardData.isDriver === false) {
      setRegistrationPromptVisible(true);
      return;
    }
    userToggledDutyRef.current = true;
    setDutyHydrated(true);
    setIsTogglingDuty(true);
    try {
      const res = await toggleDriverDutyApi();
      if (!res.fromDb || res.error || !res.data || typeof res.data.isOnline !== 'boolean') {
        const errMsg = String(res.error || '');
        if (errMsg.toLowerCase().includes('register') || errMsg.toLowerCase().includes('driver profile')) {
          setRegistrationPromptVisible(true);
          return;
        }
        Alert.alert(
          'Duty Status Unavailable',
          res.error || 'Could not update duty status. Please try again.',
        );
        return;
      }
      setIsOnline(res.data.isOnline);
      if (typeof res.data.onlineSecondsToday === 'number') {
        setOnlineSecondsToday(res.data.onlineSecondsToday);
      }
      if (!res.data.isOnline) {
        setAvailableRides([]);
      } else {
        loadAvailableRidesPreview();
      }
    } catch {
      Alert.alert('Duty Status Error', 'Network error while updating duty status.');
    } finally {
      setIsTogglingDuty(false);
    }
  };

  const activeRideDbIdRef = useRef(activeRideDbId);
  activeRideDbIdRef.current = activeRideDbId;
  const showIncomingModalRef = useRef(showIncomingModal);
  showIncomingModalRef.current = showIncomingModal;
  const vehicleCategoryRef = useRef(
    dashboardData?.vehicle?.categoryCode?.toLowerCase?.() ||
    dashboardData?.vehicle?.category?.toLowerCase?.() ||
    'auto'
  );
  vehicleCategoryRef.current =
    dashboardData?.vehicle?.categoryCode?.toLowerCase?.() ||
    dashboardData?.vehicle?.category?.toLowerCase?.() ||
    'auto';
  const declinedRideIdsRef = useRef<Set<string>>(new Set());

  // Register driver on telemetry socket when online & listen for real ride offers + taken events
  useEffect(() => {
    const driverId = user?.id;
    if (!driverId || !dutyHydrated) return;

    if (!isOnline) {
      telemetrySocket.sendDriverOffline(driverId);
      stopDriverBackgroundLocation().catch(() => {});
      setAvailableRides([]);
      return;
    }

    const vehicleCategory =
      dashboardData?.vehicle?.categoryCode?.toLowerCase?.() ||
      dashboardData?.vehicle?.category?.toLowerCase?.() ||
      'auto';
    telemetrySocket.registerDriver(driverId, vehicleCategory, !activeRideDbIdRef.current);
    startDriverBackgroundLocation({
      driverId,
      rideId: activeRideDbIdRef.current,
      vehicleType: vehicleCategory.includes('bike') ? 'bike' : (vehicleCategory.includes('car') || vehicleCategory.includes('ride') || vehicleCategory.includes('pink')) ? 'car' : 'auto',
    }).catch(() => {});

    loadAvailableRidesPreview();

    const unsubscribeOffer = telemetrySocket.onIncomingRideOffer((offer: IncomingRideOffer) => {
      const driverKey = normalizeServiceKey(vehicleCategoryRef.current);
      const offerKey = normalizeServiceKey(offer.category);
      if (driverKey && offerKey && driverKey !== offerKey) {
        return;
      }
      const grossFare = Number(offer.grossFare ?? offer.fare ?? 0);
      const netEarnings = Number(
        offer.driverNetEarnings ?? Math.round(grossFare * 0.85 * 100) / 100,
      );
      setAvailableRides((prev) => {
        const mapped: AvailableRideItem = {
          dbId: offer.rideId,
          rideId: offer.displayId || `KL-TRIP-${String(offer.rideId).slice(0, 6).toUpperCase()}`,
          pickup: offer.pickup,
          destination: offer.destination,
          distanceToCustomerKm:
            typeof offer.distanceToCustomerKm === 'number' ? offer.distanceToCustomerKm : null,
          tripDistanceKm: Number(offer.distanceKm ?? 3.5),
          durationMins: Number(offer.durationMins ?? 8),
          grossFare,
          driverNetEarnings: netEarnings,
          paymentMethod: offer.paymentMethod || 'CASH',
          category: offer.category || 'auto',
          categoryName: offer.category || 'Ride',
          customerName: offer.customerName || 'Passenger',
          customerAvatar: offer.customerAvatar || null,
          createdAt: offer.createdAt || new Date().toISOString(),
        };
        if (prev.some((r) => r.dbId === offer.rideId)) return prev;
        return [mapped, ...prev];
      });

      if (
        declinedRideIdsRef.current.has(offer.rideId) ||
        activeRideDbIdRef.current ||
        showIncomingModalRef.current
      ) {
        return;
      }
      setActiveOffer({
        ...offer,
        grossFare,
        driverNetEarnings: netEarnings,
      });
      setActiveRideCustomer(
        offer.customerName || offer.customerAvatar
          ? { name: offer.customerName, avatar: offer.customerAvatar }
          : null,
      );
      setActiveRideDbId(offer.rideId);
      setModalInitialStage('request');
      setShowIncomingModal(true);
      triggerRideNotification({
        title: 'New Ride Request!',
        body: `${offer.pickup?.title || 'Pickup'} → ${offer.destination?.title || 'Dropoff'} • ₹${Math.round(grossFare)}`,
        data: { rideId: offer.rideId, type: 'NEW_RIDE_OFFER' },
        channelId: 'ride-offers',
      });
    });

    const unsubscribeTaken = telemetrySocket.onRideTaken((payload) => {
      if (!payload?.rideId) return;
      setAvailableRides((prev) => prev.filter((r) => r.dbId !== payload.rideId));
      // If another driver took an unaccepted incoming request modal we were looking at,
      // or the customer cancelled the REQUESTED ride
      if (
        activeRideDbIdRef.current === payload.rideId &&
        showIncomingModalRef.current &&
        (payload.status === 'CANCELLED' || (payload.driverId && payload.driverId !== driverId))
      ) {
        if (payload.status === 'CANCELLED') {
          setDriverNotice('The passenger cancelled the ride request.');
        }
        setShowIncomingModal(false);
        setActiveOffer(null);
        setActiveRideDbId(null);
        setActiveRideCustomer(null);
        setModalInitialStage('request');
      }
    });

    const unsubscribeRideStatus = telemetrySocket.onRideStatusUpdate((update) => {
      if (!update?.rideId || update.rideId !== activeRideDbIdRef.current) return;
      if (update.status === 'CANCELLED') {
        telemetrySocket.leaveRide(update.rideId);
        setShowIncomingModal(false);
        setActiveOffer(null);
        setActiveRideDbId(null);
        setActiveRideCustomer(null);
        setModalInitialStage('request');
        setDriverNotice('This ride was cancelled by the passenger.');
        triggerRideNotification({
          title: 'Ride Cancelled',
          body: 'The passenger cancelled this ride.',
          data: { rideId: update.rideId, type: 'RIDE_CANCELLED' },
          channelId: 'ride-updates',
        });
        loadAvailableRidesPreview();
      }
    });

    const pollTimer = setInterval(async () => {
      loadAvailableRidesPreview();
      if (!showIncomingModalRef.current && !activeRideDbIdRef.current) {
        try {
          const res = await apiGet<any>('/driver/incoming-ride/', null);
          if (res.data?.pendingOffer) {
            const offer = res.data.pendingOffer;
            const offerRideId = offer.dbId;
            if (offerRideId && !declinedRideIdsRef.current.has(offerRideId)) {
              const gross = Number(offer.fare ?? 0);
              setActiveOffer({
                rideId: offerRideId,
                displayId: offer.rideId,
                pickup: offer.pickup,
                destination: offer.destination,
                fare: gross,
                grossFare: gross,
                driverNetEarnings: Math.round(gross * 0.85 * 100) / 100,
                category: offer.category,
                distanceKm: offer.distanceKm,
                durationMins: offer.durationMins,
                paymentMethod: offer.paymentMethod,
                customerName: offer.customerName,
                customerAvatar: offer.customerAvatar,
              });
              setActiveRideCustomer(
                offer.customerName || offer.customerAvatar
                  ? { name: offer.customerName, avatar: offer.customerAvatar }
                  : null,
              );
              setActiveRideDbId(offerRideId);
              setModalInitialStage('request');
              setShowIncomingModal(true);
              triggerRideNotification({
                title: 'New Ride Request!',
                body: `${offer.pickup?.title || 'Pickup'} → ${offer.destination?.title || 'Dropoff'} • ₹${Math.round(gross)}`,
                data: { rideId: offerRideId, type: 'NEW_RIDE_OFFER' },
                channelId: 'ride-offers',
              });
            }
          }
        } catch {}
      }
    }, 5500);

    return () => {
      unsubscribeOffer();
      unsubscribeTaken();
      unsubscribeRideStatus();
      clearInterval(pollTimer);
    };
  }, [isOnline, user?.id, dutyHydrated, dashboardData?.vehicle?.category, loadAvailableRidesPreview]);

  const driverCoordsRef = useRef<{ latitude: number; longitude: number } | null>(null);

  // Continuous real device GPS sharing when driver is Online (and during active rides)
  useEffect(() => {
    const driverId = user?.id;
    if (!isOnline || !driverId) return;

    let locationSub: Location.LocationSubscription | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let lastDbSyncAt = 0;
    let isCancelled = false;

    const publishCoords = (coords: {
      latitude: number;
      longitude: number;
      heading?: number | null;
      speed?: number | null;
      accuracy?: number | null;
    }) => {
      const { latitude, longitude, heading, speed, accuracy } = coords;
      driverCoordsRef.current = { latitude, longitude };
      setDriverCoordsState({ lat: latitude, lng: longitude });
      const vehicleCategory = vehicleCategoryRef.current;
      const currentRideId = activeRideDbIdRef.current;

      telemetrySocket.sendDriverPing({
        driverId,
        rideId: currentRideId || undefined,
        latitude,
        longitude,
        bearing: typeof heading === 'number' && heading >= 0 ? heading : 0,
        speed: typeof speed === 'number' && speed >= 0 ? Math.round(speed * 3.6) : 0,
        category: vehicleCategory,
        isAvailable: !currentRideId,
      });

      const now = Date.now();
      if (now - lastDbSyncAt >= 10000) {
        lastDbSyncAt = now;
        updateDriverLocation(latitude, longitude, accuracy ?? 10).catch(() => {});
      }
    };

    const seedFallbackCoords = () => {
      if (isCancelled || driverCoordsRef.current) return;
      const fallbackLat =
        typeof dashboardData?.currentLocation?.latitude === 'number'
          ? dashboardData.currentLocation.latitude
          : 10.0538;
      const fallbackLng =
        typeof dashboardData?.currentLocation?.longitude === 'number'
          ? dashboardData.currentLocation.longitude
          : 76.6192;
      publishCoords({ latitude: fallbackLat, longitude: fallbackLng, accuracy: 25 });
    };

    heartbeatTimer = setInterval(() => {
      if (!isCancelled && driverCoordsRef.current) {
        publishCoords({
          latitude: driverCoordsRef.current.latitude,
          longitude: driverCoordsRef.current.longitude,
        });
      }
    }, 5000);

    (async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== 'granted' || isCancelled) {
          seedFallbackCoords();
          return;
        }
        const initial = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
        if (!isCancelled) {
          publishCoords(initial.coords);
        }
        locationSub = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.High,
            timeInterval: 3000,
            distanceInterval: 10,
          },
          (loc) => {
            if (!isCancelled) {
              publishCoords(loc.coords);
            }
          },
        );
      } catch (err) {
        console.warn('[DriverHomePage] GPS watch error:', err);
        seedFallbackCoords();
      }
    })();

    return () => {
      isCancelled = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
      if (locationSub) {
        locationSub.remove();
      }
    };
  }, [isOnline, user?.id]);

  // Auto-dismiss trip completion toast after 6 seconds
  useEffect(() => {
    if (!completionToast) return;
    const timer = setTimeout(() => {
      setCompletionToast(null);
    }, 6000);
    return () => clearTimeout(timer);
  }, [completionToast]);

  const handleTabSelect = (tabId: string) => {
    setInternalTab(tabId);
    if (onNavigateTab) {
      onNavigateTab(tabId);
    }
  };

  const handleAcceptRide = async (): Promise<boolean> => {
    if (!activeRideDbId) return false;
    try {
      const res = await acceptRide(activeRideDbId);
      if (!res.fromDb || res.error || !res.data?.success) {
        Alert.alert('Ride Unavailable', res.error || 'Could not accept ride.');
        setShowIncomingModal(false);
        setActiveOffer(null);
        setActiveRideDbId(null);
        setActiveRideCustomer(null);
        setModalInitialStage('request');
        loadAvailableRidesPreview();
        return false;
      }

      const d = res.data;
      setModalInitialStage('arriving');
      if (user?.id) {
        const coords = driverCoordsRef.current || {
          latitude:
            typeof d.pickup?.lat === 'number' ? d.pickup.lat + 0.004 : 10.0538,
          longitude:
            typeof d.pickup?.lng === 'number' ? d.pickup.lng + 0.004 : 76.6192,
        };
        if (!driverCoordsRef.current) {
          driverCoordsRef.current = coords;
          setDriverCoordsState({ lat: coords.latitude, lng: coords.longitude });
        }
        updateDriverLocation(coords.latitude, coords.longitude, 10).catch(() => {});
        telemetrySocket.sendDriverPing({
          driverId: user.id,
          rideId: d.dbId || activeRideDbId,
          latitude: coords.latitude,
          longitude: coords.longitude,
          bearing: 0,
          speed: 0,
          category: vehicleCategoryRef.current,
          isAvailable: false,
        });
      }
      if (d.pickup || d.destination || d.fare || d.driverEarnings) {
        setActiveOffer((prev) => ({
          rideId: d.dbId || activeRideDbId,
          displayId: d.rideId || prev?.displayId,
          pickup: d.pickup || prev?.pickup || { title: 'Pickup', address: '', lat: 10.0538, lng: 76.6192 },
          destination: d.destination || prev?.destination || { title: 'Dropoff', address: '', lat: 10.027, lng: 76.308 },
          fare: Number(d.fare ?? prev?.fare ?? 120),
          grossFare: Number(d.fare ?? prev?.grossFare ?? prev?.fare ?? 120),
          driverNetEarnings: Number(
            d.driverEarnings ?? prev?.driverNetEarnings ?? Math.round((d.fare ?? prev?.fare ?? 120) * 0.85 * 100) / 100,
          ),
          distanceToCustomerKm: prev?.distanceToCustomerKm,
          category: prev?.category || 'auto',
          distanceKm: Number(d.distanceKm ?? prev?.distanceKm ?? 3.5),
          durationMins: Number(d.durationMins ?? prev?.durationMins ?? 8),
          paymentMethod: d.paymentMethod || prev?.paymentMethod || 'CASH',
          customerName: d.customer?.name || prev?.customerName,
          customerAvatar: d.customer?.avatar || prev?.customerAvatar,
        }));
      }
      if (d.customer) {
        setActiveRideCustomer(d.customer);
      }

      telemetrySocket.joinRide(activeRideDbId, 'driver');
      telemetrySocket.acceptRideOffer(
        activeRideDbId,
        user?.id || 'driver_default',
        user?.name || 'Driver',
        d.driver,
      );
      setAvailableRides((prev) => prev.filter((r) => r.dbId !== activeRideDbId));
      return true;
    } catch {
      Alert.alert('Error', 'Failed to accept ride. Please try again.');
      return false;
    }
  };

  const handleDeclineRide = async () => {
    if (activeRideDbId) {
      declinedRideIdsRef.current.add(activeRideDbId);
      try {
        await rejectRide(activeRideDbId);
      } catch {}
      telemetrySocket.declineRideOffer(activeRideDbId, user?.id || 'driver_default');
    }
    setShowIncomingModal(false);
    setActiveOffer(null);
    setActiveRideDbId(null);
    setActiveRideCustomer(null);
    setModalInitialStage('request');
  };

  const handleCancelActiveRide = async () => {
    if (activeRideDbId) {
      try {
        await cancelRide(activeRideDbId, 'Cancelled by driver');
      } catch {}
      telemetrySocket.declineRideOffer(activeRideDbId, user?.id || 'driver_default');
    }
    setShowIncomingModal(false);
    setActiveOffer(null);
    setActiveRideDbId(null);
    setActiveRideCustomer(null);
    setModalInitialStage('request');
  };

  const handleArrivedAtPickup = async (): Promise<boolean | string> => {
    if (!activeRideDbId) return true;
    try {
      const res = await updateRideStatus(activeRideDbId, { status: 'DRIVER_ARRIVED' });
      if (!res.fromDb || res.error) {
        const errorMsg = res.error || 'Could not update arrival status. Please try again.';
        if (Platform.OS !== 'web') {
          Alert.alert('Arrival Update Failed', errorMsg);
        }
        return errorMsg;
      }
      setModalInitialStage('arrived');
      return true;
    } catch {
      const errorMsg = 'Could not update arrival status. Please try again.';
      if (Platform.OS !== 'web') {
        Alert.alert('Error', errorMsg);
      }
      return errorMsg;
    }
  };

  const handleStartTrip = async (pin: string): Promise<boolean | string> => {
    if (!activeRideDbId) return true;
    try {
      const res = await updateRideStatus(activeRideDbId, { status: 'IN_PROGRESS', pin });
      if (!res.fromDb || res.error) {
        const errorMsg =
          res.error || 'Invalid Pickup OTP. Please enter the 4-digit PIN shown on the passenger app.';
        if (Platform.OS !== 'web') {
          Alert.alert('Invalid Pickup OTP', errorMsg);
        }
        return errorMsg;
      }
      setModalInitialStage('on_trip');
      return true;
    } catch {
      const errorMsg = 'Could not verify Pickup OTP. Please try again.';
      if (Platform.OS !== 'web') {
        Alert.alert('Error', errorMsg);
      }
      return errorMsg;
    }
  };

  const handleEndTrip = async (arrivalPin: string): Promise<boolean | string> => {
    if (!activeRideDbId) return true;
    try {
      const res = await updateRideStatus(activeRideDbId, {
        status: 'COMPLETED',
        arrival_pin: arrivalPin,
        distance_km: activeOffer?.distanceKm,
        duration_minutes: activeOffer?.durationMins,
      });
      if (!res.fromDb || res.error) {
        const errorMsg =
          res.error || 'Invalid Arrival OTP. Please enter the 4-digit Arrival OTP shown on the passenger app.';
        if (Platform.OS !== 'web') {
          Alert.alert('Invalid Arrival OTP', errorMsg);
        }
        return errorMsg;
      }
      setModalInitialStage('completed');
      return true;
    } catch {
      const errorMsg = 'Could not complete ride. Please verify the Arrival OTP.';
      if (Platform.OS !== 'web') {
        Alert.alert('Error', errorMsg);
      }
      return errorMsg;
    }
  };

  const handleCompleteRide = async () => {
    const grossFare = Number(activeOffer?.grossFare ?? activeOffer?.fare ?? 0);
    const creditedEarnings = Number(
      activeOffer?.driverNetEarnings ?? Math.round(grossFare * 0.85 * 100) / 100,
    );
    const formattedCredited = Number.isInteger(creditedEarnings)
      ? String(creditedEarnings)
      : creditedEarnings.toFixed(2).replace(/\.00$/, '');
    if (user?.id && activeRideDbId) {
      telemetrySocket.completeRide(user.id, activeRideDbId);
      telemetrySocket.leaveRide(activeRideDbId);
    }
    setShowIncomingModal(false);
    setActiveOffer(null);
    setActiveRideDbId(null);
    setActiveRideCustomer(null);
    setModalInitialStage('request');
    loadDashboard();
    loadAvailableRidesPreview();
    setCompletionToast(
      `Trip Completed! ₹${formattedCredited} (85% net) credited to today's earnings`,
    );
  };

  const emergency = useEmergency(activeRideDbId);
  const actions = useDriverActions();
  const showAreas = () => actions.open('High Demand Areas');
  const [satellite, setSatellite] = useState(false);

  // Dimensions for collapsible bottom drawer
  const bottomBarHeight = 60 + insets.bottom;
  const mapOffsetY = insets.top + 105;
  const drawerExpandedTop = insets.top + 280;

  return (
    <View style={styles.root}>
      {/* ── 1. Full Screen Kerala Map Background (Highway 85, River, MACE Pin) ── */}
      <View style={StyleSheet.absoluteFill}>
        <KeralaMapBackground
          variant="driver"
          height={screenHeight}
          offsetY={mapOffsetY}
          showVehicles={false}
          driverCoords={driverCoordsState}
          pickupCoords={driverCoordsState}
          recenterTrigger={actions.recenter}
          onLocatePress={() => actions.locate(setDriverCoordsState)}
          satellite={satellite}
          onLayersPress={() => setSatellite(value => !value)}
          onNavigatePress={showAreas}
        />
      </View>

      {/* ── 2. Top Header Bar & Floating Dark Duty Capsule Pill ── */}
      <SafeAreaView edges={['top']} style={styles.safeHeaderArea} pointerEvents="box-none">
        {/* Top Header Bar */}
        <View style={styles.headerBar}>
          {/* Left Menu Button */}
          <TouchableOpacity
            style={styles.headerIconButton}
            onPress={() => setIsMenuOpen(true)}
            activeOpacity={0.7}
          >
            <Icon library="Ionicons" name="menu-outline" size={26} color={Colors.textPrimary} />
          </TouchableOpacity>

          {/* App name & Subtitle */}
          <View style={styles.brandTitleCenter}>
            <View style={styles.titleRow}>
              <Typography variant="h3" weight="bold" color={Colors.primary}>
                Tazki
              </Typography>
            </View>
            <Typography variant="xs" weight="medium" color={Colors.textSecondary}>
              Driver
            </Typography>
          </View>

          {/* Right Notification Bell & Quick Rider Switch */}
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <TouchableOpacity
              style={styles.riderTogglePill}
              onPress={toggleRole}
              activeOpacity={0.8}
            >
              <Icon library="Ionicons" name="person" size={13} color={Colors.primary} />
              <Typography variant="xs" weight="bold" color={Colors.primary} style={{ marginLeft: 4 }}>
                Rider
              </Typography>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.headerIconButton}
              onPress={() => {
                setDriverNotifModalVisible(true);
                apiGet<{ notifications: Array<{ id: string; type: string; title: string; body: string; badge?: string }> }>(
                  '/notifications/promos/?role=DRIVER',
                  { notifications: [] }
                )
                  .then((res) => {
                    if (res.data?.notifications) {
                      setDriverNotifications(
                        res.data.notifications.filter((n) => !dismissedDriverNotifIds.includes(n.id))
                      );
                    }
                  })
                  .catch(() => {});
              }}
              activeOpacity={0.7}
            >
              <Icon library="Ionicons" name="notifications-outline" size={24} color={Colors.textPrimary} />
              {driverNotifications.length > 0 && <View style={styles.bellDot} />}
            </TouchableOpacity>
          </View>
        </View>

        {/* Floating Dark Green Duty Capsule Pill */}
        <View style={styles.floatingBannerWrapper}>
          <DriverHeroCarBanner
            isOnline={isOnline}
            onToggleDuty={handleToggleDuty}
            busy={isTogglingDuty || !dutyHydrated}
            variant="floating-dark"
          />
        </View>

        {/* Trip Completion Confirmation Toast (visible on Web & Native) */}
        {completionToast && (
          <View style={styles.completionToastBanner}>
            <View style={styles.completionToastLeft}>
              <View style={styles.completionToastIcon}>
                <Icon library="Ionicons" name="checkmark-circle" size={18} color="#FFFFFF" />
              </View>
              <Typography variant="caption" weight="bold" color="#FFFFFF" style={{ flex: 1 }}>
                {completionToast}
              </Typography>
            </View>
            <TouchableOpacity
              onPress={() => setCompletionToast(null)}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityLabel="Dismiss trip completion notice"
            >
              <Icon library="Ionicons" name="close" size={18} color="#DCFCE7" />
            </TouchableOpacity>
          </View>
        )}

        {/* Resume Active Ride Floating Banner (shown when active ride modal is minimized) */}
        {activeRideDbId && !showIncomingModal && (
          <TouchableOpacity
            style={styles.resumeRideBanner}
            activeOpacity={0.88}
            onPress={() => setShowIncomingModal(true)}
          >
            <View style={styles.resumeRideLeft}>
              <View style={styles.resumePulseDot} />
              <View style={{ flex: 1 }}>
                <Typography variant="body2" weight="bold" color={Colors.white}>
                  Resume Active Ride
                </Typography>
                <Typography variant="xs" color="rgba(255,255,255,0.85)" numberOfLines={1}>
                  {activeOffer?.pickup?.title || 'Pickup'} → {activeOffer?.destination?.title || 'Dropoff'}
                </Typography>
              </View>
            </View>
            <View style={styles.resumeRideCta}>
              <Typography variant="xs" weight="bold" color="#0F4A2B">
                Open
              </Typography>
              <Icon library="Ionicons" name="chevron-forward" size={14} color="#0F4A2B" />
            </View>
          </TouchableOpacity>
        )}
      </SafeAreaView>

      {/* ── 3. Collapsible Bottom Drawer (Pull down to view full map) ── */}
      <BottomSheet
        variant="drawer"
        expandedTop={drawerExpandedTop}
        bottomOffset={bottomBarHeight}
        collapsedPeekHeight={48}
        showHandle={true}
        style={styles.drawerCard}
      >
        <ScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.drawerScrollContent}
          bounces={false}
        >
          {/* ── Suspended / Deactivated Account Banner (Admin Action Reflection) ── */}
          {(dashboardData?.accountStatus === 'SUSPENDED' || dashboardData?.accountStatus === 'DEACTIVATED') && (
            <View
              style={{
                backgroundColor: '#FEF2F2',
                borderWidth: 1,
                borderColor: '#FECACA',
                borderRadius: 14,
                padding: 14,
                marginBottom: 12,
                flexDirection: 'row',
                alignItems: 'flex-start',
              }}
            >
              <Icon library="Ionicons" name="ban-outline" size={22} color="#DC2626" />
              <View style={{ flex: 1, marginLeft: 10 }}>
                <Typography variant="body2" weight="bold" color="#991B1B">
                  {dashboardData.accountStatus === 'DEACTIVATED'
                    ? 'Driver Account Deactivated'
                    : 'Driver Account Suspended'}
                </Typography>
                <Typography variant="caption" color="#B91C1C" style={{ marginTop: 2 }}>
                  {dashboardData.suspensionReason ||
                    'Your account has been restricted by Admin due to passenger complaints. You cannot go online.'}
                </Typography>
              </View>
            </View>
          )}

          {/* ── Resume Active Ride Banner (when modal is minimized) ── */}
          {activeRideDbId && !showIncomingModal && (
            <TouchableOpacity
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                backgroundColor: '#0F4A2B',
                borderRadius: 14,
                paddingHorizontal: 14,
                paddingVertical: 12,
                marginBottom: 12,
              }}
              activeOpacity={0.85}
              onPress={() => setShowIncomingModal(true)}
            >
              <Icon library="Ionicons" name="navigate-circle" size={22} color="#FFFFFF" />
              <View style={{ flex: 1, marginLeft: 10 }}>
                <Typography variant="body2" weight="bold" color="#FFFFFF">
                  Active Ride in Progress
                </Typography>
                <Typography variant="xs" color="rgba(255,255,255,0.85)">
                  Tap to return to navigation, OTP & map controls
                </Typography>
              </View>
              <Icon library="Ionicons" name="chevron-forward" size={18} color="#FFFFFF" />
            </TouchableOpacity>
          )}

          {/* ── Available Rides Nearby Quick-Access Card ── */}
          <TouchableOpacity
            style={[styles.availableRidesBanner, { backgroundColor: colors.mintLight, borderColor: colors.mintBorder }]}
            activeOpacity={0.85}
            onPress={() => handleTabSelect('bookings')}
          >
            <View style={[styles.availableRidesIconBox, { backgroundColor: colors.mint }]}>
              <Icon library="Ionicons" name="flash" size={22} color={colors.primary} />
            </View>
            <View style={{ flex: 1, marginRight: 8 }}>
              <View style={styles.availableRidesTitleRow}>
                <Typography variant="body1" weight="bold" color={colors.textPrimary}>
                  Available Rides Nearby
                </Typography>
                <View style={[styles.availableCountPill, { backgroundColor: colors.primary }]}>
                  <Typography variant="xs" weight="bold" color={Colors.white}>
                    {isOnline ? availableRides.length : 0}
                  </Typography>
                </View>
              </View>
              {!isOnline ? (
                <Typography variant="caption" color={colors.textSecondary} style={{ marginTop: 2 }}>
                  Go Online to receive and browse live ride requests
                </Typography>
              ) : availableRides.length > 0 ? (
                <Typography variant="caption" color={colors.primary} weight="semiBold" numberOfLines={2} style={{ marginTop: 2 }}>
                  {availableRides[0].pickup?.title || 'Pickup'} → {availableRides[0].destination?.title || 'Dropoff'} •{' '}
                  {availableRides[0].distanceToCustomerKm !== null && availableRides[0].distanceToCustomerKm !== undefined
                    ? `${Number(availableRides[0].distanceToCustomerKm).toFixed(1)} km to pickup • `
                    : ''}
                  {`${Number(availableRides[0].tripDistanceKm ?? 0).toFixed(1)} km trip • `}
                  Earn ₹{Math.round(availableRides[0].driverNetEarnings || 0)} (85%)
                </Typography>
              ) : (
                <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                  Tap to open live Available Rides feed
                </Typography>
              )}
            </View>
            <View style={styles.viewFeedPill}>
              <Typography variant="xs" weight="bold" color="#166534">
                View Feed
              </Typography>
              <Icon library="Ionicons" name="chevron-forward" size={14} color="#166534" style={{ marginLeft: 2 }} />
            </View>
          </TouchableOpacity>

          {/* ── Vehicle Card (Real Database Active Vehicle) ── */}
          <TouchableOpacity
            style={styles.vehicleCard}
            activeOpacity={0.85}
            onPress={onNavigateVehicleDetails}
          >
            <View style={styles.carImageContainer}>
              <ShimmerImage
                source={getDriverVehicleThumbnail(
                  dashboardData?.vehicle?.category,
                  dashboardData?.vehicle?.model,
                )}
                style={styles.vehicleThumb}
                resizeMode="contain"
                fallbackIconName="car-sport"
              />
            </View>

            <View style={styles.vehicleInfoCol}>
              <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                {dashboardData?.vehicle?.model || 'No Active Vehicle'}
              </Typography>
              <Typography variant="body2" weight="medium" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                {dashboardData?.vehicle?.plate || 'Tap to Register Vehicle'}
              </Typography>
              <View style={styles.sedanBadge}>
                <Typography variant="xs" weight="bold" color="#166534">
                  {dashboardData?.vehicle?.category || 'Taxi / Auto'}
                </Typography>
              </View>
            </View>

            <Icon library="Ionicons" name="chevron-forward" size={22} color="#16A34A" />
          </TouchableOpacity>

          {/* ── Summary 3-Column Card (Real Live Stats) ── */}
          <Card style={styles.summaryCard}>
            {/* Column 1: Trips today */}
            <View style={styles.summaryCol}>
              <Icon library="Ionicons" name="car-sport" size={22} color="#10B981" />
              <Typography variant="h2" weight="bold" color={Colors.textPrimary} style={{ marginTop: 4 }}>
                {dashboardData?.stats?.completedTrips ?? 0}
              </Typography>
              <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                Trips today
              </Typography>
            </View>

            <Divider orientation="vertical" style={styles.summaryDivider} />

            {/* Column 2: Earnings today */}
            <View style={styles.summaryCol}>
              <View style={styles.rupeeCircle}>
                <Typography variant="xs" weight="bold" color={Colors.white}>
                  ₹
                </Typography>
              </View>
              <Typography variant="h2" weight="bold" color={Colors.textPrimary} style={{ marginTop: 4 }}>
                {dashboardData?.stats?.todayEarnings ?? '₹0'}
              </Typography>
              <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                Earnings today
              </Typography>
            </View>

            <Divider orientation="vertical" style={styles.summaryDivider} />

            {/* Column 3: Rating */}
            <View style={styles.summaryCol}>
              <Icon library="Ionicons" name="star" size={22} color="#10B981" />
              <Typography variant="h2" weight="bold" color={Colors.textPrimary} style={{ marginTop: 4 }}>
                {dashboardData?.driver?.rating ? Number(dashboardData.driver.rating).toFixed(1) : '—'}
              </Typography>
              <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                Rating
              </Typography>
            </View>
          </Card>

          <TouchableOpacity
            style={styles.highDemandCard}
            accessibilityRole="button"
            accessibilityLabel="High Demand Areas in Ernakulam"
            onPress={showAreas}
          >
            <View style={styles.chartIconContainer}>
              <Icon library="Ionicons" name="stats-chart" size={22} color="#166534" />
            </View>

            <View style={styles.highDemandTextCol}>
              <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                High Demand Areas
              </Typography>
              <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                Ernakulam · Suggested pickup points
              </Typography>
            </View>

            <Icon library="Ionicons" name="chevron-forward" size={Spacing.lg} color={Colors.primary} />
          </TouchableOpacity>

          {/* ── Today's Progress Section (Real Dynamic Stats) ── */}
          <View style={styles.sectionHeaderRow}>
            <Typography variant="h4" weight="bold" color={Colors.textPrimary}>
              Today's Progress
            </Typography>
            <TouchableOpacity
              onPress={() => setProgressModalVisible(true)}
              style={styles.viewDetailsRow}
            >
              <Typography variant="body2" weight="bold" color={Colors.primary}>
                View details
              </Typography>
              <Icon library="Ionicons" name="chevron-forward" size={16} color={Colors.primary} style={{ marginLeft: 2 }} />
            </TouchableOpacity>
          </View>

          <TouchableOpacity activeOpacity={0.9} onPress={() => setProgressModalVisible(true)}>
            <Card style={styles.progressCard}>
              <View style={styles.progressTopRow}>
                <View style={styles.targetIconCircle}>
                  <Icon library="Ionicons" name="checkmark-circle-outline" size={24} color="#0F4A2B" />
                </View>
                <View style={{ marginLeft: Spacing.md, flex: 1 }}>
                  <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
                    ₹{Math.round(todayNet).toLocaleString('en-IN')}{' '}
                    <Typography variant="h3" weight="regular" color={Colors.textSecondary}>
                      / ₹{targetEarnings.toLocaleString('en-IN')}
                    </Typography>
                  </Typography>
                  <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                    Earnings goal ({completedTrips} trips completed)
                  </Typography>
                </View>
              </View>

              <View style={styles.progressBarWrapper}>
                <View style={styles.progressTrack}>
                  <View style={[styles.progressFill, { width: `${progressPercent}%` }]} />
                </View>
                <Typography variant="caption" weight="bold" color={Colors.textSecondary} style={styles.progressPercentText}>
                  {progressPercent}%
                </Typography>
              </View>
            </Card>
          </TouchableOpacity>

          {/* ── Quick Actions Section ── */}
          <View style={styles.sectionHeaderRow}>
            <Typography variant="h4" weight="bold" color={Colors.textPrimary}>
              Quick Actions
            </Typography>
          </View>

          <View style={styles.quickActionsRow}>
            {/* 1. Fuel / CNG */}
            <TouchableOpacity
              style={styles.actionCard}
              activeOpacity={0.75}
              accessibilityRole="button"
              accessibilityLabel="Nearby fuel and CNG stations"
              onPress={() => actions.open('Fuel')}
            >
              <Icon library="MaterialIcons" name="local-gas-station" size={28} color="#0F172A" />
              <Typography variant="xs" weight="medium" color={Colors.textSecondary} align="center" style={styles.actionLabel}>
                Fuel / {'\n'}CNG
              </Typography>
            </TouchableOpacity>

            {/* 2. Vehicle Care */}
            <TouchableOpacity
              style={styles.actionCard}
              activeOpacity={0.75}
              accessibilityRole="button"
              accessibilityLabel="Nearby vehicle care"
              onPress={() => actions.open('Workshops')}
            >
              <Icon library="Ionicons" name="car-sport" size={28} color="#0F172A" />
              <Typography variant="xs" weight="medium" color={Colors.textSecondary} align="center" style={styles.actionLabel}>
                Vehicle{'\n'}Care
              </Typography>
            </TouchableOpacity>

            {/* 3. Support */}
            <TouchableOpacity
              style={styles.actionCard}
              activeOpacity={0.75}
              accessibilityRole="button"
              accessibilityLabel="Driver support"
              onPress={() => actions.open('Driver Support')}
            >
              <Icon library="Ionicons" name="headset" size={28} color="#0F172A" />
              <Typography variant="xs" weight="medium" color={Colors.textSecondary} align="center" style={styles.actionLabel}>
                Support
              </Typography>
            </TouchableOpacity>

            {/* 4. SOS */}
            <TouchableOpacity
              style={styles.sosCard}
              activeOpacity={0.75}
              accessibilityRole="button"
              accessibilityLabel="Emergency SOS"
              onPress={emergency.open}
            >
              <View style={styles.sosIconCircle}>
                <Icon library="Ionicons" name="alert" size={20} color={Colors.white} />
              </View>
              <Typography variant="caption" weight="bold" color="#EF4444" align="center" style={styles.sosLabel}>
                SOS
              </Typography>
            </TouchableOpacity>
          </View>
        </ScrollView>
      </BottomSheet>

      {/* ── 4. Bottom Tab Navigation Bar (Home, Earnings, Rides, Profile) ── */}
      <BottomTabBar
        tabs={DRIVER_TABS}
        activeTabId={activeTab}
        onTabPress={handleTabSelect}
        style={styles.bottomTabBar}
      />

      {/* ── Today's Progress Interactive Details Modal ── */}
      <Modal
        visible={progressModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setProgressModalVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <View>
                <Typography variant="h3" weight="bold" color="#0F172A">
                  Today's Progress
                </Typography>
                <Typography variant="xs" color={Colors.textSecondary}>
                  Real-time earnings & daily target
                </Typography>
              </View>
              <TouchableOpacity
                onPress={() => setProgressModalVisible(false)}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              >
                <Icon library="Ionicons" name="close" size={24} color="#64748B" />
              </TouchableOpacity>
            </View>

            <ScrollView showsVerticalScrollIndicator={false}>
              {/* Progress Big Metric Card */}
              <View style={styles.progressDetailBox}>
                <View style={styles.progressMetricHeader}>
                  <Typography variant="caption" weight="semiBold" color="#0F4A2B">
                    DAILY EARNINGS TARGET
                  </Typography>
                  <Badge
                    variant={progressPercent >= 100 ? 'success' : 'info'}
                    label={progressPercent >= 100 ? 'Goal Achieved! 🎉' : `${progressPercent}% Completed`}
                    size="sm"
                  />
                </View>

                <Typography variant="h1" weight="bold" color="#0F172A" style={{ marginTop: 8 }}>
                  ₹{todayNet.toFixed(2)}{' '}
                  <Typography variant="h3" weight="regular" color={Colors.textSecondary}>
                    / ₹{targetEarnings.toLocaleString('en-IN')}
                  </Typography>
                </Typography>

                <View style={[styles.progressBarWrapper, { marginTop: 12 }]}>
                  <View style={styles.progressTrack}>
                    <View style={[styles.progressFill, { width: `${progressPercent}%` }]} />
                  </View>
                </View>

                <Typography variant="caption" color={remainingAmount === 0 ? '#16A34A' : '#64748B'} style={{ marginTop: 6 }}>
                  {remainingAmount === 0
                    ? "Congratulations! You have completed today's earnings target."
                    : `₹${remainingAmount.toFixed(0)} remaining to reach today's target.`}
                </Typography>
              </View>

              {/* 3 Metrics Mini Grid */}
              <View style={styles.metricsGrid}>
                <View style={styles.metricItem}>
                  <Icon library="Ionicons" name="car-sport" size={20} color="#10B981" />
                  <Typography variant="h3" weight="bold" color="#0F172A" style={{ marginTop: 4 }}>
                    {completedTrips}
                  </Typography>
                  <Typography variant="caption" color={Colors.textSecondary}>
                    Completed Rides
                  </Typography>
                </View>

                <View style={styles.metricItem}>
                  <Icon library="Ionicons" name="time-outline" size={20} color="#3B82F6" />
                  <Typography variant="h3" weight="bold" color="#0F172A" style={{ marginTop: 4 }}>
                    {onlineHours}
                  </Typography>
                  <Typography variant="caption" color={Colors.textSecondary}>
                    Hours on Duty
                  </Typography>
                </View>

                <View style={styles.metricItem}>
                  <Icon library="Ionicons" name="trophy-outline" size={20} color="#F59E0B" />
                  <Typography variant="h3" weight="bold" color="#0F172A" style={{ marginTop: 4 }}>
                    ₹250
                  </Typography>
                  <Typography variant="caption" color={Colors.textSecondary}>
                    Daily Bonus
                  </Typography>
                </View>
              </View>

              {/* Daily Target Goal Setter */}
              <View style={{ marginTop: 16 }}>
                <Typography variant="caption" weight="bold" color="#475569" style={{ letterSpacing: 0.5, marginBottom: 8 }}>
                  CUSTOMIZE DAILY GOAL
                </Typography>
                <View style={styles.goalPillsRow}>
                  {[1500, 2000, 2500, 3000].map((goal) => (
                    <TouchableOpacity
                      key={goal}
                      onPress={() => setCustomGoal(goal)}
                      style={[
                        styles.goalPill,
                        targetEarnings === goal && styles.goalPillActive,
                      ]}
                    >
                      <Typography
                        variant="caption"
                        weight="bold"
                        color={targetEarnings === goal ? '#FFFFFF' : '#0F172A'}
                      >
                        ₹{goal.toLocaleString('en-IN')}
                      </Typography>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>

              <View style={{ marginTop: 20 }}>
                <Button
                  label="Done"
                  variant="primary"
                  size="md"
                  fullWidth
                  onPress={() => setProgressModalVisible(false)}
                />
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* ── Incoming & Active Ride Modal (Synced via Telemetry WebSocket & Backend) ── */}
      <RideRequestModal
        visible={showIncomingModal}
        onEmergency={emergency.open}
        emergencySheet={showIncomingModal ? <BottomSheet {...emergency.sheet} /> : null}
        initialStage={modalInitialStage}
        pickup={activeOffer?.pickup?.title || activeOffer?.pickup?.address || 'Pickup Location'}
        pickupSub={activeOffer?.pickup?.address || ''}
        pickupCoords={
          activeOffer?.pickup && typeof activeOffer.pickup.lat === 'number' && typeof activeOffer.pickup.lng === 'number'
            ? { lat: activeOffer.pickup.lat, lng: activeOffer.pickup.lng }
            : null
        }
        dropoff={activeOffer?.destination?.title || activeOffer?.destination?.address || 'Destination'}
        dropoffSub={activeOffer?.destination?.address || ''}
        destinationCoords={
          activeOffer?.destination && typeof activeOffer.destination.lat === 'number' && typeof activeOffer.destination.lng === 'number'
            ? { lat: activeOffer.destination.lat, lng: activeOffer.destination.lng }
            : null
        }
        driverCoords={driverCoordsState}
        distanceKm={activeOffer?.distanceKm || 2.8}
        distanceToCustomerKm={activeOffer?.distanceToCustomerKm}
        estimatedFare={activeOffer?.grossFare ?? activeOffer?.fare ?? 120}
        driverEarnings={
          activeOffer?.driverNetEarnings ??
          Math.round((activeOffer?.grossFare ?? activeOffer?.fare ?? 120) * 0.85 * 100) / 100
        }
        etaMinutes={activeOffer?.durationMins || 0}
        pickupTimeMinutes={activeOffer?.etaMinutes || 0}
        passengerName={activeRideCustomer?.name || activeOffer?.customerName || 'Passenger'}
        passengerAvatar={activeRideCustomer?.avatar || activeOffer?.customerAvatar || undefined}
        passengerPhone={activeRideCustomer?.phone}
        passengerRating={activeRideCustomer?.rating ?? 4.9}
        passengerTrips={activeRideCustomer?.totalTrips ?? 16}
        countdownSeconds={25}
        onAccept={handleAcceptRide}
        onDecline={handleDeclineRide}
        onCancelRide={handleCancelActiveRide}
        onMinimize={() => setShowIncomingModal(false)}
        onArrived={handleArrivedAtPickup}
        onStartTrip={handleStartTrip}
        onEndTrip={handleEndTrip}
        onComplete={handleCompleteRide}
        paymentMethod={activeOffer?.paymentMethod === 'UPI' ? 'UPI' : 'CASH'}
        onConfirmCash={async () => {
          if (!activeRideDbId) {
            return { ok: false, error: 'Missing active ride ID' };
          }
          try {
            const res = await confirmCashCollection(activeRideDbId);
            return {
              ok: Boolean(res?.success),
              paymentMethod: res?.paymentMethod,
            };
          } catch (err: any) {
            return {
              ok: false,
              error: err?.message || 'Could not confirm cash collection',
            };
          }
        }}
      />

      <BottomSheet
        visible={actions.locationError}
        title="Location unavailable"
        description="Allow location access and turn on location services to center the map."
        onClose={actions.dismissLocationError}
        actions={[{ label: 'Try again', onPress: () => actions.locate(setDriverCoordsState) }]}
      />
      {!showIncomingModal && <BottomSheet {...emergency.sheet} />}
      <BottomSheet
        visible={!!actions.panel}
        title={actions.panel === 'Fuel' || actions.panel === 'CNG' ? 'Fuel & CNG stations'
          : actions.kind ? 'Vehicle care' : actions.panel ?? undefined}
        message={actions.error}
        onClose={() => actions.open(null)}
      >
        {actions.kind && (
          <>
            <SegmentTabs
              options={actions.options.map(id => ({ id, label: id }))}
              selectedId={actions.kind}
              onSelect={id => {
                const next = actions.options.find(option => option === id);
                if (next) actions.open(next);
              }}
            />
            <Typography variant="caption">
              Within 20 km · Straight-line distance
              {actions.kind === 'CNG' ? ' · Confirm CNG availability before driving.' : ''}
            </Typography>
            {actions.loading ? (
              <ActivityIndicator accessibilityLabel="Finding nearby places" color={Colors.primary} />
            ) : actions.places.length ? (
              <View>
                {actions.places.map(place => (
                  <InfoRow
                    key={place.id}
                    label={place.name + (place.address ? '\n' + place.address : '')}
                    value={place.km.toFixed(1) + ' km'}
                    onPress={() => actions.openMap(place.location.latitude + ',' + place.location.longitude, place.id)}
                  />
                ))}
                <Typography variant="caption" align="right">Google Maps</Typography>
              </View>
            ) : (
              <>
                {!actions.error && <Typography>No matching places within 20 km.</Typography>}
                <Button label="Retry search" variant="outline" onPress={actions.retry} />
              </>
            )}
            <Button label="Search in Google Maps" onPress={() => actions.openMap()} />
          </>
        )}
        {actions.panel === 'High Demand Areas' && (
          <>
            <Typography variant="body2">
              Ernakulam pickup suggestions based on transport, shopping and office hubs. Demand and fares are not live. Tap an area for directions.
            </Typography>
            <View>
              {pickupAreas.map(([area, detail]) => (
                <InfoRow key={area} iconName="location-outline" label={area + '\n' + detail}
                  onPress={() => actions.openMap(area + ', Ernakulam, Kerala, India')} />
              ))}
            </View>
          </>
        )}
        {actions.panel === 'Driver Support' && (
          actions.ticket ? (
            <Typography accessibilityLiveRegion="polite">Ticket recorded · {actions.ticket}</Typography>
          ) : (
            <>
              <Typography variant="body2">For non-emergency issues, send a ticket to Tazki. For emergencies, dial 112.</Typography>
              <TextInput
                multiline
                accessibilityLabel="Describe your issue"
                placeholder="How can we help?"
                placeholderTextColor={Colors.placeholder}
                style={styles.supportInput}
                editable={!actions.sending}
                value={actions.description}
                onChangeText={actions.setDescription}
              />
              <Button label="Submit ticket" disabled={!actions.description.trim()} loading={actions.sending} onPress={actions.sendTicket} />
            </>
          )
        )}
      </BottomSheet>

      <BottomSheet
        visible={driverNotifModalVisible}
        title="Tazki Notifications"
        onClose={() => setDriverNotifModalVisible(false)}
      >
        {driverNotifications.length > 0 ? (
          <>
            {driverNotifications.map((item) => (
              <View
                key={item.id}
                style={{
                  flexDirection: 'row',
                  alignItems: 'flex-start',
                  padding: 12,
                  borderRadius: 12,
                  backgroundColor: '#F8FAFC',
                  borderWidth: 1,
                  borderColor: '#E2E8F0',
                  marginBottom: 8,
                }}
              >
                <View style={{ flex: 1 }}>
                  <Typography variant="body2" weight="bold" color={Colors.textPrimary}>
                    {item.title}
                  </Typography>
                  <Typography variant="xs" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                    {item.body}
                  </Typography>
                  {item.badge ? (
                    <Typography variant="xs" weight="semiBold" color={Colors.primary} style={{ marginTop: 4 }}>
                      {item.badge}
                    </Typography>
                  ) : null}
                </View>
                <TouchableOpacity
                  onPress={() => handleDismissDriverNotif(item.id)}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  accessibilityLabel="Remove notification"
                  style={{ padding: 4, marginLeft: 8 }}
                >
                  <Icon library="Ionicons" name="trash-outline" size={16} color="#94A3B8" />
                </TouchableOpacity>
              </View>
            ))}
            <Button
              label="Dismiss All"
              variant="outline"
              size="sm"
              fullWidth
              onPress={handleClearAllDriverNotifs}
              style={{ marginTop: 4 }}
            />
          </>
        ) : (
          <Typography variant="body2" color={Colors.textSecondary} style={{ paddingVertical: 12 }}>
            No notifications yet. Admin announcements and fleet updates will appear here.
          </Typography>
        )}
      </BottomSheet>

      <ActionConfirmModal
        visible={Boolean(driverNotice)}
        variant="danger"
        iconName="close-circle-outline"
        title="Ride Cancelled"
        message={driverNotice || ''}
        confirmLabel="Got It"
        cancelLabel={null}
        onConfirm={() => setDriverNotice(null)}
        onCancel={() => setDriverNotice(null)}
      />

      <ActionConfirmModal
        visible={registrationPromptVisible}
        variant="warning"
        iconName="document-text-outline"
        title="Complete Driver Registration"
        message="You must register your driving license, vehicle, and KYC details first before going online to accept rides."
        confirmLabel="Register Now"
        cancelLabel="Later"
        onConfirm={() => {
          setRegistrationPromptVisible(false);
          openDriverRegistration();
        }}
        onCancel={() => setRegistrationPromptVisible(false)}
      />

      <DriverRegistrationModal
        visible={isDriverRegistrationOpen}
        onClose={() => {
          closeDriverRegistration();
          loadDashboard();
        }}
      />

      {/* ── Driver Menu & Role Switch BottomSheet ── */}
      <BottomSheet
        visible={isMenuOpen}
        onClose={() => setIsMenuOpen(false)}
        showBackdrop={true}
      >
        <View style={styles.menuSheetContent}>
          <View style={styles.menuHeader}>
            <View style={styles.menuAvatarCircle}>
              <Icon library="MaterialCommunityIcons" name="steering" size={28} color={Colors.primary} />
            </View>
            <View>
              <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
                {user?.name || 'Driver Partner'}
              </Typography>
              <Typography variant="caption" color={Colors.textMuted}>
                {dashboardData?.vehicle ? `${dashboardData.vehicle.plate} • ${dashboardData.vehicle.make} ${dashboardData.vehicle.model}` : (user?.phone || 'Driver Partner')}
              </Typography>
            </View>
          </View>

          {canSwitchRole && (
            <>
              <Divider style={{ marginVertical: Spacing.md }} />

              {/* Switch to Customer App Action (only for dual-role accounts) */}
              <TouchableOpacity
                style={styles.menuItemRow}
                onPress={() => {
                  setIsMenuOpen(false);
                  toggleRole();
                }}
                activeOpacity={0.7}
              >
                <View style={[styles.menuItemIcon, { backgroundColor: Colors.mintLight }]}>
                  <Icon library="Ionicons" name="person" size={20} color={Colors.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <Typography variant="body1" weight="bold" color={Colors.primaryDark}>
                    Switch to Customer App
                  </Typography>
                  <Typography variant="caption" color={Colors.textSecondary}>
                    Switch persona back to passenger mode
                  </Typography>
                </View>
                <Icon library="Ionicons" name="swap-horizontal" size={20} color={Colors.primary} />
              </TouchableOpacity>
            </>
          )}
        </View>
      </BottomSheet>
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#EDF6EF',
  },
  safeHeaderArea: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 15,
    backgroundColor: 'transparent',
  },
  headerBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.base,
    paddingVertical: Spacing.xs,
  },
  riderTogglePill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 6,
    paddingHorizontal: 10,
    backgroundColor: '#FFFFFF',
    borderRadius: Radii.full,
    borderWidth: 1.5,
    borderColor: '#BBF7D0',
    ...Shadows.sm,
  },
  headerIconButton: {
    width: 40,
    height: 40,
    borderRadius: Radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  bellDot: {
    position: 'absolute',
    top: 9,
    right: 10,
    width: 7,
    height: 7,
    borderRadius: 3.5,
    backgroundColor: Colors.danger,
  },
  brandTitleCenter: {
    alignItems: 'center',
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  floatingBannerWrapper: {
    marginTop: Spacing.xs,
    paddingHorizontal: Spacing.xs,
  },
  completionToastBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#0F8A4B',
    marginHorizontal: Spacing.base,
    marginTop: Spacing.sm,
    paddingVertical: Spacing.sm + 2,
    paddingHorizontal: Spacing.md,
    borderRadius: Radii.xl,
    borderWidth: 1,
    borderColor: '#34D399',
    gap: 10,
    ...Shadows.lg,
  },
  completionToastLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    gap: 8,
  },
  completionToastIcon: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  resumeRideBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#0F4A2B',
    marginHorizontal: Spacing.base,
    marginTop: Spacing.sm,
    paddingVertical: Spacing.sm + 2,
    paddingHorizontal: Spacing.md,
    borderRadius: Radii.xl,
    borderWidth: 1,
    borderColor: '#16A34A',
    ...Shadows.lg,
  },
  resumeRideLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    marginRight: Spacing.sm,
    gap: 10,
  },
  resumePulseDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#34D399',
  },
  resumeRideCta: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#DCFCE7',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: Radii.full,
    gap: 2,
  },
  availableRidesBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    marginHorizontal: Spacing.base,
    marginTop: Spacing.sm,
    paddingVertical: Spacing.md,
    paddingHorizontal: Spacing.base,
    borderRadius: Radii.xl,
    borderWidth: 1.5,
    borderColor: '#A7F3D0',
    ...Shadows.sm,
  },
  availableRidesIconBox: {
    width: 44,
    height: 44,
    borderRadius: Radii.lg,
    backgroundColor: '#D1FAE5',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: Spacing.md,
  },
  availableRidesTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  availableCountPill: {
    backgroundColor: '#16A34A',
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    paddingHorizontal: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  viewFeedPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#DCFCE7',
    borderWidth: 1,
    borderColor: '#86EFAC',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: Radii.full,
  },
  drawerCard: {
    backgroundColor: Colors.white,
    ...Shadows.xl,
  },
  drawerScrollContent: {
    paddingBottom: Spacing['3xl'],
    paddingTop: Spacing.xs,
  },
  bottomTabBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    zIndex: 25,
  },

  // ── Vehicle Details Card ──
  vehicleCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.white,
    marginHorizontal: Spacing.base,
    marginTop: Spacing.sm,
    paddingVertical: Spacing.md,
    paddingHorizontal: Spacing.base,
    borderRadius: Radii.xl,
    borderWidth: 1,
    borderColor: '#EFF3F0',
    ...Shadows.sm,
  },
  carImageContainer: {
    width: 85,
    height: 50,
    alignItems: 'center',
    justifyContent: 'center',
  },
  vehicleThumb: {
    width: '100%',
    height: '100%',
  },
  vehicleInfoCol: {
    flex: 1,
    marginLeft: Spacing.md,
  },
  sedanBadge: {
    alignSelf: 'flex-start',
    backgroundColor: '#DCFCE7',
    paddingHorizontal: Spacing.sm,
    paddingVertical: 2,
    borderRadius: Radii.full,
    marginTop: Spacing.xs,
  },

  // ── Summary Card (12 Trips / ₹1,240 / 4.8 Rating) ──
  summaryCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: Colors.white,
    marginHorizontal: Spacing.base,
    marginTop: Spacing.md,
    paddingVertical: Spacing.base,
    paddingHorizontal: Spacing.sm,
    borderRadius: Radii.xl,
    borderWidth: 1,
    borderColor: '#EFF3F0',
    ...Shadows.sm,
  },
  summaryCol: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rupeeCircle: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: '#10B981',
    alignItems: 'center',
    justifyContent: 'center',
  },
  summaryDivider: {
    height: 48,
    backgroundColor: '#E2E8F0',
  },

  // ── High Demand Card ──
  supportInput: {
    backgroundColor: Colors.surface, color: Colors.textPrimary,
    minHeight: Spacing['5xl'] * 2, padding: Spacing.md, textAlignVertical: 'top',
    borderRadius: Radii.md, borderWidth: StyleSheet.hairlineWidth, borderColor: Colors.border,
  },
  highDemandCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EDF7EE',
    marginHorizontal: Spacing.base,
    marginTop: Spacing.md,
    padding: Spacing.base,
    borderRadius: Radii.xl,
    borderWidth: 1,
    borderColor: '#D4EAD9',
  },
  chartIconContainer: {
    width: 44,
    height: 44,
    borderRadius: Radii.lg,
    backgroundColor: '#D9EFE0',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: Spacing.md,
  },
  highDemandTextCol: {
    flex: 1,
  },
  // ── Section Header Row ──
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginHorizontal: Spacing.base,
    marginTop: Spacing.lg,
  },
  viewDetailsRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },

  // ── Today's Progress Card ──
  progressCard: {
    backgroundColor: Colors.white,
    marginHorizontal: Spacing.base,
    marginTop: Spacing.sm,
    padding: Spacing.base,
    borderRadius: Radii.xl,
    borderWidth: 1,
    borderColor: '#EFF3F0',
    ...Shadows.sm,
  },
  progressTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  targetIconCircle: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#E8F5E9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  progressBarWrapper: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: Spacing.md,
  },
  progressTrack: {
    flex: 1,
    height: 8,
    backgroundColor: '#E2E8F0',
    borderRadius: 4,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: '#0F4A2B',
    borderRadius: 4,
  },
  progressPercentText: {
    marginLeft: Spacing.md,
  },

  // ── Quick Actions ──
  quickActionsRow: {
    flexDirection: 'row',
    marginHorizontal: Spacing.base,
    marginTop: Spacing.sm,
    gap: Spacing.sm,
  },
  actionCard: {
    flex: 1,
    backgroundColor: Colors.white,
    paddingVertical: Spacing.base,
    paddingHorizontal: Spacing.xs,
    borderRadius: Radii.xl,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#EFF3F0',
    ...Shadows.sm,
  },
  actionLabel: {
    marginTop: Spacing.xs,
    lineHeight: 14,
  },
  sosCard: {
    flex: 1,
    backgroundColor: '#FFF1F2',
    paddingVertical: Spacing.base,
    paddingHorizontal: Spacing.xs,
    borderRadius: Radii.xl,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#FEE2E2',
    ...Shadows.sm,
  },
  sosIconCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#EF4444',
    alignItems: 'center',
    justifyContent: 'center',
  },
  sosLabel: {
    marginTop: Spacing.xs,
  },

  // ── Menu Sheet Content ──
  menuSheetContent: {
    paddingBottom: Spacing.md,
  },
  menuHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
  },
  menuAvatarCircle: {
    width: 48,
    height: 48,
    borderRadius: Radii.full,
    backgroundColor: Colors.mint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  menuItemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: Spacing.md,
    gap: Spacing.md,
  },
  menuItemIcon: {
    width: 40,
    height: 40,
    borderRadius: Radii.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },

  // ── Today's Progress Modal Styles ──
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: Spacing.base,
  },
  modalCard: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: '#FFFFFF',
    borderRadius: 24,
    padding: 20,
    ...Shadows.lg,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 16,
  },
  progressDetailBox: {
    backgroundColor: '#F0FDF4',
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: '#BBF7D0',
  },
  progressMetricHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  metricsGrid: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 14,
  },
  metricItem: {
    flex: 1,
    backgroundColor: '#F8FAFC',
    borderRadius: 12,
    padding: 12,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  goalPillsRow: {
    flexDirection: 'row',
    gap: 8,
  },
  goalPill: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#F1F5F9',
    borderWidth: 1.5,
    borderColor: '#E2E8F0',
  },
  goalPillActive: {
    backgroundColor: '#0F4A2B',
    borderColor: '#0F4A2B',
  },
});

export default DriverHomePage;
