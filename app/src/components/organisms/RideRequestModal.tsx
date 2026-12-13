/**
 * Organism: RideRequestModal
 *
 * Complete 5-stage driver ride execution modal:
 *  - Stage 1: 'request'     — New ride request countdown card (Accept / Decline)
 *  - Stage 2: 'arriving'    — Live map & route to pickup, Haversine distance, Google Maps deep link ("Arrived at Pickup")
 *  - Stage 3: 'arrived'     — Waiting at pickup, 4-digit Pickup OTP verification ("Start Trip")
 *  - Stage 4: 'on_trip'     — Live map & route to dropoff, Google Maps deep link, 4-digit Arrival OTP ("End Trip")
 *  - Stage 5: 'completed'   — Confetti celebration, 85% net earnings breakdown, Cash/UPI status, rider rating ("Done")
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  StyleSheet,
  Modal,
  TouchableOpacity,
  TextInput,
  ScrollView,
  Dimensions,
  useWindowDimensions,
  Alert,
  Linking,
  Platform,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import Typography from '../atoms/Typography';
import Avatar from '../atoms/Avatar';
import Button from '../atoms/Button';
import Icon from '../atoms/Icon';
import BottomSheet from './BottomSheet';
import SwipeButton from '../molecules/SwipeButton';
import KeralaMapBackground from '../molecules/KeralaMapBackground';
import { RouteStep } from '../../services/googleMapsService';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';

const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get('window');

export type SimulationStage = 'request' | 'arriving' | 'arrived' | 'on_trip' | 'completed';

export interface LatLngCoords {
  lat: number;
  lng: number;
}

function getManeuverIcon(maneuver?: string): string {
  const m = String(maneuver || '').toUpperCase();
  if (m.includes('UTURN')) return 'return-down-back';
  if (m.includes('LEFT')) return 'arrow-undo';
  if (m.includes('RIGHT')) return 'arrow-redo';
  if (m.includes('ROUNDABOUT')) return 'sync';
  return 'arrow-up';
}

function formatStepDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters <= 0) return '';
  if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
  return `${Math.max(10, Math.round(meters / 10) * 10)} m`;
}

export interface RideRequestModalProps {
  /** Whether the modal is visible */
  visible: boolean;
  /** Initial or controlled stage */
  initialStage?: SimulationStage;
  /** Minutes away (default 5) */
  etaMinutes?: number;
  /** Trip distance in km (default 2.8) */
  distanceKm?: number;
  /** Distance from driver to pickup in km */
  distanceToCustomerKm?: number;
  /** Estimated gross fare in ₹ (default 120) */
  estimatedFare?: number;
  /** Driver net earnings (85% of gross fare) */
  driverEarnings?: number;
  /** Pickup time in minutes (default 5) */
  pickupTimeMinutes?: number;
  /** Pickup location title */
  pickup?: string;
  /** Pickup sub-address */
  pickupSub?: string;
  /** Pickup GPS coordinates */
  pickupCoords?: LatLngCoords | null;
  /** Dropoff location title */
  dropoff?: string;
  /** Dropoff sub-address */
  dropoffSub?: string;
  /** Dropoff GPS coordinates */
  destinationCoords?: LatLngCoords | null;
  /** Live driver GPS coordinates */
  driverCoords?: LatLngCoords | null;
  /** Passenger name */
  passengerName?: string;
  /** Passenger phone number */
  passengerPhone?: string;
  /** Passenger avatar image URI */
  passengerAvatar?: string;
  /** Passenger rating */
  passengerRating?: number;
  /** Passenger total trips */
  passengerTrips?: number;
  /** Countdown total seconds */
  countdownSeconds?: number;
  /** Handler when request is accepted (return false to prevent stage transition) */
  onAccept?: () => Promise<boolean> | boolean | void;
  /** Handler when request is declined */
  onDecline?: () => void;
  /** Handler when active ride modal is minimized without rejecting */
  onMinimize?: () => void;
  /** Handler when driver cancels an active ride (arriving, arrived, or mid-ride) */
  onCancelRide?: () => Promise<void> | void;
  /** Handler when driver arrives at pickup (return false or error string to block transition) */
  onArrived?: () => Promise<boolean | string> | boolean | string | void;
  /** Handler when driver starts trip with 4-digit passenger Pickup PIN (return false or error string to block transition) */
  onStartTrip?: (pin: string) => Promise<boolean | string> | boolean | string | void;
  /** Handler when driver ends trip with 4-digit passenger Arrival OTP (return false or error string to block transition) */
  onEndTrip?: (arrivalPin: string) => Promise<boolean | string> | boolean | string | void;
  /** Handler when trip is completed */
  onComplete?: () => void;
  /** Payment method chosen by customer ('CASH' or 'UPI') */
  paymentMethod?: 'CASH' | 'UPI';
  /** Driver confirms Cash on Delivery collection */
  onConfirmCash?: () => Promise<{ ok?: boolean; paymentMethod?: string; error?: string } | void> | void;
}

const DEFAULT_AVATAR = 'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=150&auto=format&fit=crop&q=80';

function computeHaversineKm(a?: LatLngCoords | null, b?: LatLngCoords | null): number | null {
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

function formatAmount(val: number): string {
  if (!Number.isFinite(val)) return '0';
  return Number.isInteger(val) ? String(val) : val.toFixed(2).replace(/\.00$/, '');
}

const RideRequestModal: React.FC<RideRequestModalProps> = ({
  visible,
  initialStage = 'request',
  etaMinutes = 5,
  distanceKm = 2.8,
  distanceToCustomerKm,
  estimatedFare = 120,
  driverEarnings,
  pickupTimeMinutes = 5,
  pickup = 'M B Hostel',
  pickupSub = 'MACE Hostels Road, Kothamangalam',
  pickupCoords = null,
  dropoff = 'Mar Athanasius College',
  dropoffSub = 'College Jn, Kothamangalam',
  destinationCoords = null,
  driverCoords = null,
  passengerName = 'Passenger',
  passengerPhone,
  passengerAvatar,
  passengerRating = 4.8,
  passengerTrips = 32,
  countdownSeconds = 20,
  onAccept,
  onDecline,
  onMinimize,
  onCancelRide,
  onArrived,
  onStartTrip,
  onEndTrip,
  onComplete,
  paymentMethod = 'CASH',
  onConfirmCash,
}) => {
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [stage, setStage] = useState<SimulationStage>(initialStage);
  const [remaining, setRemaining] = useState(countdownSeconds);
  const [isMuted, setIsMuted] = useState(false);
  const [liveRouteInfo, setLiveRouteInfo] = useState<{
    distanceKm: number;
    durationMins: number;
    steps?: RouteStep[];
  } | null>(null);
  const [cancelConfirmVisible, setCancelConfirmVisible] = useState(false);
  const [rating, setRating] = useState(5);
  const [comment, setComment] = useState('');
  const [tripPin, setTripPin] = useState('');
  const [arrivalPin, setArrivalPin] = useState('');
  const [otpError, setOtpError] = useState<string | null>(null);
  const [arrivalError, setArrivalError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [cashCollected, setCashCollected] = useState(false);
  const [paidViaUpiNote, setPaidViaUpiNote] = useState<string | null>(null);
  const [cashActionError, setCashActionError] = useState<string | null>(null);
  const [swipeResetKey, setSwipeResetKey] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const onDeclineRef = useRef(onDecline);
  onDeclineRef.current = onDecline;

  // Reset modal transient inputs whenever visible opens or ride changes
  useEffect(() => {
    if (visible) {
      setStage(initialStage || 'request');
      setRemaining(countdownSeconds);
      setTripPin('');
      setArrivalPin('');
      setOtpError(null);
      setArrivalError(null);
      setCashCollected(false);
      setPaidViaUpiNote(null);
      setCashActionError(null);
      setRating(5);
      setComment('');
      setIsSubmitting(false);
      setSwipeResetKey(0);
      setCancelConfirmVisible(false);
    }
  }, [visible, initialStage, countdownSeconds, pickup, dropoff]);

  // Clear OTP and arrival errors whenever stage changes
  useEffect(() => {
    setOtpError(null);
    setArrivalError(null);
  }, [stage]);

  // Countdown timer for Stage 1 ('request')
  useEffect(() => {
    if (visible && stage === 'request') {
      timerRef.current = setInterval(() => {
        setRemaining((prev) => {
          if (prev <= 1) {
            if (timerRef.current) clearInterval(timerRef.current);
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    }

    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [visible, stage]);

  // Trigger decline side-effect outside state updater when countdown hits 0
  useEffect(() => {
    if (visible && stage === 'request' && remaining === 0) {
      onDeclineRef.current?.();
    }
  }, [visible, stage, remaining]);

  const livePickupDistanceKm = useMemo(() => {
    const haversine = computeHaversineKm(driverCoords, pickupCoords);
    if (haversine !== null) return haversine;
    return typeof distanceToCustomerKm === 'number' && Number.isFinite(distanceToCustomerKm)
      ? distanceToCustomerKm
      : null;
  }, [driverCoords, pickupCoords, distanceToCustomerKm]);

  const liveDropoffDistanceKm = useMemo(() => {
    const haversine = computeHaversineKm(driverCoords || pickupCoords, destinationCoords);
    if (haversine !== null) return haversine;
    return typeof distanceKm === 'number' && Number.isFinite(distanceKm) ? distanceKm : null;
  }, [driverCoords, pickupCoords, destinationCoords, distanceKm]);

  const resolvedDriverEarnings = useMemo(() => {
    if (typeof driverEarnings === 'number' && Number.isFinite(driverEarnings) && driverEarnings > 0) {
      return Math.round(driverEarnings * 100) / 100;
    }
    return Math.round(estimatedFare * 0.85 * 100) / 100;
  }, [driverEarnings, estimatedFare]);

  const platformCommission = useMemo(() => {
    return Math.max(0, Math.round((estimatedFare - resolvedDriverEarnings) * 100) / 100);
  }, [estimatedFare, resolvedDriverEarnings]);

  const activeStepInfo = useMemo(() => {
    const steps = liveRouteInfo?.steps;
    if (!steps || steps.length === 0) return null;
    let idx = 0;
    if (driverCoords) {
      for (let i = 0; i < steps.length - 1; i++) {
        const end = steps[i].endLocation;
        if (!end) break;
        const dKm = computeHaversineKm(driverCoords, end);
        if (dKm !== null && dKm * 1000 <= 30) {
          idx = i + 1;
        } else {
          break;
        }
      }
    }
    const current = steps[idx];
    const next = steps[idx + 1] || null;
    const distToEndKm = driverCoords && current?.endLocation
      ? computeHaversineKm(driverCoords, current.endLocation)
      : null;
    const distMeters = distToEndKm !== null ? distToEndKm * 1000 : current.distanceMeters;
    return {
      current,
      next,
      distanceLabel: formatStepDistance(distMeters),
    };
  }, [liveRouteInfo?.steps, driverCoords?.lat, driverCoords?.lng]);

  if (!visible) return null;

  const handleAcceptPress = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      if (timerRef.current) clearInterval(timerRef.current);
      if (onAccept) {
        const ok = await onAccept();
        if (ok === false) return;
      }
      setStage('arriving');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleArrivedAtPickup = async () => {
    if (isSubmitting) return;
    setArrivalError(null);
    setIsSubmitting(true);
    try {
      const res = await onArrived?.();
      if (res === false || typeof res === 'string') {
        const msg =
          typeof res === 'string' && res.trim()
            ? res
            : 'Could not update arrival status. Please try again.';
        setArrivalError(msg);
        setSwipeResetKey((k) => k + 1);
        return;
      }
      setArrivalError(null);
      setStage('arrived');
    } catch {
      setArrivalError('Could not update arrival status. Please try again.');
      setSwipeResetKey((k) => k + 1);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleStartTrip = async () => {
    if (isSubmitting) return;
    const cleanPin = tripPin.trim();
    if (cleanPin.length !== 4 || !/^\d{4}$/.test(cleanPin)) {
      const msg = 'Please enter the 4-digit Pickup PIN shown on the passenger app.';
      setOtpError(msg);
      if (Platform.OS !== 'web') {
        Alert.alert('Pickup OTP Required', msg);
      }
      setSwipeResetKey((k) => k + 1);
      return;
    }
    setOtpError(null);
    setIsSubmitting(true);
    try {
      if (onStartTrip) {
        const result = await onStartTrip(cleanPin);
        if (typeof result === 'string') {
          setOtpError(result || 'Invalid 4-digit Pickup PIN. Please verify with passenger.');
          setSwipeResetKey((k) => k + 1);
          return;
        }
        if (result === false) {
          setOtpError('Invalid 4-digit Pickup PIN. Please verify with passenger.');
          setSwipeResetKey((k) => k + 1);
          return;
        }
      }
      setOtpError(null);
      setStage('on_trip');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleEndTrip = async () => {
    if (isSubmitting) return;
    const cleanArrivalPin = arrivalPin.trim();
    if (cleanArrivalPin.length !== 4 || !/^\d{4}$/.test(cleanArrivalPin)) {
      const msg = 'Please ask the passenger for the 4-digit Arrival OTP before ending the trip.';
      setOtpError(msg);
      if (Platform.OS !== 'web') {
        Alert.alert('Arrival OTP Required', msg);
      }
      setSwipeResetKey((k) => k + 1);
      return;
    }
    setOtpError(null);
    setIsSubmitting(true);
    try {
      if (onEndTrip) {
        const result = await onEndTrip(cleanArrivalPin);
        if (typeof result === 'string') {
          setOtpError(result || 'Invalid 4-digit Arrival OTP PIN. Please verify with passenger.');
          setSwipeResetKey((k) => k + 1);
          return;
        }
        if (result === false) {
          setOtpError('Invalid 4-digit Arrival OTP PIN. Please verify with passenger.');
          setSwipeResetKey((k) => k + 1);
          return;
        }
      }
      setOtpError(null);
      setStage('completed');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDone = () => {
    onComplete?.();
    setStage('request');
  };

  const handleClose = () => {
    if (stage === 'request') {
      setStage('request');
      onDecline?.();
      return;
    }
    if (stage === 'completed') {
      handleDone();
      return;
    }
    // Active stages ('arriving' | 'arrived' | 'on_trip'): minimize without rejecting!
    if (onMinimize) {
      onMinimize();
    } else {
      Alert.alert('Active Ride', 'Please complete or cancel your active ride before dismissing.');
    }
  };

  const handleCall = () => {
    const phoneDisplay = passengerPhone || 'Phone unavailable';
    if (passengerPhone && Platform.OS !== 'web') {
      Linking.openURL(`tel:${passengerPhone}`).catch(() => {});
    }
    Alert.alert(`Calling ${passengerName}`, phoneDisplay);
  };

  const handleChat = () => {
    Alert.alert(`Chat with ${passengerName}`, `Connecting to in-app messaging with ${passengerName}.`);
  };

  const handleOpenGoogleMaps = (targetCoords?: LatLngCoords | null, fallbackLabel?: string) => {
    const url =
      targetCoords && Number.isFinite(targetCoords.lat) && Number.isFinite(targetCoords.lng)
        ? `https://www.google.com/maps/dir/?api=1&destination=${targetCoords.lat},${targetCoords.lng}&travelmode=driving`
        : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(fallbackLabel || 'Kothamangalam, Kerala')}`;

    if (Platform.OS === 'web' && typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    Linking.openURL(url).catch(() => {
      Alert.alert('Navigation Error', 'Unable to open Google Maps on this device.');
    });
  };

  const mapOriginCoords = driverCoords || pickupCoords || { lat: 10.0538, lng: 76.6192 };
  const mapDestCoords =
    stage === 'on_trip'
      ? destinationCoords || { lat: 10.027, lng: 76.308 }
      : pickupCoords || { lat: 10.0538, lng: 76.6192 };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={handleClose}
    >
      <View style={styles.modalRoot}>
        {/* ═════════════════════════════════════════════════════════════════
            STAGE 1: NEW RIDE REQUEST MODAL
           ═════════════════════════════════════════════════════════════════ */}
        {stage === 'request' && (
          <View style={styles.stageRequestRoot}>
            {/* Live Map Background */}
            <View style={StyleSheet.absoluteFill}>
              <KeralaMapBackground
                variant="driver"
                height={SCREEN_HEIGHT}
                showVehicles={false}
                pickupLocation={pickup}
                pickupCoords={driverCoords ? { lat: driverCoords.lat, lng: driverCoords.lng } : (pickupCoords || null)}
                destinationCoords={pickupCoords || null}
                activeDestination={pickup}
                driverCoords={driverCoords ? { lat: driverCoords.lat, lng: driverCoords.lng } : null}
                onRouteInfo={(info) => {
                  setLiveRouteInfo((prev) =>
                    prev && prev.distanceKm === info.distanceKm && prev.durationMins === info.durationMins
                      ? prev
                      : info
                  );
                }}
              />
            </View>

            {/* Dark Scrim Container */}
            <View style={styles.stageRequestContainer}>
              <SafeAreaView edges={['top']} style={styles.requestPillWrapper}>
                <View style={styles.newRequestPill}>
                  <Typography variant="body2" weight="bold" color={Colors.white}>
                    New Ride Request
                  </Typography>
                </View>
              </SafeAreaView>

              <View style={{ flex: 1 }} />

              <View style={styles.requestCard}>
                <View style={styles.requestHeaderRow}>
                  <View>
                    <Typography variant="h2" weight="bold" color={Colors.textPrimary} style={{ fontSize: 22 }}>
                      {etaMinutes} min away
                    </Typography>
                    {livePickupDistanceKm !== null && (
                      <Typography variant="caption" weight="semiBold" color="#16A34A" style={{ marginTop: 2 }}>
                        {livePickupDistanceKm.toFixed(1)} km to pickup
                      </Typography>
                    )}
                  </View>

                  <View style={styles.countdownBadge}>
                    <Typography variant="body1" weight="bold" color="#10B981">
                      {remaining}
                    </Typography>
                  </View>
                </View>

                <View style={styles.routeContainer}>
                  <View style={styles.pointRow}>
                    <View style={styles.greenDot} />
                    <View style={styles.pointTextCol}>
                      <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                        {pickup}
                      </Typography>
                      <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 1 }}>
                        {pickupSub}
                      </Typography>
                    </View>
                  </View>

                  <View style={styles.routeLine} />

                  <View style={styles.pointRow}>
                    <View style={styles.redDot} />
                    <View style={styles.pointTextCol}>
                      <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                        {dropoff}
                      </Typography>
                      <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 1 }}>
                        {dropoffSub}
                      </Typography>
                    </View>
                  </View>
                </View>

                <View style={styles.metricsRow}>
                  <View style={styles.metricItem}>
                    <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
                      {Number(distanceKm || 0).toFixed(1)} km
                    </Typography>
                    <Typography variant="caption" color={Colors.textMuted} style={{ marginTop: 2 }}>
                      Trip Distance
                    </Typography>
                  </View>

                  <View style={styles.metricDivider} />

                  <View style={styles.metricItem}>
                    <Typography variant="h3" weight="bold" color="#16A34A">
                      ₹{formatAmount(resolvedDriverEarnings)}
                    </Typography>
                    <Typography variant="caption" color={Colors.textMuted} style={{ marginTop: 2 }}>
                      Your 85% (₹{formatAmount(estimatedFare)})
                    </Typography>
                  </View>

                  <View style={styles.metricDivider} />

                  <View style={styles.metricItem}>
                    <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
                      {pickupTimeMinutes} min
                    </Typography>
                    <Typography variant="caption" color={Colors.textMuted} style={{ marginTop: 2 }}>
                      Pickup time
                    </Typography>
                  </View>
                </View>
              </View>

              <View style={styles.actionBtnGroup}>
                <TouchableOpacity
                  style={styles.acceptButton}
                  activeOpacity={0.85}
                  onPress={handleAcceptPress}
                  disabled={isSubmitting}
                >
                  <Typography variant="body1" weight="bold" color={Colors.white}>
                    {isSubmitting ? 'Accepting...' : 'Accept'}
                  </Typography>
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.declineButton}
                  activeOpacity={0.85}
                  onPress={handleClose}
                  disabled={isSubmitting}
                >
                  <Typography variant="body1" weight="bold" color={Colors.white}>
                    Decline
                  </Typography>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        )}

        {/* ═════════════════════════════════════════════════════════════════
            STAGES 2, 3, 4: ACTIVE NAVIGATION & TRIP EXECUTION
           ═════════════════════════════════════════════════════════════════ */}
        {(stage === 'arriving' || stage === 'arrived' || stage === 'on_trip') && (
          <View style={styles.activeStageContainer}>
            {/* ── Live In-App KeralaMapBackground Layer ── */}
            <View style={StyleSheet.absoluteFill}>
              <KeralaMapBackground
                variant="driver"
                height={SCREEN_HEIGHT}
                offsetY={96}
                showVehicles={false}
                pickupLocation={pickup}
                pickupCoords={mapOriginCoords}
                destinationCoords={mapDestCoords}
                activeDestination={stage === 'on_trip' ? dropoff : pickup}
                driverCoords={driverCoords ? { lat: driverCoords.lat, lng: driverCoords.lng } : null}
                onRouteInfo={(info) => {
                  setLiveRouteInfo((prev) =>
                    prev && prev.distanceKm === info.distanceKm && prev.durationMins === info.durationMins
                      ? prev
                      : info
                  );
                }}
              />
            </View>

            {/* ── Top Floating Instruction Banners ── */}
            <SafeAreaView edges={['top']} style={styles.topBannerArea} pointerEvents="box-none">
              {(stage === 'arriving' || stage === 'on_trip') && (
                <View>
                  <View style={styles.greenNavBanner}>
                    <Icon
                      library="Ionicons"
                      name={getManeuverIcon(activeStepInfo?.current?.maneuver) as any}
                      size={28}
                      color={Colors.white}
                      style={{ marginRight: 12 }}
                    />
                    <View style={{ flex: 1 }}>
                      <Typography variant="h3" weight="bold" color={Colors.white}>
                        {activeStepInfo?.distanceLabel ||
                          (liveRouteInfo
                            ? `${liveRouteInfo.durationMins} min • ${liveRouteInfo.distanceKm.toFixed(1)} km`
                            : stage === 'on_trip'
                            ? `${Number(distanceKm || 0).toFixed(1)} km to dropoff`
                            : 'Calculating route...')}
                      </Typography>
                      <Typography
                        variant="body2"
                        color="rgba(255, 255, 255, 0.92)"
                        style={{ marginTop: 1 }}
                        numberOfLines={2}
                      >
                        {activeStepInfo?.current?.instruction ||
                          (stage === 'on_trip' ? `En route to ${dropoff}` : `Head to ${pickup}`)}
                      </Typography>
                    </View>
                  </View>
                  {activeStepInfo?.next && (
                    <View style={styles.thenStepPill}>
                      <Typography variant="xs" weight="bold" color={Colors.white} style={{ marginRight: 6 }}>
                        Then
                      </Typography>
                      <Icon
                        library="Ionicons"
                        name={getManeuverIcon(activeStepInfo.next.maneuver) as any}
                        size={15}
                        color={Colors.white}
                      />
                    </View>
                  )}
                </View>
              )}

              {stage === 'arrived' && (
                <View style={styles.whiteNavBanner}>
                  <View style={styles.passengerIconBadge}>
                    <Icon library="MaterialIcons" name="directions-walk" size={22} color="#166534" />
                  </View>
                  <View style={{ flex: 1, marginLeft: 12 }}>
                    <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                      At Pickup Point
                    </Typography>
                    <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 1 }}>
                      Ask {passengerName} for their 4-digit Pickup OTP
                    </Typography>
                  </View>
                </View>
              )}
            </SafeAreaView>

            {/* ── Right Floating Map Controls (Speaker, Minimize) ── */}
            <View style={styles.floatingControlsRight}>
              <TouchableOpacity
                style={styles.floatingControlBtn}
                activeOpacity={0.8}
                onPress={() => setIsMuted(!isMuted)}
              >
                <Icon
                  library="Ionicons"
                  name={isMuted ? 'volume-mute' : 'volume-high'}
                  size={20}
                  color={isMuted ? '#EF4444' : Colors.textPrimary}
                />
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.floatingControlBtn, { backgroundColor: '#F1F5F9' }]}
                activeOpacity={0.8}
                onPress={handleClose}
                accessibilityLabel="Minimize active ride"
              >
                <Icon library="Ionicons" name="chevron-down" size={20} color="#0F172A" />
              </TouchableOpacity>

              {onCancelRide && (
                <TouchableOpacity
                  style={[styles.floatingControlBtn, { backgroundColor: '#FEE2E2' }]}
                  activeOpacity={0.8}
                  onPress={() => setCancelConfirmVisible(true)}
                  accessibilityLabel="Cancel ride"
                >
                  <Icon library="Ionicons" name="close" size={20} color="#DC2626" />
                </TouchableOpacity>
              )}
            </View>

            {/* ── Bottom Draggable Action Drawer (Pull down to view full map) ── */}
            <BottomSheet
              variant="drawer"
              expandedTop={Math.max(insets.top + 110, Math.round(windowHeight - 400))}
              bottomOffset={0}
              collapsedPeekHeight={56}
              showHandle={true}
              style={styles.bottomSheetCard}
            >
              <ScrollView
                style={{ flex: 1, minHeight: 0 }}
                showsVerticalScrollIndicator={false}
                bounces={false}
                contentContainerStyle={{ paddingBottom: 14 }}
              >
              {/* STAGE 2 Bottom Card (Arriving at Pickup) */}
              {stage === 'arriving' && (
                <>
                  <View style={styles.sheetTopRow}>
                    <View style={{ flex: 1, marginRight: 8 }}>
                      <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                        Arriving at pickup
                      </Typography>
                      <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                        {liveRouteInfo
                          ? `${liveRouteInfo.durationMins} min • ${liveRouteInfo.distanceKm.toFixed(1)} km to pickup`
                          : livePickupDistanceKm !== null
                          ? `${livePickupDistanceKm.toFixed(1)} km to pickup`
                          : 'Calculating ETA...'}
                      </Typography>
                    </View>

                    <TouchableOpacity
                      style={styles.navigateMintBtn}
                      activeOpacity={0.8}
                      onPress={() => handleOpenGoogleMaps(pickupCoords, pickupSub || pickup)}
                    >
                      <Icon library="Ionicons" name="navigate" size={14} color="#16A34A" style={{ marginRight: 5 }} />
                      <Typography variant="caption" weight="bold" color="#166534">
                        Open in Google Maps
                      </Typography>
                    </TouchableOpacity>
                  </View>

                  <View style={styles.passengerRow}>
                    <Avatar src={passengerAvatar} name={passengerName} size="md" />
                    <View style={{ flex: 1, marginLeft: 12 }}>
                      <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                        {passengerName}
                      </Typography>
                      <View style={styles.ratingRow}>
                        <Typography variant="caption" weight="bold" color={Colors.textPrimary}>
                          {passengerRating}
                        </Typography>
                        <Icon library="Ionicons" name="star" size={13} color="#EAB308" style={{ marginHorizontal: 2 }} />
                        <Typography variant="caption" color={Colors.textSecondary}>
                          ({passengerTrips} trips)
                        </Typography>
                      </View>
                    </View>

                    <TouchableOpacity style={styles.callCircleBtn} onPress={handleCall}>
                      <Icon library="Ionicons" name="call" size={18} color="#16A34A" />
                    </TouchableOpacity>
                    <TouchableOpacity style={styles.chatCircleBtn} onPress={handleChat}>
                      <Icon library="Ionicons" name="chatbubble" size={18} color="#16A34A" />
                    </TouchableOpacity>
                  </View>

                  <View style={styles.farePaymentStrip}>
                    <Icon library="Ionicons" name="wallet-outline" size={15} color="#166534" />
                    <Typography variant="caption" weight="semiBold" color="#166534" style={{ flex: 1, marginLeft: 6 }}>
                      Fare: ₹{formatAmount(estimatedFare)} • Your 85%: ₹{formatAmount(resolvedDriverEarnings)} • {paymentMethod}
                    </Typography>
                  </View>

                  {arrivalError && (
                    <View style={[styles.otpErrorBox, { marginTop: 0, marginBottom: Spacing.sm }]}>
                      <Icon library="Ionicons" name="alert-circle" size={16} color="#DC2626" />
                      <Typography variant="caption" weight="semiBold" color="#DC2626" style={{ flex: 1 }}>
                        {arrivalError}
                      </Typography>
                    </View>
                  )}

                  <SwipeButton
                    key={`arrived-${swipeResetKey}`}
                    label="Arrived at Pickup"
                    variant="green"
                    height={64}
                    disabled={isSubmitting}
                    knobIcon={<Icon library="Ionicons" name="play-forward" size={18} color="#166534" />}
                    onSwipeComplete={handleArrivedAtPickup}
                    style={styles.swipeCTA}
                  />
                </>
              )}

              {/* STAGE 3 Bottom Card (Pickup Passenger / Waiting + Pickup OTP) */}
              {stage === 'arrived' && (
                <>
                  <TouchableOpacity
                    style={styles.locationPillRow}
                    activeOpacity={0.8}
                    onPress={() => Alert.alert('Pickup Location', pickupSub)}
                  >
                    <Icon library="Ionicons" name="location-sharp" size={20} color="#16A34A" />
                    <View style={{ flex: 1, marginLeft: 10 }}>
                      <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                        {pickup}
                      </Typography>
                      <Typography variant="caption" color={Colors.textSecondary} numberOfLines={1}>
                        {pickupSub}
                      </Typography>
                    </View>
                    <TouchableOpacity
                      onPress={() => handleOpenGoogleMaps(pickupCoords, pickupSub || pickup)}
                      style={{ padding: 4 }}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    >
                      <Icon library="Ionicons" name="navigate" size={18} color="#16A34A" />
                    </TouchableOpacity>
                  </TouchableOpacity>

                  <View style={styles.passengerRow}>
                    <Avatar src={passengerAvatar} name={passengerName} size="md" />
                    <View style={{ flex: 1, marginLeft: 12 }}>
                      <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                        {passengerName}
                      </Typography>
                      <View style={styles.ratingRow}>
                        <Typography variant="caption" weight="bold" color={Colors.textPrimary}>
                          {passengerRating}
                        </Typography>
                        <Icon library="Ionicons" name="star" size={13} color="#EAB308" style={{ marginHorizontal: 2 }} />
                        <Typography variant="caption" color={Colors.textSecondary}>
                          ({passengerTrips} trips)
                        </Typography>
                      </View>
                    </View>

                    <TouchableOpacity style={styles.callCircleBtn} onPress={handleCall}>
                      <Icon library="Ionicons" name="call" size={18} color="#16A34A" />
                    </TouchableOpacity>
                    <TouchableOpacity style={styles.chatCircleBtn} onPress={handleChat}>
                      <Icon library="Ionicons" name="chatbubble" size={18} color="#16A34A" />
                    </TouchableOpacity>
                  </View>

                  <View style={styles.farePaymentStrip}>
                    <Icon library="Ionicons" name="wallet-outline" size={15} color="#166534" />
                    <Typography variant="caption" weight="semiBold" color="#166534" style={{ flex: 1, marginLeft: 6 }}>
                      Fare: ₹{formatAmount(estimatedFare)} • Your 85%: ₹{formatAmount(resolvedDriverEarnings)} • {paymentMethod}
                    </Typography>
                  </View>

                  <View style={{ marginBottom: 12 }}>
                    <Typography variant="caption" weight="semiBold" color={Colors.textSecondary} style={{ marginBottom: 6 }}>
                      Enter 4-Digit Passenger Start PIN (Pickup OTP)
                    </Typography>
                    <TextInput
                      value={tripPin}
                      onChangeText={(txt) => {
                        setOtpError(null);
                        setTripPin(txt.replace(/[^0-9]/g, '').slice(0, 4));
                      }}
                      placeholder="e.g. 4821"
                      placeholderTextColor="#94A3B8"
                      keyboardType="number-pad"
                      maxLength={4}
                      style={[styles.otpInputBox, otpError ? styles.otpInputBoxError : null]}
                    />
                    {otpError && (
                      <View style={styles.otpErrorBox}>
                        <Icon library="Ionicons" name="alert-circle" size={16} color="#DC2626" />
                        <Typography variant="caption" weight="semiBold" color="#DC2626" style={{ flex: 1 }}>
                          {otpError}
                        </Typography>
                      </View>
                    )}
                  </View>

                  <SwipeButton
                    key={`start-${swipeResetKey}`}
                    label="Start Trip"
                    variant="green"
                    height={64}
                    disabled={isSubmitting}
                    knobIcon={<Icon library="Ionicons" name="chevron-forward" size={24} color="#166534" />}
                    onSwipeComplete={handleStartTrip}
                    style={styles.swipeCTA}
                  />
                </>
              )}

              {/* STAGE 4 Bottom Card (On Trip + Google Maps + Arrival OTP) */}
              {stage === 'on_trip' && (
                <>
                  <View style={styles.sheetTopRow}>
                    <View style={styles.dropoffHeaderInfo}>
                      <Icon library="Ionicons" name="location-sharp" size={20} color="#DC2626" />
                      <View style={{ flex: 1, marginLeft: 8 }}>
                        <Typography variant="body1" weight="bold" color={Colors.textPrimary} numberOfLines={1}>
                          {dropoff}
                        </Typography>
                        <Typography variant="caption" color={Colors.textSecondary} numberOfLines={1}>
                          {dropoffSub}
                        </Typography>
                      </View>
                    </View>

                    <TouchableOpacity
                      style={styles.navigateMintBtn}
                      activeOpacity={0.8}
                      onPress={() => handleOpenGoogleMaps(destinationCoords, dropoffSub || dropoff)}
                    >
                      <Icon library="Ionicons" name="navigate" size={14} color="#16A34A" style={{ marginRight: 5 }} />
                      <Typography variant="caption" weight="bold" color="#166534">
                        Open in Google Maps
                      </Typography>
                    </TouchableOpacity>
                  </View>

                  <View style={styles.passengerRow}>
                    <Avatar src={passengerAvatar} name={passengerName} size="md" />
                    <View style={{ flex: 1, marginLeft: 12 }}>
                      <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                        {passengerName}
                      </Typography>
                      <View style={styles.ratingRow}>
                        <Typography variant="caption" weight="bold" color={Colors.textPrimary}>
                          {passengerRating}
                        </Typography>
                        <Icon library="Ionicons" name="star" size={13} color="#EAB308" style={{ marginHorizontal: 2 }} />
                        <Typography variant="caption" color={Colors.textSecondary}>
                          ({passengerTrips} trips)
                        </Typography>
                      </View>
                    </View>

                    <TouchableOpacity style={styles.callCircleBtn} onPress={handleCall}>
                      <Icon library="Ionicons" name="call" size={18} color="#16A34A" />
                    </TouchableOpacity>
                    <TouchableOpacity style={styles.chatCircleBtn} onPress={handleChat}>
                      <Icon library="Ionicons" name="chatbubble" size={18} color="#16A34A" />
                    </TouchableOpacity>
                  </View>

                  <View style={styles.farePaymentStrip}>
                    <Icon library="Ionicons" name="wallet-outline" size={15} color="#166534" />
                    <Typography variant="caption" weight="semiBold" color="#166534" style={{ flex: 1, marginLeft: 6 }}>
                      Fare: ₹{formatAmount(estimatedFare)} • Your 85%: ₹{formatAmount(resolvedDriverEarnings)} • {paymentMethod}
                    </Typography>
                  </View>

                  {/* 4-Digit Arrival / Completion OTP Input */}
                  <View style={{ marginBottom: 12 }}>
                    <Typography variant="caption" weight="semiBold" color={Colors.textSecondary} style={{ marginBottom: 6 }}>
                      Enter 4-Digit Arrival OTP (from Passenger App)
                    </Typography>
                    <TextInput
                      value={arrivalPin}
                      onChangeText={(txt) => {
                        setOtpError(null);
                        setArrivalPin(txt.replace(/[^0-9]/g, '').slice(0, 4));
                      }}
                      placeholder="e.g. 7392"
                      placeholderTextColor="#94A3B8"
                      keyboardType="number-pad"
                      maxLength={4}
                      style={[styles.otpInputBox, otpError ? styles.otpInputBoxError : null]}
                    />
                    {otpError && (
                      <View style={styles.otpErrorBox}>
                        <Icon library="Ionicons" name="alert-circle" size={16} color="#DC2626" />
                        <Typography variant="caption" weight="semiBold" color="#DC2626" style={{ flex: 1 }}>
                          {otpError}
                        </Typography>
                      </View>
                    )}
                  </View>

                  <SwipeButton
                    key={`end-${swipeResetKey}`}
                    label="End Trip"
                    variant="red"
                    height={64}
                    disabled={isSubmitting}
                    knobIcon={<View style={styles.stopInnerSquare} />}
                    onSwipeComplete={handleEndTrip}
                    style={styles.swipeCTA}
                  />

                  <View style={styles.onTripMetricsRow}>
                    <View style={styles.metricItem}>
                      <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                        {etaMinutes} min
                      </Typography>
                      <Typography variant="caption" color={Colors.textMuted}>
                        Est. Time
                      </Typography>
                    </View>

                    <View style={styles.metricDivider} />

                    <View style={styles.metricItem}>
                      <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                        {Number(liveDropoffDistanceKm ?? distanceKm ?? 0).toFixed(1)} km
                      </Typography>
                      <Typography variant="caption" color={Colors.textMuted}>
                        To Dropoff
                      </Typography>
                    </View>

                    <View style={styles.metricDivider} />

                    <View style={styles.metricItem}>
                      <Typography variant="body1" weight="bold" color="#16A34A">
                        ₹{formatAmount(resolvedDriverEarnings)}
                      </Typography>
                      <Typography variant="caption" color={Colors.textMuted}>
                        Your 85%
                      </Typography>
                    </View>
                  </View>
                </>
              )}
              </ScrollView>
            </BottomSheet>
          </View>
        )}

        {/* ═════════════════════════════════════════════════════════════════
            STAGE 5: TRIP COMPLETED CELEBRATION & RATING
           ═════════════════════════════════════════════════════════════════ */}
        {stage === 'completed' && (
          <View style={styles.completedContainer}>
            <SafeAreaView edges={['top', 'bottom']} style={styles.completedSafeWrap}>
              <ScrollView
                showsVerticalScrollIndicator={false}
                contentContainerStyle={styles.completedScrollContent}
              >
                <View style={styles.celebrationArea}>
                  <View style={[styles.confettiParticle, { top: 0, left: 40, backgroundColor: '#EF4444' }]} />
                  <View style={[styles.confettiParticle, { top: 12, right: 50, backgroundColor: '#3B82F6' }]} />
                  <View style={[styles.confettiParticle, { top: 60, left: 20, backgroundColor: '#10B981', transform: [{ rotate: '45deg' }] }]} />
                  <View style={[styles.confettiParticle, { top: 50, right: 30, backgroundColor: '#F59E0B', transform: [{ rotate: '-30deg' }] }]} />
                  <View style={[styles.confettiParticle, { top: 20, left: 100, backgroundColor: '#8B5CF6', transform: [{ rotate: '15deg' }] }]} />
                  <View style={[styles.confettiParticle, { top: 35, right: 110, backgroundColor: '#EC4899', transform: [{ rotate: '-60deg' }] }]} />

                  <View style={styles.completedCheckCircle}>
                    <Icon library="Ionicons" name="checkmark" size={36} color={Colors.white} />
                  </View>

                  <Typography variant="h2" weight="bold" color={Colors.textPrimary} style={{ marginTop: Spacing.md }}>
                    Trip Completed
                  </Typography>

                  <Typography variant="caption" weight="bold" color="#166534" style={{ marginTop: 6 }}>
                    YOUR NET EARNINGS (85%)
                  </Typography>
                  <Typography variant="h1" weight="extraBold" color="#0F4A2B" style={{ fontSize: 38, marginTop: 2 }}>
                    ₹{formatAmount(resolvedDriverEarnings)}
                  </Typography>

                  <Typography variant="body2" weight="bold" color="#16A34A" style={{ marginTop: 4 }}>
                    {paymentMethod === 'CASH'
                      ? paidViaUpiNote
                        ? paidViaUpiNote
                        : cashCollected
                          ? 'Cash Collected ✓'
                          : `Passenger Fare: ₹${formatAmount(estimatedFare)} (Cash / UPI)`
                      : `Online UPI Payment • Fare ₹${formatAmount(estimatedFare)}`}
                  </Typography>

                  {cashActionError ? (
                    <Typography variant="caption" color="#DC2626" style={{ marginTop: 4, textAlign: 'center' }}>
                      {cashActionError}
                    </Typography>
                  ) : null}

                  {paymentMethod === 'CASH' && !cashCollected && !paidViaUpiNote && onConfirmCash && (
                    <Button
                      label={`Confirm ₹${formatAmount(estimatedFare)} Cash Collected`}
                      variant="primary"
                      size="md"
                      onPress={async () => {
                        setIsSubmitting(true);
                        setCashActionError(null);
                        try {
                          const res = await onConfirmCash();
                          const settledMethod = String(res?.paymentMethod || '').toUpperCase();
                          if (settledMethod === 'UPI') {
                            setPaidViaUpiNote('Already Paid via UPI ✓');
                          } else if (res && res.ok === false) {
                            setCashActionError(res.error || 'Could not confirm cash collection');
                          } else {
                            setCashCollected(true);
                          }
                        } catch (err: any) {
                          setCashActionError(err?.message || 'Could not confirm cash collection');
                        } finally {
                          setIsSubmitting(false);
                        }
                      }}
                      disabled={isSubmitting}
                      style={{ marginTop: Spacing.sm, alignSelf: 'stretch' }}
                    />
                  )}
                </View>

                <View style={styles.fareBreakdownCard}>
                  <View style={styles.fareRow}>
                    <Typography variant="body2" color={Colors.textSecondary}>
                      Gross Ride Fare
                    </Typography>
                    <Typography variant="body2" weight="bold" color={Colors.textPrimary}>
                      ₹{formatAmount(estimatedFare)}
                    </Typography>
                  </View>

                  <View style={[styles.fareRow, { marginTop: Spacing.xs }]}>
                    <Typography variant="body2" color={Colors.textSecondary}>
                      Trip Distance
                    </Typography>
                    <Typography variant="body2" weight="bold" color={Colors.textPrimary}>
                      {Number(distanceKm || 0).toFixed(1)} km
                    </Typography>
                  </View>

                  <View style={[styles.fareRow, { marginTop: Spacing.xs }]}>
                    <Typography variant="body2" color={Colors.textSecondary}>
                      Platform Fee (15%)
                    </Typography>
                    <Typography variant="body2" weight="bold" color="#DC2626">
                      -₹{formatAmount(platformCommission)}
                    </Typography>
                  </View>

                  <View style={styles.breakdownDivider} />

                  <View style={[styles.fareRow, { marginTop: Spacing.xs }]}>
                    <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                      Your Net Earnings (85%)
                    </Typography>
                    <Typography variant="h3" weight="bold" color="#0F4A2B">
                      ₹{formatAmount(resolvedDriverEarnings)}
                    </Typography>
                  </View>
                </View>

                <View style={styles.completedRiderCard}>
                  <Avatar src={passengerAvatar} name={passengerName} size="md" />
                  <View style={{ flex: 1, marginLeft: 12 }}>
                    <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                      {passengerName}
                    </Typography>
                    <View style={styles.ratingRow}>
                      <Typography variant="caption" weight="bold" color={Colors.textPrimary}>
                        {passengerRating}
                      </Typography>
                      <Icon library="Ionicons" name="star" size={13} color="#EAB308" style={{ marginLeft: 3 }} />
                    </View>
                  </View>

                  <TouchableOpacity style={styles.callCircleBtn} onPress={handleCall}>
                    <Icon library="Ionicons" name="call" size={18} color="#16A34A" />
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.chatCircleBtn} onPress={handleChat}>
                    <Icon library="Ionicons" name="chatbubble" size={18} color="#16A34A" />
                  </TouchableOpacity>
                </View>

                <View style={styles.ratingSection}>
                  <Typography variant="body1" weight="bold" color={Colors.textPrimary} align="center">
                    Rate your rider
                  </Typography>

                  <View style={styles.starsRow}>
                    {[1, 2, 3, 4, 5].map((starIdx) => (
                      <TouchableOpacity
                        key={starIdx}
                        onPress={() => setRating(starIdx)}
                        style={styles.starTouch}
                      >
                        <Icon
                          library="Ionicons"
                          name="star"
                          size={32}
                          color={starIdx <= rating ? '#16A34A' : '#E2E8F0'}
                        />
                      </TouchableOpacity>
                    ))}
                  </View>

                  <TextInput
                    style={styles.commentInput}
                    placeholder="Add a comment (optional)"
                    placeholderTextColor="#94A3B8"
                    value={comment}
                    onChangeText={setComment}
                  />
                </View>

                <TouchableOpacity
                  style={styles.doneBtn}
                  activeOpacity={0.85}
                  onPress={handleDone}
                >
                  <Typography variant="body1" weight="bold" color={Colors.white}>
                    Done
                  </Typography>
                </TouchableOpacity>
              </ScrollView>
            </SafeAreaView>
          </View>
        )}

        {/* ── Mid-Ride Cancel Confirmation Overlay ── */}
        {cancelConfirmVisible && (
          <View style={styles.cancelConfirmBackdrop}>
            <View style={styles.cancelConfirmCard}>
              <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
                Cancel This Ride?
              </Typography>
              <Typography variant="body2" color={Colors.textSecondary} style={{ marginTop: 6, marginBottom: 16 }}>
                {stage === 'on_trip'
                  ? 'You are currently mid-ride. Cancelling will end the trip immediately and notify the passenger.'
                  : 'Are you sure you want to cancel this ride and notify the passenger?'}
              </Typography>
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <TouchableOpacity
                  style={[styles.cancelConfirmBtn, { backgroundColor: '#F1F5F9' }]}
                  onPress={() => setCancelConfirmVisible(false)}
                  disabled={isSubmitting}
                >
                  <Typography variant="body2" weight="bold" color="#0F172A">
                    Keep Ride
                  </Typography>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.cancelConfirmBtn, { backgroundColor: '#DC2626' }]}
                  disabled={isSubmitting}
                  onPress={async () => {
                    setIsSubmitting(true);
                    try {
                      await onCancelRide?.();
                      setCancelConfirmVisible(false);
                      setStage('request');
                    } finally {
                      setIsSubmitting(false);
                    }
                  }}
                >
                  <Typography variant="body2" weight="bold" color={Colors.white}>
                    {isSubmitting ? 'Cancelling...' : 'Cancel Ride'}
                  </Typography>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        )}
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  modalRoot: {
    flex: 1,
  },
  cancelConfirmBackdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(15, 23, 42, 0.55)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    zIndex: 50,
  },
  cancelConfirmCard: {
    width: '100%',
    maxWidth: 340,
    backgroundColor: Colors.white,
    borderRadius: 20,
    padding: 20,
    ...Shadows.xl,
  },
  cancelConfirmBtn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },

  // ── STAGE 1: REQUEST ──
  stageRequestRoot: {
    flex: 1,
    backgroundColor: '#0F172A',
  },
  stageRequestContainer: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    justifyContent: 'space-between',
    paddingBottom: Spacing['2xl'],
  },
  stage1TopMarker: {
    position: 'absolute',
    top: SCREEN_HEIGHT * 0.16,
    left: SCREEN_WIDTH * 0.48,
    zIndex: 4,
  },
  simTerrainDark: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#1E293B',
  },
  simRiverDark: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: SCREEN_WIDTH * 0.1,
    width: 44,
    backgroundColor: '#0E3A53',
    transform: [{ rotate: '12deg' }],
  },
  simRoad1Dark: {
    position: 'absolute',
    top: SCREEN_HEIGHT * 0.24,
    left: -40,
    right: -40,
    height: 14,
    backgroundColor: '#334155',
    transform: [{ rotate: '-8deg' }],
  },
  simRoad2Dark: {
    position: 'absolute',
    top: SCREEN_HEIGHT * 0.38,
    left: -40,
    right: -40,
    height: 14,
    backgroundColor: '#334155',
    transform: [{ rotate: '14deg' }],
  },
  simRoadCrossDark: {
    position: 'absolute',
    top: -40,
    bottom: -40,
    left: SCREEN_WIDTH * 0.52,
    width: 18,
    backgroundColor: '#334155',
    transform: [{ rotate: '16deg' }],
  },
  redMarkerDot: {
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: '#DC2626',
    alignItems: 'center',
    justifyContent: 'center',
  },
  innerWhiteDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: Colors.white,
  },
  requestPillWrapper: {
    alignItems: 'center',
    paddingTop: Spacing.sm,
  },
  newRequestPill: {
    backgroundColor: '#1E293B',
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    borderRadius: Radii.full,
    ...Shadows.md,
  },
  requestCard: {
    backgroundColor: Colors.white,
    marginHorizontal: Spacing.base,
    borderRadius: Radii['2xl'],
    padding: Spacing.base,
    ...Shadows.xl,
  },
  requestHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: Spacing.md,
  },
  countdownBadge: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 2.8,
    borderColor: '#10B981',
    alignItems: 'center',
    justifyContent: 'center',
  },
  routeContainer: {
    paddingVertical: Spacing.xs,
  },
  pointRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  greenDot: {
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: '#10B981',
    borderWidth: 2,
    borderColor: Colors.white,
    marginTop: 4,
  },
  redDot: {
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: '#EF4444',
    borderWidth: 2,
    borderColor: Colors.white,
    marginTop: 4,
  },
  pointTextCol: {
    flex: 1,
    marginLeft: Spacing.sm,
  },
  routeLine: {
    width: 2,
    height: 24,
    backgroundColor: '#CBD5E1',
    marginLeft: 6,
    marginVertical: 2,
  },
  metricsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: Spacing.md,
    marginTop: Spacing.md,
    borderTopWidth: 1,
    borderTopColor: '#F1F5F9',
  },
  metricItem: {
    flex: 1,
    alignItems: 'center',
  },
  metricDivider: {
    width: 1,
    height: 32,
    backgroundColor: '#E2E8F0',
  },
  actionBtnGroup: {
    paddingHorizontal: Spacing.base,
    marginTop: Spacing.md,
    gap: Spacing.sm,
  },
  acceptButton: {
    backgroundColor: '#16A34A',
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.md,
  },
  declineButton: {
    backgroundColor: '#1E293B',
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.sm,
  },

  // ── STAGES 2, 3, 4: LIVE MAP & NAVIGATION ──
  activeStageContainer: {
    flex: 1,
    backgroundColor: '#EDF6EF',
  },
  topBannerArea: {
    paddingHorizontal: Spacing.base,
    paddingTop: Spacing.xs,
    zIndex: 20,
  },
  greenNavBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#0F4A2B',
    paddingHorizontal: Spacing.base,
    paddingVertical: Spacing.sm + 2,
    borderRadius: Radii.xl,
    ...Shadows.lg,
  },
  thenStepPill: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#064E3B',
    borderBottomLeftRadius: 12,
    borderBottomRightRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 5,
    marginLeft: 14,
    ...Shadows.md,
  },
  whiteNavBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.white,
    paddingHorizontal: Spacing.base,
    paddingVertical: Spacing.sm + 2,
    borderRadius: Radii.xl,
    ...Shadows.lg,
  },
  passengerIconBadge: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#DCFCE7',
    alignItems: 'center',
    justifyContent: 'center',
  },
  floatingControlsRight: {
    position: 'absolute',
    top: SCREEN_HEIGHT * 0.16,
    right: Spacing.base,
    zIndex: 20,
    gap: Spacing.sm,
  },
  floatingControlBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: Colors.white,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.md,
  },
  bottomSheetCard: {
    backgroundColor: Colors.white,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingHorizontal: Spacing.base,
    paddingBottom: Platform.OS === 'web' ? 12 : Spacing.lg,
    ...Shadows.xl,
    zIndex: 25,
  },
  sheetTopRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: Spacing.md,
  },
  dropoffHeaderInfo: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    marginRight: 8,
  },
  navigateMintBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#E8F5E9',
    borderWidth: 1,
    borderColor: '#BBF7D0',
    paddingHorizontal: Spacing.md,
    paddingVertical: 7,
    borderRadius: Radii.full,
  },
  locationPillRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: Spacing.xs,
    marginBottom: Spacing.md,
  },
  passengerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: Spacing.base,
  },
  ratingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 2,
  },
  callCircleBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: Spacing.xs,
  },
  chatCircleBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  farePaymentStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#BBF7D0',
    borderRadius: Radii.md,
    paddingHorizontal: 10,
    paddingVertical: 7,
    marginBottom: Spacing.sm,
  },
  otpInputBox: {
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: Radii.md,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: 6,
    textAlign: 'center',
    color: Colors.textPrimary,
    backgroundColor: Colors.surface,
  },
  otpInputBoxError: {
    borderColor: '#DC2626',
    borderWidth: 1.5,
    backgroundColor: '#FEF2F2',
  },
  otpErrorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: Radii.md,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginTop: 8,
    gap: 6,
  },
  swipeCTA: {
    marginVertical: Spacing.xs,
  },
  stopInnerSquare: {
    width: 16,
    height: 16,
    backgroundColor: '#DC2626',
    borderRadius: 3,
  },
  onTripMetricsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: Spacing.base,
    paddingTop: Spacing.sm,
    borderTopWidth: 1,
    borderTopColor: '#F1F5F9',
  },

  // ── STAGE 5: COMPLETED ──
  completedContainer: {
    flex: 1,
    backgroundColor: Colors.white,
  },
  completedSafeWrap: {
    flex: 1,
  },
  completedScrollContent: {
    padding: Spacing.base,
    paddingBottom: Spacing['3xl'],
  },
  celebrationArea: {
    alignItems: 'center',
    paddingVertical: Spacing.xl,
    position: 'relative',
  },
  confettiParticle: {
    position: 'absolute',
    width: 8,
    height: 8,
    borderRadius: 2,
  },
  completedCheckCircle: {
    width: 68,
    height: 68,
    borderRadius: 34,
    backgroundColor: '#0F8A4B',
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.lg,
  },
  fareBreakdownCard: {
    backgroundColor: '#F8FAF8',
    borderRadius: Radii.xl,
    padding: Spacing.base,
    marginBottom: Spacing.base,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  fareRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  breakdownDivider: {
    height: 1,
    backgroundColor: '#E2E8F0',
    marginVertical: Spacing.sm,
  },
  completedRiderCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.white,
    borderRadius: Radii.xl,
    padding: Spacing.base,
    borderWidth: 1,
    borderColor: '#EFF3F0',
    marginBottom: Spacing.lg,
    ...Shadows.xs,
  },
  ratingSection: {
    marginBottom: Spacing.xl,
  },
  starsRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: Spacing.sm,
    marginVertical: Spacing.md,
  },
  starTouch: {
    padding: 4,
  },
  commentInput: {
    backgroundColor: '#F8FAF8',
    borderRadius: Radii.lg,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    paddingHorizontal: Spacing.base,
    paddingVertical: Spacing.md,
    fontSize: 14,
    color: Colors.textPrimary,
  },
  doneBtn: {
    backgroundColor: '#0F8A4B',
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.md,
  },
});

export default RideRequestModal;
