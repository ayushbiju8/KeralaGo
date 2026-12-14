import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  View,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
  RefreshControl,
  Platform,
  Linking,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { apiGet } from '../../services/apiClient';
import {
  fetchAvailableRides,
  acceptRide,
  toggleDriverDuty,
  AvailableRideItem,
  AcceptedRideState,
} from '../../services/tripService';
import telemetrySocket, { IncomingRideOffer } from '../../services/telemetrySocket';
import { useAuth } from '../../hooks/useAuth';
import {
  Icon,
  Typography,
  Card,
} from '../../components/atoms';
import {
  SegmentTabs,
  SegmentOption,
} from '../../components/molecules';
import {
  NavigationHeader,
  BottomTabBar,
  TripHistoryItem,
  TabItem,
} from '../../components/organisms';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';

const TRIP_STATUS_OPTIONS: SegmentOption[] = [
  { id: 'available', label: 'Available' },
  { id: 'completed', label: 'Completed' },
  { id: 'cancelled', label: 'Cancelled' },
];

export interface DriverTripsPageProps {
  onBack?: () => void;
  activeTab?: string;
  onTabPress?: (id: string) => void;
  tabs?: TabItem[];
  onRideAccepted?: (acceptedRide: AcceptedRideState) => void;
}

const formatMoney = (val: number | undefined | null): string => {
  const num = Number(val ?? 0);
  if (!Number.isFinite(num)) return '0';
  return Number.isInteger(num) ? String(num) : num.toFixed(2).replace(/\.00$/, '');
};

const getCategoryIconName = (category?: string): string => {
  const normalized = String(category || '').toLowerCase().trim();
  if (normalized.includes('bike') || normalized.includes('moto') || normalized.includes('two')) {
    return 'bicycle';
  }
  if (normalized.includes('pink') || normalized.includes('she') || normalized.includes('women')) {
    return 'shield-checkmark';
  }
  if (normalized.includes('auto') || normalized.includes('rickshaw')) {
    return 'speedometer';
  }
  return 'car-sport';
};

const formatLastUpdated = (date: Date | null, nowMs: number): string => {
  if (!date) return 'Syncing...';
  const diffSec = Math.max(0, Math.floor((nowMs - date.getTime()) / 1000));
  if (diffSec < 10) return 'Updated just now';
  if (diffSec < 60) return `Updated ${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  return `Updated ${mins}m ago`;
};

const DriverTripsPage: React.FC<DriverTripsPageProps> = ({
  onBack,
  activeTab = 'bookings',
  onTabPress = () => {},
  tabs = [],
  onRideAccepted,
}) => {
  const { user } = useAuth();
  const [selectedStatus, setSelectedStatus] = useState<string>('available');
  const [driverTrips, setDriverTrips] = useState<any[]>([]);
  const [availableRides, setAvailableRides] = useState<AvailableRideItem[]>([]);
  const [availableMeta, setAvailableMeta] = useState<{ isOnline: boolean; hasActiveRide: boolean }>({
    isOnline: false,
    hasActiveRide: false,
  });
  const [isLoadingHistory, setIsLoadingHistory] = useState<boolean>(false);
  const [isLoadingAvailable, setIsLoadingAvailable] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [isTogglingOnline, setIsTogglingOnline] = useState<boolean>(false);
  const [acceptingRideId, setAcceptingRideId] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<'nearest' | 'earnings'>('nearest');
  const [paymentFilter, setPaymentFilter] = useState<'ALL' | 'UPI' | 'CASH'>('ALL');
  const [feedError, setFeedError] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [selectedTripId, setSelectedTripId] = useState<string | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadDriverTrips = useCallback(async () => {
    setIsLoadingHistory(true);
    try {
      const res = await apiGet<any[]>('/driver/trips/', []);
      if (isMountedRef.current) {
        setDriverTrips(res.data || []);
      }
    } catch {
      if (isMountedRef.current) {
        setDriverTrips([]);
      }
    } finally {
      if (isMountedRef.current) {
        setIsLoadingHistory(false);
      }
    }
  }, []);

  const loadAvailableRides = useCallback(async (silent = false) => {
    if (!silent) {
      setIsLoadingAvailable(true);
      setFeedError(null);
    }
    try {
      const res = await fetchAvailableRides();
      if (isMountedRef.current && res.data) {
        setAvailableRides(Array.isArray(res.data.rides) ? res.data.rides : []);
        setAvailableMeta({
          isOnline: Boolean(res.data.isOnline),
          hasActiveRide: Boolean(res.data.hasActiveRide),
        });
        if (res.fromDb) {
          const now = new Date();
          setLastUpdatedAt(now);
          setNowMs(now.getTime());
        }
      }
    } catch {
      if (isMountedRef.current && !silent) {
        setAvailableRides([]);
      }
    } finally {
      if (isMountedRef.current) {
        setIsLoadingAvailable(false);
      }
    }
  }, []);

  // Load history trips on mount
  useEffect(() => {
    loadDriverTrips();
  }, [loadDriverTrips]);

  // Register driver on telemetry socket only when viewing Available tab and confirmed online
  useEffect(() => {
    if (selectedStatus !== 'available' || !availableMeta.isOnline || !user?.id) return;
    telemetrySocket.registerDriver(user.id, 'auto', !availableMeta.hasActiveRide);
  }, [selectedStatus, availableMeta.isOnline, availableMeta.hasActiveRide, user?.id]);

  // Load available rides on mount, tab focus, 5s polling, and live socket events
  useEffect(() => {
    if (selectedStatus !== 'available') return;

    loadAvailableRides(false);

    const pollTimer = setInterval(() => {
      setNowMs(Date.now());
      loadAvailableRides(true);
    }, 5000);

    const unsubOffer = telemetrySocket.onIncomingRideOffer((offer: IncomingRideOffer) => {
      const grossFare = Number(offer.grossFare ?? offer.fare ?? 0);
      const netEarnings = Number(
        offer.driverNetEarnings ?? Math.round(grossFare * 0.85 * 100) / 100,
      );
      const mapped: AvailableRideItem = {
        dbId: offer.rideId,
        rideId: offer.displayId || `KL-TRIP-${String(offer.rideId).slice(0, 6).toUpperCase()}`,
        pickup: {
          title: offer.pickup?.title || 'Pickup Point',
          address: offer.pickup?.address || offer.pickup?.title || 'Pickup location',
          lat: Number(offer.pickup?.lat ?? 10.0538),
          lng: Number(offer.pickup?.lng ?? 76.6192),
        },
        destination: {
          title: offer.destination?.title || 'Destination',
          address: offer.destination?.address || offer.destination?.title || 'Dropoff location',
          lat: Number(offer.destination?.lat ?? 10.027),
          lng: Number(offer.destination?.lng ?? 76.308),
        },
        distanceToCustomerKm:
          typeof offer.distanceToCustomerKm === 'number' ? offer.distanceToCustomerKm : null,
        tripDistanceKm: Number(offer.distanceKm ?? 3.5),
        durationMins: Number(offer.durationMins ?? 8),
        grossFare,
        driverNetEarnings: netEarnings,
        paymentMethod: offer.paymentMethod || 'CASH',
        category: offer.category || 'auto',
        categoryName: offer.category ? offer.category.toUpperCase() : 'Ride',
        customerName: offer.customerName || 'Passenger',
        customerAvatar: offer.customerAvatar || null,
        createdAt: offer.createdAt || new Date().toISOString(),
      };

      setAvailableRides((prev) => {
        const exists = prev.some((r) => r.dbId === mapped.dbId);
        if (exists) {
          return prev.map((r) => (r.dbId === mapped.dbId ? { ...r, ...mapped } : r));
        }
        return [mapped, ...prev];
      });
      const now = new Date();
      setLastUpdatedAt(now);
      setNowMs(now.getTime());
      // Also sync canonical backend list (handles gender/distance filtering)
      loadAvailableRides(true);
    });

    const unsubTaken = telemetrySocket.onRideTaken((payload) => {
      if (!payload?.rideId) return;
      setAvailableRides((prev) => prev.filter((r) => r.dbId !== payload.rideId));
    });

    return () => {
      clearInterval(pollTimer);
      unsubOffer();
      unsubTaken();
    };
  }, [selectedStatus, activeTab, user?.id, loadAvailableRides]);

  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true);
    setFeedError(null);
    try {
      if (selectedStatus === 'available') {
        await loadAvailableRides(true);
      } else {
        await loadDriverTrips();
      }
    } finally {
      if (isMountedRef.current) {
        setIsRefreshing(false);
      }
    }
  }, [selectedStatus, loadAvailableRides, loadDriverTrips]);

  const handleGoOnline = useCallback(async () => {
    if (isTogglingOnline) return;
    setFeedError(null);
    setIsTogglingOnline(true);
    try {
      const res = await toggleDriverDuty();
      if (!isMountedRef.current) return;
      if (!res.fromDb || res.error || !res.data?.success) {
        setFeedError(
          res.error || 'Could not go online. Please verify your KYC approval status and try again.',
        );
        return;
      }
      const nowOnline = Boolean(res.data.isOnline);
      setAvailableMeta((prev) => ({ ...prev, isOnline: nowOnline }));
      if (nowOnline) {
        if (user?.id) {
          telemetrySocket.registerDriver(user.id, 'auto', true);
        }
        await loadAvailableRides(false);
      }
    } catch {
      if (isMountedRef.current) {
        setFeedError('Unable to reach server to go online. Please try again.');
      }
    } finally {
      if (isMountedRef.current) {
        setIsTogglingOnline(false);
      }
    }
  }, [isTogglingOnline, user?.id, loadAvailableRides]);

  const handleAcceptAvailableRide = async (item: AvailableRideItem) => {
    if (acceptingRideId) return;
    setFeedError(null);
    setAcceptingRideId(item.dbId);
    try {
      const res = await acceptRide(item.dbId);
      if (!res.fromDb || res.error || !res.data?.success) {
        const errMsg =
          res.error || 'This ride was just accepted by another driver or is no longer available.';
        setFeedError(errMsg);
        if (Platform.OS !== 'web') {
          Alert.alert('Ride Unavailable', errMsg);
        }
        await loadAvailableRides(true);
        return;
      }

      const data = res.data;
      const acceptedDbId = data.dbId || item.dbId;

      telemetrySocket.acceptRideOffer(
        acceptedDbId,
        user?.id || 'driver_default',
        user?.name || 'Driver',
        data.driver,
      );

      setAvailableRides((prev) => prev.filter((r) => r.dbId !== item.dbId));

      const grossFare = Number(data.fare ?? item.grossFare ?? 0);
      const driverEarnings = Number(
        data.driverEarnings ?? item.driverNetEarnings ?? Math.round(grossFare * 0.85 * 100) / 100,
      );

      const acceptedState: AcceptedRideState = {
        dbId: acceptedDbId,
        rideId: data.rideId || item.rideId,
        pickup: data.pickup || item.pickup,
        destination: data.destination || item.destination,
        distanceKm: Number(data.distanceKm ?? item.tripDistanceKm ?? 3.5),
        durationMins: Number(data.durationMins ?? item.durationMins ?? 8),
        fare: grossFare,
        driverEarnings,
        distanceToCustomerKm: item.distanceToCustomerKm,
        paymentMethod: data.paymentMethod || item.paymentMethod || 'CASH',
        category: item.category,
        customer: data.customer || { name: item.customerName, avatar: item.customerAvatar },
      };

      if (onRideAccepted) {
        onRideAccepted(acceptedState);
      } else {
        Alert.alert('Ride Accepted!', `Heading to pickup for ${acceptedState.rideId}.`);
      }
    } catch {
      const errMsg = 'Could not accept ride. Please try again.';
      setFeedError(errMsg);
      if (Platform.OS !== 'web') {
        Alert.alert('Error', errMsg);
      }
      await loadAvailableRides(true);
    } finally {
      if (isMountedRef.current) {
        setAcceptingRideId(null);
      }
    }
  };

  const displayedAvailableRides = useMemo(() => {
    const byPayment = availableRides.filter((ride) => {
      if (paymentFilter === 'ALL') return true;
      const method = String(ride.paymentMethod || 'CASH').toUpperCase();
      return method === paymentFilter;
    });

    return [...byPayment].sort((a, b) => {
      if (sortBy === 'earnings') {
        const earnA = Number(a.driverNetEarnings ?? a.grossFare ?? 0);
        const earnB = Number(b.driverNetEarnings ?? b.grossFare ?? 0);
        return earnB - earnA;
      }
      const distA =
        typeof a.distanceToCustomerKm === 'number' && Number.isFinite(a.distanceToCustomerKm)
          ? a.distanceToCustomerKm
          : Number.POSITIVE_INFINITY;
      const distB =
        typeof b.distanceToCustomerKm === 'number' && Number.isFinite(b.distanceToCustomerKm)
          ? b.distanceToCustomerKm
          : Number.POSITIVE_INFINITY;
      return distA - distB;
    });
  }, [availableRides, paymentFilter, sortBy]);

  const filtered = driverTrips.filter((t) => (t.status || 'completed').toLowerCase() === selectedStatus);

  const handleSelectStatus = (nextStatus: string) => {
    setSelectedStatus(nextStatus);
    setSelectedTripId(null);
  };

  const handleTripPress = (trip: any, idx: number) => {
    const tripKey = String(trip.id ?? `${trip.pickup}-${trip.dropoff}-${idx}`);
    setSelectedTripId((prev) => (prev === tripKey ? null : tripKey));
    if (Platform.OS !== 'web') {
      Alert.alert(
        'Trip Summary',
        `Route: ${trip.pickup} → ${trip.dropoff}\nEarnings: ${trip.earnings}\nStatus: ${trip.status}`,
      );
    }
  };

  const renderFeedErrorBanner = () => {
    if (!feedError) return null;
    return (
      <View style={styles.errorBanner}>
        <Icon library="Ionicons" name="alert-circle" size={18} color="#DC2626" style={{ marginTop: 1 }} />
        <Typography variant="caption" weight="semiBold" color="#991B1B" style={styles.errorBannerText}>
          {feedError}
        </Typography>
        <TouchableOpacity
          onPress={() => setFeedError(null)}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          activeOpacity={0.7}
        >
          <Icon library="Ionicons" name="close" size={18} color="#991B1B" />
        </TouchableOpacity>
      </View>
    );
  };

  return (
    <View style={styles.root}>
      <SafeAreaView edges={['top']} style={styles.safeHeaderArea}>
        <NavigationHeader
          title="Rides & Bookings"
          showBack={true}
          onBack={onBack}
        />
      </SafeAreaView>

      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={handleRefresh}
            tintColor={Colors.primary}
            colors={[Colors.primary]}
          />
        }
      >
        {/* ── Segment Filter Tabs (Available / Completed / Cancelled) ── */}
        <View style={styles.segmentWrapper}>
          <SegmentTabs
            options={TRIP_STATUS_OPTIONS}
            selectedId={selectedStatus}
            onSelect={handleSelectStatus}
            variant="mint"
            style={styles.segmentTabs}
          />
        </View>

        {selectedStatus === 'available' ? (
          isLoadingAvailable ? (
            <View style={styles.loadingContainer}>
              <ActivityIndicator size="large" color={Colors.primary} />
              <Typography variant="body2" color={Colors.textMuted} style={{ marginTop: 10 }}>
                Scanning nearby ride requests...
              </Typography>
            </View>
          ) : !availableMeta.isOnline ? (
            <View style={styles.emptyContainer}>
              {renderFeedErrorBanner()}
              <View style={styles.emptyIconCircle}>
                <Icon library="Ionicons" name="power-outline" size={34} color={Colors.textMuted} />
              </View>
              <Typography variant="h3" weight="bold" color={Colors.textPrimary} style={{ marginTop: 14 }}>
                You Are Offline
              </Typography>
              <Typography variant="body2" color={Colors.textMuted} align="center" style={{ marginTop: 6, maxWidth: 270 }}>
                Go Online now to start viewing and accepting nearby ride requests immediately.
              </Typography>
              <TouchableOpacity
                style={[styles.goOnlineBtn, isTogglingOnline && styles.acceptRideBtnDisabled]}
                onPress={handleGoOnline}
                disabled={isTogglingOnline}
                activeOpacity={0.85}
              >
                {isTogglingOnline ? (
                  <ActivityIndicator size="small" color={Colors.white} />
                ) : (
                  <>
                    <Icon library="Ionicons" name="power" size={18} color={Colors.white} style={{ marginRight: 8 }} />
                    <Typography variant="body1" weight="bold" color={Colors.white}>
                      Go Online Now
                    </Typography>
                  </>
                )}
              </TouchableOpacity>
              {onBack && (
                <TouchableOpacity style={styles.secondaryActionBtn} onPress={onBack} activeOpacity={0.85}>
                  <Typography variant="body2" weight="bold" color={Colors.primary}>
                    Go to Home
                  </Typography>
                </TouchableOpacity>
              )}
            </View>
          ) : availableMeta.hasActiveRide ? (
            <View style={styles.emptyContainer}>
              {renderFeedErrorBanner()}
              <View style={[styles.emptyIconCircle, { backgroundColor: '#DCFCE7' }]}>
                <Icon library="Ionicons" name="navigate" size={32} color="#166534" />
              </View>
              <Typography variant="h3" weight="bold" color={Colors.textPrimary} style={{ marginTop: 14 }}>
                Active Ride In Progress
              </Typography>
              <Typography variant="body2" color={Colors.textMuted} align="center" style={{ marginTop: 6, maxWidth: 280 }}>
                Complete your current trip before accepting a new ride from the Available feed.
              </Typography>
              {onBack && (
                <TouchableOpacity style={styles.secondaryActionBtn} onPress={onBack} activeOpacity={0.85}>
                  <Typography variant="body2" weight="bold" color={Colors.primary}>
                    Return to Active Ride
                  </Typography>
                </TouchableOpacity>
              )}
            </View>
          ) : availableRides.length === 0 ? (
            <View style={styles.emptyContainer}>
              {renderFeedErrorBanner()}
              <View style={styles.emptyIconCircle}>
                <Icon library="Ionicons" name="car-sport-outline" size={36} color={Colors.primary} />
              </View>
              <Typography variant="h3" weight="bold" color={Colors.textPrimary} style={{ marginTop: 14 }}>
                No Available Rides Nearby
              </Typography>
              <Typography variant="body2" color={Colors.textMuted} align="center" style={{ marginTop: 6, maxWidth: 270 }}>
                Live requests within your zone will appear here automatically every few seconds.
              </Typography>
              <TouchableOpacity
                style={styles.secondaryActionBtn}
                onPress={() => loadAvailableRides(false)}
                activeOpacity={0.85}
              >
                <Icon library="Ionicons" name="refresh" size={16} color={Colors.primary} style={{ marginRight: 6 }} />
                <Typography variant="body2" weight="bold" color={Colors.primary}>
                  Refresh Feed
                </Typography>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={styles.availableListContainer}>
              {renderFeedErrorBanner()}

              <View style={styles.feedMetaRow}>
                <View style={styles.liveIndicatorRow}>
                  <View style={styles.liveDot} />
                  <Typography variant="caption" weight="bold" color="#166534">
                    {availableRides.length} {availableRides.length === 1 ? 'Ride' : 'Rides'} Available
                  </Typography>
                  <Typography variant="xs" color={Colors.textMuted}>
                    · {formatLastUpdated(lastUpdatedAt, nowMs)}
                  </Typography>
                </View>
                <TouchableOpacity onPress={() => loadAvailableRides(false)} activeOpacity={0.7}>
                  <Typography variant="caption" weight="bold" color={Colors.primary}>
                    Refresh
                  </Typography>
                </TouchableOpacity>
              </View>

              {/* Sort & Payment Filter Controls */}
              <View style={styles.filterControlsCard}>
                <View style={styles.filterRow}>
                  <Typography variant="xs" weight="bold" color={Colors.textMuted} style={styles.filterLabel}>
                    SORT
                  </Typography>
                  <View style={styles.filterPillsGroup}>
                    {[
                      { id: 'nearest' as const, label: 'Nearest' },
                      { id: 'earnings' as const, label: 'Highest ₹' },
                    ].map((opt) => {
                      const active = sortBy === opt.id;
                      return (
                        <TouchableOpacity
                          key={opt.id}
                          style={[styles.filterPill, active && styles.filterPillActive]}
                          onPress={() => setSortBy(opt.id)}
                          activeOpacity={0.8}
                        >
                          <Typography
                            variant="xs"
                            weight="bold"
                            color={active ? '#0F4A2B' : Colors.textSecondary}
                          >
                            {opt.label}
                          </Typography>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                </View>

                <View style={styles.filterRow}>
                  <Typography variant="xs" weight="bold" color={Colors.textMuted} style={styles.filterLabel}>
                    PAY
                  </Typography>
                  <View style={styles.filterPillsGroup}>
                    {[
                      { id: 'ALL' as const, label: 'All' },
                      { id: 'UPI' as const, label: 'UPI' },
                      { id: 'CASH' as const, label: 'Cash' },
                    ].map((opt) => {
                      const active = paymentFilter === opt.id;
                      return (
                        <TouchableOpacity
                          key={opt.id}
                          style={[styles.filterPill, active && styles.filterPillActive]}
                          onPress={() => setPaymentFilter(opt.id)}
                          activeOpacity={0.8}
                        >
                          <Typography
                            variant="xs"
                            weight="bold"
                            color={active ? '#0F4A2B' : Colors.textSecondary}
                          >
                            {opt.label}
                          </Typography>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                </View>
              </View>

              {displayedAvailableRides.length === 0 ? (
                <Card style={styles.filteredEmptyCard}>
                  <Icon library="Ionicons" name="funnel-outline" size={28} color={Colors.textMuted} />
                  <Typography variant="body1" weight="bold" color={Colors.textPrimary} style={{ marginTop: 10 }}>
                    No {paymentFilter === 'UPI' ? 'UPI' : paymentFilter === 'CASH' ? 'Cash' : ''} rides match filter
                  </Typography>
                  <Typography variant="caption" color={Colors.textMuted} align="center" style={{ marginTop: 4 }}>
                    {availableRides.length} {availableRides.length === 1 ? 'ride is' : 'rides are'} available with other payment options.
                  </Typography>
                  <TouchableOpacity
                    style={styles.secondaryActionBtn}
                    onPress={() => setPaymentFilter('ALL')}
                    activeOpacity={0.85}
                  >
                    <Typography variant="body2" weight="bold" color={Colors.primary}>
                      Show All
                    </Typography>
                  </TouchableOpacity>
                </Card>
              ) : (
                displayedAvailableRides.map((item) => {
                  const isAccepting = acceptingRideId === item.dbId;
                  const isUpi = String(item.paymentMethod || '').toUpperCase() === 'UPI';
                  const categoryIcon = getCategoryIconName(item.category);
                  return (
                    <Card key={item.dbId} style={styles.availableCard}>
                      {/* Top Badges Row */}
                      <View style={styles.cardBadgesRow}>
                        <View style={styles.leftBadgesGroup}>
                          <View style={styles.categoryPill}>
                            <Icon library="Ionicons" name={categoryIcon} size={12} color="#166534" style={{ marginRight: 4 }} />
                            <Typography variant="xs" weight="bold" color="#166534">
                              {item.categoryName || item.category || 'Ride'}
                            </Typography>
                          </View>
                          <View style={[styles.paymentBadge, isUpi ? styles.paymentBadgeUpi : styles.paymentBadgeCash]}>
                            <Typography
                              variant="xs"
                              weight="bold"
                              color={isUpi ? '#1D4ED8' : '#92400E'}
                            >
                              {isUpi ? 'UPI' : 'CASH'}
                            </Typography>
                          </View>
                        </View>

                        <View style={styles.distanceAwayBadge}>
                          <Icon library="Ionicons" name="locate" size={12} color="#0F4A2B" style={{ marginRight: 4 }} />
                          <Typography variant="xs" weight="bold" color="#0F4A2B">
                            {item.distanceToCustomerKm !== null && item.distanceToCustomerKm !== undefined
                              ? `${Number(item.distanceToCustomerKm).toFixed(1)} km • ~${Math.max(2, Math.round(Number(item.distanceToCustomerKm) * 2.5))} min`
                              : 'Nearby'}
                          </Typography>
                        </View>
                      </View>

                      {/* Route Block */}
                      <View style={styles.routeBlock}>
                        <View style={styles.routeRow}>
                          <View style={styles.pickupDot} />
                          <View style={styles.routeTextCol}>
                            <Typography variant="body2" weight="bold" color={Colors.textPrimary} numberOfLines={1}>
                              {item.pickup?.title || item.pickup?.address || 'Pickup'}
                            </Typography>
                            {!!item.pickup?.address && item.pickup.address !== item.pickup?.title && (
                              <Typography variant="caption" color={Colors.textSecondary} numberOfLines={1}>
                                {item.pickup.address}
                              </Typography>
                            )}
                          </View>
                        </View>

                        <View style={styles.routeConnector} />

                        <View style={styles.routeRow}>
                          <View style={styles.dropoffDot} />
                          <View style={styles.routeTextCol}>
                            <Typography variant="body2" weight="bold" color={Colors.textPrimary} numberOfLines={1}>
                              {item.destination?.title || item.destination?.address || 'Dropoff'}
                            </Typography>
                            {!!item.destination?.address && item.destination.address !== item.destination?.title && (
                              <Typography variant="caption" color={Colors.textSecondary} numberOfLines={1}>
                                {item.destination.address}
                              </Typography>
                            )}
                          </View>
                        </View>
                      </View>

                      {/* Trip Metrics + Gross Fare */}
                      <View style={styles.metricsGridRow}>
                        <View style={styles.metricCell}>
                          <Typography variant="caption" color={Colors.textMuted}>
                            Trip Distance
                          </Typography>
                          <Typography variant="body2" weight="bold" color={Colors.textPrimary} style={{ marginTop: 2 }}>
                            {Number(item.tripDistanceKm || 0).toFixed(1)} km
                          </Typography>
                        </View>
                        <View style={styles.metricVertDivider} />
                        <View style={styles.metricCell}>
                          <Typography variant="caption" color={Colors.textMuted}>
                            Est. Duration
                          </Typography>
                          <Typography variant="body2" weight="bold" color={Colors.textPrimary} style={{ marginTop: 2 }}>
                            {item.durationMins || 8} min
                          </Typography>
                        </View>
                        <View style={styles.metricVertDivider} />
                        <View style={styles.metricCell}>
                          <Typography variant="caption" color={Colors.textMuted}>
                            Gross Fare
                          </Typography>
                          <Typography variant="body2" weight="bold" color={Colors.textPrimary} style={{ marginTop: 2 }}>
                            ₹{formatMoney(item.grossFare)}
                          </Typography>
                        </View>
                      </View>

                      {/* Highlighted 85% Driver Net Earnings */}
                      <View style={styles.earningsHighlightBox}>
                        <View>
                          <Typography variant="caption" weight="bold" color="#166534">
                            Your Earnings (85%)
                          </Typography>
                          <Typography variant="xs" color="#15803D">
                            {item.customerName ? `Rider: ${item.customerName}` : 'Instant payout credit'}
                          </Typography>
                        </View>
                        <Typography variant="h2" weight="extraBold" color="#0F4A2B">
                          ₹{formatMoney(item.driverNetEarnings)}
                        </Typography>
                      </View>

                      {/* Action Row: Preview Pickup in Maps + Accept Ride */}
                      <View style={{ flexDirection: 'row', gap: 10 }}>
                        <TouchableOpacity
                          style={{
                            paddingHorizontal: 12,
                            paddingVertical: 13,
                            borderRadius: Radii.lg,
                            backgroundColor: '#ECFDF5',
                            borderWidth: 1,
                            borderColor: '#BBF7D0',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexDirection: 'row',
                          }}
                          activeOpacity={0.8}
                          onPress={() => {
                            const lat = item.pickup?.lat;
                            const lng = item.pickup?.lng;
                            const url =
                              typeof lat === 'number' && typeof lng === 'number'
                                ? `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`
                                : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(item.pickup?.address || item.pickup?.title || 'Kerala')}`;
                            Linking.openURL(url).catch(() => {});
                          }}
                        >
                          <Icon library="Ionicons" name="navigate" size={16} color="#166534" />
                          <Typography variant="xs" weight="bold" color="#166534" style={{ marginLeft: 4 }}>
                            Maps
                          </Typography>
                        </TouchableOpacity>

                        <TouchableOpacity
                          style={[styles.acceptRideBtn, { flex: 1 }, isAccepting && styles.acceptRideBtnDisabled]}
                          activeOpacity={0.85}
                          disabled={Boolean(acceptingRideId)}
                          onPress={() => handleAcceptAvailableRide(item)}
                        >
                          {isAccepting ? (
                            <ActivityIndicator size="small" color={Colors.white} />
                          ) : (
                            <>
                              <Icon library="Ionicons" name="checkmark-circle" size={18} color={Colors.white} style={{ marginRight: 8 }} />
                              <Typography variant="body1" weight="bold" color={Colors.white}>
                                Accept Ride
                              </Typography>
                            </>
                          )}
                        </TouchableOpacity>
                      </View>
                    </Card>
                  );
                })
              )}
            </View>
          )
        ) : isLoadingHistory ? (
          <View style={styles.loadingContainer}>
            <ActivityIndicator size="large" color={Colors.primary} />
            <Typography variant="body2" color={Colors.textMuted} style={{ marginTop: 10 }}>
              Loading driver trips...
            </Typography>
          </View>
        ) : filtered.length === 0 ? (
          <View style={styles.emptyContainer}>
            <Icon library="Ionicons" name="car-outline" size={44} color={Colors.textMuted} />
            <Typography variant="h3" weight="bold" color={Colors.textPrimary} style={{ marginTop: 14 }}>
              No {selectedStatus === 'completed' ? 'Completed' : 'Cancelled'} Trips
            </Typography>
            <Typography variant="body2" color={Colors.textMuted} align="center" style={{ marginTop: 6, maxWidth: 260 }}>
              You don't have any {selectedStatus} rides logged under this driver account.
            </Typography>
          </View>
        ) : (
          <Card style={styles.tripsCard}>
            {filtered.map((trip, idx) => {
              const tripKey = String(trip.id ?? `${trip.pickup}-${trip.dropoff}-${idx}`);
              const isExpanded = selectedTripId === tripKey;
              const isCancelled = (trip.status || '').toLowerCase() === 'cancelled';
              return (
                <View key={tripKey}>
                  <TripHistoryItem
                    variant="compact"
                    timeText={trip.timeAgo || 'Recently'}
                    dotColor={isCancelled ? '#EF4444' : '#10B981'}
                    pickup={trip.pickup}
                    dropoff={trip.dropoff}
                    fare={trip.earnings || '₹0'}
                    showDivider={!isExpanded && idx < filtered.length - 1}
                    onPress={() => handleTripPress(trip, idx)}
                  />
                  {isExpanded && (
                    <View style={[styles.tripDetailPanel, idx < filtered.length - 1 && styles.tripDetailPanelWithMargin]}>
                      <View style={styles.tripDetailHeader}>
                        <Typography variant="xs" weight="bold" color="#0F4A2B">
                          {trip.id || 'Trip Summary'}
                        </Typography>
                        <View style={[styles.tripStatusChip, isCancelled ? styles.tripStatusChipCancelled : styles.tripStatusChipCompleted]}>
                          <Typography variant="xs" weight="bold" color={isCancelled ? '#991B1B' : '#166534'}>
                            {String(trip.status || 'completed').toUpperCase()}
                          </Typography>
                        </View>
                      </View>
                      <Typography variant="caption" color={Colors.textPrimary} weight="semiBold">
                        {trip.pickup} → {trip.dropoff}
                      </Typography>
                      <View style={styles.tripDetailMetaRow}>
                        <Typography variant="xs" color={Colors.textSecondary}>
                          Rider: {trip.customerName || 'Passenger'}
                        </Typography>
                        <Typography variant="xs" color={Colors.textSecondary}>
                          Dist: {trip.distance || 'N/A'}
                        </Typography>
                        <Typography variant="xs" weight="bold" color="#0F4A2B">
                          Fare: {trip.earnings || '₹0'}
                        </Typography>
                      </View>
                      <TouchableOpacity
                        style={styles.tripDetailCloseBtn}
                        onPress={() => setSelectedTripId(null)}
                        activeOpacity={0.75}
                      >
                        <Typography variant="xs" weight="bold" color={Colors.primary}>
                          Close Summary
                        </Typography>
                      </TouchableOpacity>
                    </View>
                  )}
                </View>
              );
            })}
          </Card>
        )}
      </ScrollView>

      {/* ── Bottom Tab Bar ── */}
      {tabs.length > 0 && (
        <BottomTabBar
          tabs={tabs}
          activeTabId={activeTab}
          onTabPress={onTabPress}
        />
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#F8FAF8',
  },
  safeHeaderArea: {
    backgroundColor: Colors.white,
  },
  scrollContent: {
    paddingBottom: Spacing['3xl'],
  },
  segmentWrapper: {
    paddingHorizontal: Spacing.base,
    paddingVertical: Spacing.md,
  },
  segmentTabs: {
    width: '100%',
    justifyContent: 'space-between',
    backgroundColor: '#F1F5F9',
    borderRadius: Radii.full,
    padding: 4,
  },
  loadingContainer: {
    paddingVertical: 48,
    alignItems: 'center',
  },
  availableListContainer: {
    paddingHorizontal: Spacing.base,
    gap: Spacing.md,
  },
  feedMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 2,
  },
  liveIndicatorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#16A34A',
  },
  availableCard: {
    backgroundColor: Colors.white,
    padding: Spacing.base,
    borderRadius: Radii.xl,
    borderWidth: 1,
    borderColor: '#E2EFE6',
    ...Shadows.sm,
  },
  cardBadgesRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.sm,
  },
  leftBadgesGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  categoryPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#DCFCE7',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: Radii.full,
  },
  paymentBadge: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: Radii.full,
  },
  paymentBadgeUpi: {
    backgroundColor: '#DBEAFE',
  },
  paymentBadgeCash: {
    backgroundColor: '#FEF3C7',
  },
  distanceAwayBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#A7F3D0',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: Radii.full,
  },
  routeBlock: {
    paddingVertical: Spacing.xs,
  },
  routeRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  pickupDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#10B981',
    marginTop: 5,
    marginRight: 10,
  },
  dropoffDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#EF4444',
    marginTop: 5,
    marginRight: 10,
  },
  routeTextCol: {
    flex: 1,
  },
  routeConnector: {
    width: 2,
    height: 16,
    backgroundColor: '#CBD5E1',
    marginLeft: 4,
    marginVertical: 3,
  },
  metricsGridRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8FAFC',
    borderRadius: Radii.lg,
    paddingVertical: Spacing.sm,
    marginTop: Spacing.sm,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  metricCell: {
    flex: 1,
    alignItems: 'center',
  },
  metricVertDivider: {
    width: 1,
    height: 26,
    backgroundColor: '#E2E8F0',
  },
  earningsHighlightBox: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#ECFDF5',
    borderRadius: Radii.lg,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm + 2,
    marginTop: Spacing.sm,
    borderWidth: 1,
    borderColor: '#BBF7D0',
  },
  acceptRideBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#16A34A',
    height: 48,
    borderRadius: Radii.full,
    marginTop: Spacing.md,
    ...Shadows.sm,
  },
  acceptRideBtnDisabled: {
    opacity: 0.65,
  },
  tripsCard: {
    backgroundColor: Colors.white,
    marginHorizontal: Spacing.base,
    paddingVertical: Spacing.xs,
    paddingHorizontal: Spacing.base,
    borderRadius: Radii.xl,
    borderWidth: 1,
    borderColor: '#EFF3F0',
    ...Shadows.sm,
  },
  emptyContainer: {
    padding: Spacing['2xl'],
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: Spacing.lg,
  },
  emptyIconCircle: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: Spacing.md,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm + 2,
    borderRadius: Radii.full,
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#BBF7D0',
  },
  goOnlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#16A34A',
    marginTop: Spacing.lg,
    paddingHorizontal: Spacing.xl,
    height: 48,
    minWidth: 200,
    borderRadius: Radii.full,
    ...Shadows.sm,
  },
  errorBanner: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: Radii.lg,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm + 2,
    marginBottom: Spacing.sm,
  },
  errorBannerText: {
    flex: 1,
    lineHeight: 18,
  },
  filterControlsCard: {
    backgroundColor: Colors.white,
    borderRadius: Radii.lg,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    gap: 8,
  },
  filterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  filterLabel: {
    width: 42,
    letterSpacing: 0.5,
  },
  filterPillsGroup: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  filterPill: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: Radii.full,
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  filterPillActive: {
    backgroundColor: '#DCFCE7',
    borderColor: '#86EFAC',
  },
  filteredEmptyCard: {
    backgroundColor: Colors.white,
    padding: Spacing.xl,
    borderRadius: Radii.xl,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    alignItems: 'center',
  },
  tripDetailPanel: {
    backgroundColor: '#F8FAFC',
    borderRadius: Radii.lg,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: Spacing.md,
    marginBottom: Spacing.xs,
    gap: 6,
  },
  tripDetailPanelWithMargin: {
    marginBottom: Spacing.sm,
  },
  tripDetailHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  tripStatusChip: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: Radii.full,
  },
  tripStatusChipCompleted: {
    backgroundColor: '#DCFCE7',
  },
  tripStatusChipCancelled: {
    backgroundColor: '#FEE2E2',
  },
  tripDetailMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 2,
  },
  tripDetailCloseBtn: {
    alignSelf: 'flex-end',
    paddingTop: 2,
  },
});

export default DriverTripsPage;
