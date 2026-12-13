import React, { useEffect, useRef } from 'react';
import { Animated, Easing, View, StyleSheet, Dimensions, TouchableOpacity, ViewStyle } from 'react-native';
import { ShimmerImage, Icon, Typography, Switch } from '../atoms';
import { Colors, Duration, Spacing, Radii, Shadows } from '../../constants/theme';

const { width } = Dimensions.get('window');

export interface DriverHeroCarBannerProps {
  /** Online/Offline duty state */
  isOnline: boolean;
  busy?: boolean;
  /** Duty toggle handler */
  onToggleDuty: () => void;
  /** Whether to render bottom car illustration (default false) */
  showCar?: boolean;
  /** Variant style */
  variant?: 'landscape' | 'floating-dark';
  /** Override style */
  style?: ViewStyle;
}

const DriverHeroCarBanner: React.FC<DriverHeroCarBannerProps> = ({
  isOnline,
  onToggleDuty,
  busy = false,
  showCar = false,
  variant = 'landscape',
  style,
}) => {
  const ignition = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (variant !== 'floating-dark') return;
    const sweep = Animated.timing(ignition, {
      toValue: isOnline ? 1 : 0,
      duration: isOnline ? Duration.verySlow * 2 : Duration.slow,
      easing: Easing.inOut(Easing.cubic),
      useNativeDriver: true,
    });
    sweep.start();
    return () => sweep.stop();
  }, [ignition, isOnline, variant]);

  if (variant === 'floating-dark') {
    const rotate = ignition.interpolate({ inputRange: [0, 1], outputRange: ['-120deg', '120deg'] });
    const action = isOnline ? 'Go offline' : 'Go online';
    return (
      <View style={[styles.dashboard, style]}>
        <View style={styles.dial} accessible={false}>
          {Array.from({ length: 13 }, (_, i) => (
            <View key={i} style={[styles.rotor, { transform: [{ rotate: (i * 20 - 120) + 'deg' }] }]}>
              <View style={[styles.tick, i % 3 === 0 && styles.majorTick]} />
            </View>
          ))}
          <Animated.View style={[styles.rotor, { transform: [{ rotate }] }]}>
            <View style={styles.needle} />
          </Animated.View>
          <View style={styles.hub} />
        </View>
        <View style={styles.status} accessibilityLiveRegion="polite">
          <Typography variant="body1" weight="bold" color={Colors.white}>
            {busy ? 'Updating…' : isOnline ? 'Online' : 'Offline'}
          </Typography>
          <Typography variant="caption" color={Colors.white}>
            {isOnline ? 'Receiving requests' : 'Tap key to start'}
          </Typography>
        </View>
        <TouchableOpacity
          accessibilityRole="switch"
          accessibilityLabel={action}
          accessibilityHint="Changes whether you receive new trip requests"
          accessibilityState={{ checked: isOnline, busy, disabled: busy }}
          disabled={busy}
          onPress={onToggleDuty}
          style={[styles.key, isOnline && styles.running, busy && styles.pending]}
        >
          <Icon library="MaterialCommunityIcons" name="car-key" size={Spacing.xl} color={Colors.primaryDark} />
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={[styles.container, !showCar && styles.containerCompact, style]}>
      {/* ── Background Kerala Landscape Layer ── */}
      <View style={styles.landscapeBackground}>
        {/* Soft Hills Layers */}
        <View style={styles.hillBack} />
        <View style={styles.hillMid} />
        <View style={styles.hillFront} />

        {/* Left Palm Trees */}
        <View style={styles.palmLeft1}>
          <Icon library="MaterialCommunityIcons" name="palm-tree" size={56} color="#7BAE87" />
        </View>
        <View style={styles.palmLeft2}>
          <Icon library="MaterialCommunityIcons" name="palm-tree" size={38} color="#96C2A0" />
        </View>

        {/* Right Palm Trees */}
        <View style={styles.palmRight1}>
          <Icon library="MaterialCommunityIcons" name="palm-tree" size={58} color="#7BAE87" />
        </View>
        <View style={styles.palmRight2}>
          <Icon library="MaterialCommunityIcons" name="palm-tree" size={42} color="#96C2A0" />
        </View>
      </View>

      {/* ── Floating Duty Toggle Pill ("✔ Online" / "Offline") ── */}
      <View style={styles.dutyPillContainer}>
        <View style={styles.dutyPill}>
          {/* Status Check Icon Circle */}
          <View style={[styles.checkCircle, isOnline ? styles.checkCircleOnline : styles.checkCircleOffline]}>
            <Icon
              library="Ionicons"
              name={isOnline ? 'checkmark' : 'close'}
              size={18}
              color={Colors.white}
            />
          </View>

          {/* Text Column */}
          <View style={styles.dutyTextCol}>
            <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
              {isOnline ? 'Online' : 'Offline'}
            </Typography>
            <Typography variant="caption" color={Colors.textSecondary}>
              {isOnline ? 'You are receiving ride requests' : 'You are not receiving ride requests'}
            </Typography>
          </View>

          {/* Toggle Switch */}
          <Switch
            variant="glass"
            value={isOnline}
            onValueChange={onToggleDuty}
          />
        </View>
      </View>

      {/* ── Optional Center Hero Car Illustration ── */}
      {showCar && (
        <View style={styles.carContainer}>
          <ShimmerImage
            source={require('../../../assets/images/white_sedan.jpg')}
            style={styles.carImage}
            resizeMode="contain"
            fallbackIconName="car-sport"
          />
          {/* Ground Radial Shadow */}
          <View style={styles.groundShadow} />
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    width: '100%',
    height: 230,
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'flex-start',
    overflow: 'hidden',
  },
  containerCompact: {
    height: 100,
  },
  landscapeBackground: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: '#EDF7EE',
  },
  hillBack: {
    position: 'absolute',
    top: 20,
    left: -40,
    width: width + 80,
    height: 90,
    backgroundColor: '#DCEFE1',
    borderTopLeftRadius: 180,
    borderTopRightRadius: 220,
  },
  hillMid: {
    position: 'absolute',
    top: 45,
    left: -60,
    width: width * 0.75,
    height: 90,
    backgroundColor: '#CDE7D5',
    borderTopRightRadius: 180,
  },
  hillFront: {
    position: 'absolute',
    top: 55,
    right: -40,
    width: width * 0.8,
    height: 80,
    backgroundColor: '#C3E0CC',
    borderTopLeftRadius: 160,
  },
  palmLeft1: {
    position: 'absolute',
    top: 15,
    left: 10,
    opacity: 0.85,
  },
  palmLeft2: {
    position: 'absolute',
    top: 28,
    left: 42,
    opacity: 0.7,
  },
  palmRight1: {
    position: 'absolute',
    top: 12,
    right: 12,
    opacity: 0.85,
  },
  palmRight2: {
    position: 'absolute',
    top: 26,
    right: 44,
    opacity: 0.7,
  },
  dutyPillContainer: {
    zIndex: 10,
    width: '100%',
    paddingHorizontal: Spacing.base,
    marginTop: Spacing.xs,
  },
  dutyPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.white,
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.base,
    borderRadius: Radii['2xl'],
    borderWidth: 1,
    borderColor: '#E2EFE5',
    ...Shadows.md,
  },
  checkCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: Spacing.md,
  },
  checkCircleOnline: {
    backgroundColor: '#0F4A2B',
  },
  checkCircleOffline: {
    backgroundColor: Colors.textMuted,
  },
  dutyTextCol: {
    flex: 1,
  },
  carContainer: {
    position: 'absolute',
    bottom: 0,
    width: width * 0.82,
    height: 140,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 5,
  },
  carImage: {
    width: '100%',
    height: '100%',
  },
  groundShadow: {
    position: 'absolute',
    bottom: 6,
    width: '78%',
    height: 12,
    backgroundColor: 'rgba(15, 74, 43, 0.12)',
    borderRadius: 50,
  },
  dashboard: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    backgroundColor: Colors.primaryDark,
    borderRadius: Radii.full,
    padding: Spacing.sm,
    gap: Spacing.md,
    marginHorizontal: Spacing.base,
    ...Shadows.md,
  },
  dial: {
    width: Spacing['4xl'], height: Spacing['4xl'],
    alignItems: 'center', justifyContent: 'center',
  },
  rotor: { ...StyleSheet.absoluteFill, alignItems: 'center' },
  tick: { width: Spacing.xs / 2, height: Spacing.xs, backgroundColor: Colors.white },
  majorTick: { height: Spacing.sm, backgroundColor: Colors.primaryVibrant },
  needle: {
    marginTop: Spacing.xs, height: Spacing.lg, width: Spacing.xs / 2,
    backgroundColor: Colors.white,
  },
  hub: { width: Spacing.sm, height: Spacing.sm, borderRadius: Radii.full, backgroundColor: Colors.white },
  status: { flexShrink: 1 },
  key: {
    width: Spacing['4xl'], height: Spacing['4xl'], borderRadius: Radii.full,
    alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.white,
    borderWidth: Spacing.xs, borderColor: Colors.placeholder,
  },
  running: { borderColor: Colors.primaryLight, backgroundColor: Colors.primaryVibrant },
  pending: { opacity: 0.6 },
});

export default DriverHeroCarBanner;
