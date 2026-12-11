import React, { useState, useEffect, useRef } from 'react';
import * as Location from 'expo-location';
import { apiGet, apiPost } from '../../services/apiClient';
import { updateRideStatus, updateDriverLocation, triggerSOS } from '../../services/tripService';
import { confirmCashCollection } from '../../services/paymentService';
import telemetrySocket, { IncomingRideOffer } from '../../services/telemetrySocket';
import {
  startDriverBackgroundLocation,
  stopDriverBackgroundLocation,
} from '../../services/driverBackgroundLocation';
import {
  View,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Alert,
  Image,
  Dimensions,
  Modal,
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
  KeralaMapBackground,
  StatCardSkeleton,
  VehicleCardSkeleton,
} from '../../components/molecules';
import {
  BottomTabBar,
  BottomSheet,
  RideRequestModal,
  TabItem,
} from '../../components/organisms';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';

const DRIVER_TABS: TabItem[] = [
  { id: 'home', label: 'Home', iconName: 'home', iconNameInactive: 'home-outline' },
  { id: 'earnings', label: 'Earnings', iconName: 'stats-chart', iconNameInactive: 'stats-chart-outline' },
  { id: 'bookings', label: 'Rides', iconName: 'car-sport', iconNameInactive: 'car-sport-outline' },
  { id: 'profile', label: 'Profile', iconName: 'person', iconNameInactive: 'person-outline' },
];

export interface DriverHomePageProps {
  onNavigateTab?: (tabId: string) => void;
  onNavigateVehicleDetails?: () => void;
  activeTab?: string;
}

const DriverHomePage: React.FC<DriverHomePageProps> = ({
  onNavigateTab,
  onNavigateVehicleDetails,
  activeTab: controlledActiveTab,
}) => {
  const { user, canSwitchRole, toggleRole, toggleDriverDuty } = useAuth();
  const insets = useSafeAreaInsets();
  const { height: screenHeight } = Dimensions.get('window');

  const [internalTab, setInternalTab] = useState<string>('home');
  const activeTab = controlledActiveTab ?? internalTab;
  const [isMenuOpen, setIsMenuOpen] = useState<boolean>(false);
  const [showIncomingModal, setShowIncomingModal] = useState<boolean>(false);
  const [dashboardData, setDashboardData] = useState<any>(null);
  const [progressModalVisible, setProgressModalVisible] = useState<boolean>(false);
  const [customGoal, setCustomGoal] = useState<number>(2000);
  const [activeOffer, setActiveOffer] = useState<IncomingRideOffer | null>(null);
  const [activeRideDbId, setActiveRideDbId] = useState<string | null>(null);

  const todayNet = dashboardData?.stats?.todayNet ?? (
    dashboardData?.stats?.todayEarnings ? parseFloat(String(dashboardData.stats.todayEarnings).replace(/[^0-9.]/g, '')) || 0 : 0
  );
  const targetEarnings = customGoal || dashboardData?.stats?.dailyTarget?.targetEarnings || 2000;
  const progressPercent = Math.min(100, Math.round((todayNet / targetEarnings) * 100));
  const remainingAmount = Math.max(0, targetEarnings - todayNet);
  const completedTrips = dashboardData?.stats?.completedTrips ?? 0;
  const onlineHours = dashboardData?.stats?.onlineHours || '0.0 hrs';

  useEffect(() => {
    let isMounted = true;
    apiGet<any>('/driver/dashboard/', null).then((res) => {
      if (isMounted && res.data) {
        setDashboardData(res.data);
      }
    });
    return () => { isMounted = false; };
  }, []);

  const isOnline =
    typeof dashboardData?.stats?.isOnline === 'boolean' && user?.isOnline === undefined
      ? dashboardData.stats.isOnline
      : (user?.isOnline ?? false);
  const activeRideDbIdRef = useRef(activeRideDbId);
  activeRideDbIdRef.current = activeRideDbId;
  const showIncomingModalRef = useRef(showIncomingModal);
  showIncomingModalRef.current = showIncomingModal;
  const vehicleCategoryRef = useRef(dashboardData?.vehicle?.category?.toLowerCase?.() || 'auto');
  vehicleCategoryRef.current = dashboardData?.vehicle?.category?.toLowerCase?.() || 'auto';

  // Register driver on telemetry socket when online & listen for real ride offers
  useEffect(() => {
    const driverId = user?.id;
    if (!driverId) return;

    if (!isOnline) {
      telemetrySocket.sendDriverOffline(driverId);
      stopDriverBackgroundLocation().catch(() => {});
      return;
    }

    const vehicleCategory =
      dashboardData?.vehicle?.category?.toLowerCase?.() || 'auto';
    telemetrySocket.registerDriver(driverId, vehicleCategory, !activeRideDbIdRef.current);
    startDriverBackgroundLocation({
      driverId,
      rideId: activeRideDbIdRef.current,
      vehicleType: vehicleCategory.includes('bike') ? 'bike' : vehicleCategory.includes('car') ? 'car' : 'auto',
    }).catch(() => {});

    const unsubscribeOffer = telemetrySocket.onIncomingRideOffer((offer: IncomingRideOffer) => {
      if (activeRideDbIdRef.current || showIncomingModalRef.current) return;
      setActiveOffer(offer);
      setActiveRideDbId(offer.rideId);
      setShowIncomingModal(true);
    });

    const pollTimer = setInterval(async () => {
      if (!showIncomingModalRef.current && !activeRideDbIdRef.current) {
        try {
          const res = await apiGet<any>('/driver/incoming-ride/', null);
          if (res.data?.pendingOffer) {
            const offer = res.data.pendingOffer;
            setActiveOffer({
              rideId: offer.dbId,
              displayId: offer.rideId,
              pickup: offer.pickup,
              destination: offer.destination,
              fare: offer.fare,
              category: offer.category,
              distanceKm: offer.distanceKm,
              durationMins: offer.durationMins,
              passenger: offer.passenger,
            });
            setActiveRideDbId(offer.dbId);
            setShowIncomingModal(true);
          }
        } catch {}
      }
    }, 4500);

    return () => {
      unsubscribeOffer();
      clearInterval(pollTimer);
    };
  }, [isOnline, user?.id, dashboardData?.vehicle?.category]);

  const driverCoordsRef = useRef<{ latitude: number; longitude: number } | null>(null);

  // Continuous real device GPS sharing when driver is Online (and during active rides)
  useEffect(() => {
    const driverId = user?.id;
    if (!isOnline || !driverId) return;

    let locationSub: Location.LocationSubscription | null = null;
    let lastDbSyncAt = 0;
    let isCancelled = false;

    const publishCoords = (coords: Location.LocationObjectCoords) => {
      const { latitude, longitude, heading, speed, accuracy } = coords;
      driverCoordsRef.current = { latitude, longitude };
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

    (async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== 'granted' || isCancelled) {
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
      }
    })();

    return () => {
      isCancelled = true;
      if (locationSub) {
        locationSub.remove();
      }
    };
  }, [isOnline, user?.id]);

  const handleTabSelect = (tabId: string) => {
    setInternalTab(tabId);
    if (onNavigateTab) {
      onNavigateTab(tabId);
    }
  };

  const handleAcceptRide = async (): Promise<boolean> => {
    if (!activeRideDbId) return false;
    try {
      const res = await apiPost<any>(`/rides/${activeRideDbId}/accept/`, {});
      if (!res.fromDb || res.error) {
        Alert.alert('Ride Unavailable', res.error || 'Could not accept ride.');
        setShowIncomingModal(false);
        setActiveOffer(null);
        setActiveRideDbId(null);
        return false;
      }
      telemetrySocket.acceptRideOffer(
        activeRideDbId,
        user?.id || 'driver_default',
        user?.name || 'Driver',
        res.data?.driver,
      );
      return true;
    } catch {
      Alert.alert('Error', 'Failed to accept ride. Please try again.');
      return false;
    }
  };

  const handleDeclineRide = async () => {
    if (activeRideDbId) {
      try {
        await apiPost(`/rides/${activeRideDbId}/reject/`, {});
      } catch {}
      telemetrySocket.declineRideOffer(activeRideDbId, user?.id || 'driver_default');
    }
    setShowIncomingModal(false);
    setActiveOffer(null);
    setActiveRideDbId(null);
  };

  const handleArrivedAtPickup = async () => {
    if (activeRideDbId) {
      try {
        await updateRideStatus(activeRideDbId, { status: 'DRIVER_ARRIVED' });
      } catch {}
    }
  };

  const handleStartTrip = async (pin: string): Promise<boolean> => {
    if (!activeRideDbId) return true;
    try {
      const res = await updateRideStatus(activeRideDbId, { status: 'IN_PROGRESS', pin });
      if (!res.fromDb || res.error) {
        Alert.alert('Invalid PIN', res.error || 'Please enter the 4-digit PIN shown on the passenger app.');
        return false;
      }
      return true;
    } catch {
      Alert.alert('Error', 'Could not verify PIN. Please try again.');
      return false;
    }
  };

  const handleEndTrip = async () => {
    if (activeRideDbId) {
      try {
        await updateRideStatus(activeRideDbId, { status: 'COMPLETED' });
      } catch {}
    }
  };

  const handleCompleteRide = async () => {
    const creditedFare = activeOffer?.fare || 0;
    if (user?.id && activeRideDbId) {
      telemetrySocket.completeRide(user.id, activeRideDbId);
    }
    setShowIncomingModal(false);
    setActiveOffer(null);
    setActiveRideDbId(null);
    Alert.alert('Trip Completed! 🎉', `₹${creditedFare} has been credited to your daily earnings.`);
  };

  const handleFuelPress = () => {
    Alert.alert('Fuel / CNG Stations', 'Finding nearest HP / IndianOil CNG station near Kothamangalam bypass.');
  };

  const handleVehicleCarePress = () => {
    Alert.alert('Vehicle Care', 'Certified workshops & car wash centers near MACE Junction.');
  };

  const handleSupportPress = () => {
    Alert.alert('KeralaGo 24/7 Driver Support', 'Connecting to Driver Helpline: 1800-425-GO-KL');
  };

  const handleSosPress = () => {
    Alert.alert(
      '🚨 SOS Emergency Alert',
      'This will immediately notify Kerala Police (112) & KeralaGo 24/7 Emergency Response with your live GPS coordinates.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Trigger Emergency SOS',
          style: 'destructive',
          onPress: async () => {
            const coords = driverCoordsRef.current || { latitude: 10.0538, longitude: 76.6192 };
            await triggerSOS(coords.latitude, coords.longitude, 'Driver Emergency SOS alert');
            Alert.alert('Emergency Broadcast Sent', 'Live location broadcasted to authorities.');
          },
        },
      ]
    );
  };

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
          onLocatePress={() => Alert.alert('GPS Location', 'Centered on current location: Near MACE, Kothamangalam.')}
          onLayersPress={() => Alert.alert('Map Layers', 'Switched to Traffic & Demand heatmap.')}
          onNavigatePress={() => Alert.alert('Navigation', 'Turn-by-turn navigation started towards high demand sector.')}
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

          {/* Center Logo & Subtitle */}
          <View style={styles.brandTitleCenter}>
            <View style={styles.logoRow}>
              <Icon
                library="MaterialCommunityIcons"
                name="palm-tree"
                size={22}
                color={Colors.primary}
                style={{ marginRight: 4 }}
              />
              <Typography variant="h3" weight="bold" color={Colors.primary}>
                KeralaGo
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
              onPress={() => Alert.alert('KeralaGO Notifications', 'No pending alerts.')}
              activeOpacity={0.7}
            >
              <Icon library="Ionicons" name="notifications-outline" size={24} color={Colors.textPrimary} />
              <View style={styles.bellDot} />
            </TouchableOpacity>
          </View>
        </View>

        {/* Floating Dark Green Duty Capsule Pill */}
        <View style={styles.floatingBannerWrapper}>
          <DriverHeroCarBanner
            isOnline={isOnline}
            onToggleDuty={toggleDriverDuty}
            variant="floating-dark"
          />
        </View>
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
          {/* ── Vehicle Card (Real Database Active Vehicle) ── */}
          <TouchableOpacity
            style={styles.vehicleCard}
            activeOpacity={0.85}
            onPress={onNavigateVehicleDetails}
          >
            <View style={styles.carImageContainer}>
              <ShimmerImage
                source={require('../../../assets/images/white_sedan.jpg')}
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

          {/* ── High Demand Alert Banner (+30%) ── */}
          <TouchableOpacity
            style={styles.highDemandCard}
            activeOpacity={0.85}
            onPress={() =>
              Alert.alert(
                'High Demand Sector',
                'Stay online near Kothamangalam & MACE Junction for +30% surge ride requests.'
              )
            }
          >
            <View style={styles.chartIconContainer}>
              <Icon library="Ionicons" name="stats-chart" size={22} color="#166534" />
            </View>

            <View style={styles.highDemandTextCol}>
              <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                High demand in your area
              </Typography>
              <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                More ride requests right now
              </Typography>
            </View>

            <View style={styles.demandRightGroup}>
              <View style={styles.demandBadge}>
                <Typography variant="caption" weight="bold" color="#166534">
                  +30%
                </Typography>
              </View>
              <Icon library="Ionicons" name="chevron-forward" size={20} color="#166534" />
            </View>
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
              onPress={handleFuelPress}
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
              onPress={handleVehicleCarePress}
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
              onPress={handleSupportPress}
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
              onPress={handleSosPress}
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
                <Typography variant="xs" color="#64748B">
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
                  <Typography variant="h3" weight="regular" color="#64748B">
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
                  <Typography variant="caption" color="#64748B">
                    Completed Rides
                  </Typography>
                </View>

                <View style={styles.metricItem}>
                  <Icon library="Ionicons" name="time-outline" size={20} color="#3B82F6" />
                  <Typography variant="h3" weight="bold" color="#0F172A" style={{ marginTop: 4 }}>
                    {onlineHours}
                  </Typography>
                  <Typography variant="caption" color="#64748B">
                    Hours on Duty
                  </Typography>
                </View>

                <View style={styles.metricItem}>
                  <Icon library="Ionicons" name="trophy-outline" size={20} color="#F59E0B" />
                  <Typography variant="h3" weight="bold" color="#0F172A" style={{ marginTop: 4 }}>
                    ₹250
                  </Typography>
                  <Typography variant="caption" color="#64748B">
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

      {/* ── Incoming Ride Request Modal (Synced via Telemetry WebSocket & Backend) ── */}
      <RideRequestModal
        visible={showIncomingModal}
        pickup={activeOffer?.pickup?.title || activeOffer?.pickup?.address || 'M B Hostel'}
        pickupSub={activeOffer?.pickup?.address || 'MACE Hostels Road, Kothamangalam'}
        dropoff={activeOffer?.destination?.title || activeOffer?.destination?.address || 'Mar Athanasius College'}
        dropoffSub={activeOffer?.destination?.address || 'College Jn, Kothamangalam'}
        distanceKm={activeOffer?.distanceKm || 2.8}
        estimatedFare={activeOffer?.fare || 120}
        etaMinutes={activeOffer?.durationMins || 5}
        pickupTimeMinutes={4}
        passengerName={activeOffer?.passenger?.name || 'Passenger'}
        passengerPhone={activeOffer?.passenger?.phone}
        passengerAvatar={activeOffer?.passenger?.avatar || undefined}
        passengerRating={activeOffer?.passenger?.rating ?? 4.9}
        passengerTrips={activeOffer?.passenger?.totalTrips ?? 0}
        pickupCoords={
          activeOffer?.pickup?.lat && activeOffer?.pickup?.lng
            ? { lat: activeOffer.pickup.lat, lng: activeOffer.pickup.lng }
            : undefined
        }
        destinationCoords={
          activeOffer?.destination?.lat && activeOffer?.destination?.lng
            ? { lat: activeOffer.destination.lat, lng: activeOffer.destination.lng }
            : undefined
        }
        driverCoords={
          driverCoordsRef.current
            ? { lat: driverCoordsRef.current.latitude, lng: driverCoordsRef.current.longitude }
            : undefined
        }
        countdownSeconds={25}
        onAccept={handleAcceptRide}
        onDecline={handleDeclineRide}
        onArrived={handleArrivedAtPickup}
        onStartTrip={handleStartTrip}
        onEndTrip={handleEndTrip}
        onComplete={handleCompleteRide}
        paymentMethod={activeOffer?.paymentMethod === 'UPI' ? 'UPI' : 'CASH'}
        onConfirmCash={async () => {
          if (activeRideDbId) {
            await confirmCashCollection(activeRideDbId);
          }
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
  logoRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  floatingBannerWrapper: {
    marginTop: Spacing.xs,
    paddingHorizontal: Spacing.xs,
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
  demandRightGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  demandBadge: {
    backgroundColor: '#DCFCE7',
    paddingHorizontal: Spacing.sm,
    paddingVertical: 4,
    borderRadius: Radii.full,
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
