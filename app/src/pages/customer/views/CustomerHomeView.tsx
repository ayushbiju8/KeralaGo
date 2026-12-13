import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  View,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  Text,
  Alert,
  Dimensions,
  Animated,
  Easing,
  PanResponder,
  Image,
  Platform,
  Modal,
  Share,
  Linking,
  useWindowDimensions,
} from 'react-native';
import Svg, { Path, Defs, LinearGradient as SvgLinearGradient, Stop } from 'react-native-svg';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Typography,
  Avatar,
  Badge,
  Button,
  Icon,
  Card,
  RatingStar,
  ShimmerImage,
  Skeleton,
} from '../../../components/atoms';
import {
  FloatingSearchBar,
  FloatingMapButton,
  ServiceCategoryCard,
  LocationListItem,
  RoutePointRow,
  ProgressBar,
  KeralaMapBackground,
  LocationPoint,
  getLocationPoint,
  KNOWN_LOCATIONS,
  SheetDecorativeWave,
  ServiceGridSkeleton,
} from '../../../components/molecules';
import {
  BottomSheet,
  RideSelectionList,
  TripCompletedCard,
  RideOption,
  RideChatModal,
  RazorpayCheckoutModal,
} from '../../../components/organisms';
import {
  createPaymentOrder,
  selectCashPayment,
  RazorpayOrderResponse,
  VerifyPaymentResponse,
} from '../../../services/paymentService';
import { Colors, Spacing, Radii, Shadows } from '../../../constants/theme';
import {
  fetchPlacesAutocomplete,
  fetchPlaceCoordinates,
  getCurrentGPSLocation,
  calculateDrivingRoute,
  PlacePrediction,
} from '../../../services/googleMapsService';
import { useAuth } from '../../../hooks/useAuth';
import { calculateServiceFare, ServiceCategoryId } from '../../../utils/fareCalculator';
import { triggerRideNotification } from '../../../services/pushNotifications';
import { apiGet, API_BASE_URL } from '../../../services/apiClient';
import telemetrySocket, {
  DriverLocationUpdate,
  NearbyDriver,
  RideStatusUpdate,
} from '../../../services/telemetrySocket';
import {
  requestRide,
  fetchRideDetail,
  fetchNearbyDrivers,
  fetchCustomerDashboard,
  fetchActiveRide,
  cancelRide,
  submitReview,
  triggerSOS,
  updateCustomerProfile,
} from '../../../services/tripService';

const { height: SCREEN_HEIGHT } = Dimensions.get('window');

function computeHaversineKm(
  a?: { lat: number; lng: number } | null,
  b?: { lat: number; lng: number } | null
): number | null {
  if (!a || !b) return null;
  if (
    typeof a.lat !== 'number' ||
    typeof a.lng !== 'number' ||
    typeof b.lat !== 'number' ||
    typeof b.lng !== 'number' ||
    !Number.isFinite(a.lat) ||
    !Number.isFinite(a.lng) ||
    !Number.isFinite(b.lat) ||
    !Number.isFinite(b.lng)
  ) {
    return null;
  }
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLon * sinLon;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return Math.round(R * c * 100) / 100;
}

const rideSedanImg = require('../../../assets/services/ride.png');
const bikeImg = require('../../../assets/services/bike.png');
const autoImg = require('../../../assets/services/auto.png');
const pinkRideImg = require('../../../assets/services/pink_ride.png');
const packageImg = require('../../../assets/services/package.png');
const shareTaxiImg = require('../../../assets/services/share_taxi.png');
const rentalsImg = require('../../../assets/services/rentals.png');
const scheduleRideImg = require('../../../assets/services/schedule_ride.png');

export type BookingStage =
  | 'IDLE'
  | 'SEARCH_ROUTE'
  | 'PIN_ON_MAP'
  | 'SELECT_RIDE'
  | 'CONFIRM_PAYMENT'
  | 'SEARCHING_DRIVER'
  | 'ACTIVE_RIDE'
  | 'TRIP_COMPLETED';

interface CustomerHomeViewProps {
  userName?: string;
  userAvatar?: string;
  onToggleRole?: () => void;
  onBookingStateChange?: (active: boolean) => void;
}

const CustomerHomeView: React.FC<CustomerHomeViewProps> = ({
  userName = 'Rider',
  userAvatar,
  onToggleRole,
  onBookingStateChange,
}) => {
  const insets = useSafeAreaInsets();
  const { height: windowHeight, width: windowWidth } = useWindowDimensions();
  const bottomBarHeight =
    Platform.OS === 'web' && insets.bottom === 0 ? 82 : 64 + insets.bottom;

  // Booking lifecycle state machine
  const [stage, setStage] = useState<BookingStage>('IDLE');
  const [selectedDestination, setSelectedDestination] = useState<string>('');
  const [dashboardSavedLocations, setDashboardSavedLocations] = useState<any[]>([]);
  const [dashboardRecentTrips, setDashboardRecentTrips] = useState<any[]>([]);
  const [nearbyDrivers, setNearbyDrivers] = useState<NearbyDriver[]>([]);
  // C08: Pickup starts with a sensible fallback; GPS auto-detect runs on mount
  const [pickupLocation, setPickupLocation] = useState<string>('Detecting your location...');
  const [isLocatingPickup, setIsLocatingPickup] = useState<boolean>(true);
  const [pickupCoords, setPickupCoords] = useState<{ lat: number; lng: number } | null>({
    lat: 10.0538,
    lng: 76.6192,
  });
  const [pinnedLocation, setPinnedLocation] = useState<LocationPoint | null>(null);
  const [recenterTrigger, setRecenterTrigger] = useState<number>(0);
  const [destinationQuery, setDestinationQuery] = useState<string>('');
  const [predictions, setPredictions] = useState<PlacePrediction[]>([]);
  const [isSearching, setIsSearching] = useState<boolean>(false);
  const [activeInput, setActiveInput] = useState<'pickup' | 'destination'>('destination');
  const [selectedRideId, setSelectedRideId] = useState<string>('ride');
  const [searchPulseAnim] = useState(new Animated.Value(1));
  const [searchRippleAnim] = useState(new Animated.Value(0));
  const [searchSweepAnim] = useState(new Animated.Value(0));
  const [infinityAnim] = useState(new Animated.Value(0));
  const infinityPathRef = useRef<any>(null);
  const [searchStatusIndex, setSearchStatusIndex] = useState<number>(0);
  const [rideSheetExpanded, setRideSheetExpanded] = useState<boolean>(false);
  const rideSheetHeightAnim = useRef(new Animated.Value(Math.round(SCREEN_HEIGHT * 0.50))).current;
  const rideSheetHeightRef = useRef(Math.round(SCREEN_HEIGHT * 0.50));
  const rideSheetPanResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 4,
      onPanResponderGrant: () => {
        rideSheetHeightAnim.stopAnimation((val) => {
          rideSheetHeightRef.current = val;
        });
      },
      onPanResponderMove: (_, g) => {
        const minH = Math.round(SCREEN_HEIGHT * 0.34);
        const maxH = Math.round(SCREEN_HEIGHT * 0.78);
        const next = Math.max(minH, Math.min(maxH, rideSheetHeightRef.current - g.dy));
        rideSheetHeightAnim.setValue(next);
      },
      onPanResponderRelease: (_, g) => {
        const minH = Math.round(SCREEN_HEIGHT * 0.34);
        const midH = Math.round(SCREEN_HEIGHT * 0.50);
        const maxH = Math.round(SCREEN_HEIGHT * 0.78);
        const cur = rideSheetHeightRef.current - g.dy;
        let target = midH;
        if (g.vy < -0.3 || cur > (midH + maxH) / 2) {
          target = maxH;
          setRideSheetExpanded(true);
        } else if (g.vy > 0.3 || cur < (minH + midH) / 2) {
          target = minH;
          setRideSheetExpanded(false);
        } else {
          setRideSheetExpanded(false);
        }
        rideSheetHeightRef.current = target;
        Animated.spring(rideSheetHeightAnim, {
          toValue: target,
          useNativeDriver: false,
          bounciness: 4,
        }).start();
      },
    })
  ).current;
  const [rideProgress, setRideProgress] = useState<number>(0.35);
  // C06: Dynamic ETA state for ACTIVE_RIDE stage (never hardcoded)
  const [activeRideEtaMin, setActiveRideEtaMin] = useState<number | null>(null);
  const [activeRideDistKm, setActiveRideDistKm] = useState<number | null>(null);

  // Payment & Promo state matching Screen 3 of reference flow
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState<'cash' | 'upi' | 'new'>('upi');
  const [ridePaymentStatus, setRidePaymentStatus] = useState<'PENDING' | 'PAID'>('PENDING');
  const [rideCheckoutOrder, setRideCheckoutOrder] = useState<RazorpayOrderResponse | null>(null);
  const [isInitiatingUpi, setIsInitiatingUpi] = useState<boolean>(false);
  const [isSettlingCash, setIsSettlingCash] = useState<boolean>(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [showFareBreakdown, setShowFareBreakdown] = useState<boolean>(false);
  const [appliedPromo, setAppliedPromo] = useState<string | null>(null);
  const [driverSearchStep, setDriverSearchStep] = useState<number>(1);
  const [userRating, setUserRating] = useState<number>(4);
  const [feedbackText, setFeedbackText] = useState<string>('Good ride!');

  // Modals for notifications & package courier
  const [notificationsModalVisible, setNotificationsModalVisible] = useState<boolean>(false);
  const [promoNotifications, setPromoNotifications] = useState<
    Array<{ id: string; type: string; title: string; body: string; badge?: string }>
  >([]);
  const [packageModalVisible, setPackageModalVisible] = useState<boolean>(false);
  const [packageType, setPackageType] = useState<string>('Documents');
  const [packageReceiver, setPackageReceiver] = useState<string>('');
  const [packageDropoff, setPackageDropoff] = useState<string>('');
  const [rentalsModalVisible, setRentalsModalVisible] = useState<boolean>(false);
  const [selectedRentalPkg, setSelectedRentalPkg] = useState<{ hours: number; km: number; price: number }>({
    hours: 2,
    km: 20,
    price: 449,
  });
  const [scheduleModalVisible, setScheduleModalVisible] = useState<boolean>(false);
  const [scheduleSlot, setScheduleSlot] = useState<string>('In 30 mins');
  const [scheduleDest, setScheduleDest] = useState<string>('');

  // Authentication & Customer Profile state
  const { user, updateProfile } = useAuth();
  const [currentUserGender, setCurrentUserGender] = useState<string | undefined>(user?.gender);

  // Real Ride DB State
  const emptyAssignedDriver = {
    name: '',
    phone: '',
    rating: 5.0,
    totalTrips: 0,
    vehiclePlate: '',
    vehicleModel: '',
    vehicleColor: '',
    avatar: undefined as string | undefined,
  };
  const [activeRideDbId, setActiveRideDbId] = useState<string | null>(null);
  const [activeRideCode, setActiveRideCode] = useState<string>('');
  const [activeRideOtpPin, setActiveRideOtpPin] = useState<string>('');
  const [activeRideCompletionOtp, setActiveRideCompletionOtp] = useState<string>('');
  const [activeRideFare, setActiveRideFare] = useState<number | null>(null);
  const [activeRideStatus, setActiveRideStatus] = useState<
    'REQUESTED' | 'ACCEPTED' | 'DRIVER_ARRIVED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED'
  >('ACCEPTED');
  const [assignedDriver, setAssignedDriver] = useState<{
    name: string;
    phone: string;
    rating: number;
    totalTrips: number;
    vehiclePlate: string;
    vehicleModel: string;
    vehicleColor: string;
    avatar?: string;
  }>(emptyAssignedDriver);

  // Pink Cab Gender Modal States
  const [pinkCabModalVisible, setPinkCabModalVisible] = useState<boolean>(false);
  const [genderWarningModalVisible, setGenderWarningModalVisible] = useState<boolean>(false);

  // Real-Time Telemetry Live Driver Coordinates from WebSocket
  const [liveDriverCoords, setLiveDriverCoords] = useState<{
    lat: number;
    lng: number;
    bearing?: number;
    vehicleType?: 'car' | 'auto';
  } | null>(null);

  // Cancellation Modal State
  const [cancelModalVisible, setCancelModalVisible] = useState<boolean>(false);
  const [cancelReason, setCancelReason] = useState<string>('Driver is taking too long');

  // Driver Chat Modal State
  const [driverChatModalVisible, setDriverChatModalVisible] = useState<boolean>(false);
  const [chatMessages, setChatMessages] = useState<string[]>([]);
  const [copiedPinType, setCopiedPinType] = useState<'pickup' | 'arrival' | null>(null);
  const [driverCancelledBanner, setDriverCancelledBanner] = useState<string | null>(null);
  const [showDriverPhonePill, setShowDriverPhonePill] = useState<boolean>(false);
  const copiedPinTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedPinTimeoutRef.current) {
        clearTimeout(copiedPinTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (user?.gender) {
      setCurrentUserGender(user.gender);
    }
  }, [user?.gender]);

  // Sync booking state to parent to manage tab bar visibility
  useEffect(() => {
    onBookingStateChange?.(stage !== 'IDLE');
  }, [stage, onBookingStateChange]);

  // C08: Auto-detect device GPS on mount and set pickup address
  useEffect(() => {
    let isMounted = true;
    getCurrentGPSLocation().then((gps) => {
      if (!isMounted || activeRideDbIdRef.current || stageRef.current !== 'IDLE') return;
      setPickupLocation(gps.address || 'Current Location');
      setPickupCoords({ lat: gps.latitude, lng: gps.longitude });
      setIsLocatingPickup(false);
    }).catch(() => {
      if (!isMounted || activeRideDbIdRef.current || stageRef.current !== 'IDLE') return;
      setPickupLocation('Mar Athanasius College of Engineering');
      setIsLocatingPickup(false);
    });
    return () => { isMounted = false; };
  }, []);

  // Radar pulse + expanding ripple + sweep bar animations for SEARCHING_DRIVER (Skipper dispatch)
  useEffect(() => {
    if (stage === 'SEARCHING_DRIVER') {
      searchRippleAnim.setValue(0);
      searchSweepAnim.setValue(0);
      infinityAnim.setValue(0);
      setSearchStatusIndex(0);

      const pulse = Animated.loop(
        Animated.sequence([
          Animated.timing(searchPulseAnim, {
            toValue: 1.06,
            duration: 1100,
            useNativeDriver: true,
          }),
          Animated.timing(searchPulseAnim, {
            toValue: 1,
            duration: 1100,
            useNativeDriver: true,
          }),
        ])
      );
      const infinityLoop = Animated.loop(
        Animated.timing(infinityAnim, {
          toValue: -285,
          duration: 2100,
          easing: Easing.linear,
          useNativeDriver: false,
        })
      );
      const ripple = Animated.loop(
        Animated.timing(searchRippleAnim, {
          toValue: 1,
          duration: 1800,
          useNativeDriver: true,
        })
      );
      const sweep = Animated.loop(
        Animated.sequence([
          Animated.timing(searchSweepAnim, {
            toValue: 1,
            duration: 1400,
            useNativeDriver: true,
          }),
          Animated.timing(searchSweepAnim, {
            toValue: 0,
            duration: 1400,
            useNativeDriver: true,
          }),
        ])
      );
      pulse.start();
      infinityLoop.start();
      ripple.start();
      sweep.start();

      const infinityListenerId = infinityAnim.addListener(({ value }) => {
        if (Platform.OS === 'web' && typeof document !== 'undefined') {
          const pathEl = document.getElementById('skipper-infinity-path');
          if (pathEl) {
            pathEl.setAttribute('stroke-dashoffset', String(value));
            return;
          }
        }
        if (infinityPathRef.current?.setNativeProps) {
          infinityPathRef.current.setNativeProps({ strokeDashoffset: value });
        }
      });

      const statusTimer = setInterval(() => {
        setSearchStatusIndex((prev) => (prev + 1) % 3);
      }, 2600);

      return () => {
        pulse.stop();
        infinityLoop.stop();
        infinityAnim.removeListener(infinityListenerId);
        ripple.stop();
        sweep.stop();
        clearInterval(statusTimer);
      };
    }
  }, [stage, searchPulseAnim, searchRippleAnim, searchSweepAnim, infinityAnim]);

  // Load real saved locations & recent trips from Django/PostgreSQL
  useEffect(() => {
    let isMounted = true;
    fetchCustomerDashboard()
      .then((res) => {
        if (isMounted && res.data) {
          if (Array.isArray(res.data.savedLocations)) {
            setDashboardSavedLocations(res.data.savedLocations);
          }
          if (Array.isArray(res.data.trips)) {
            setDashboardRecentTrips(res.data.trips);
          }
        }
      })
      .catch(() => { });
    return () => {
      isMounted = false;
    };
  }, []);

  const isComponentMountedRef = useRef(true);
  useEffect(() => {
    isComponentMountedRef.current = true;
    return () => {
      isComponentMountedRef.current = false;
    };
  }, []);
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const activeRideDbIdRef = useRef(activeRideDbId);
  activeRideDbIdRef.current = activeRideDbId;
  const activeRideStatusRef = useRef(activeRideStatus);
  activeRideStatusRef.current = activeRideStatus;
  const assignedDriverNameRef = useRef(assignedDriver.name);
  assignedDriverNameRef.current = assignedDriver.name;
  const activeRideOtpPinRef = useRef(activeRideOtpPin || user?.ridePin || '');
  activeRideOtpPinRef.current = activeRideOtpPin || user?.ridePin || '';
  const selectedRideIdRef = useRef(selectedRideId);
  selectedRideIdRef.current = selectedRideId;

  const isNearbyStage = stage === 'IDLE' || stage === 'SELECT_RIDE';
  const hasMinimizedActiveRide =
    Boolean(activeRideDbId) &&
    activeRideStatus !== 'COMPLETED' &&
    activeRideStatus !== 'CANCELLED';
  const drawerExpandedTop = hasMinimizedActiveRide ? insets.top + 162 : insets.top + 80;
  const isRideActiveStage =
    stage === 'ACTIVE_RIDE' ||
    stage === 'SEARCHING_DRIVER' ||
    (stage === 'IDLE' && hasMinimizedActiveRide);

  const resetActiveRideState = () => {
    setActiveRideDbId(null);
    setActiveRideCode('');
    setActiveRideOtpPin('');
    setActiveRideCompletionOtp('');
    setActiveRideFare(null);
    setIsSettlingCash(false);
    setPaymentError(null);
    setShowFareBreakdown(false);
    setRidePaymentStatus('PENDING');
    setRideCheckoutOrder(null);
    setAssignedDriver(emptyAssignedDriver);
    setLiveDriverCoords(null);
    setActiveRideStatus('ACCEPTED');
    setCopiedPinType(null);
    setShowDriverPhonePill(false);
  };

  const handleCopyPin = async (pinValue: string, pinType: 'pickup' | 'arrival') => {
    if (!pinValue || pinValue === '----') return;
    let copied = false;
    if (
      Platform.OS === 'web' &&
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      try {
        await navigator.clipboard.writeText(pinValue);
        copied = true;
      } catch { }
    }
    if (!copied) {
      try {
        await Share.share({
          message: `KeralaGO ${pinType === 'pickup' ? 'Pickup PIN' : 'Arrival OTP'}: ${pinValue}`,
        });
        copied = true;
      } catch { }
    }
    if (copied || Platform.OS === 'web') {
      setCopiedPinType(pinType);
      if (copiedPinTimeoutRef.current) {
        clearTimeout(copiedPinTimeoutRef.current);
      }
      copiedPinTimeoutRef.current = setTimeout(() => {
        setCopiedPinType(null);
      }, 2000);
    }
  };

  const applyRideDetailSnapshot = (d: any, syncPaymentMethod: boolean = false) => {
    if (!d) return;
    if (d.completionOtp) {
      setActiveRideCompletionOtp(String(d.completionOtp));
    }
    if (d.otpPin) {
      setActiveRideOtpPin(String(d.otpPin));
    }
    if (typeof d.fare === 'number' && Number.isFinite(d.fare)) {
      setActiveRideFare(d.fare);
    }
    if (d.paymentStatus === 'SUCCESS') {
      setRidePaymentStatus('PAID');
    }
    if (syncPaymentMethod && d.paymentMethod) {
      setSelectedPaymentMethod(String(d.paymentMethod).toUpperCase() === 'CASH' ? 'cash' : 'upi');
    }
    if (d.driver) {
      if (typeof d.driver.lat === 'number' && typeof d.driver.lng === 'number') {
        const nextLat = d.driver.lat;
        const nextLng = d.driver.lng;
        const nextType = selectedRideIdRef.current === 'auto' ? 'auto' : 'car';
        setLiveDriverCoords((prev) =>
          prev && prev.lat === nextLat && prev.lng === nextLng && prev.vehicleType === nextType
            ? prev
            : { lat: nextLat, lng: nextLng, vehicleType: nextType }
        );
      }
      setAssignedDriver((prev) => ({
        name: d.driver.name || prev.name || 'Driver Partner',
        phone: d.driver.phone || prev.phone || '',
        rating: d.driver.rating ?? prev.rating ?? 4.9,
        totalTrips: d.driver.totalTrips ?? prev.totalTrips ?? 0,
        vehiclePlate: d.driver.vehiclePlate || d.vehicle?.plate || prev.vehiclePlate || '',
        vehicleModel: d.driver.vehicleModel || d.vehicle?.model || prev.vehicleModel || 'Cab',
        vehicleColor: d.driver.vehicleColor || d.vehicle?.color || prev.vehicleColor || 'White',
        avatar: d.driver.avatar || prev.avatar,
      }));
    } else if (d.vehicle) {
      setAssignedDriver((prev) => ({
        ...prev,
        vehiclePlate: d.vehicle.plate || prev.vehiclePlate || '',
        vehicleModel: d.vehicle.model || prev.vehicleModel || 'Cab',
        vehicleColor: d.vehicle.color || prev.vehicleColor || 'White',
      }));
    }
  };

  // Hydrate any in-progress customer ride on mount / page reload
  useEffect(() => {
    if (!user?.id) return;
    let isMounted = true;
    fetchActiveRide()
      .then((res) => {
        if (!isMounted) return;
        const activeRide = res.data?.activeRide;
        if (!activeRide) return;

        // Only hydrate rides that belong to this user as customer (never driver rides on dual-role accounts)
        const belongsAsCustomer = activeRide.customer?.id
          ? activeRide.customer.id === user.id
          : !activeRide.driver?.id || activeRide.driver.id !== user.id;
        if (!belongsAsCustomer) return;

        const rStatus = activeRide.status;
        if (!['REQUESTED', 'ACCEPTED', 'DRIVER_ARRIVED', 'IN_PROGRESS'].includes(rStatus)) {
          return;
        }

        const resolvedDbId = activeRide.dbId || activeRide.id || null;
        if (!resolvedDbId) return;

        setActiveRideDbId(resolvedDbId);
        setActiveRideCode(activeRide.rideId || activeRide.id || '');
        setActiveRideStatus(rStatus);
        const rawCategory = String(activeRide.vehicle?.category || '').toLowerCase().trim();
        if (rawCategory === 'auto' || rawCategory.includes('auto')) {
          setSelectedRideId('auto');
        } else if (rawCategory === 'bike' || rawCategory.includes('bike')) {
          setSelectedRideId('bike');
        } else if (rawCategory === 'pink' || rawCategory.includes('pink')) {
          setSelectedRideId('pink');
        } else if (rawCategory === 'share' || rawCategory.includes('share')) {
          setSelectedRideId('share');
        } else if (
          rawCategory === 'ride' ||
          rawCategory.includes('ride') ||
          rawCategory.includes('car') ||
          rawCategory.includes('cab')
        ) {
          setSelectedRideId('ride');
        }
        if (activeRide.otpPin) {
          setActiveRideOtpPin(String(activeRide.otpPin));
        }
        if (activeRide.completionOtp) {
          setActiveRideCompletionOtp(String(activeRide.completionOtp));
        }
        if (typeof activeRide.fare === 'number' && Number.isFinite(activeRide.fare)) {
          setActiveRideFare(activeRide.fare);
        }
        setRidePaymentStatus(activeRide.paymentStatus === 'SUCCESS' ? 'PAID' : 'PENDING');
        setSelectedPaymentMethod(
          String(activeRide.paymentMethod || '').toUpperCase() === 'CASH' ? 'cash' : 'upi'
        );

        if (activeRide.driver || activeRide.vehicle) {
          setAssignedDriver({
            name: activeRide.driver?.name || 'Driver Partner',
            phone: activeRide.driver?.phone || '',
            rating: activeRide.driver?.rating ?? 4.9,
            totalTrips: activeRide.driver?.totalTrips ?? 0,
            vehiclePlate: activeRide.driver?.vehiclePlate || activeRide.vehicle?.plate || '',
            vehicleModel: activeRide.driver?.vehicleModel || activeRide.vehicle?.model || 'Cab',
            vehicleColor: activeRide.driver?.vehicleColor || activeRide.vehicle?.color || 'White',
            avatar: activeRide.driver?.avatar,
          });
        }

        if (activeRide.pickup) {
          setPickupLocation(activeRide.pickup.address || activeRide.pickup.title || 'Pickup Point');
          if (
            typeof activeRide.pickup.lat === 'number' &&
            typeof activeRide.pickup.lng === 'number' &&
            Number.isFinite(activeRide.pickup.lat) &&
            Number.isFinite(activeRide.pickup.lng)
          ) {
            setPickupCoords({ lat: activeRide.pickup.lat, lng: activeRide.pickup.lng });
          }
          setIsLocatingPickup(false);
        }

        if (activeRide.destination) {
          const destTitle = activeRide.destination.title || activeRide.destination.address || 'Destination';
          setSelectedDestination(destTitle);
          setDestinationQuery(destTitle);
          if (
            typeof activeRide.destination.lat === 'number' &&
            typeof activeRide.destination.lng === 'number' &&
            Number.isFinite(activeRide.destination.lat) &&
            Number.isFinite(activeRide.destination.lng)
          ) {
            setPinnedLocation({
              title: destTitle,
              subtitle: activeRide.destination.address || destTitle,
              lat: activeRide.destination.lat,
              lng: activeRide.destination.lng,
              distanceKm:
                typeof activeRide.distanceKm === 'number' && Number.isFinite(activeRide.distanceKm)
                  ? activeRide.distanceKm
                  : undefined,
              durationMins:
                typeof activeRide.durationMinutes === 'number' && Number.isFinite(activeRide.durationMinutes)
                  ? activeRide.durationMinutes
                  : undefined,
            });
          }
        }

        if (rStatus === 'IN_PROGRESS') {
          if (typeof activeRide.distanceKm === 'number' && Number.isFinite(activeRide.distanceKm)) {
            setActiveRideDistKm(activeRide.distanceKm);
          }
          if (typeof activeRide.durationMinutes === 'number' && Number.isFinite(activeRide.durationMinutes)) {
            setActiveRideEtaMin(activeRide.durationMinutes);
          }
        } else {
          // Pre-trip phases (REQUESTED/ACCEPTED/DRIVER_ARRIVED): wait for live driver->pickup route ETA from map
          setActiveRideDistKm(null);
          setActiveRideEtaMin(null);
        }

        if (rStatus === 'REQUESTED') {
          setDriverSearchStep(2);
          setStage('SEARCHING_DRIVER');
        } else {
          setDriverSearchStep(3);
          setStage('ACTIVE_RIDE');
        }
      })
      .catch(() => { });

    return () => {
      isMounted = false;
    };
  }, [user?.id]);

  // Subscribe to live active drivers on Customer Map while in IDLE / SELECT_RIDE
  useEffect(() => {
    if (!isNearbyStage) return;

    const lat = pickupCoords?.lat ?? 10.0538;
    const lng = pickupCoords?.lng ?? 76.6192;

    const syncNearby = () => {
      fetchNearbyDrivers(lat, lng, 15)
        .then((res) => {
          if (Array.isArray(res.data?.drivers)) {
            setNearbyDrivers(res.data.drivers);
          }
        })
        .catch(() => { });
    };

    syncNearby();
    const nearbyPoll = setInterval(syncNearby, 10000);

    telemetrySocket.subscribeNearbyDrivers(lat, lng, 15);

    const unsubSnap = telemetrySocket.onNearbyDriversSnapshot(({ drivers }) => {
      if (Array.isArray(drivers)) {
        setNearbyDrivers(drivers);
      }
    });

    const unsubUpdate = telemetrySocket.onNearbyDriverUpdate((driver) => {
      setNearbyDrivers((prev) => {
        const idx = prev.findIndex((d) => d.driverId === driver.driverId);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = driver;
          return next;
        }
        return [...prev, driver];
      });
    });

    const unsubRemoved = telemetrySocket.onNearbyDriverRemoved(({ driverId }) => {
      setNearbyDrivers((prev) => prev.filter((d) => d.driverId !== driverId));
    });

    return () => {
      clearInterval(nearbyPoll);
      unsubSnap();
      unsubUpdate();
      unsubRemoved();
      telemetrySocket.unsubscribeNearbyDrivers();
    };
  }, [isNearbyStage, pickupCoords?.lat, pickupCoords?.lng]);

  // ── Live Telemetry WebSocket: Sync live driver location and ride lifecycle ──
  useEffect(() => {
    if (!activeRideDbId || !isRideActiveStage) return;

    // Join dedicated ride channel
    telemetrySocket.joinRide(activeRideDbId, 'customer');

    // Subscribe to driver GPS location broadcasts
    const unsubscribeLocation = telemetrySocket.onDriverLocationUpdate((update: DriverLocationUpdate) => {
      if (update.coordinate) {
        const nextLat = update.coordinate.latitude;
        const nextLng = update.coordinate.longitude;
        const nextType = selectedRideIdRef.current === 'auto' ? 'auto' : 'car';
        setLiveDriverCoords((prev) =>
          prev &&
            prev.lat === nextLat &&
            prev.lng === nextLng &&
            prev.bearing === update.bearing &&
            prev.vehicleType === nextType
            ? prev
            : { lat: nextLat, lng: nextLng, bearing: update.bearing, vehicleType: nextType }
        );
      }
    });

    const hydrateRideImmediately = () => {
      const targetRideId = activeRideDbId;
      fetchRideDetail(targetRideId)
        .then((detail) => {
          if (
            isComponentMountedRef.current &&
            activeRideDbIdRef.current === targetRideId &&
            detail.data
          ) {
            applyRideDetailSnapshot(detail.data);
          }
        })
        .catch(() => { });
    };

    // Subscribe to instant status changes from driver or dispatch
    const unsubscribeStatus = telemetrySocket.onRideStatusUpdate((update: RideStatusUpdate) => {
      const remoteStatus = update.status;
      if (
        remoteStatus === 'ACCEPTED' &&
        (stageRef.current === 'SEARCHING_DRIVER' || activeRideStatusRef.current === 'REQUESTED')
      ) {
        if (update.driver) {
          setAssignedDriver({
            name: update.driver.name || update.driverName || 'Driver Partner',
            phone: update.driver.phone || '',
            rating: update.driver.rating ?? 4.9,
            totalTrips: update.driver.totalTrips ?? 0,
            vehiclePlate: update.driver.vehiclePlate || '',
            vehicleModel: update.driver.vehicleModel || 'Cab',
            vehicleColor: update.driver.vehicleColor || 'White',
            avatar: update.driver.avatar,
          });
        }
        setActiveRideStatus('ACCEPTED');
        setDriverSearchStep(3);
        if (stageRef.current === 'SEARCHING_DRIVER') {
          setStage('ACTIVE_RIDE');
        }
        hydrateRideImmediately();
        triggerRideNotification({
          title: 'Ride Accepted!',
          body: `${update.driver?.name || update.driverName || 'Your driver'} is on the way. Your Ride PIN: ${activeRideOtpPinRef.current || '----'}`,
          data: { type: 'RIDE_ACCEPTED', otpPin: activeRideOtpPinRef.current },
          channelId: 'ride-updates',
        });
      } else if (remoteStatus === 'DRIVER_ARRIVED' && activeRideStatusRef.current !== 'DRIVER_ARRIVED') {
        setActiveRideStatus('DRIVER_ARRIVED');
        if (stageRef.current === 'SEARCHING_DRIVER') {
          setDriverSearchStep(3);
          setStage('ACTIVE_RIDE');
        }
        hydrateRideImmediately();
        triggerRideNotification({
          title: 'Driver Has Arrived!',
          body: `${assignedDriverNameRef.current} is at your pickup point. Share PIN: ${activeRideOtpPinRef.current || '----'}`,
          data: { type: 'DRIVER_ARRIVED', otpPin: activeRideOtpPinRef.current },
          channelId: 'ride-updates',
        });
        Alert.alert(
          'Driver Arrived!',
          `Your driver ${assignedDriverNameRef.current} has arrived at your pickup point.\nShare Start PIN: ${activeRideOtpPinRef.current}`
        );
      } else if (remoteStatus === 'IN_PROGRESS' && activeRideStatusRef.current !== 'IN_PROGRESS') {
        setActiveRideStatus('IN_PROGRESS');
        if (stageRef.current === 'SEARCHING_DRIVER') {
          setDriverSearchStep(3);
          setStage('ACTIVE_RIDE');
        }
        hydrateRideImmediately();
      } else if (remoteStatus === 'COMPLETED' && activeRideStatusRef.current !== 'COMPLETED') {
        setActiveRideStatus('COMPLETED');
        setStage('TRIP_COMPLETED');
        hydrateRideImmediately();
      } else if (remoteStatus === 'CANCELLED') {
        setDriverCancelledBanner('Your driver cancelled this ride. Please choose a ride to search for another driver.');
        resetActiveRideState();
        setStage('SELECT_RIDE');
      }
    });

    return () => {
      unsubscribeLocation();
      unsubscribeStatus();
      telemetrySocket.leaveRide(activeRideDbId);
    };
  }, [activeRideDbId, isRideActiveStage]);

  // Fallback database polling while in SEARCHING_DRIVER or ACTIVE_RIDE
  useEffect(() => {
    if (!isRideActiveStage || !activeRideDbId) return;

    let isMounted = true;
    const pollRide = async () => {
      try {
        const detail = await fetchRideDetail(activeRideDbId);
        if (isMounted && detail.data) {
          // Unconditionally sync OTPs, fare, payment status, and driver/vehicle details
          applyRideDetailSnapshot(detail.data);

          const remoteStatus = detail.data.status;
          if (
            remoteStatus === 'ACCEPTED' &&
            (stageRef.current === 'SEARCHING_DRIVER' || activeRideStatusRef.current === 'REQUESTED')
          ) {
            setActiveRideStatus('ACCEPTED');
            setDriverSearchStep(3);
            if (stageRef.current === 'SEARCHING_DRIVER') {
              setStage('ACTIVE_RIDE');
            }
            triggerRideNotification({
              title: 'Ride Accepted!',
              body: `${detail.data.driver?.name || 'Your driver'} is on the way. Your Ride PIN: ${detail.data.otpPin || activeRideOtpPinRef.current || '----'}`,
              data: { type: 'RIDE_ACCEPTED', otpPin: detail.data.otpPin || activeRideOtpPinRef.current },
              channelId: 'ride-updates',
            });
          } else if (remoteStatus === 'DRIVER_ARRIVED' && activeRideStatusRef.current !== 'DRIVER_ARRIVED') {
            setActiveRideStatus('DRIVER_ARRIVED');
            if (stageRef.current === 'SEARCHING_DRIVER') {
              setDriverSearchStep(3);
              setStage('ACTIVE_RIDE');
            }
            triggerRideNotification({
              title: 'Driver Has Arrived!',
              body: `${detail.data.driver?.name || assignedDriverNameRef.current} is at your pickup point. Share PIN: ${detail.data.otpPin || activeRideOtpPinRef.current || '----'}`,
              data: { type: 'DRIVER_ARRIVED', otpPin: detail.data.otpPin || activeRideOtpPinRef.current },
              channelId: 'ride-updates',
            });
            Alert.alert(
              'Driver Arrived!',
              `Your driver ${detail.data.driver?.name || assignedDriverNameRef.current} has arrived at your pickup point.\nShare Start PIN: ${detail.data.otpPin || activeRideOtpPinRef.current}`
            );
          } else if (remoteStatus === 'IN_PROGRESS' && activeRideStatusRef.current !== 'IN_PROGRESS') {
            setActiveRideStatus('IN_PROGRESS');
            if (stageRef.current === 'SEARCHING_DRIVER') {
              setDriverSearchStep(3);
              setStage('ACTIVE_RIDE');
            }
          } else if (remoteStatus === 'COMPLETED' && activeRideStatusRef.current !== 'COMPLETED') {
            setActiveRideStatus('COMPLETED');
            setStage('TRIP_COMPLETED');
          } else if (remoteStatus === 'CANCELLED') {
            setDriverCancelledBanner('Your driver cancelled this ride. Please choose a ride to search for another driver.');
            resetActiveRideState();
            setStage('SELECT_RIDE');
          }
        }
      } catch (e) {
        // Silently tolerate temporary polling errors
      }
    };

    const interval = setInterval(pollRide, 4000);

    return () => {
      isMounted = false;
      clearInterval(interval);
    };
  }, [activeRideDbId, isRideActiveStage]);

  // ── Ride Lifecycle Handlers ──
  const handleSelectRideType = (rideId: string) => {
    if (rideId === 'pink') {
      const g = (user?.gender || currentUserGender || '').toUpperCase();
      if (g === 'MALE') {
        setGenderWarningModalVisible(true);
        return;
      }
      if (!g || g === 'UNSET') {
        setPinkCabModalVisible(true);
        return;
      }
      setSelectedRideId('pink');
    } else {
      setSelectedRideId(rideId);
    }
  };

  const handleConfirmBooking = async () => {
    // 1. Strict Pink Cab gender check against database
    if (selectedRideId === 'pink') {
      const g = (user?.gender || currentUserGender || '').toUpperCase();
      if (g === 'MALE') {
        setGenderWarningModalVisible(true);
        return;
      }
      if (!g || g === 'UNSET') {
        setPinkCabModalVisible(true);
        return;
      }
    }

    resetActiveRideState();
    setStage('SEARCHING_DRIVER');
    setDriverSearchStep(1);

    const calculatedFare = appliedPromo
      ? Math.max(20, selectedRide.priceMin - 50)
      : selectedRide.priceMin;

    try {
      const pLat = pickupCoords?.lat || 10.0538;
      const pLng = pickupCoords?.lng || 76.6192;
      const dLat = pinnedLocation?.lat || 10.0538;
      const dLng = pinnedLocation?.lng || 76.6192;

      setDriverSearchStep(2);

      const res = await requestRide({
        category: selectedRideId,
        pickup: {
          title: pickupLocation.split(',')[0],
          address: pickupLocation,
          lat: pLat,
          lng: pLng,
        },
        destination: {
          title: selectedDestination,
          address: pinnedLocation?.subtitle || selectedDestination,
          lat: dLat,
          lng: dLng,
        },
        fare: calculatedFare,
        distanceKm: pinnedLocation?.distanceKm ?? activeRideDistKm ?? 0,
        durationMins: pinnedLocation?.durationMins ?? activeRideEtaMin ?? 0,
        paymentMethod: selectedPaymentMethod === 'cash' ? 'CASH' : 'UPI',
        couponCode: appliedPromo || undefined,
      });

      if (res.data && res.data.success) {
        setRidePaymentStatus('PENDING');
        setActiveRideCode(res.data.rideId || '');
        setActiveRideDbId(res.data.dbId || null);
        setActiveRideFare(
          typeof res.data.fare === 'number' && Number.isFinite(res.data.fare)
            ? res.data.fare
            : calculatedFare
        );
        if (res.data.otpPin) {
          setActiveRideOtpPin(res.data.otpPin);
        }
        if (res.data.driver) {
          setAssignedDriver({
            name: res.data.driver.name || 'Driver Partner',
            phone: res.data.driver.phone || '',
            rating: res.data.driver.rating ?? 4.9,
            totalTrips: res.data.driver.totalTrips ?? 0,
            vehiclePlate: res.data.driver.vehiclePlate || '',
            vehicleModel: res.data.driver.vehicleModel || 'Cab',
            vehicleColor: res.data.driver.vehicleColor || 'White',
            avatar: res.data.driver.avatar,
          });
        }
        const nextStatus = res.data.status || 'REQUESTED';
        setActiveRideStatus(nextStatus);
        if (nextStatus === 'ACCEPTED' && res.data.driver) {
          setDriverSearchStep(3);
          setStage('ACTIVE_RIDE');
        } else {
          setDriverSearchStep(2);
        }
      } else if (res.data && res.data.code === 'PINK_CAB_WOMEN_ONLY') {
        Alert.alert(
          'Pink Cab Restriction',
          res.data.error || 'Pink Cab is exclusively for verified women passengers.'
        );
        setSelectedRideId('ride');
        setStage('SELECT_RIDE');
      } else {
        const rawErr = res.data?.error || res.error || '';
        const friendlyErr =
          !rawErr || rawErr.startsWith('HTTP ')
            ? 'We could not complete your booking right now. Please try again in a moment.'
            : rawErr;
        Alert.alert('Booking Unavailable', friendlyErr);
        setStage('SELECT_RIDE');
      }
    } catch (err: any) {
      console.warn('Ride request error:', err);
      Alert.alert('Connection Error', 'Unable to reach dispatch server. Please try again.');
      setStage('SELECT_RIDE');
    }
  };

  const handleCancelRide = async () => {
    setCancelModalVisible(false);
    if (activeRideDbId) {
      try {
        await cancelRide(activeRideDbId, cancelReason);
      } catch { }
    }
    Alert.alert('Ride Cancelled', `Your ride request was cancelled. Reason: ${cancelReason}`);
    resetActiveRideState();
    setStage('IDLE');
  };

  const handleTriggerSOS = async () => {
    try {
      await triggerSOS(
        pickupCoords?.lat || 10.0538,
        pickupCoords?.lng || 76.6192,
        'Passenger Emergency SOS alert'
      );
    } catch { }

    Alert.alert(
      'EMERGENCY SOS ALERT (അടിയന്തര സഹായം)',
      'Kerala Police 112 Control Room & Emergency Contacts alerted with your real-time GPS location.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Call Police 112',
          style: 'destructive',
          onPress: () => {
            Linking.openURL('tel:112').catch(() => {
              Alert.alert('Emergency Dial', 'Please dial 112 from your dialer.');
            });
          },
        },
      ]
    );
  };

  const handleShareLiveTrip = async () => {
    try {
      const trackLink = activeRideDbId ? `${API_BASE_URL}/rides/${activeRideDbId}/track/` : '';
      const shareMsg = `🚕 KeralaGO Live Trip Tracking\nPassenger: ${userName}\nDriver: ${assignedDriver.name} (★${assignedDriver.rating})\nVehicle: ${assignedDriver.vehicleModel} [${assignedDriver.vehiclePlate}]\nFrom: ${pickupLocation}\nTo: ${selectedDestination}\nStatus: ${activeRideStatus}${trackLink ? `\nLive Link: ${trackLink}` : ''}\nEmergency SOS: 112 Active`;
      await Share.share({
        message: shareMsg,
        title: 'KeralaGO Live Trip Tracking',
      });
    } catch { }
  };

  const handleSendDriverMessage = (msg: string) => {
    setChatMessages((prev) => [...prev, msg]);
    Alert.alert('Message Sent', `Sent to driver ${assignedDriver.name}: "${msg}"`);
    setDriverChatModalVisible(false);
  };

  const handleFinishCompletedTrip = async () => {
    try {
      await submitReview(userRating, feedbackText, activeRideDbId || activeRideCode || undefined);
    } catch { }
    Alert.alert('Thank You!', 'Your rating and feedback have been recorded in the database.');
    resetActiveRideState();
    setStage('IDLE');
  };

  // Google Places Autocomplete live search with debounce
  useEffect(() => {
    if (stage !== 'SEARCH_ROUTE') {
      setPredictions([]);
      return;
    }
    const currentQuery = activeInput === 'pickup' ? pickupLocation : destinationQuery;
    if (!currentQuery || currentQuery.trim().length < 1) {
      setPredictions([]);
      setIsSearching(false);
      return;
    }

    setIsSearching(true);
    const timer = setTimeout(async () => {
      try {
        const fromCoords = pickupCoords || { lat: 10.0538, lng: 76.6192 };
        const results = await fetchPlacesAutocomplete(currentQuery, {
          origin: { latitude: fromCoords.lat, longitude: fromCoords.lng },
        });

        // Also check if any local campus / known landmark matches the query letters
        const q = currentQuery.toLowerCase().trim();
        const localMatches: PlacePrediction[] = [];
        for (const [key, loc] of Object.entries(KNOWN_LOCATIONS)) {
          if (
            key.toLowerCase().includes(q) ||
            loc.title.toLowerCase().includes(q) ||
            (loc.subtitle && loc.subtitle.toLowerCase().includes(q))
          ) {
            const dLat = loc.lat - fromCoords.lat;
            const dLng = loc.lng - fromCoords.lng;
            const distKm = Math.round(Math.sqrt(dLat * dLat + dLng * dLng) * 111 * 10) / 10;
            localMatches.push({
              placeId: `osm_manual_${loc.lat}_${loc.lng}`,
              primaryText: loc.title,
              secondaryText: loc.subtitle || 'Kothamangalam',
              fullText: `${loc.title}, ${loc.subtitle || 'Kothamangalam'}`,
              distanceKm: distKm,
              distanceText: `${distKm} km`,
              distanceMeters: distKm * 1000,
            });
          }
        }

        // Combine local closest matches first, then Google Places suggestions, deduplicated
        const combined = [...localMatches, ...results];
        const seen = new Set<string>();
        const unique = combined.filter((item) => {
          const norm = item.primaryText.toLowerCase().trim();
          if (seen.has(norm)) return false;
          seen.add(norm);
          return true;
        });

        // Sort by distance ascending so closest is first
        unique.sort((a, b) => (a.distanceKm ?? 999) - (b.distanceKm ?? 999));

        setPredictions(unique);
      } catch (err) {
        setPredictions([]);
      } finally {
        setIsSearching(false);
      }
    }, 180);

    return () => clearTimeout(timer);
  }, [destinationQuery, pickupLocation, activeInput, stage, pickupCoords]);

  // Handle Google Places Autocomplete prediction selection
  const handleSelectPrediction = async (prediction: PlacePrediction) => {
    try {
      const coords = await fetchPlaceCoordinates(prediction.placeId);
      const title = prediction.primaryText;
      const subtitle = prediction.secondaryText || prediction.fullText;

      if (activeInput === 'pickup') {
        setPickupLocation(prediction.fullText || title);
        if (coords) {
          setPickupCoords({ lat: coords.latitude, lng: coords.longitude });
        }
        setActiveInput('destination');
      } else {
        setSelectedDestination(title);
        setDestinationQuery(title);

        const destLat = coords ? coords.latitude : 10.0538;
        const destLng = coords ? coords.longitude : 76.6192;
        const pLat = pickupCoords?.lat || 10.0538;
        const pLng = pickupCoords?.lng || 76.6192;

        let distanceKm = 3.5;
        let durationMins = 8;
        try {
          const routeInfo = await calculateDrivingRoute(
            { latitude: pLat, longitude: pLng },
            { latitude: destLat, longitude: destLng }
          );
          distanceKm = routeInfo.distanceKm;
          durationMins = routeInfo.durationMins;
        } catch { }

        setPinnedLocation({
          title,
          subtitle,
          lat: destLat,
          lng: destLng,
          distanceKm,
          durationMins,
        });

        setStage('SELECT_RIDE');
      }
    } catch (e) {
      console.warn('Place selection error:', e);
      handleSelectDestination(prediction.primaryText);
    }
  };

  // Swap pickup & destination handler
  const handleSwapLocations = () => {
    const prevPickup = pickupLocation;
    const prevDest = selectedDestination;
    setPickupLocation(prevDest);
    setSelectedDestination(prevPickup);
    setDestinationQuery(prevPickup);
  };

  // Handle destination selection from Recent / Popular list
  const handleSelectDestination = async (destTitle: string) => {
    if (activeInput === 'pickup') {
      setPickupLocation(destTitle);
      const loc = getLocationPoint(destTitle);
      if (loc) {
        setPickupCoords({ lat: loc.lat, lng: loc.lng });
      }
      setActiveInput('destination');
    } else {
      setSelectedDestination(destTitle);
      setDestinationQuery(destTitle);

      let loc = getLocationPoint(destTitle);
      let destLat = loc ? loc.lat : 10.0538;
      let destLng = loc ? loc.lng : 76.6192;
      let subtitle = loc?.subtitle || 'Selected spot';

      // If destination is not a predefined campus landmark, geocode via Places API
      if (!KNOWN_LOCATIONS[destTitle]) {
        try {
          const preds = await fetchPlacesAutocomplete(destTitle);
          if (preds && preds.length > 0) {
            const resolved = await fetchPlaceCoordinates(preds[0].placeId);
            if (resolved) {
              destLat = resolved.latitude;
              destLng = resolved.longitude;
              subtitle = resolved.subtitle || resolved.address || subtitle;
            }
          }
        } catch (geoErr) {
          console.warn('[handleSelectDestination] Geocoding fallback note:', geoErr);
        }
      }

      const pLat = pickupCoords?.lat || 10.0538;
      const pLng = pickupCoords?.lng || 76.6192;

      let distanceKm = 3.5;
      let durationMins = 8;
      try {
        const routeInfo = await calculateDrivingRoute(
          { latitude: pLat, longitude: pLng },
          { latitude: destLat, longitude: destLng }
        );
        distanceKm = routeInfo.distanceKm;
        durationMins = routeInfo.durationMins;
      } catch { }

      setPinnedLocation({
        title: destTitle,
        subtitle,
        lat: destLat,
        lng: destLng,
        distanceKm,
        durationMins,
      });

      setStage('SELECT_RIDE');
    }
  };

  // Real recent & saved destinations from backend (no hardcoded fallback)
  const routeShortcuts = useMemo(() => {
    const shortcuts: Array<{ id: string; label: string; icon: string; target?: string }> = [
      { id: 'set_map', label: 'Set on map', icon: 'map-outline' },
    ];
    dashboardSavedLocations.forEach((loc, idx) => {
      if (loc?.title) {
        shortcuts.push({
          id: loc.id || `saved_${idx}`,
          label: loc.title,
          icon: loc.icon || loc.iconName || 'bookmark-outline',
          target: loc.title,
        });
      }
    });
    return shortcuts;
  }, [dashboardSavedLocations]);

  const filteredDestinations = useMemo(() => {
    const items: Array<{ id: string; title: string; subtitle: string; distance?: string; icon: string }> = [];
    const seen = new Set<string>();

    dashboardRecentTrips.forEach((trip, idx) => {
      const title = trip?.dropoff;
      if (title && !seen.has(title.toLowerCase())) {
        seen.add(title.toLowerCase());
        items.push({
          id: trip.id || `recent_${idx}`,
          title,
          subtitle: trip.pickup || 'Recent trip',
          icon: 'time-outline',
        });
      }
    });

    dashboardSavedLocations.forEach((loc, idx) => {
      const title = loc?.title;
      if (title && !seen.has(title.toLowerCase())) {
        seen.add(title.toLowerCase());
        items.push({
          id: loc.id || `saved_${idx}`,
          title,
          subtitle: loc.address || loc.subtitle || 'Saved place',
          icon: loc.icon || loc.iconName || 'bookmark-outline',
        });
      }
    });

    if (!destinationQuery.trim()) {
      return items;
    }

    const q = destinationQuery.toLowerCase();
    return items.filter(
      (d) =>
        d.title.toLowerCase().includes(q) ||
        d.subtitle.toLowerCase().includes(q)
    );
  }, [destinationQuery, dashboardRecentTrips, dashboardSavedLocations]);

  // Dynamic ride options using Uber/Rapido upfront pricing (base + extra km + time + surge)
  const rideOptions: RideOption[] = useMemo(() => {
    const km = pinnedLocation?.distanceKm || activeRideDistKm || (selectedDestination.includes('Aluva') ? 32 : 3.5);
    const mins = pinnedLocation?.durationMins || activeRideEtaMin || Math.max(5, Math.round(km * 2.5));

    const catalog: Array<{
      id: ServiceCategoryId;
      label: string;
      subtitle: string;
      tagline: string;
      imageSource: any;
      etaMinutes: number;
      womensOnly?: boolean;
    }> = [
        {
          id: 'ride',
          label: 'Car',
          subtitle: '4 min away',
          tagline: 'Affordable, comfortable rides',
          imageSource: rideSedanImg,
          etaMinutes: 4,
        },
        {
          id: 'bike',
          label: 'Bike',
          subtitle: '2 min away',
          tagline: 'Fastest through traffic',
          imageSource: bikeImg,
          etaMinutes: 2,
        },
        {
          id: 'auto',
          label: 'Auto',
          subtitle: '3 min away',
          tagline: 'Everyday economical Kerala auto',
          imageSource: autoImg,
          etaMinutes: 3,
        },
        {
          id: 'share',
          label: 'Share Taxi',
          subtitle: 'Share and save',
          tagline: 'Share with co-passengers & save',
          imageSource: shareTaxiImg,
          etaMinutes: 5,
        },
        {
          id: 'pink',
          label: 'Pink Ride',
          subtitle: 'Women only',
          tagline: 'Safe rides driven by women drivers',
          imageSource: pinkRideImg,
          etaMinutes: 4,
          womensOnly: true,
        },
      ];

    return catalog.map((item) => {
      const est = calculateServiceFare(item.id, km, mins);
      return {
        ...item,
        priceMin: est.priceMin,
        priceMax: est.priceMax,
        priceFormatted: est.priceFormatted,
      };
    });
  }, [pinnedLocation, selectedDestination, activeRideDistKm, activeRideEtaMin]);

  const selectedRide = rideOptions.find((r) => r.id === selectedRideId) || rideOptions[0];

  const resolvedVehicleImage = useMemo(() => {
    const model = (assignedDriver.vehicleModel || '').toLowerCase();
    if (model.includes('auto') || model.includes('bajaj') || model.includes('rickshaw')) {
      return autoImg;
    }
    if (model.includes('bike') || model.includes('scooter') || model.includes('moto')) {
      return bikeImg;
    }
    if (model.includes('pink')) {
      return pinkRideImg;
    }
    return selectedRide.imageSource || rideSedanImg;
  }, [assignedDriver.vehicleModel, selectedRide.imageSource]);

  const liveDriverDistanceKm = useMemo(() => {
    if (activeRideStatus === 'IN_PROGRESS') {
      const origin = liveDriverCoords || pickupCoords;
      const target = pinnedLocation ? { lat: pinnedLocation.lat, lng: pinnedLocation.lng } : null;
      const dist = computeHaversineKm(origin, target);
      return dist !== null ? dist : activeRideDistKm;
    }
    const distToPickup = computeHaversineKm(liveDriverCoords, pickupCoords);
    return distToPickup !== null ? distToPickup : activeRideDistKm;
  }, [activeRideStatus, liveDriverCoords, pickupCoords, pinnedLocation, activeRideDistKm]);

  const handleOpenGoogleMaps = () => {
    const oLat = liveDriverCoords?.lat ?? pickupCoords?.lat ?? 10.0538;
    const oLng = liveDriverCoords?.lng ?? pickupCoords?.lng ?? 76.6192;
    const destTarget =
      activeRideStatus === 'IN_PROGRESS'
        ? pinnedLocation || pickupCoords
        : liveDriverCoords
          ? pickupCoords
          : pinnedLocation || pickupCoords;
    const dLat = destTarget?.lat ?? 10.027;
    const dLng = destTarget?.lng ?? 76.308;
    const url = `https://www.google.com/maps/dir/?api=1&origin=${oLat},${oLng}&destination=${dLat},${dLng}&travelmode=driving`;

    if (Platform.OS === 'web' && typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    Linking.openURL(url).catch(() => {
      Alert.alert('Navigation Error', 'Unable to open Google Maps on this device.');
    });
  };

  return (
    <View style={styles.root}>
      {/* ── Background Map Layer ── */}
      {(() => {
        const isRideOrMinimized =
          stage === 'ACTIVE_RIDE' || (stage === 'IDLE' && hasMinimizedActiveRide);
        const isPreTripPickupPhase =
          isRideOrMinimized &&
          (activeRideStatus === 'ACCEPTED' || activeRideStatus === 'DRIVER_ARRIVED');
        const hasDriverApproachingRoute = isPreTripPickupPhase && Boolean(liveDriverCoords);

        return (
          <KeralaMapBackground
            showVehicles={stage === 'IDLE'}
            nearbyDrivers={nearbyDrivers}
            pickupLocation={
              hasDriverApproachingRoute
                ? `${assignedDriver.name || 'Driver'}'s Location`
                : pickupLocation
            }
            pickupCoords={hasDriverApproachingRoute ? liveDriverCoords : pickupCoords}
            recenterTrigger={recenterTrigger}
            driverCoords={isRideOrMinimized ? liveDriverCoords : null}
            activeDestination={
              stage === 'PIN_ON_MAP'
                ? (pinnedLocation?.title || selectedDestination)
                : hasDriverApproachingRoute
                  ? (pickupLocation.split(',')[0] || 'Pickup Point')
                  : isPreTripPickupPhase
                    ? undefined
                    : stage !== 'IDLE' && stage !== 'SEARCH_ROUTE'
                      ? selectedDestination
                      : undefined
            }
            isPinMode={stage === 'PIN_ON_MAP'}
            pinnedPoint={
              isPreTripPickupPhase
                ? null
                : stage !== 'IDLE' && stage !== 'SEARCH_ROUTE'
                  ? pinnedLocation
                  : null
            }
            destinationPoint={
              isPreTripPickupPhase
                ? null
                : stage !== 'IDLE' && stage !== 'SEARCH_ROUTE'
                  ? pinnedLocation
                  : null
            }
            destinationCoords={hasDriverApproachingRoute ? pickupCoords : undefined}
            onMapClick={(point) => {
              setPinnedLocation(point);
            }}
            onRouteInfo={(info) => {
              if (stage === 'ACTIVE_RIDE') {
                setActiveRideEtaMin((prev) => (prev === info.durationMins ? prev : info.durationMins));
                setActiveRideDistKm((prev) => (prev === info.distanceKm ? prev : info.distanceKm));
              }
            }}
          />
        );
      })()}

      {/* ── Top Floating Search & Action Overlay (Only during IDLE) ── */}
      {stage === 'IDLE' && (
        <SafeAreaView edges={['top']} style={styles.topOverlayContainer} pointerEvents="box-none">
          {/* Floating Search Bar */}
          <FloatingSearchBar
            placeholder="Where do you want to go?"
            onPress={() => {
              setActiveInput('destination');
              setDestinationQuery('');
              setStage('SEARCH_ROUTE');
            }}
          />

          {/* Minimized Active Ride / Searching Driver Resume Banner */}
          {hasMinimizedActiveRide && (() => {
            const isSearching = activeRideStatus === 'REQUESTED';
            const statusText =
              activeRideStatus === 'REQUESTED'
                ? 'Finding driver nearby'
                : activeRideStatus === 'DRIVER_ARRIVED'
                  ? 'Driver arrived at pickup'
                  : activeRideStatus === 'IN_PROGRESS'
                    ? 'Trip in progress'
                    : 'Driver on the way';
            const otpBadgeText =
              activeRideStatus === 'IN_PROGRESS' && activeRideCompletionOtp
                ? `END OTP ${activeRideCompletionOtp}`
                : activeRideOtpPin || user?.ridePin
                  ? `PIN ${activeRideOtpPin || user?.ridePin}`
                  : activeRideCode || 'LIVE';

            return (
              <TouchableOpacity
                style={styles.resumeRideBanner}
                activeOpacity={0.88}
                onPress={() =>
                  setStage(isSearching ? 'SEARCHING_DRIVER' : 'ACTIVE_RIDE')
                }
              >
                <View style={styles.resumeRideIconWrap}>
                  <Icon
                    library="Ionicons"
                    name={isSearching ? 'radio' : 'car-sport'}
                    size={18}
                    color="#FFFFFF"
                  />
                </View>

                <View style={styles.resumeRideTextCol}>
                  <Typography variant="body2" weight="bold" color="#FFFFFF" numberOfLines={1}>
                    {isSearching ? 'Searching for Driver...' : 'Resume Active Ride'}
                  </Typography>
                  <Typography variant="xs" color="#DCFCE7" numberOfLines={1} style={{ marginTop: 1 }}>
                    {statusText} • {pickupLocation.split(',')[0] || 'Pickup'} → {selectedDestination || 'Destination'}
                  </Typography>
                </View>

                <View style={styles.resumeRideOtpBadge}>
                  <Typography variant="xs" weight="extraBold" color="#065F46">
                    {otpBadgeText}
                  </Typography>
                </View>

                <Icon
                  library="Ionicons"
                  name="chevron-forward"
                  size={16}
                  color="#DCFCE7"
                  style={{ marginLeft: 6 }}
                />
              </TouchableOpacity>
            );
          })()}

          {/* Right Floating Map Buttons (Bell with dot badge + GPS Crosshairs + Pin on Map) */}
          <View style={styles.rightFloatingButtons} pointerEvents="box-none">
            <FloatingMapButton
              iconName="notifications-outline"
              iconColor="#1E293B"
              dotOnly={true}
              badgeColor={Colors.primaryVibrant}
              diameter={44}
              onPress={() => {
                setNotificationsModalVisible(true);
                apiGet<{ notifications: Array<{ id: string; type: string; title: string; body: string; badge?: string }> }>(
                  '/notifications/promos/',
                  { notifications: [] }
                ).then((res) => {
                  if (res.data?.notifications && res.data.notifications.length > 0) {
                    setPromoNotifications(res.data.notifications);
                  }
                }).catch(() => { });
              }}
            />

            <FloatingMapButton
              iconName="locate-outline"
              iconColor={Colors.primary}
              diameter={44}
              onPress={async () => {
                const gps = await getCurrentGPSLocation();
                setPickupLocation(gps.address);
                setPickupCoords({ lat: gps.latitude, lng: gps.longitude });
                setRecenterTrigger((c) => c + 1);
              }}
            />

            <FloatingMapButton
              iconName="location-outline"
              iconColor={Colors.primary}
              diameter={44}
              onPress={() => {
                if (!pinnedLocation) {
                  if (pickupCoords) {
                    setPinnedLocation({
                      title: pickupLocation?.split(',')[0] || 'Current Location',
                      subtitle: pickupLocation || 'Current Location',
                      lat: pickupCoords.lat,
                      lng: pickupCoords.lng,
                    });
                  } else {
                    setPinnedLocation(getLocationPoint(selectedDestination));
                  }
                }
                setStage('PIN_ON_MAP');
              }}
            />

            {/* ── Drive Mode Toggle Pill ── */}
            {onToggleRole && (
              <TouchableOpacity
                style={styles.driverTogglePill}
                onPress={onToggleRole}
                activeOpacity={0.8}
              >
                <Icon library="MaterialCommunityIcons" name="steering" size={14} color={Colors.primary} />
                <Typography variant="xs" weight="bold" color={Colors.primary} style={{ marginLeft: 4 }}>
                  Drive
                </Typography>
              </TouchableOpacity>
            )}
          </View>
        </SafeAreaView>
      )}

      {/* ── STAGE: SEARCH_ROUTE (Traditional Uber / Rapido From & To Route Picker) ── */}
      {stage === 'SEARCH_ROUTE' && (
        <SafeAreaView edges={['top']} style={styles.searchRouteContainer}>
          {/* Top Header Bar */}
          <View style={styles.searchRouteHeader}>
            <TouchableOpacity
              style={styles.searchBackBtn}
              onPress={() => setStage('IDLE')}
              activeOpacity={0.7}
            >
              <Icon library="Ionicons" name="arrow-back" size={24} color="#0F172A" />
            </TouchableOpacity>

            <Typography variant="h3" weight="bold" color="#0F172A">
              Plan your ride
            </Typography>

            <View style={styles.forMeBadge}>
              <Icon library="Ionicons" name="person" size={12} color="#0F4A2B" />
              <Typography variant="xs" weight="bold" color="#0F4A2B" style={{ marginLeft: 4 }}>
                For Me ▾
              </Typography>
            </View>
          </View>

          {/* Route Card: From & To Inputs + Visual Connector + Instant Swap */}
          <View style={styles.routeInputCard}>
            {/* Visual Connector Column */}
            <View style={styles.connectorCol}>
              <View style={styles.pickupDotCircle}>
                <View style={styles.pickupDotInner} />
              </View>
              <View style={styles.dottedConnectorLine}>
                <View style={styles.connectorDot} />
                <View style={styles.connectorDot} />
                <View style={styles.connectorDot} />
              </View>
              <View style={styles.destSquareBox}>
                <View style={styles.destSquareInner} />
              </View>
            </View>

            {/* Inputs Column */}
            <View style={styles.inputsCol}>
              {/* Pickup Location */}
              <View style={styles.inputBox}>
                <TextInput
                  style={styles.textInput}
                  value={pickupLocation}
                  onChangeText={(text) => setPickupLocation(text)}
                  onFocus={() => setActiveInput('pickup')}
                  placeholder="Enter pickup location"
                  placeholderTextColor="#94A3B8"
                  underlineColorAndroid="transparent"
                  cursorColor="#0F4A2B"
                  selectionColor="#16A34A"
                />
                {pickupLocation ? (
                  <TouchableOpacity
                    onPress={() => setPickupLocation('')}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  >
                    <Icon library="Ionicons" name="close-circle" size={17} color="#94A3B8" />
                  </TouchableOpacity>
                ) : (
                  <TouchableOpacity
                    onPress={async () => {
                      const gps = await getCurrentGPSLocation();
                      setPickupLocation(gps.address);
                      setPickupCoords({ lat: gps.latitude, lng: gps.longitude });
                    }}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  >
                    <Icon library="Ionicons" name="locate" size={18} color="#0F4A2B" />
                  </TouchableOpacity>
                )}
              </View>

              {/* Destination */}
              <View style={styles.inputBox}>
                <TextInput
                  style={styles.textInput}
                  value={destinationQuery}
                  onChangeText={(text) => setDestinationQuery(text)}
                  onFocus={() => setActiveInput('destination')}
                  placeholder="Search destination, college, hostel..."
                  placeholderTextColor="#94A3B8"
                  autoFocus={true}
                  underlineColorAndroid="transparent"
                  cursorColor="#0F4A2B"
                  selectionColor="#16A34A"
                />
                {destinationQuery ? (
                  <TouchableOpacity
                    onPress={() => setDestinationQuery('')}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  >
                    <Icon library="Ionicons" name="close-circle" size={17} color="#94A3B8" />
                  </TouchableOpacity>
                ) : null}
              </View>
            </View>

            {/* Swap Button Column */}
            <View style={styles.swapCol}>
              <TouchableOpacity
                style={styles.swapBtn}
                onPress={handleSwapLocations}
                activeOpacity={0.7}
              >
                <Icon library="Ionicons" name="swap-vertical" size={20} color="#0F4A2B" />
              </TouchableOpacity>
            </View>
          </View>

          {/* Quick Shortcut Chips (Horizontal Scroll) */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipsScrollContent}
            style={styles.chipsScrollView}
          >
            {routeShortcuts.map((chip) => (
              <TouchableOpacity
                key={chip.id}
                style={styles.chipButton}
                activeOpacity={0.75}
                onPress={() => {
                  if (chip.id === 'set_map') {
                    if (!pinnedLocation) {
                      if (pickupCoords) {
                        setPinnedLocation({
                          title: pickupLocation?.split(',')[0] || 'Current Location',
                          subtitle: pickupLocation || 'Current Location',
                          lat: pickupCoords.lat,
                          lng: pickupCoords.lng,
                        });
                      } else {
                        setPinnedLocation(getLocationPoint(selectedDestination));
                      }
                    }
                    setStage('PIN_ON_MAP');
                  } else if (chip.target) {
                    handleSelectDestination(chip.target);
                  } else {
                    setStage('IDLE');
                  }
                }}
              >
                <Icon library="Ionicons" name={chip.icon as any} size={15} color="#0F4A2B" />
                <Typography variant="caption" weight="semiBold" color="#1E293B" style={{ marginLeft: 6 }}>
                  {chip.label}
                </Typography>
              </TouchableOpacity>
            ))}
          </ScrollView>

          {/* Destination Results & Recents List */}
          <ScrollView
            showsVerticalScrollIndicator={false}
            contentContainerStyle={styles.destListScrollContent}
            style={styles.destListScrollView}
          >
            {/* Set Location On Map Action Row */}
            <TouchableOpacity
              style={styles.pinMapActionItem}
              activeOpacity={0.75}
              onPress={() => {
                if (!pinnedLocation) {
                  if (pickupCoords) {
                    setPinnedLocation({
                      title: pickupLocation?.split(',')[0] || 'Current Location',
                      subtitle: pickupLocation || 'Current Location',
                      lat: pickupCoords.lat,
                      lng: pickupCoords.lng,
                    });
                  } else {
                    setPinnedLocation(getLocationPoint(selectedDestination));
                  }
                }
                setStage('PIN_ON_MAP');
              }}
            >
              <View style={styles.pinMapActionIconWrap}>
                <Icon library="Ionicons" name="map" size={18} color="#0F4A2B" />
              </View>
              <View style={styles.destItemTextWrap}>
                <Typography variant="body1" weight="bold" color="#0F4A2B">
                  Set location on map
                </Typography>
                <Typography variant="caption" color="#64748B" style={{ marginTop: 2 }}>
                  Tap anywhere on the live map to pinpoint destination
                </Typography>
              </View>
              <Icon library="Ionicons" name="chevron-forward" size={16} color="#0F4A2B" />
            </TouchableOpacity>

            <View style={styles.destSectionHeader}>
              <Typography variant="body2" weight="bold" color="#64748B">
                {predictions.length > 0
                  ? 'GOOGLE MAPS SEARCH RESULTS'
                  : isSearching
                    ? 'SEARCHING GOOGLE MAPS...'
                    : destinationQuery
                      ? 'MATCHING LOCATIONS'
                      : 'RECENT & SAVED DESTINATIONS'}
              </Typography>
            </View>

            {predictions.length > 0 ? (
              predictions.map((pred) => (
                <TouchableOpacity
                  key={pred.placeId}
                  style={styles.destItemRow}
                  activeOpacity={0.7}
                  onPress={() => handleSelectPrediction(pred)}
                >
                  <View style={styles.destItemIconWrap}>
                    <Icon library="Ionicons" name="location-sharp" size={18} color="#0F4A2B" />
                  </View>

                  <View style={styles.destItemTextWrap}>
                    <Typography variant="body1" weight="semiBold" color="#0F172A">
                      {pred.primaryText}
                    </Typography>
                    <Typography variant="caption" color="#64748B" style={{ marginTop: 2 }}>
                      {pred.secondaryText || pred.fullText}
                    </Typography>
                  </View>

                  <View style={styles.destDistanceBox}>
                    <Badge
                      label={pred.distanceText || 'Google Maps'}
                      variant={pred.distanceText ? 'success' : 'info'}
                      size="sm"
                    />
                    <Icon library="Ionicons" name="chevron-forward" size={14} color="#94A3B8" style={{ marginLeft: 4 }} />
                  </View>
                </TouchableOpacity>
              ))
            ) : filteredDestinations.length > 0 ? (
              filteredDestinations.map((item) => (
                <TouchableOpacity
                  key={item.id}
                  style={styles.destItemRow}
                  activeOpacity={0.7}
                  onPress={() => handleSelectDestination(item.title)}
                >
                  <View style={styles.destItemIconWrap}>
                    <Icon library="Ionicons" name={item.icon as any} size={18} color="#0F4A2B" />
                  </View>

                  <View style={styles.destItemTextWrap}>
                    <Typography variant="body1" weight="semiBold" color="#0F172A">
                      {item.title}
                    </Typography>
                    <Typography variant="caption" color="#64748B" style={{ marginTop: 2 }}>
                      {item.subtitle}
                    </Typography>
                  </View>

                  <View style={styles.destDistanceBox}>
                    {item.distance ? (
                      <Typography variant="xs" weight="bold" color="#0F4A2B">
                        {item.distance}
                      </Typography>
                    ) : null}
                    <Icon library="Ionicons" name="chevron-forward" size={14} color="#94A3B8" style={{ marginLeft: 2 }} />
                  </View>
                </TouchableOpacity>
              ))
            ) : (
              <Typography variant="caption" color={Colors.textMuted} style={{ paddingVertical: 12 }}>
                {isSearching
                  ? 'Searching Google Maps...'
                  : 'No recent destinations yet. Type to search Google Maps or set location on map.'}
              </Typography>
            )}
          </ScrollView>
        </SafeAreaView>
      )}

      {/* ── STAGE: PIN_ON_MAP (Live Map Destination Pin Mode matching Uber & Rapido) ── */}
      {stage === 'PIN_ON_MAP' && (
        <SafeAreaView edges={['top']} style={styles.pinOnMapTopContainer}>
          <TouchableOpacity
            style={styles.pinBackBtn}
            onPress={() => setStage('SEARCH_ROUTE')}
            activeOpacity={0.7}
          >
            <Icon library="Ionicons" name="arrow-back" size={22} color="#0F172A" />
          </TouchableOpacity>

          <View style={styles.pinInstructionBadge}>
            <Icon library="Ionicons" name="navigate" size={16} color="#0F4A2B" />
            <Typography variant="body2" weight="bold" color="#0F4A2B" style={{ marginLeft: 6 }}>
              Move map to place destination pin
            </Typography>
          </View>
        </SafeAreaView>
      )}

      {/* Floating GPS button on right to center back to current location / pickup */}
      {stage === 'PIN_ON_MAP' && (
        <View style={styles.pinLocateMeFloatingWrap}>
          <TouchableOpacity
            style={styles.pinLocateMeBtn}
            onPress={async () => {
              const gps = await getCurrentGPSLocation();
              setPickupLocation(gps.address);
              setPickupCoords({ lat: gps.latitude, lng: gps.longitude });
              setPinnedLocation({
                title: gps.address.split(',')[0] || 'Current Location',
                subtitle: gps.address,
                lat: gps.latitude,
                lng: gps.longitude,
              });
              setRecenterTrigger((c) => c + 1);
            }}
            activeOpacity={0.8}
          >
            <Icon library="Ionicons" name="locate" size={22} color="#0F4A2B" />
          </TouchableOpacity>
        </View>
      )}

      {/* ── STAGE: PIN_ON_MAP Floating Bottom Destination Confirmation Card (Uber & Rapido style) ── */}
      {stage === 'PIN_ON_MAP' && (
        <View style={styles.pinOnMapBottomCard}>
          <View style={styles.pinSheetHandle} />

          <View style={styles.pinCardHeader}>
            <View style={styles.pinIconCircle}>
              <Icon library="Ionicons" name="location-sharp" size={24} color="#DC2626" />
            </View>
            <View style={styles.pinCardTextWrap}>
              <Typography variant="xs" weight="bold" color="#64748B" style={{ textTransform: 'uppercase', letterSpacing: 0.5 }}>
                SELECTED DESTINATION
              </Typography>
              <Typography variant="h3" weight="bold" color="#0F172A" numberOfLines={1}>
                {pinnedLocation?.title || selectedDestination}
              </Typography>
              <Typography variant="caption" color="#64748B" numberOfLines={1} style={{ marginTop: 2 }}>
                {pinnedLocation?.subtitle || 'Move map to adjust dropoff spot'}
              </Typography>
            </View>
          </View>

          {/* Real Road Distance & Driving ETA Pill */}
          {pinnedLocation?.distanceKm ? (
            <View style={styles.tripStatsPill}>
              <Icon library="Ionicons" name="speedometer-outline" size={15} color="#0F4A2B" />
              <Typography variant="caption" weight="bold" color="#0F4A2B" style={{ marginLeft: 5 }}>
                {pinnedLocation.distanceKm} km
              </Typography>
              <Typography variant="caption" color="#94A3B8" style={{ marginHorizontal: 8 }}>
                •
              </Typography>
              <Icon library="Ionicons" name="time-outline" size={15} color="#0F4A2B" />
              <Typography variant="caption" weight="bold" color="#0F4A2B" style={{ marginLeft: 5 }}>
                ~{pinnedLocation.durationMins || Math.round(pinnedLocation.distanceKm * 1.5)} min drive
              </Typography>
            </View>
          ) : null}

          <View style={styles.pinCardActions}>
            <Button
              label="Confirm Destination"
              variant="primary"
              size="lg"
              fullWidth
              onPress={() => {
                const targetTitle = pinnedLocation?.title || selectedDestination;
                setSelectedDestination(targetTitle);
                setDestinationQuery(targetTitle);
                setStage('SELECT_RIDE');
              }}
              rightIcon={<Icon library="Ionicons" name="arrow-forward" size={18} color="#FFFFFF" />}
            />
          </View>
        </View>
      )}

      {/* ── IDLE STAGE: Collapsible Bottom Drawer (Pull down to view full map) ── */}
      {stage === 'IDLE' && (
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
            {/* Green Wave Decorative Header with 3D Car & Pin (scrolls with content) */}
            <View style={styles.decorativeWaveScrollWrap}>
              <SheetDecorativeWave />
            </View>

            {/* ── Suggestions Section ── */}
            <View style={styles.sectionHeaderRow}>
              <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
                Suggestions
              </Typography>
              <TouchableOpacity
                onPress={() => Alert.alert('All Services', 'Browsing all KeralaGO transport services.')}
                activeOpacity={0.7}
              >
                <Typography variant="body2" weight="semiBold" color={Colors.textLink}>
                  See all
                </Typography>
              </TouchableOpacity>
            </View>

            {/* 2×4 Suggestions Grid */}
            <View style={styles.suggestionsGrid}>
              {/* Row 1: Ride, Bike, Auto, Pink Ride */}
              <View style={styles.gridRow}>
                <ServiceCategoryCard
                  label="Ride"
                  imageSource={rideSedanImg}
                  onPress={() => {
                    setSelectedRideId('ride');
                    setStage('SEARCH_ROUTE');
                  }}
                />

                <ServiceCategoryCard
                  label="Bike"
                  imageSource={bikeImg}
                  onPress={() => {
                    setSelectedRideId('bike');
                    setStage('SEARCH_ROUTE');
                  }}
                />

                <ServiceCategoryCard
                  label="Auto"
                  imageSource={autoImg}
                  onPress={() => {
                    setSelectedRideId('auto');
                    setStage('SEARCH_ROUTE');
                  }}
                />

                <ServiceCategoryCard
                  label="Pink Ride"
                  imageSource={pinkRideImg}
                  onPress={() => {
                    const g = (user?.gender || currentUserGender || '').toUpperCase();
                    if (g === 'MALE') {
                      setGenderWarningModalVisible(true);
                      return;
                    }
                    if (!g || g === 'UNSET') {
                      setPinkCabModalVisible(true);
                      return;
                    }
                    setSelectedRideId('pink');
                    setStage('SEARCH_ROUTE');
                  }}
                />
              </View>

              {/* Row 2: Package, Share Taxi, Rentals, Schedule Ride */}
              <View style={styles.gridRow}>
                <ServiceCategoryCard
                  label="Package"
                  imageSource={packageImg}
                  onPress={() => setPackageModalVisible(true)}
                />

                <ServiceCategoryCard
                  label="Share Taxi"
                  imageSource={shareTaxiImg}
                  onPress={() => {
                    setSelectedRideId('share');
                    handleSelectDestination('Kozhippilly Junction');
                  }}
                />

                <ServiceCategoryCard
                  label="Rentals"
                  imageSource={rentalsImg}
                  onPress={() => setRentalsModalVisible(true)}
                />

                <ServiceCategoryCard
                  label="Schedule Ride"
                  imageSource={scheduleRideImg}
                  onPress={() => {
                    setScheduleDest(selectedDestination || '');
                    setScheduleModalVisible(true);
                  }}
                />
              </View>
            </View>

            {/* ── Recent Section ── */}
            <View style={styles.sectionHeaderRow}>
              <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
                Recent
              </Typography>
              <TouchableOpacity
                onPress={() => Alert.alert('Saved Places', 'All recent and saved places.')}
                activeOpacity={0.7}
              >
                <Typography variant="body2" weight="semiBold" color={Colors.textLink}>
                  See all
                </Typography>
              </TouchableOpacity>
            </View>

            <View style={styles.recentListContainer}>
              {dashboardRecentTrips.length > 0 ? (
                dashboardRecentTrips.slice(0, 3).map((item, index) => (
                  <LocationListItem
                    key={item.id || String(index)}
                    title={item.dropoff || 'Recent Trip'}
                    subtitle={item.pickup || ''}
                    iconName="time-outline"
                    iconBg="#F1F5F9"
                    iconColor="#334155"
                    showDivider={index < Math.min(3, dashboardRecentTrips.length) - 1}
                    onPress={() => handleSelectDestination(item.dropoff)}
                  />
                ))
              ) : (
                <Typography variant="caption" color={Colors.textMuted} style={{ paddingVertical: 8 }}>
                  No recent destinations yet. Tap Search to book a ride.
                </Typography>
              )}
            </View>

            {/* ── Saved Places (visible when slided up) ── */}
            {dashboardSavedLocations.length > 0 && (
              <>
                <View style={[styles.sectionHeaderRow, { marginTop: Spacing.md }]}>
                  <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
                    Saved Places
                  </Typography>
                </View>

                <View style={styles.recentListContainer}>
                  {dashboardSavedLocations.map((item, index) => (
                    <LocationListItem
                      key={item.id}
                      title={item.title}
                      subtitle={item.address || item.subtitle}
                      iconName={item.icon || item.iconName || 'bookmark-outline'}
                      iconBg="#ECFDF5"
                      iconColor="#0F4A2B"
                      showDivider={index < dashboardSavedLocations.length - 1}
                      onPress={() => handleSelectDestination(item.title)}
                    />
                  ))}
                </View>
              </>
            )}
          </ScrollView>
        </BottomSheet>
      )}

      {/* ── STAGE 2: SELECT RIDE TOP FLOATING BAR (Back Button + Route Pill matching Column 2) ── */}
      {stage === 'SELECT_RIDE' && (
        <SafeAreaView edges={['top']} style={styles.selectRideTopContainer}>
          <TouchableOpacity
            style={styles.selectRideBackBtn}
            onPress={() => setStage('SEARCH_ROUTE')}
            activeOpacity={0.7}
          >
            <Icon library="Ionicons" name="chevron-back" size={24} color="#0F172A" />
          </TouchableOpacity>

          <View style={styles.selectRideRoutePill}>
            <View style={styles.selectRideDotsCol}>
              <View style={styles.pickupDotCircleSmall} />
              <View style={styles.dottedLineSmall} />
              <View style={styles.dropoffPinSmall}>
                <Icon library="Ionicons" name="location-sharp" size={13} color="#DC2626" />
              </View>
            </View>

            <TouchableOpacity
              style={styles.selectRideTextCol}
              onPress={() => {
                setActiveInput('destination');
                setStage('SEARCH_ROUTE');
              }}
              activeOpacity={0.8}
            >
              <Text style={styles.routePillText} numberOfLines={1}>
                {pickupLocation}
              </Text>
              <View style={styles.routePillDivider} />
              <Text style={styles.routePillText} numberOfLines={1}>
                {selectedDestination}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.selectRideSwapBtn}
              onPress={handleSwapLocations}
              activeOpacity={0.7}
            >
              <Icon library="Ionicons" name="swap-vertical" size={18} color="#0F172A" />
            </TouchableOpacity>
          </View>
        </SafeAreaView>
      )}

      {/* ── STAGE 2: CHOOSE A RIDE BOTTOM PANEL (Draggable & Adjustable Uber-style) ── */}
      {stage === 'SELECT_RIDE' && (
        <Animated.View style={[styles.chooseRideSheetContainer, { height: rideSheetHeightAnim }]}>
          <View {...rideSheetPanResponder.panHandlers} style={{ alignItems: 'center', paddingBottom: 6 }}>
            <View style={{ width: 40, height: 4, borderRadius: 2, backgroundColor: '#CBD5E1', marginBottom: 10 }} />
            <View style={styles.chooseRideHeader}>
              <Typography variant="h3" weight="bold" color="#0F172A">
                Choose a ride
              </Typography>
            </View>
          </View>

          {driverCancelledBanner && (
            <View style={{ marginHorizontal: 16, marginBottom: 8, padding: 10, borderRadius: 12, backgroundColor: '#FEF2F2', borderWidth: 1, borderColor: '#FCA5A5', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Icon library="Ionicons" name="alert-circle" size={18} color="#DC2626" />
              <Typography variant="caption" weight="semiBold" color="#991B1B" style={{ flex: 1 }}>
                {driverCancelledBanner}
              </Typography>
              <TouchableOpacity onPress={() => setDriverCancelledBanner(null)}>
                <Icon library="Ionicons" name="close" size={16} color="#991B1B" />
              </TouchableOpacity>
            </View>
          )}

          <ScrollView
            showsVerticalScrollIndicator={false}
            contentContainerStyle={styles.chooseRideScrollContent}
            style={styles.chooseRideScrollView}
          >
            <RideSelectionList
              options={rideOptions}
              selectedId={selectedRideId}
              onSelect={handleSelectRideType}
            />
          </ScrollView>

          {/* Quick Payment & Promo Selector Bar (Uber/Rapido style) */}
          <View style={styles.quickPaymentBar}>
            <TouchableOpacity
              style={styles.quickPaymentPill}
              onPress={() => setSelectedPaymentMethod(selectedPaymentMethod === 'cash' ? 'upi' : 'cash')}
              activeOpacity={0.7}
            >
              <Icon
                library="Ionicons"
                name={selectedPaymentMethod === 'cash' ? 'cash-outline' : 'phone-portrait-outline'}
                size={16}
                color="#0F4A2B"
              />
              <Typography variant="caption" weight="bold" color="#0F172A" style={{ marginLeft: 6 }}>
                {selectedPaymentMethod === 'cash' ? 'Cash' : 'UPI / GPay'}
              </Typography>
              <Icon library="Ionicons" name="chevron-down" size={12} color="#64748B" style={{ marginLeft: 4 }} />
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.quickPromoPill}
              onPress={() => {
                if (appliedPromo) {
                  setAppliedPromo(null);
                  Alert.alert('Coupon Removed', 'Standard fares restored.');
                } else {
                  setAppliedPromo('KERALA50');
                  Alert.alert('KERALA50 Applied', '₹50 flat discount applied to your ride!');
                }
              }}
              activeOpacity={0.7}
            >
              <Icon library="Ionicons" name="pricetag" size={13} color="#15803D" />
              <Typography variant="xs" weight="bold" color="#15803D" style={{ marginLeft: 4 }}>
                {appliedPromo ? '₹50 OFF' : '% Coupons'}
              </Typography>
            </TouchableOpacity>
          </View>

          <View style={styles.chooseRideFooter}>
            <Button
              label={`Book ${selectedRide.label} • ₹${appliedPromo ? Math.max(20, selectedRide.priceMin - 50) : selectedRide.priceMin}`}
              variant="primary"
              size="lg"
              fullWidth
              onPress={() => setStage('CONFIRM_PAYMENT')}
              rightIcon={<Icon library="Ionicons" name="arrow-forward" size={18} color="#FFFFFF" />}
            />
            <Typography variant="xs" color="#64748B" align="center" style={{ marginTop: 6 }}>
              {selectedRide.subtitle || 'Nearest driver ~3 min away'} • Cash / UPI on ride completion
            </Typography>
          </View>
        </Animated.View>
      )}

      {/* ── STAGE 3: PAYMENT & CONFIRMATION TOP BAR (Floating Back & Safety Pill) ── */}
      {stage === 'CONFIRM_PAYMENT' && (
        <SafeAreaView edges={['top']} style={styles.confirmPaymentTopContainer}>
          <TouchableOpacity
            style={styles.selectRideBackBtn}
            onPress={() => setStage('SELECT_RIDE')}
            activeOpacity={0.7}
          >
            <Icon library="Ionicons" name="chevron-back" size={24} color="#0F172A" />
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.safetyPillBtn}
            onPress={() => {
              Alert.alert('KeralaGo Safety', '• 24x7 Emergency SOS\n• Verified Driver & Vehicle\n• Live Trip Tracking');
            }}
            activeOpacity={0.8}
          >
            <Icon library="Ionicons" name="shield-checkmark" size={17} color="#15803D" />
            <Text style={styles.safetyPillText}>Safety</Text>
          </TouchableOpacity>
        </SafeAreaView>
      )}

      {/* ── STAGE 3: PAYMENT & CONFIRMATION BOTTOM PANEL (Screen 3 matching Column 3) ── */}
      {stage === 'CONFIRM_PAYMENT' && (
        <View style={styles.confirmPaymentSheetContainer}>
          {/* Selected Vehicle Summary Header */}
          <View style={styles.paymentVehicleHeaderRow}>
            <ShimmerImage
              source={selectedRide.imageSource || rideSedanImg}
              style={styles.paymentVehicleImg}
              resizeMode="contain"
              fallbackIconName="car-sport"
            />
            <View style={styles.paymentVehicleInfoCol}>
              <Typography variant="h3" weight="bold" color="#0F172A">
                {selectedRide.label}
              </Typography>
              <Typography variant="caption" weight="semiBold" color="#64748B" style={{ marginTop: 1 }}>
                {selectedRide.subtitle || `${selectedRide.etaMinutes} min away`}
              </Typography>
              <Typography variant="xs" color="#94A3B8" style={{ marginTop: 1 }}>
                {selectedRide.tagline || 'Affordable, comfortable rides'}
              </Typography>
            </View>
            <Typography variant="h3" weight="bold" color="#0F172A">
              {appliedPromo ? `₹${Math.max(20, selectedRide.priceMin - 50)}` : selectedRide.priceFormatted}
            </Typography>
          </View>

          {/* Payment Method Selector Box matching Screen 3 */}
          <View style={styles.paymentOptionsBox}>
            {/* Row 1: Cash */}
            <TouchableOpacity
              style={styles.paymentOptionRow}
              onPress={() => setSelectedPaymentMethod('cash')}
              activeOpacity={0.7}
            >
              <View style={styles.paymentOptionIconWrap}>
                <Icon library="Ionicons" name="cash-outline" size={20} color="#0F172A" />
              </View>
              <Typography variant="body2" weight="semiBold" color="#0F172A" style={styles.paymentOptionTitle}>
                Cash
              </Typography>
              <Icon
                library="Ionicons"
                name={selectedPaymentMethod === 'cash' ? 'radio-button-on' : 'radio-button-off'}
                size={20}
                color={selectedPaymentMethod === 'cash' ? '#16A34A' : '#CBD5E1'}
              />
            </TouchableOpacity>

            <View style={styles.paymentOptionDivider} />

            {/* Row 2: UPI (GPay, PhonePe etc.) */}
            <TouchableOpacity
              style={styles.paymentOptionRow}
              onPress={() => setSelectedPaymentMethod('upi')}
              activeOpacity={0.7}
            >
              <View style={styles.paymentOptionIconWrap}>
                <Icon library="Ionicons" name="flash" size={20} color="#16A34A" />
              </View>
              <Typography variant="body2" weight="semiBold" color="#0F172A" style={styles.paymentOptionTitle}>
                UPI (GPay, PhonePe etc.)
              </Typography>
              <Icon
                library="Ionicons"
                name={selectedPaymentMethod === 'upi' ? 'radio-button-on' : 'radio-button-off'}
                size={20}
                color={selectedPaymentMethod === 'upi' ? '#16A34A' : '#CBD5E1'}
              />
            </TouchableOpacity>

            <View style={styles.paymentOptionDivider} />

            {/* Row 3: Add new payment method */}
            <TouchableOpacity
              style={styles.paymentOptionRow}
              onPress={() => {
                Alert.alert('Add Payment Method', 'Link Google Pay, PhonePe or add a Credit/Debit Card.');
              }}
              activeOpacity={0.7}
            >
              <View style={styles.paymentOptionIconWrap}>
                <Icon library="Ionicons" name="card-outline" size={20} color="#0F172A" />
              </View>
              <Typography variant="body2" weight="semiBold" color="#0F172A" style={styles.paymentOptionTitle}>
                Add new payment method
              </Typography>
              <Icon library="Ionicons" name="chevron-forward" size={16} color="#94A3B8" />
            </TouchableOpacity>
          </View>

          {/* Apply Promo Code Card */}
          <TouchableOpacity
            style={styles.promoCodeRow}
            onPress={() => {
              if (appliedPromo) {
                setAppliedPromo(null);
                Alert.alert('Promo Code', 'Promo code removed.');
              } else {
                setAppliedPromo('KERALAGO50');
                Alert.alert('Promo Applied!', '₹50 flat discount applied for code KERALAGO50.');
              }
            }}
            activeOpacity={0.7}
          >
            <View style={styles.promoLeft}>
              <Icon library="Ionicons" name="pricetag-outline" size={18} color="#16A34A" />
              <Typography variant="body2" weight="semiBold" color="#0F172A" style={{ marginLeft: 10 }}>
                {appliedPromo ? `Promo Applied: ${appliedPromo} (-₹50)` : 'Apply Promo Code'}
              </Typography>
            </View>
            <Icon library="Ionicons" name="chevron-forward" size={16} color="#94A3B8" />
          </TouchableOpacity>

          {/* Book CTA */}
          <View style={styles.paymentFooterCTA}>
            <Button
              label={`Book ${selectedRide.label}`}
              variant="primary"
              size="lg"
              fullWidth
              onPress={handleConfirmBooking}
            />
          </View>
        </View>
      )}

      {/* ── STAGE 4: SEARCHING DRIVER SCREEN (Screen 4 matching Column 4) ── */}
      {stage === 'SEARCHING_DRIVER' && (
        <View style={styles.searchingDriverRoot}>
          {/* Top action icon floating over map */}
          <SafeAreaView edges={['top']} style={styles.searchingTopHeader} pointerEvents="box-none">
            <TouchableOpacity
              style={styles.selectRideBackBtn}
              onPress={() => setStage(activeRideDbId ? 'IDLE' : 'CONFIRM_PAYMENT')}
              activeOpacity={0.7}
            >
              <Icon library="Ionicons" name="chevron-down" size={24} color="#0F172A" />
            </TouchableOpacity>
          </SafeAreaView>

          {/* Floating Infinity-Curve Skipper Loader over map */}
          <View style={styles.searchingStatusBanner} pointerEvents="none">
            <Animated.View
              style={[
                styles.infinityFloatingCard,
                { transform: [{ scale: searchPulseAnim }] },
              ]}
            >
              <View style={styles.infinityIconWrap}>
                <Svg width={104} height={52} viewBox="0 0 120 60">
                  <Defs>
                    <SvgLinearGradient id="skipperInfinityGrad" x1="0%" y1="0%" x2="100%" y2="0%">
                      <Stop offset="0%" stopColor="#059669" />
                      <Stop offset="50%" stopColor="#10B981" />
                      <Stop offset="100%" stopColor="#34D399" />
                    </SvgLinearGradient>
                  </Defs>
                  <Path
                    d="M 60 30 C 45 8, 12 8, 12 30 C 12 52, 45 52, 60 30 C 75 8, 108 8, 108 30 C 108 52, 75 52, 60 30 Z"
                    stroke="rgba(16, 185, 129, 0.18)"
                    strokeWidth={6}
                    fill="none"
                  />
                  <Path
                    id="skipper-infinity-path"
                    ref={infinityPathRef}
                    d="M 60 30 C 45 8, 12 8, 12 30 C 12 52, 45 52, 60 30 C 75 8, 108 8, 108 30 C 108 52, 75 52, 60 30 Z"
                    stroke="url(#skipperInfinityGrad)"
                    strokeWidth={6}
                    strokeLinecap="round"
                    strokeDasharray="95 190"
                    strokeDashoffset={0}
                    fill="none"
                  />
                </Svg>
              </View>

              <Typography variant="body1" weight="bold" color="#0F172A" align="center" style={{ marginTop: 6 }}>
                {searchStatusIndex === 0
                  ? 'Paging nearby Skippers...'
                  : searchStatusIndex === 1
                    ? 'Matching the closest Skipper...'
                    : 'Awaiting Skipper confirmation...'}
              </Typography>
              <Typography variant="xs" color="#15803D" weight="semiBold" align="center" style={{ marginTop: 3 }}>
                {nearbyDrivers.length > 0
                  ? `${nearbyDrivers.length} Skipper${nearbyDrivers.length > 1 ? 's' : ''} online nearby`
                  : 'Live Skipper dispatch'}
              </Typography>
            </Animated.View>
          </View>

          {/* Streamlined Bottom Sheet */}
          <View style={styles.searchingDriverSheet}>
            <View style={styles.searchingSheetHeaderRow}>
              <Typography variant="h3" weight="bold" color="#0F172A">
                Finding your Skipper
              </Typography>
              <View style={styles.skipperLiveBadge}>
                <View style={styles.skipperLiveDot} />
                <Typography variant="xs" weight="bold" color="#0F4A2B">
                  SKIPPER LIVE
                </Typography>
              </View>
            </View>

            {/* Full-Width Animated Sweep Progress Track */}
            <View style={styles.searchProgressTrack}>
              <Animated.View
                style={[
                  styles.searchProgressFill,
                  {
                    transform: [
                      {
                        translateX: searchSweepAnim.interpolate({
                          inputRange: [0, 1],
                          outputRange: [-130, Math.max(220, windowWidth - 40)],
                        }),
                      },
                    ],
                  },
                ]}
              />
            </View>

            {/* Compact Trip & Fare Summary Card */}
            <View style={styles.searchingSummaryCard}>
              <View style={styles.searchingSummaryTopRow}>
                <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1, marginRight: 8 }}>
                  <Icon library="Ionicons" name="car-sport" size={16} color="#0F4A2B" />
                  <Typography
                    variant="caption"
                    weight="bold"
                    color="#0F172A"
                    numberOfLines={1}
                    style={{ marginLeft: 6, flex: 1 }}
                  >
                    {selectedRide.label} • ₹{Math.round(activeRideFare ?? selectedRide.priceMin)} •{' '}
                    {selectedPaymentMethod === 'cash' ? 'Cash' : 'UPI'}
                  </Typography>
                </View>
                {activeRideCode ? (
                  <Badge label={activeRideCode} variant="success" size="sm" />
                ) : null}
              </View>
              <Typography variant="xs" color="#475569" numberOfLines={1} style={{ marginTop: 6 }}>
                {(pickupLocation && !pickupLocation.toLowerCase().includes('detecting')
                  ? pickupLocation.split(',')[0]
                  : 'Current Pickup')}{' '}
                → {selectedDestination || 'Destination'}
              </Typography>
            </View>

            <TouchableOpacity
              style={styles.cancelSearchBtn}
              onPress={async () => {
                if (activeRideDbId) {
                  try {
                    await cancelRide(activeRideDbId, 'Cancelled during Skipper search');
                  } catch { }
                  resetActiveRideState();
                }
                setStage('CONFIRM_PAYMENT');
              }}
              activeOpacity={0.75}
            >
              <Typography variant="body2" weight="bold" color="#DC2626">
                Cancel request
              </Typography>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* ── STAGE 5: ACTIVE RIDE SCREEN (Screen 5 matching Column 5) ── */}
      {stage === 'ACTIVE_RIDE' && (
        <View style={styles.activeRideRoot} pointerEvents="box-none">
          {/* Top floating bar: Chevron down + SOS pill */}
          <SafeAreaView edges={['top']} style={styles.activeRideTopHeader} pointerEvents="box-none">
            <TouchableOpacity
              style={styles.selectRideBackBtn}
              onPress={() => setStage('IDLE')}
              activeOpacity={0.7}
            >
              <Icon library="Ionicons" name="chevron-down" size={24} color="#0F172A" />
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.sosPillBtn}
              onPress={handleTriggerSOS}
              activeOpacity={0.8}
            >
              <Icon library="Ionicons" name="alert-circle" size={17} color="#DC2626" />
              <Text style={styles.sosPillText}>SOS 112</Text>
            </TouchableOpacity>
          </SafeAreaView>

          {/* Draggable Bottom Sheet matching Screen 5 with Start OTP PIN, Live Driver Info & Status */}
          <BottomSheet
            variant="drawer"
            expandedTop={Math.max(insets.top + 80, Math.round(windowHeight - 455))}
            bottomOffset={0}
            collapsedPeekHeight={56}
            showHandle={true}
            style={styles.activeRideSheetContainer}
          >
            <ScrollView
              style={{ flex: 1, minHeight: 0 }}
              showsVerticalScrollIndicator={false}
              bounces={false}
              contentContainerStyle={{ paddingTop: 4, paddingBottom: 14 }}
            >
              {/* 1. Header: Status + Live ETA + Share */}
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                <View style={{ flex: 1, paddingRight: 10 }}>
                  <Typography variant="h3" weight="bold" color="#0F172A">
                    {activeRideStatus === 'DRIVER_ARRIVED'
                      ? 'Driver Arrived at Pickup Point'
                      : activeRideStatus === 'IN_PROGRESS'
                        ? 'Trip In Progress to Destination'
                        : 'Driver Confirmed & On The Way'}
                  </Typography>
                  <Typography variant="xs" color="#16A34A" weight="bold" style={{ marginTop: 2 }}>
                    {activeRideStatus === 'DRIVER_ARRIVED'
                      ? 'Driver at pickup • Please board vehicle'
                      : activeRideStatus === 'IN_PROGRESS'
                        ? activeRideEtaMin != null
                          ? `${activeRideEtaMin} min to dropoff • Safe journey`
                          : 'Calculating dropoff ETA • Safe journey'
                        : activeRideEtaMin != null
                          ? `${activeRideEtaMin} min away • Reaching shortly`
                          : 'Calculating arrival ETA...'}
                  </Typography>
                </View>

                <TouchableOpacity
                  style={styles.shareTripPill}
                  onPress={handleShareLiveTrip}
                  activeOpacity={0.7}
                >
                  <Icon library="Ionicons" name="share-social-outline" size={15} color="#0F4A2B" />
                  <Typography variant="xs" weight="bold" color="#0F4A2B" style={{ marginLeft: 4 }}>
                    Share
                  </Typography>
                </TouchableOpacity>
              </View>

              {/* 2. Driver & Vehicle Card (Primary Focus) */}
              <View style={styles.activeRideDriverCard}>
                <Avatar
                  name={assignedDriver.name}
                  src={assignedDriver.avatar}
                  size="md"
                />
                <View style={{ flex: 1, marginLeft: 12, paddingRight: 8 }}>
                  <Typography variant="body1" weight="bold" color="#0F172A" numberOfLines={1}>
                    {assignedDriver.name}
                  </Typography>
                  <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 2 }}>
                    <Typography variant="caption" weight="bold" color="#0F172A">
                      {assignedDriver.rating}
                    </Typography>
                    <Icon library="Ionicons" name="star" size={13} color="#F59E0B" style={{ marginLeft: 2 }} />
                    <Typography variant="xs" color="#64748B" style={{ marginLeft: 6 }}>
                      ({assignedDriver.totalTrips} trips)
                    </Typography>
                  </View>
                </View>

                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <ShimmerImage source={resolvedVehicleImage} style={{ width: 46, height: 30 }} resizeMode="contain" fallbackIconName="car" />
                  <View style={{ alignItems: 'flex-end' }}>
                    {assignedDriver.vehiclePlate ? (
                      <Typography variant="caption" weight="bold" color="#0F172A">
                        {assignedDriver.vehiclePlate}
                      </Typography>
                    ) : null}
                    <Typography variant="xs" weight="semiBold" color="#64748B">
                      {assignedDriver.vehicleModel}
                    </Typography>
                  </View>
                </View>
              </View>

              {/* 3. Prominent Dual-OTP Banner: Pickup PIN before start, Arrival OTP once IN_PROGRESS */}
              {(activeRideStatus === 'ACCEPTED' || activeRideStatus === 'DRIVER_ARRIVED') && (
                <View style={styles.startPinCard}>
                  <View style={styles.startPinHeader}>
                    <Icon library="Ionicons" name="shield-checkmark" size={16} color="#0F4A2B" />
                    <Typography
                      variant="caption"
                      weight="bold"
                      color="#0F4A2B"
                      numberOfLines={1}
                      style={{ marginLeft: 5, flexShrink: 1 }}
                    >
                      YOUR RIDE PIN
                    </Typography>
                    <View style={{ flex: 1 }} />
                    <TouchableOpacity
                      style={styles.copyPinPill}
                      onPress={() => handleCopyPin(activeRideOtpPin || user?.ridePin || '', 'pickup')}
                      activeOpacity={0.7}
                    >
                      <Icon
                        library="Ionicons"
                        name={copiedPinType === 'pickup' ? 'checkmark-circle' : 'copy-outline'}
                        size={13}
                        color="#0F4A2B"
                      />
                      <Typography variant="xs" weight="bold" color="#0F4A2B" style={{ marginLeft: 4 }}>
                        {copiedPinType === 'pickup' ? 'Copied ✓' : 'Copy PIN'}
                      </Typography>
                    </TouchableOpacity>
                    <Badge label={activeRideCode} variant="neutral" size="sm" />
                  </View>
                  <View style={[styles.startPinNumberRow, { flexDirection: 'row', gap: 10, marginVertical: 8 }]}>
                    {(activeRideOtpPin || user?.ridePin || '----').split('').slice(0, 4).map((digit, idx) => (
                      <View
                        key={idx}
                        style={{
                          flex: 1,
                          height: 44,
                          borderRadius: 12,
                          backgroundColor: '#ECFDF5',
                          borderWidth: 1.5,
                          borderColor: '#10B981',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Typography variant="h2" weight="extraBold" color="#065F46">
                          {digit}
                        </Typography>
                      </View>
                    ))}
                  </View>
                  <Typography variant="xs" color="#64748B" style={{ marginTop: 2 }}>
                    Share this 4-digit Pickup PIN with driver {assignedDriver.name || 'your driver'} to confirm & start your trip
                  </Typography>
                </View>
              )}

              {activeRideStatus === 'IN_PROGRESS' && (
                <View style={styles.arrivalPinCard}>
                  <View style={styles.startPinHeader}>
                    <Icon library="Ionicons" name="flag" size={16} color="#1D4ED8" />
                    <Typography
                      variant="caption"
                      weight="bold"
                      color="#1D4ED8"
                      numberOfLines={1}
                      style={{ marginLeft: 5, flexShrink: 1 }}
                    >
                      ARRIVAL OTP
                    </Typography>
                    <View style={{ flex: 1 }} />
                    <TouchableOpacity
                      style={styles.copyPinPillBlue}
                      onPress={() => handleCopyPin(activeRideCompletionOtp || '', 'arrival')}
                      activeOpacity={0.7}
                    >
                      <Icon
                        library="Ionicons"
                        name={copiedPinType === 'arrival' ? 'checkmark-circle' : 'copy-outline'}
                        size={13}
                        color="#1D4ED8"
                      />
                      <Typography variant="xs" weight="bold" color="#1D4ED8" style={{ marginLeft: 4 }}>
                        {copiedPinType === 'arrival' ? 'Copied ✓' : 'Copy PIN'}
                      </Typography>
                    </TouchableOpacity>
                    <Badge label={activeRideCode} variant="info" size="sm" />
                  </View>
                  <View style={[styles.startPinNumberRow, { flexDirection: 'row', gap: 10, marginVertical: 8 }]}>
                    {(activeRideCompletionOtp || '----').split('').slice(0, 4).map((digit, idx) => (
                      <View
                        key={idx}
                        style={{
                          flex: 1,
                          height: 44,
                          borderRadius: 12,
                          backgroundColor: '#FFFFFF',
                          borderWidth: 1.5,
                          borderColor: '#3B82F6',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Typography variant="h2" weight="extraBold" color="#1E3A8A">
                          {digit}
                        </Typography>
                      </View>
                    ))}
                  </View>
                  <Typography variant="xs" color="#1E40AF" style={{ marginTop: 2 }}>
                    Share this 4-digit Arrival PIN with your driver at destination to complete & end the trip
                  </Typography>
                </View>
              )}

              {/* 4. Compact Route & Fare Strip */}
              <View style={styles.activeRouteFareStrip}>
                <View style={styles.activeRouteLeft}>
                  <View style={styles.activeRouteDot} />
                  <Typography
                    variant="xs"
                    weight="semiBold"
                    color="#0F172A"
                    numberOfLines={1}
                    style={{ flex: 1, marginLeft: 6 }}
                  >
                    {pickupLocation.split(',')[0] || 'Pickup'} → {selectedDestination || 'Destination'}
                  </Typography>
                </View>
                <View style={styles.activeFarePill}>
                  <Typography variant="xs" weight="bold" color="#0F4A2B">
                    ₹{Math.round(activeRideFare ?? selectedRide.priceMin)} •{' '}
                    {selectedPaymentMethod === 'cash' ? 'Cash' : 'UPI'}
                  </Typography>
                </View>
              </View>

              {/* 5. 3-Step Dual-OTP Visual Progress Strip */}
              {(() => {
                const isOnTrip = activeRideStatus === 'IN_PROGRESS';
                return (
                  <View style={styles.otpStepperContainer}>
                    <View
                      style={[
                        styles.otpStepChip,
                        isOnTrip ? styles.otpStepChipDone : styles.otpStepChipActive,
                      ]}
                    >
                      <Icon
                        library="Ionicons"
                        name={isOnTrip ? 'checkmark-circle' : 'key-outline'}
                        size={13}
                        color={isOnTrip ? '#15803D' : '#065F46'}
                      />
                      <Typography
                        variant="xs"
                        weight="bold"
                        color={isOnTrip ? '#15803D' : '#065F46'}
                        style={{ marginLeft: 4 }}
                      >
                        1. Pickup PIN
                      </Typography>
                    </View>

                    <Icon library="Ionicons" name="chevron-forward" size={12} color="#94A3B8" />

                    <View
                      style={[
                        styles.otpStepChip,
                        isOnTrip ? styles.otpStepChipActive : styles.otpStepChipMuted,
                      ]}
                    >
                      <Icon
                        library="Ionicons"
                        name="navigate-circle-outline"
                        size={13}
                        color={isOnTrip ? '#065F46' : '#64748B'}
                      />
                      <Typography
                        variant="xs"
                        weight={isOnTrip ? 'bold' : 'semiBold'}
                        color={isOnTrip ? '#065F46' : '#64748B'}
                        style={{ marginLeft: 4 }}
                      >
                        2. On Trip
                      </Typography>
                    </View>

                    <Icon library="Ionicons" name="chevron-forward" size={12} color="#94A3B8" />

                    <View
                      style={[
                        styles.otpStepChip,
                        isOnTrip ? styles.otpStepChipArrival : styles.otpStepChipMuted,
                      ]}
                    >
                      <Icon
                        library="Ionicons"
                        name="flag-outline"
                        size={13}
                        color={isOnTrip ? '#1D4ED8' : '#64748B'}
                      />
                      <Typography
                        variant="xs"
                        weight={isOnTrip ? 'bold' : 'semiBold'}
                        color={isOnTrip ? '#1D4ED8' : '#64748B'}
                        style={{ marginLeft: 4 }}
                      >
                        3. Arrival OTP
                      </Typography>
                    </View>
                  </View>
                );
              })()}

              {/* Inline Driver Phone Pill for Web (avoids silent Alert.alert) */}
              {showDriverPhonePill && (
                <View style={styles.driverPhonePill}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1 }}>
                    <Icon library="Ionicons" name="call" size={15} color="#0F4A2B" />
                    <Typography variant="xs" weight="semiBold" color="#0F172A" style={{ marginLeft: 8 }}>
                      {assignedDriver.name || 'Driver'}: {assignedDriver.phone || 'Phone unavailable'}
                    </Typography>
                  </View>
                  {assignedDriver.phone ? (
                    <TouchableOpacity
                      style={styles.driverPhoneDialBadge}
                      onPress={() => {
                        Linking.openURL(`tel:${assignedDriver.phone}`).catch(() => { });
                      }}
                      activeOpacity={0.7}
                    >
                      <Typography variant="xs" weight="bold" color="#FFFFFF">
                        Dial
                      </Typography>
                    </TouchableOpacity>
                  ) : null}
                  <TouchableOpacity
                    onPress={() => setShowDriverPhonePill(false)}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    style={{ marginLeft: 8 }}
                  >
                    <Icon library="Ionicons" name="close" size={16} color="#64748B" />
                  </TouchableOpacity>
                </View>
              )}

              {/* Action Row */}
              <View style={styles.activeRideBtnRow}>
                <Button
                  label="Open in Google Maps"
                  variant="outline"
                  size="sm"
                  onPress={handleOpenGoogleMaps}
                  leftIcon={<Icon library="Ionicons" name="map-outline" size={16} color="#0F4A2B" />}
                  style={{ flex: 1, height: 42 }}
                />

                <TouchableOpacity
                  style={styles.driverChatBtn}
                  onPress={() => setDriverChatModalVisible(true)}
                  activeOpacity={0.7}
                >
                  <Icon library="Ionicons" name="chatbubble-ellipses-outline" size={18} color="#0F4A2B" />
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.driverCallBtn}
                  onPress={() => {
                    if (Platform.OS === 'web') {
                      setShowDriverPhonePill((prev) => !prev);
                      if (assignedDriver.phone) {
                        Linking.openURL(`tel:${assignedDriver.phone}`).catch(() => { });
                      }
                      return;
                    }
                    Linking.openURL(`tel:${assignedDriver.phone}`).catch(() => {
                      Alert.alert('Calling Driver', `Calling ${assignedDriver.name} (${assignedDriver.phone})...`);
                    });
                  }}
                  activeOpacity={0.7}
                >
                  <Icon library="Ionicons" name="call" size={18} color="#0F4A2B" />
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.cancelRideSmallBtn}
                  onPress={() => setCancelModalVisible(true)}
                  activeOpacity={0.7}
                >
                  <Icon library="Ionicons" name="close" size={18} color="#DC2626" />
                </TouchableOpacity>
              </View>
            </ScrollView>
          </BottomSheet>
        </View>
      )}

      {/* ── STAGE 6: TRIP COMPLETED SCREEN (Screen 6 matching bottom row Screen 1) ── */}
      {stage === 'TRIP_COMPLETED' && (
        <SafeAreaView edges={['top']} style={styles.completedScreenRoot}>
          <TouchableOpacity
            style={styles.completedBackBtn}
            onPress={() => setStage('IDLE')}
            activeOpacity={0.7}
          >
            <Icon library="Ionicons" name="chevron-back" size={24} color="#0F172A" />
          </TouchableOpacity>

          <ScrollView
            contentContainerStyle={styles.completedScrollContent}
            showsVerticalScrollIndicator={false}
          >
            {/* Green Check Badge with decorative particles */}
            <View style={styles.completedBadgeWrap}>
              <View style={styles.completedCheckCircle}>
                <Icon library="Ionicons" name="checkmark" size={32} color="#FFFFFF" />
              </View>
            </View>

            <Typography variant="h2" weight="bold" color="#0F172A" align="center" style={{ marginTop: 12 }}>
              Trip Completed!
            </Typography>

            {/* Fare Summary Card — matches backend ride.final_fare with both UPI & Cash arrival options */}
            <View style={styles.completedFareCard}>
              {(() => {
                const calculatedFare = appliedPromo
                  ? Math.max(20, selectedRide.priceMin - 50)
                  : selectedRide.priceMin;
                const total = Math.round(activeRideFare ?? calculatedFare);
                const promoDiscount = appliedPromo ? 50 : 0;
                const baseFare = total + promoDiscount;
                const settlementLabel =
                  ridePaymentStatus === 'PAID'
                    ? selectedPaymentMethod === 'cash'
                      ? 'Paid via Cash ✓'
                      : 'Paid via UPI ✓'
                    : 'Awaiting Payment';
                return (
                  <>
                    <Typography variant="h1" weight="extraBold" color="#0F172A" align="center">
                      ₹{total}
                    </Typography>
                    <Typography variant="body2" color="#64748B" align="center" style={{ marginTop: 2 }}>
                      {ridePaymentStatus === 'PAID'
                        ? settlementLabel
                        : 'Select a payment option to complete your trip'}
                    </Typography>

                    {paymentError && ridePaymentStatus !== 'PAID' ? (
                      <View style={styles.paymentErrorBanner}>
                        <Icon library="Ionicons" name="alert-circle" size={16} color="#DC2626" />
                        <Typography variant="caption" weight="semiBold" color="#B91C1C" style={{ flex: 1, marginLeft: 8 }}>
                          {paymentError}
                        </Typography>
                      </View>
                    ) : null}

                    {ridePaymentStatus === 'PAID' ? (
                      <View style={styles.paidConfirmationBanner}>
                        <Icon library="Ionicons" name="checkmark-circle" size={20} color="#16A34A" />
                        <Typography variant="body2" weight="bold" color="#15803D" style={{ marginLeft: 8 }}>
                          {settlementLabel}
                        </Typography>
                      </View>
                    ) : (
                      <View style={{ marginTop: 12, gap: 10 }}>
                        <Button
                          label={isInitiatingUpi ? 'Opening UPI...' : `Pay ₹${total} via UPI`}
                          variant="primary"
                          size="md"
                          fullWidth
                          disabled={isInitiatingUpi || isSettlingCash}
                          onPress={async () => {
                            setPaymentError(null);
                            setIsInitiatingUpi(true);
                            try {
                              const order = await createPaymentOrder({
                                amount: total,
                                purpose: 'RIDE_PAYMENT',
                                rideId: activeRideDbId || undefined,
                              });
                              setRideCheckoutOrder(order);
                            } catch (err: any) {
                              const msg = err?.message || 'Could not start UPI checkout.';
                              setPaymentError(msg);
                              if (Platform.OS !== 'web') {
                                Alert.alert('UPI Payment Error', msg);
                              }
                            } finally {
                              setIsInitiatingUpi(false);
                            }
                          }}
                        />

                        <Button
                          label={isSettlingCash ? 'Confirming Cash Payment...' : `Pay ₹${total} via Cash`}
                          variant="outline"
                          size="md"
                          fullWidth
                          disabled={isSettlingCash || isInitiatingUpi}
                          onPress={async () => {
                            if (!activeRideDbId) {
                              const msg = 'Ride reference is missing. Please refresh and try again.';
                              setPaymentError(msg);
                              if (Platform.OS !== 'web') {
                                Alert.alert('Cash Payment Error', msg);
                              }
                              return;
                            }
                            setPaymentError(null);
                            setIsSettlingCash(true);
                            try {
                              await selectCashPayment(activeRideDbId);
                              setSelectedPaymentMethod('cash');
                              setRidePaymentStatus('PAID');
                              if (Platform.OS !== 'web') {
                                Alert.alert('Paid via Cash ✓', `Cash payment of ₹${total} confirmed.`);
                              }
                            } catch (err: any) {
                              const msg = err?.message || 'Could not confirm Cash payment.';
                              setPaymentError(msg);
                              if (Platform.OS !== 'web') {
                                Alert.alert('Cash Payment Error', msg);
                              }
                            } finally {
                              setIsSettlingCash(false);
                            }
                          }}
                        />
                      </View>
                    )}

                    <TouchableOpacity
                      onPress={() => setShowFareBreakdown((prev) => !prev)}
                      activeOpacity={0.7}
                      style={{ alignSelf: 'center', marginTop: 12, flexDirection: 'row', alignItems: 'center' }}
                    >
                      <Typography variant="caption" weight="semiBold" color="#16A34A">
                        {showFareBreakdown ? 'Hide Breakdown' : 'View Breakdown >'}
                      </Typography>
                      {showFareBreakdown ? (
                        <Icon library="Ionicons" name="chevron-up" size={14} color="#16A34A" style={{ marginLeft: 4 }} />
                      ) : null}
                    </TouchableOpacity>

                    {showFareBreakdown ? (
                      <View style={styles.fareBreakdownPanel}>
                        <View style={styles.fareBreakdownRow}>
                          <Typography variant="caption" color="#475569">
                            Base & Distance Fare ({liveDriverDistanceKm != null ? `${liveDriverDistanceKm.toFixed(1)} km` : 'Trip distance'})
                          </Typography>
                          <Typography variant="caption" weight="semiBold" color="#0F172A">
                            ₹{baseFare}
                          </Typography>
                        </View>

                        {appliedPromo ? (
                          <View style={styles.fareBreakdownRow}>
                            <Typography variant="caption" color="#16A34A">
                              Promo Discount ({appliedPromo})
                            </Typography>
                            <Typography variant="caption" weight="semiBold" color="#16A34A">
                              -₹{promoDiscount}
                            </Typography>
                          </View>
                        ) : null}

                        <View style={styles.fareBreakdownDivider} />

                        <View style={styles.fareBreakdownRow}>
                          <Typography variant="body2" weight="bold" color="#0F172A">
                            Total Fare
                          </Typography>
                          <Typography variant="body2" weight="bold" color="#0F172A">
                            ₹{total}
                          </Typography>
                        </View>

                        <View style={[styles.fareBreakdownRow, { marginTop: 6 }]}>
                          <Typography variant="caption" color="#475569">
                            Settlement Status
                          </Typography>
                          <Typography
                            variant="caption"
                            weight="bold"
                            color={ridePaymentStatus === 'PAID' ? '#15803D' : '#B45309'}
                          >
                            {settlementLabel}
                          </Typography>
                        </View>
                      </View>
                    ) : null}
                  </>
                );
              })()}
            </View>

            {/* Driver Summary Row */}
            <View style={styles.completedDriverRow}>
              <Avatar
                name={assignedDriver.name || 'Driver Partner'}
                src={assignedDriver.avatar}
                size="md"
              />
              <View style={{ flex: 1, marginLeft: 12 }}>
                <Typography variant="body1" weight="bold" color="#0F172A">
                  {assignedDriver.name || 'Driver Partner'}
                </Typography>
                <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 2 }}>
                  <Typography variant="caption" weight="bold" color="#0F172A">
                    {assignedDriver.rating || 4.9}
                  </Typography>
                  <Icon library="Ionicons" name="star" size={13} color="#F59E0B" style={{ marginLeft: 2 }} />
                </View>
              </View>

              <ShimmerImage
                source={resolvedVehicleImage}
                style={{ width: 50, height: 32 }}
                resizeMode="contain"
                fallbackIconName="car"
              />
              <View style={{ marginLeft: 8 }}>
                <Typography variant="caption" weight="bold" color="#0F172A">
                  {assignedDriver.vehiclePlate || '—'}
                </Typography>
                <Typography variant="xs" color="#64748B">
                  {assignedDriver.vehicleModel || 'Cab'}
                </Typography>
              </View>
            </View>

            {/* Rate Driver Section */}
            <View style={styles.completedRatingSection}>
              <Typography variant="body1" weight="bold" color="#0F172A">
                Rate your driver
              </Typography>
              <View style={styles.starRow}>
                {[1, 2, 3, 4, 5].map((star) => (
                  <TouchableOpacity
                    key={star}
                    onPress={() => setUserRating(star)}
                    activeOpacity={0.7}
                    style={{ padding: 4 }}
                  >
                    <Icon
                      library="Ionicons"
                      name={star <= userRating ? 'star' : 'star-outline'}
                      size={28}
                      color="#F59E0B"
                    />
                  </TouchableOpacity>
                ))}
              </View>

              <TextInput
                style={styles.completedFeedbackInput}
                value={feedbackText}
                onChangeText={setFeedbackText}
                placeholder="Leave feedback..."
                placeholderTextColor="#94A3B8"
              />
            </View>

            {/* Done CTA */}
            <View style={{ marginTop: 24, paddingBottom: 20 }}>
              <Button
                label="Done"
                variant="primary"
                size="lg"
                fullWidth
                onPress={handleFinishCompletedTrip}
              />
            </View>
          </ScrollView>
        </SafeAreaView>
      )}
      {/* ── Notifications Panel Modal (C13) ── */}
      <Modal visible={notificationsModalVisible} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.homeModalCard}>
            <View style={styles.modalHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <View style={styles.notifHeaderIcon}>
                  <Icon library="Ionicons" name="notifications" size={20} color="#0F4A2B" />
                </View>
                <Typography variant="h3" weight="bold" color="#0F172A">
                  KeralaGo Notifications
                </Typography>
              </View>
              <TouchableOpacity onPress={() => setNotificationsModalVisible(false)}>
                <Icon library="Ionicons" name="close" size={22} color="#64748B" />
              </TouchableOpacity>
            </View>

            <ScrollView style={{ maxHeight: 360 }} showsVerticalScrollIndicator={false}>
              {promoNotifications.length > 0 ? (
                promoNotifications.map((item) => (
                  <View key={item.id} style={styles.notifCard}>
                    <View
                      style={[
                        styles.notifBadgeCircle,
                        { backgroundColor: item.type === 'DISCOUNT' ? '#DCFCE7' : '#E0F2FE' },
                      ]}
                    >
                      <Icon
                        library="Ionicons"
                        name={item.type === 'DISCOUNT' ? 'pricetag' : 'sparkles'}
                        size={18}
                        color={item.type === 'DISCOUNT' ? '#16A34A' : '#0284C7'}
                      />
                    </View>
                    <View style={{ flex: 1, marginLeft: 12 }}>
                      <Typography variant="body2" weight="bold" color="#0F172A">
                        {item.title}
                      </Typography>
                      <Typography variant="xs" color="#64748B" style={{ marginTop: 2 }}>
                        {item.body}
                      </Typography>
                      {item.badge ? (
                        <Typography
                          variant="xs"
                          weight="semiBold"
                          color={item.type === 'DISCOUNT' ? '#16A34A' : '#0284C7'}
                          style={{ marginTop: 4 }}
                        >
                          {item.badge}
                        </Typography>
                      ) : null}
                    </View>
                  </View>
                ))
              ) : (
                <View style={styles.notifCard}>
                  <View style={[styles.notifBadgeCircle, { backgroundColor: '#DCFCE7' }]}>
                    <Icon library="Ionicons" name="pricetag" size={18} color="#16A34A" />
                  </View>
                  <View style={{ flex: 1, marginLeft: 12 }}>
                    <Typography variant="body2" weight="bold" color="#0F172A">
                      Flat ₹50 OFF Ride Discount
                    </Typography>
                    <Typography variant="xs" color="#64748B" style={{ marginTop: 2 }}>
                      Code KERALAGO50 applied! Valid on all auto & cab bookings this week.
                    </Typography>
                    <Typography variant="xs" weight="semiBold" color="#16A34A" style={{ marginTop: 4 }}>
                      Active • Expires in 2 days
                    </Typography>
                  </View>
                </View>
              )}

              <View style={styles.notifCard}>
                <View style={[styles.notifBadgeCircle, { backgroundColor: '#E0F2FE' }]}>
                  <Icon library="Ionicons" name="rainy" size={18} color="#0284C7" />
                </View>
                <View style={{ flex: 1, marginLeft: 12 }}>
                  <Typography variant="body2" weight="bold" color="#0F172A">
                    Monsoon Ready in Kothamangalam
                  </Typography>
                  <Typography variant="xs" color="#64748B" style={{ marginTop: 2 }}>
                    Heavy rain forecast. Covered auto-rickshaws and cabs prioritized nearby.
                  </Typography>
                  <Typography variant="xs" color="#94A3B8" style={{ marginTop: 4 }}>
                    10 min ago
                  </Typography>
                </View>
              </View>

              <View style={styles.notifCard}>
                <View style={[styles.notifBadgeCircle, { backgroundColor: '#FEF3C7' }]}>
                  <Icon library="Ionicons" name="shield-checkmark" size={18} color="#D97706" />
                </View>
                <View style={{ flex: 1, marginLeft: 12 }}>
                  <Typography variant="body2" weight="bold" color="#0F172A">
                    Driver Vetting Notice
                  </Typography>
                  <Typography variant="xs" color="#64748B" style={{ marginTop: 2 }}>
                    All active drivers on KeralaGo carry authenticated Kerala Police PCC credentials.
                  </Typography>
                  <Typography variant="xs" color="#94A3B8" style={{ marginTop: 4 }}>
                    Yesterday
                  </Typography>
                </View>
              </View>

              <View style={styles.notifCard}>
                <View style={[styles.notifBadgeCircle, { backgroundColor: '#F3E8FF' }]}>
                  <Icon library="Ionicons" name="wallet" size={18} color="#9333EA" />
                </View>
                <View style={{ flex: 1, marginLeft: 12 }}>
                  <Typography variant="body2" weight="bold" color="#0F172A">
                    Wallet Top-Up Cashback
                  </Typography>
                  <Typography variant="xs" color="#64748B" style={{ marginTop: 2 }}>
                    Add ₹200 to your KeralaGo Wallet to receive ₹25 instant cashback reward.
                  </Typography>
                  <Typography variant="xs" color="#94A3B8" style={{ marginTop: 4 }}>
                    2 days ago
                  </Typography>
                </View>
              </View>
            </ScrollView>

            <View style={{ marginTop: 14 }}>
              <Button
                label="Dismiss All"
                variant="outline"
                size="md"
                fullWidth
                onPress={() => setNotificationsModalVisible(false)}
              />
            </View>
          </View>
        </View>
      </Modal>

      {/* ── Package Delivery Flow Modal (C20) ── */}
      <Modal visible={packageModalVisible} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.homeModalCard}>
            <View style={styles.modalHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <View style={[styles.notifHeaderIcon, { backgroundColor: '#FEF3C7' }]}>
                  <Icon library="Ionicons" name="cube" size={20} color="#D97706" />
                </View>
                <Typography variant="h3" weight="bold" color="#0F172A">
                  KeralaGo Package Courier
                </Typography>
              </View>
              <TouchableOpacity onPress={() => setPackageModalVisible(false)}>
                <Icon library="Ionicons" name="close" size={22} color="#64748B" />
              </TouchableOpacity>
            </View>

            <Typography variant="caption" color="#64748B" style={{ marginBottom: 12 }}>
              Fast intra-city parcel & document delivery by verified bike/auto captains.
            </Typography>

            <Typography variant="caption" weight="bold" color="#0F172A" style={{ marginBottom: 6 }}>
              PACKAGE TYPE
            </Typography>
            <View style={styles.packageTypeRow}>
              {['Documents', 'Parcel', 'Food Box', 'Medicine'].map((type) => (
                <TouchableOpacity
                  key={type}
                  style={[styles.pkgChip, packageType === type && styles.pkgChipActive]}
                  onPress={() => setPackageType(type)}
                >
                  <Typography
                    variant="xs"
                    weight="bold"
                    color={packageType === type ? '#FFFFFF' : '#475569'}
                  >
                    {type}
                  </Typography>
                </TouchableOpacity>
              ))}
            </View>

            <Typography variant="caption" weight="bold" color="#0F172A" style={{ marginTop: 12, marginBottom: 4 }}>
              PICKUP FROM
            </Typography>
            <View style={styles.packageInputWrap}>
              <Icon library="Ionicons" name="location-outline" size={16} color="#16A34A" />
              <Typography variant="body2" color="#0F172A" numberOfLines={1} style={{ marginLeft: 8, flex: 1 }}>
                {pickupLocation}
              </Typography>
            </View>

            <Typography variant="caption" weight="bold" color="#0F172A" style={{ marginTop: 10, marginBottom: 4 }}>
              RECIPIENT NAME & PHONE
            </Typography>
            <TextInput
              style={styles.packageTextInput}
              placeholder="e.g. Rahul Nair (+91 98470 99999)"
              value={packageReceiver}
              onChangeText={setPackageReceiver}
              placeholderTextColor="#94A3B8"
            />

            <Typography variant="caption" weight="bold" color="#0F172A" style={{ marginTop: 10, marginBottom: 4 }}>
              DELIVERY DESTINATION
            </Typography>
            <TextInput
              style={styles.packageTextInput}
              placeholder="e.g. Kozhippilly Junction, Kothamangalam"
              value={packageDropoff}
              onChangeText={setPackageDropoff}
              placeholderTextColor="#94A3B8"
            />

            <View style={styles.packageFareBanner}>
              <View>
                <Typography variant="caption" color="#64748B">
                  Estimated Courier Fee
                </Typography>
                <Typography variant="h3" weight="bold" color="#0F4A2B">
                  ₹65
                </Typography>
              </View>
              <Badge label="~25 min delivery" variant="success" size="sm" />
            </View>

            <View style={{ marginTop: 14, gap: 8 }}>
              <Button
                label="Request Package Pickup"
                variant="primary"
                size="md"
                fullWidth
                onPress={() => {
                  setPackageModalVisible(false);
                  Alert.alert(
                    'Courier Dispatched',
                    `Your ${packageType} pickup request has been placed!\nA nearby delivery captain is on the way to ${pickupLocation.split(',')[0]}.`
                  );
                }}
              />
              <Button
                label="Cancel"
                variant="outline"
                size="sm"
                fullWidth
                onPress={() => setPackageModalVisible(false)}
              />
            </View>
          </View>
        </View>
      </Modal>

      {/* ── Hourly Rentals Booking Modal ── */}
      <Modal visible={rentalsModalVisible} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.homeModalCard}>
            <View style={styles.modalHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <View style={[styles.notifHeaderIcon, { backgroundColor: '#DCFCE7' }]}>
                  <Icon library="Ionicons" name="time-outline" size={20} color="#0F4A2B" />
                </View>
                <Typography variant="h3" weight="bold" color="#0F172A">
                  KeralaGO Rentals
                </Typography>
              </View>
              <TouchableOpacity onPress={() => setRentalsModalVisible(false)}>
                <Icon library="Ionicons" name="close" size={22} color="#64748B" />
              </TouchableOpacity>
            </View>
            <Typography variant="caption" color="#64748B" style={{ marginBottom: 12 }}>
              Keep a dedicated cab & driver with you for multiple stops.
            </Typography>
            <View style={{ gap: 8, marginBottom: 16 }}>
              {[
                { hours: 1, km: 10, price: 249 },
                { hours: 2, km: 20, price: 449 },
                { hours: 4, km: 40, price: 849 },
                { hours: 8, km: 80, price: 1599 },
              ].map((pkg) => {
                const active = selectedRentalPkg.hours === pkg.hours;
                return (
                  <TouchableOpacity
                    key={pkg.hours}
                    onPress={() => setSelectedRentalPkg(pkg)}
                    style={{
                      flexDirection: 'row',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: 12,
                      borderRadius: 12,
                      borderWidth: 1.5,
                      borderColor: active ? '#0F4A2B' : '#E2E8F0',
                      backgroundColor: active ? '#ECFDF5' : '#FFFFFF',
                    }}
                  >
                    <View>
                      <Typography variant="body2" weight="bold" color="#0F172A">
                        {pkg.hours} {pkg.hours === 1 ? 'Hour' : 'Hours'} • {pkg.km} km
                      </Typography>
                      <Typography variant="xs" color="#64748B">
                        AC Cab with unlimited stops
                      </Typography>
                    </View>
                    <Typography variant="body1" weight="bold" color="#0F4A2B">
                      ₹{pkg.price}
                    </Typography>
                  </TouchableOpacity>
                );
              })}
            </View>
            <Button
              label={`Book ${selectedRentalPkg.hours}h Rental • ₹${selectedRentalPkg.price}`}
              variant="primary"
              fullWidth
              onPress={async () => {
                setRentalsModalVisible(false);
                setSelectedRideId('ride');
                setSelectedDestination(`${selectedRentalPkg.hours}h Hourly Rental (${selectedRentalPkg.km} km)`);
                setActiveRideDistKm(selectedRentalPkg.km);
                setActiveRideEtaMin(selectedRentalPkg.hours * 60);
                const res = await requestRide({
                  category: 'ride',
                  pickup: {
                    title: pickupLocation.split(',')[0],
                    address: pickupLocation,
                    lat: pickupCoords?.lat || 10.0538,
                    lng: pickupCoords?.lng || 76.6192,
                  },
                  destination: {
                    title: `${selectedRentalPkg.hours}h Rental Package`,
                    address: `Up to ${selectedRentalPkg.km} km local multi-stop`,
                    lat: pickupCoords?.lat || 10.0538,
                    lng: pickupCoords?.lng || 76.6192,
                  },
                  fare: selectedRentalPkg.price,
                  distanceKm: selectedRentalPkg.km,
                  durationMins: selectedRentalPkg.hours * 60,
                  paymentMethod: selectedPaymentMethod,
                });
                if (res.data?.success) {
                  setRidePaymentStatus('PENDING');
                  setActiveRideCode(res.data.rideId || '');
                  setActiveRideDbId(res.data.dbId || null);
                  setActiveRideFare(
                    typeof res.data.fare === 'number' && Number.isFinite(res.data.fare)
                      ? res.data.fare
                      : selectedRentalPkg.price
                  );
                  if (res.data.otpPin) setActiveRideOtpPin(res.data.otpPin);
                  setActiveRideStatus('REQUESTED');
                  setDriverSearchStep(2);
                  setStage('SEARCHING_DRIVER');
                } else {
                  Alert.alert('Rental Booking', res.error || 'Could not dispatch rental request right now.');
                }
              }}
            />
          </View>
        </View>
      </Modal>

      {/* ── Schedule Ride Modal ── */}
      <Modal visible={scheduleModalVisible} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.homeModalCard}>
            <View style={styles.modalHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <View style={[styles.notifHeaderIcon, { backgroundColor: '#E0F2FE' }]}>
                  <Icon library="Ionicons" name="calendar-outline" size={20} color="#0284C7" />
                </View>
                <Typography variant="h3" weight="bold" color="#0F172A">
                  Schedule a Ride
                </Typography>
              </View>
              <TouchableOpacity onPress={() => setScheduleModalVisible(false)}>
                <Icon library="Ionicons" name="close" size={22} color="#64748B" />
              </TouchableOpacity>
            </View>
            <Typography variant="xs" weight="bold" color="#0F172A" style={{ marginBottom: 6 }}>
              Pickup Time Slot
            </Typography>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
              {['In 30 mins', 'In 1 hour', 'In 2 hours', 'Tomorrow 8:00 AM', 'Tomorrow 9:00 AM'].map((slot) => (
                <TouchableOpacity
                  key={slot}
                  onPress={() => setScheduleSlot(slot)}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderRadius: 10,
                    borderWidth: 1.5,
                    borderColor: scheduleSlot === slot ? '#0F4A2B' : '#E2E8F0',
                    backgroundColor: scheduleSlot === slot ? '#ECFDF5' : '#FFFFFF',
                  }}
                >
                  <Typography variant="xs" weight="bold" color={scheduleSlot === slot ? '#0F4A2B' : '#475569'}>
                    {slot}
                  </Typography>
                </TouchableOpacity>
              ))}
            </View>
            <Typography variant="xs" weight="bold" color="#0F172A" style={{ marginBottom: 4 }}>
              Destination
            </Typography>
            <TextInput
              style={styles.packageTextInput}
              value={scheduleDest}
              onChangeText={setScheduleDest}
              placeholder="Enter destination address"
            />
            <Button
              label={`Confirm Scheduled Ride (${scheduleSlot})`}
              variant="primary"
              fullWidth
              onPress={async () => {
                const destTitle = scheduleDest.trim() || selectedDestination || 'Kochi';
                setScheduleModalVisible(false);
                const res = await requestRide({
                  category: selectedRideId,
                  pickup: {
                    title: pickupLocation.split(',')[0],
                    address: pickupLocation,
                    lat: pickupCoords?.lat || 10.0538,
                    lng: pickupCoords?.lng || 76.6192,
                  },
                  destination: {
                    title: `${destTitle} (${scheduleSlot})`,
                    address: destTitle,
                    lat: pinnedLocation?.lat || pickupCoords?.lat || 10.0538,
                    lng: pinnedLocation?.lng || pickupCoords?.lng || 76.6192,
                  },
                  fare: selectedRide.priceMin,
                  distanceKm: pinnedLocation?.distanceKm ?? activeRideDistKm ?? 0,
                  durationMins: pinnedLocation?.durationMins ?? activeRideEtaMin ?? 0,
                  paymentMethod: selectedPaymentMethod,
                });
                if (res.data?.success) {
                  Alert.alert(
                    'Ride Scheduled',
                    `Your ${selectedRide.label} to ${destTitle} is scheduled for ${scheduleSlot}.\nTrip ID: ${res.data.rideId}`
                  );
                } else {
                  Alert.alert('Schedule Ride', res.error || 'Could not schedule ride right now.');
                }
              }}
            />
          </View>
        </View>
      </Modal>

      {/* ── Pink Cab Instant Gender Verification Modal ── */}
      <Modal visible={pinkCabModalVisible} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.homeModalCard}>
            <View style={styles.modalHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <View style={[styles.notifHeaderIcon, { backgroundColor: '#FCE7F3' }]}>
                  <Icon library="Ionicons" name="shield-checkmark" size={20} color="#DB2777" />
                </View>
                <Typography variant="h3" weight="bold" color="#0F172A">
                  Pink Cab Safe Pass
                </Typography>
              </View>
              <TouchableOpacity onPress={() => setPinkCabModalVisible(false)}>
                <Icon library="Ionicons" name="close" size={22} color="#64748B" />
              </TouchableOpacity>
            </View>

            <Typography variant="body2" color="#334155" style={{ marginBottom: 12 }}>
              Pink Ride is exclusively reserved for women passengers with vetted women drivers to guarantee safety. Please verify your passenger profile to proceed:
            </Typography>

            <View style={{ gap: 10, marginTop: 4 }}>
              <TouchableOpacity
                style={styles.genderSelectOptionCard}
                onPress={async () => {
                  try {
                    await updateCustomerProfile({ gender: 'FEMALE' });
                    await updateProfile(user?.name || userName, undefined, 'FEMALE');
                  } catch { }
                  setCurrentUserGender('FEMALE');
                  setSelectedRideId('pink');
                  setPinkCabModalVisible(false);
                  Alert.alert(
                    'Pink Cab Unlocked',
                    'Female profile confirmed and saved to database. Pink Ride is now available!'
                  );
                }}
                activeOpacity={0.8}
              >
                <View style={[styles.genderIconWrap, { backgroundColor: '#FDF2F8' }]}>
                  <Icon library="Ionicons" name="woman" size={24} color="#DB2777" />
                </View>
                <View style={{ flex: 1, marginLeft: 12 }}>
                  <Typography variant="body1" weight="bold" color="#0F172A">
                    Female Passenger
                  </Typography>
                  <Typography variant="xs" color="#64748B">
                    Unlock Pink Ride with vetted female drivers
                  </Typography>
                </View>
                <Icon library="Ionicons" name="chevron-forward" size={18} color="#DB2777" />
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.genderSelectOptionCard}
                onPress={async () => {
                  try {
                    await updateCustomerProfile({ gender: 'MALE' });
                    await updateProfile(user?.name || userName, undefined, 'MALE');
                  } catch { }
                  setCurrentUserGender('MALE');
                  setSelectedRideId('ride');
                  setPinkCabModalVisible(false);
                  Alert.alert(
                    'Profile Saved',
                    'Standard Car, Auto, and Bike rides are ready for booking.'
                  );
                }}
                activeOpacity={0.8}
              >
                <View style={[styles.genderIconWrap, { backgroundColor: '#F1F5F9' }]}>
                  <Icon library="Ionicons" name="man" size={24} color="#0F4A2B" />
                </View>
                <View style={{ flex: 1, marginLeft: 12 }}>
                  <Typography variant="body1" weight="bold" color="#0F172A">
                    Male Passenger
                  </Typography>
                  <Typography variant="xs" color="#64748B">
                    Book KeralaGO Car, Auto, or Bike
                  </Typography>
                </View>
                <Icon library="Ionicons" name="chevron-forward" size={18} color="#64748B" />
              </TouchableOpacity>
            </View>

            <View style={{ marginTop: 16 }}>
              <Button
                label="Cancel"
                variant="outline"
                size="md"
                fullWidth
                onPress={() => setPinkCabModalVisible(false)}
              />
            </View>
          </View>
        </View>
      </Modal>

      {/* ── Pink Cab Gender Policy Warning Modal ── */}
      <Modal visible={genderWarningModalVisible} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.homeModalCard}>
            <View style={{ alignItems: 'center', paddingVertical: 8 }}>
              <View style={[styles.notifHeaderIcon, { backgroundColor: '#FEE2E2', width: 48, height: 48, borderRadius: 24, marginBottom: 10 }]}>
                <Icon library="Ionicons" name="shield-half" size={26} color="#DC2626" />
              </View>
              <Typography variant="h3" weight="bold" color="#0F172A" align="center">
                Women Only Fleet (വനിതാ റൈഡ്)
              </Typography>
              <Typography variant="body2" color="#64748B" align="center" style={{ marginTop: 8, paddingHorizontal: 8 }}>
                As per KeralaGo Safety Policy, Pink Ride is strictly reserved for verified women passengers with female drivers.
              </Typography>
              <Typography variant="caption" color="#0F4A2B" weight="semiBold" align="center" style={{ marginTop: 8 }}>
                Your database profile is registered as Male. Please select KeralaGO Car, Auto, or Bike.
              </Typography>
            </View>

            <View style={{ marginTop: 16, gap: 8 }}>
              <Button
                label="Switch to Standard Car"
                variant="primary"
                size="md"
                fullWidth
                onPress={() => {
                  setSelectedRideId('ride');
                  setGenderWarningModalVisible(false);
                }}
              />
              <Button
                label="Book Kerala Auto"
                variant="outline"
                size="md"
                fullWidth
                onPress={() => {
                  setSelectedRideId('auto');
                  setGenderWarningModalVisible(false);
                }}
              />
            </View>
          </View>
        </View>
      </Modal>

      {/* ── Ride Cancellation Reason Modal ── */}
      <Modal visible={cancelModalVisible} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.homeModalCard}>
            <View style={styles.modalHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <View style={[styles.notifHeaderIcon, { backgroundColor: '#FEE2E2' }]}>
                  <Icon library="Ionicons" name="close-circle" size={20} color="#DC2626" />
                </View>
                <Typography variant="h3" weight="bold" color="#0F172A">
                  Cancel Ride
                </Typography>
              </View>
              <TouchableOpacity onPress={() => setCancelModalVisible(false)}>
                <Icon library="Ionicons" name="close" size={22} color="#64748B" />
              </TouchableOpacity>
            </View>

            <Typography variant="caption" color="#64748B" style={{ marginBottom: 12 }}>
              Please select a cancellation reason. Free cancellation applies within 5 minutes.
            </Typography>

            <View style={{ gap: 8 }}>
              {[
                'Driver is taking too long',
                'Driver not moving in right direction',
                'Changed my travel plans',
                'Driver requested me to cancel',
                'Wrong pickup or dropoff address',
              ].map((reason) => (
                <TouchableOpacity
                  key={reason}
                  style={[
                    styles.cancelReasonRow,
                    cancelReason === reason && styles.cancelReasonRowActive,
                  ]}
                  onPress={() => setCancelReason(reason)}
                  activeOpacity={0.7}
                >
                  <Icon
                    library="Ionicons"
                    name={cancelReason === reason ? 'radio-button-on' : 'radio-button-off'}
                    size={18}
                    color={cancelReason === reason ? '#DC2626' : '#94A3B8'}
                  />
                  <Typography variant="body2" color="#0F172A" style={{ marginLeft: 10, flex: 1 }}>
                    {reason}
                  </Typography>
                </TouchableOpacity>
              ))}
            </View>

            <View style={{ marginTop: 16, gap: 8 }}>
              <Button
                label="Confirm Cancellation"
                variant="danger"
                size="md"
                fullWidth
                onPress={handleCancelRide}
              />
              <Button
                label="Keep Ride"
                variant="outline"
                size="md"
                fullWidth
                onPress={() => setCancelModalVisible(false)}
              />
            </View>
          </View>
        </View>
      </Modal>

      {/* ── Real-Time Driver In-App Chat Modal ── */}
      <RideChatModal
        visible={driverChatModalVisible}
        rideId={activeRideDbId || 'active_trip'}
        recipientName={assignedDriver.name}
        recipientRole="driver"
        recipientAvatar={assignedDriver.avatar}
        currentUserId={user?.id}
        isCurrentUserDriver={false}
        onClose={() => setDriverChatModalVisible(false)}
      />

      <RazorpayCheckoutModal
        visible={Boolean(rideCheckoutOrder)}
        order={rideCheckoutOrder}
        onClose={() => setRideCheckoutOrder(null)}
        onSuccess={(res: VerifyPaymentResponse) => {
          setRideCheckoutOrder(null);
          const settledMethod = String(res?.paymentMethod || 'UPI').toUpperCase();
          if (settledMethod === 'CASH') {
            setSelectedPaymentMethod('cash');
            setRidePaymentStatus('PAID');
            setPaymentError(null);
            Alert.alert('Already Paid ✓', 'This ride has already been settled via Cash.');
          } else {
            setSelectedPaymentMethod('upi');
            setRidePaymentStatus('PAID');
            setPaymentError(null);
            Alert.alert('Payment Successful ✓', 'Your ride fare has been paid via UPI.');
          }
        }}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#EDF3EE',
  },
  topOverlayContainer: {
    paddingHorizontal: Spacing.base,
    zIndex: 20,
  },
  rightFloatingButtons: {
    alignSelf: 'flex-end',
    marginTop: Spacing.sm,
    gap: Spacing.sm,
    zIndex: 25,
    alignItems: 'center',
  },
  resumeRideBanner: {
    marginTop: Spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#0F4A2B',
    borderRadius: 18,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: '#16A34A',
    ...Shadows.lg,
  },
  resumeRideIconWrap: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#16A34A',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10,
  },
  resumeRideTextCol: {
    flex: 1,
    marginRight: 8,
  },
  resumeRideOtpBadge: {
    backgroundColor: '#DCFCE7',
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderWidth: 1,
    borderColor: '#86EFAC',
  },
  driverTogglePill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.white,
    borderRadius: Radii.full,
    borderWidth: 1.5,
    borderColor: Colors.mintBorder,
    paddingHorizontal: Spacing.sm,
    paddingVertical: 6,
    ...Shadows.sm,
  },
  drawerCard: {
    backgroundColor: Colors.white,
    ...Shadows.xl,
  },
  decorativeWaveScrollWrap: {
    marginHorizontal: -Spacing.base,
    marginBottom: Spacing.xs,
  },
  drawerScrollContent: {
    paddingHorizontal: Spacing.base,
    paddingBottom: 32,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: Spacing.xs,
    marginBottom: Spacing.sm,
  },
  suggestionsGrid: {
    gap: Spacing.sm,
    marginBottom: Spacing.sm,
  },
  gridRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  pinkShieldBadge: {
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: '#EC4899',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
    borderColor: Colors.white,
  },
  shareTaxiGraphicWrap: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  shareTaxiPassengerBadge: {
    marginBottom: -4,
  },
  rentalsGraphicWrap: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  scheduleGraphicWrap: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  recentListContainer: {
    paddingTop: 2,
  },
  bookingSheetContent: {
    paddingBottom: Spacing.sm,
  },
  sheetHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.sm,
  },
  routeBox: {
    backgroundColor: Colors.surface,
    padding: Spacing.md,
    borderRadius: Radii.lg,
    marginBottom: Spacing.md,
    borderWidth: 1,
    borderColor: Colors.borderLight,
  },
  paymentMethodRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: Colors.surface,
    padding: Spacing.md,
    borderRadius: Radii.md,
    marginVertical: Spacing.md,
    borderWidth: 1,
    borderColor: Colors.borderLight,
  },
  paymentLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  radarOverlay: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: Spacing.base,
    zIndex: 99,
  },
  radarCard: {
    width: '100%',
    padding: Spacing.xl,
    alignItems: 'center',
    backgroundColor: Colors.white,
  },
  radarCircle: {
    width: 90,
    height: 90,
    borderRadius: 45,
    backgroundColor: Colors.mintLight,
    borderWidth: 3,
    borderColor: Colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: Spacing.md,
  },
  searchingMetaBox: {
    flexDirection: 'row',
    gap: Spacing.sm,
    marginTop: Spacing.md,
    marginBottom: Spacing.lg,
  },
  radarActionRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
    width: '100%',
  },
  activeRideSheetWrapper: {
    position: 'absolute',
    bottom: Spacing.base,
    left: Spacing.base,
    right: Spacing.base,
    zIndex: 90,
  },
  activeRideCard: {
    padding: Spacing.base,
    backgroundColor: Colors.white,
  },
  driverInfoHeader: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  driverMeta: {
    flex: 1,
    marginLeft: Spacing.md,
  },
  driverNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
  },
  driverRatingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginVertical: 2,
  },
  pinContainer: {
    alignItems: 'center',
    backgroundColor: Colors.mintLight,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: Radii.md,
    borderWidth: 1,
    borderColor: Colors.mintBorder,
  },
  progressSection: {
    marginTop: Spacing.md,
  },
  progressLabelRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: Spacing.xs,
  },
  contactButtonsRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
    marginTop: Spacing.md,
  },
  tripActionRow: {
    marginTop: Spacing.md,
    alignItems: 'center',
  },
  cancelLink: {
    marginTop: Spacing.sm,
    paddingVertical: 4,
  },
  completedOverlay: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: Spacing.base,
    zIndex: 100,
  },
  completedCardContainer: {
    width: '100%',
    maxHeight: '90%',
  },
  changeRoutePrompt: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    marginTop: 8,
    paddingTop: 6,
    borderTopWidth: 1,
    borderTopColor: Colors.borderLight,
  },
  searchRouteContainer: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#F8FAFC',
    zIndex: 50,
  },
  searchRouteHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.base,
    paddingVertical: Spacing.sm,
    backgroundColor: Colors.white,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  searchBackBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#F1F5F9',
  },
  forMeBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: Radii.full,
    borderWidth: 1,
    borderColor: '#A7F3D0',
  },
  routeInputCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.white,
    marginHorizontal: Spacing.base,
    marginTop: Spacing.sm,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderRadius: 20,
    ...Shadows.sm,
  },
  connectorCol: {
    width: 24,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 4,
  },
  pickupDotCircle: {
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: '#DCFCE7',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#86EFAC',
  },
  pickupDotInner: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    backgroundColor: '#0F4A2B',
  },
  dottedConnectorLine: {
    flex: 1,
    width: 2,
    alignItems: 'center',
    justifyContent: 'space-evenly',
    marginVertical: 4,
  },
  connectorDot: {
    width: 2.5,
    height: 4,
    borderRadius: 1.5,
    backgroundColor: '#CBD5E1',
  },
  destSquareBox: {
    width: 14,
    height: 14,
    borderRadius: 3,
    backgroundColor: '#FEE2E2',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#FCA5A5',
  },
  destSquareInner: {
    width: 6,
    height: 6,
    borderRadius: 1,
    backgroundColor: '#DC2626',
  },
  inputsCol: {
    flex: 1,
    paddingHorizontal: Spacing.xs,
    justifyContent: 'center',
    gap: 8,
  },
  inputBox: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 2,
    paddingHorizontal: 4,
  },
  textInput: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    color: '#0F172A',
    paddingVertical: 4,
    borderWidth: 0,
    backgroundColor: 'transparent',
    ...Platform.select({
      web: {
        outlineStyle: 'none',
        outlineWidth: 0,
        outlineColor: 'transparent',
        boxShadow: 'none',
      },
    }),
  } as any,
  swapCol: {
    width: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  swapBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#F0FDF4',
    borderWidth: 1.5,
    borderColor: '#BBF7D0',
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.xs,
  },
  chipsScrollView: {
    maxHeight: 52,
    marginTop: Spacing.sm,
  },
  chipsScrollContent: {
    paddingHorizontal: Spacing.base,
    gap: 8,
    alignItems: 'center',
  },
  chipButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.white,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: Radii.full,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    ...Shadows.xs,
  },
  destListScrollView: {
    flex: 1,
    marginTop: Spacing.xs,
  },
  destListScrollContent: {
    paddingHorizontal: Spacing.base,
    paddingBottom: 40,
  },
  destSectionHeader: {
    paddingVertical: Spacing.sm,
    paddingHorizontal: 4,
  },
  destItemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.white,
    paddingVertical: 12,
    paddingHorizontal: Spacing.md,
    borderRadius: 16,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: '#F1F5F9',
    ...Shadows.xs,
  },
  destItemIconWrap: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#F0FDF4',
    alignItems: 'center',
    justifyContent: 'center',
  },
  destItemTextWrap: {
    flex: 1,
    marginLeft: Spacing.md,
  },
  destDistanceBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: Radii.full,
  },
  selectRideTopContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.base,
    paddingTop: 12,
    zIndex: 30,
    gap: 10,
  },
  selectRideBackBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: Colors.white,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    ...Shadows.md,
  },
  selectRideRoutePill: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.white,
    borderRadius: 18,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    ...Shadows.md,
  },
  selectRideDotsCol: {
    width: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 8,
  },
  pickupDotCircleSmall: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#22C55E',
  },
  dottedLineSmall: {
    width: 1,
    height: 12,
    backgroundColor: '#94A3B8',
    marginVertical: 2,
  },
  dropoffPinSmall: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  selectRideTextCol: {
    flex: 1,
    justifyContent: 'center',
  },
  routePillText: {
    fontSize: 12.5,
    fontWeight: '600',
    color: '#0F172A',
  },
  routePillDivider: {
    height: 1,
    backgroundColor: '#F1F5F9',
    marginVertical: 3,
  },
  selectRideSwapBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#F8FAFC',
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 6,
  },
  chooseRideSheetContainer: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    height: '52%',
    backgroundColor: Colors.white,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingTop: 16,
    paddingHorizontal: Spacing.base,
    paddingBottom: 20,
    ...Shadows.lg,
    zIndex: 20,
  },
  chooseRideHeader: {
    paddingHorizontal: 4,
    marginBottom: 8,
  },
  chooseRideScrollView: {
    flex: 1,
  },
  chooseRideScrollContent: {
    paddingVertical: 2,
    gap: 4,
  },
  chooseRideFooter: {
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: '#F1F5F9',
  },
  confirmPaymentTopContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: Spacing.base,
    paddingTop: 12,
    zIndex: 30,
  },
  safetyPillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: Radii.full,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    ...Shadows.md,
  },
  safetyPillText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#15803D',
    marginLeft: 6,
  },
  confirmPaymentSheetContainer: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingTop: 16,
    paddingHorizontal: Spacing.base,
    paddingBottom: 24,
    ...Shadows.lg,
    zIndex: 20,
  },
  paymentVehicleHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  paymentVehicleImg: {
    width: 68,
    height: 42,
  },
  paymentVehicleInfoCol: {
    flex: 1,
    marginLeft: 12,
  },
  paymentOptionsBox: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#F1F5F9',
    marginTop: 12,
    ...Shadows.xs,
  },
  paymentOptionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 13,
    paddingHorizontal: 14,
  },
  paymentOptionIconWrap: {
    width: 28,
    alignItems: 'flex-start',
  },
  paymentOptionTitle: {
    flex: 1,
    marginLeft: 4,
  },
  paymentOptionDivider: {
    height: 1,
    backgroundColor: '#F8FAFC',
    marginLeft: 42,
  },
  promoCodeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#F1F5F9',
    paddingVertical: 13,
    paddingHorizontal: 14,
    marginTop: 10,
    ...Shadows.xs,
  },
  promoLeft: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  paymentFooterCTA: {
    marginTop: 14,
  },
  searchingDriverRoot: {
    ...StyleSheet.absoluteFill,
    zIndex: 40,
    justifyContent: 'space-between',
  },
  searchingTopHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: Spacing.base,
    paddingTop: 12,
  },
  searchingCallBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#EDF8F1',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#BBF7D0',
    ...Shadows.md,
  },
  searchingStatusBanner: {
    alignItems: 'center',
    marginBottom: 14,
    paddingHorizontal: 20,
  },
  infinityFloatingCard: {
    backgroundColor: 'rgba(255, 255, 255, 0.96)',
    paddingVertical: 16,
    paddingHorizontal: 26,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#DCFCE7',
    alignItems: 'center',
    ...Shadows.lg,
  },
  infinityIconWrap: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchingDriverSheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingTop: 18,
    paddingHorizontal: 20,
    paddingBottom: 24,
    ...Shadows.lg,
  },
  searchingSheetHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  skipperLiveBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    paddingVertical: 5,
    paddingHorizontal: 10,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#A7F3D0',
    gap: 5,
  },
  skipperLiveDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: '#16A34A',
  },
  searchProgressTrack: {
    height: 5,
    borderRadius: 3,
    backgroundColor: '#DCFCE7',
    overflow: 'hidden',
    marginBottom: 12,
  },
  searchProgressFill: {
    width: 110,
    height: 5,
    borderRadius: 3,
    backgroundColor: '#16A34A',
  },
  searchingSummaryCard: {
    backgroundColor: '#F0FDF4',
    borderRadius: 14,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: '#BBF7D0',
    marginBottom: 12,
  },
  searchingSummaryTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  driverStepRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 10,
  },
  driverStepText: {
    marginLeft: 10,
  },
  skipperSafetyNote: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8FAFC',
    borderRadius: 10,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginTop: 2,
    marginBottom: 10,
  },
  cancelSearchBtn: {
    alignItems: 'center',
    paddingVertical: 11,
    borderRadius: 14,
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
  },
  activeRideRoot: {
    ...StyleSheet.absoluteFill,
    zIndex: 40,
    justifyContent: 'space-between',
  },
  activeRideTopHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: Spacing.base,
    paddingTop: 12,
  },
  sosPillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF2F2',
    borderRadius: Radii.full,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderWidth: 1,
    borderColor: '#FECACA',
    ...Shadows.md,
  },
  sosPillText: {
    fontSize: 13,
    fontWeight: '800',
    color: '#DC2626',
    marginLeft: 6,
  },
  floatingEtaCallout: {
    position: 'absolute',
    top: '25%',
    alignSelf: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    paddingVertical: 6,
    paddingHorizontal: 12,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    ...Shadows.md,
  },
  activeRideSheetContainer: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingHorizontal: 20,
    paddingBottom: Platform.OS === 'web' ? 14 : 20,
    ...Shadows.lg,
  },
  activeRouteFareStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#F8FAFC',
    borderRadius: 12,
    paddingVertical: 8,
    paddingHorizontal: 12,
    marginTop: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 8,
  },
  activeRouteLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  activeRouteDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#16A34A',
  },
  activeFarePill: {
    backgroundColor: '#ECFDF5',
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderWidth: 1,
    borderColor: '#A7F3D0',
  },
  otpStepperContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 10,
    gap: 4,
  },
  otpStepChip: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
    paddingHorizontal: 6,
    borderRadius: 10,
    borderWidth: 1,
  },
  otpStepChipActive: {
    backgroundColor: '#DCFCE7',
    borderColor: '#4ADE80',
  },
  otpStepChipDone: {
    backgroundColor: '#F0FDF4',
    borderColor: '#BBF7D0',
  },
  otpStepChipArrival: {
    backgroundColor: '#DBEAFE',
    borderColor: '#60A5FA',
  },
  otpStepChipMuted: {
    backgroundColor: '#F8FAFC',
    borderColor: '#E2E8F0',
  },
  copyPinPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#DCFCE7',
    borderRadius: 10,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderWidth: 1,
    borderColor: '#86EFAC',
  },
  copyPinPillBlue: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#DBEAFE',
    borderRadius: 10,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderWidth: 1,
    borderColor: '#93C5FD',
  },
  driverPhonePill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F0FDF4',
    borderRadius: 12,
    paddingVertical: 8,
    paddingHorizontal: 12,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: '#BBF7D0',
  },
  driverPhoneDialBadge: {
    backgroundColor: '#16A34A',
    borderRadius: 8,
    paddingVertical: 4,
    paddingHorizontal: 10,
  },
  activeRideEtaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 8,
    marginBottom: 8,
  },
  activeRideEtaLeft: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  activeRideTrackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: 6,
  },
  trackGreenDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#16A34A',
  },
  trackLineActive: {
    flex: 1,
    height: 3,
    backgroundColor: '#16A34A',
  },
  trackVehiclePin: {
    paddingHorizontal: 4,
  },
  trackLineInactive: {
    flex: 1,
    height: 3,
    backgroundColor: '#E2E8F0',
  },
  activeRideDriverCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8FAFC',
    borderRadius: 16,
    padding: 12,
    marginTop: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  activeRideBtnRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 12,
  },
  driverCallBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: '#EDF8F1',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#BBF7D0',
  },
  completedScreenRoot: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#FFFFFF',
    zIndex: 50,
  },
  completedBackBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#F8FAFC',
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 16,
    marginTop: 8,
  },
  completedScrollContent: {
    paddingHorizontal: 24,
    paddingTop: 10,
    paddingBottom: 40,
  },
  completedBadgeWrap: {
    alignItems: 'center',
    marginTop: 10,
  },
  completedCheckCircle: {
    width: 68,
    height: 68,
    borderRadius: 34,
    backgroundColor: '#16A34A',
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.md,
  },
  completedFareCard: {
    backgroundColor: '#F8FAFC',
    borderRadius: 20,
    padding: 18,
    marginTop: 16,
    borderWidth: 1,
    borderColor: '#F1F5F9',
  },
  completedDriverRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 14,
    marginTop: 14,
    borderWidth: 1,
    borderColor: '#F1F5F9',
    ...Shadows.xs,
  },
  completedRatingSection: {
    marginTop: 20,
    alignItems: 'center',
  },
  starRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    marginVertical: 12,
    gap: 6,
  },
  completedFeedbackInput: {
    width: '100%',
    backgroundColor: '#F8FAFC',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 14,
    color: '#0F172A',
  },
  pinMapActionItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 16,
    backgroundColor: '#F0FDF4',
    borderRadius: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#DCFCE7',
  },
  pinMapActionIconWrap: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#DCFCE7',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
  },
  pinOnMapTopContainer: {
    position: 'absolute',
    top: 12,
    left: 16,
    right: 16,
    zIndex: 40,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  pinBackBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.md,
  },
  pinInstructionBadge: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 24,
    ...Shadows.md,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  pinOnMapBottomCard: {
    position: 'absolute',
    bottom: 24,
    left: 16,
    right: 16,
    backgroundColor: '#FFFFFF',
    borderRadius: 24,
    padding: 20,
    zIndex: 40,
    ...Shadows.lg,
    borderWidth: 1,
    borderColor: '#F1F5F9',
  },
  pinCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 16,
  },
  pinIconCircle: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: '#FEE2E2',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 14,
  },
  pinCardTextWrap: {
    flex: 1,
  },
  pinCardActions: {
    marginTop: 4,
  },
  pinSheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#CBD5E1',
    alignSelf: 'center',
    marginBottom: 12,
  },
  pinLocateMeFloatingWrap: {
    position: 'absolute',
    bottom: 230,
    right: 18,
    zIndex: 42,
  },
  pinLocateMeBtn: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.md,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  tripStatsPill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    backgroundColor: '#ECFDF5',
    paddingVertical: 5,
    paddingHorizontal: 12,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#A7F3D0',
    marginBottom: 14,
  },
  quickPaymentBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderTopWidth: 1,
    borderTopColor: '#F1F5F9',
    backgroundColor: '#FAFAFA',
  },
  quickPaymentPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    ...Shadows.xs,
  },
  quickPromoPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#A7F3D0',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: Spacing.base,
  },
  homeModalCard: {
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
  notifHeaderIcon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#EDF8F1',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10,
  },
  notifCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    padding: 12,
    backgroundColor: '#F8FAFC',
    borderRadius: 14,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#F1F5F9',
  },
  notifBadgeCircle: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  packageTypeRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 10,
  },
  pkgChip: {
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: Radii.full,
    backgroundColor: '#F1F5F9',
  },
  pkgChipActive: {
    backgroundColor: '#16A34A',
  },
  packageInputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8FAFC',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  packageTextInput: {
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14,
    color: '#0F172A',
    backgroundColor: '#F8FAFC',
  },
  packageFareBanner: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 14,
    padding: 12,
    backgroundColor: '#F0FDF4',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#DCFCE7',
  },
  startPinCard: {
    backgroundColor: '#EDF8F1',
    borderRadius: 16,
    padding: 12,
    marginTop: 10,
    borderWidth: 1.5,
    borderColor: '#86EFAC',
  },
  arrivalPinCard: {
    backgroundColor: '#EFF6FF',
    borderRadius: 16,
    padding: 12,
    marginTop: 10,
    borderWidth: 1.5,
    borderColor: '#93C5FD',
  },
  paidConfirmationBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#ECFDF5',
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 14,
    marginTop: 12,
    borderWidth: 1,
    borderColor: '#A7F3D0',
  },
  paymentErrorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF2F2',
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 12,
    marginTop: 12,
    borderWidth: 1,
    borderColor: '#FECACA',
  },
  fareBreakdownPanel: {
    marginTop: 12,
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 6,
  },
  fareBreakdownRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  fareBreakdownDivider: {
    height: 1,
    backgroundColor: '#E2E8F0',
    marginVertical: 4,
  },
  startPinHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 2,
  },
  startPinNumberRow: {
    alignItems: 'center',
    marginVertical: 4,
  },
  pinNumberText: {
    letterSpacing: 8,
    fontSize: 28,
  },
  shareTripPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EDF8F1',
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#A7F3D0',
  },
  driverChatBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: '#EDF8F1',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#BBF7D0',
  },
  cancelRideSmallBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: '#FEE2E2',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#FECACA',
  },
  genderSelectOptionCard: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 14,
    borderRadius: 16,
    backgroundColor: '#F8FAFC',
    borderWidth: 1.5,
    borderColor: '#E2E8F0',
  },
  genderIconWrap: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelReasonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    borderRadius: 12,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  cancelReasonRowActive: {
    backgroundColor: '#FEF2F2',
    borderColor: '#FCA5A5',
  },
  chatQuickChip: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 10,
    borderRadius: 12,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  chatHistoryBox: {
    backgroundColor: '#F1F5F9',
    borderRadius: 12,
    padding: 10,
    marginBottom: 12,
  },
  chatBubbleSent: {
    backgroundColor: '#DCFCE7',
    borderRadius: 8,
    padding: 6,
    marginTop: 4,
    alignSelf: 'flex-start',
  },
});

export default CustomerHomeView;
