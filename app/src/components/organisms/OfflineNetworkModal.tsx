import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  View,
  StyleSheet,
  Modal,
  TouchableOpacity,
  Animated,
  Easing,
  Platform,
  ActivityIndicator,
} from 'react-native';
import Typography from '../atoms/Typography';
import Icon from '../atoms/Icon';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';
import { API_BASE_URL } from '../../services/apiClient';
import { useTheme } from '../../features/theme';

const OfflineNetworkModal: React.FC = () => {
  const [isOffline, setIsOffline] = useState<boolean>(() => {
    if (Platform.OS === 'web' && typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
      return !navigator.onLine;
    }
    return false;
  });
  const { colors } = useTheme();
  const [showBackOnlineToast, setShowBackOnlineToast] = useState<boolean>(false);
  const [isDismissed, setIsDismissed] = useState<boolean>(false);
  const [checking, setChecking] = useState<boolean>(false);
  const wasOfflineRef = useRef<boolean>(isOffline);

  // Fun animations
  const floatAnim = useRef(new Animated.Value(0)).current;
  const tiltAnim = useRef(new Animated.Value(0)).current;
  const rippleAnim = useRef(new Animated.Value(0)).current;
  const shakeAnim = useRef(new Animated.Value(0)).current;

  const markOnline = useCallback(() => {
    setIsOffline(false);
    setIsDismissed(false);
    if (wasOfflineRef.current) {
      wasOfflineRef.current = false;
      setShowBackOnlineToast(true);
      setTimeout(() => setShowBackOnlineToast(false), 2600);
    }
  }, []);

  const markOffline = useCallback(() => {
    wasOfflineRef.current = true;
    setShowBackOnlineToast(false);
    setIsDismissed(false);
    setIsOffline(true);
  }, []);

  // Listen to browser online/offline events on Web
  useEffect(() => {
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      const handleOnline = () => markOnline();
      const handleOffline = () => markOffline();

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        markOffline();
      }

      window.addEventListener('online', handleOnline);
      window.addEventListener('offline', handleOffline);
      return () => {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
      };
    }
  }, [markOnline, markOffline]);

  // Native fallback: periodic lightweight reachability check only when offline
  useEffect(() => {
    if (Platform.OS === 'web' || !isOffline) return;
    const timer = setInterval(async () => {
      try {
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), 3500);
        const resp = await fetch(`${API_BASE_URL}/driver/categories/`, {
          method: 'GET',
          signal: controller.signal,
        });
        clearTimeout(tid);
        if (resp.ok || resp.status < 500) {
          markOnline();
        }
      } catch {
        // Still offline
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [isOffline, markOnline]);

  // Run playful floating + wobble + ripple animations while offline
  useEffect(() => {
    if (!isOffline) return;

    floatAnim.setValue(0);
    tiltAnim.setValue(0);
    rippleAnim.setValue(0);

    const floatLoop = Animated.loop(
      Animated.sequence([
        Animated.timing(floatAnim, {
          toValue: -10,
          duration: 1100,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(floatAnim, {
          toValue: 0,
          duration: 1100,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );

    const tiltLoop = Animated.loop(
      Animated.sequence([
        Animated.timing(tiltAnim, {
          toValue: 1,
          duration: 900,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(tiltAnim, {
          toValue: -1,
          duration: 1800,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(tiltAnim, {
          toValue: 0,
          duration: 900,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );

    const rippleLoop = Animated.loop(
      Animated.timing(rippleAnim, {
        toValue: 1,
        duration: 1900,
        easing: Easing.out(Easing.ease),
        useNativeDriver: true,
      })
    );

    floatLoop.start();
    tiltLoop.start();
    rippleLoop.start();

    return () => {
      floatLoop.stop();
      tiltLoop.stop();
      rippleLoop.stop();
    };
  }, [isOffline, floatAnim, tiltAnim, rippleAnim]);

  const triggerShake = () => {
    shakeAnim.setValue(0);
    Animated.sequence([
      Animated.timing(shakeAnim, { toValue: 10, duration: 60, useNativeDriver: true }),
      Animated.timing(shakeAnim, { toValue: -10, duration: 60, useNativeDriver: true }),
      Animated.timing(shakeAnim, { toValue: 7, duration: 60, useNativeDriver: true }),
      Animated.timing(shakeAnim, { toValue: -7, duration: 60, useNativeDriver: true }),
      Animated.timing(shakeAnim, { toValue: 0, duration: 60, useNativeDriver: true }),
    ]).start();
  };

  const handleRetry = async () => {
    if (checking) return;
    setChecking(true);
    try {
      if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.onLine === false) {
        triggerShake();
        return;
      }
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 3500);
      const resp = await fetch(`${API_BASE_URL}/driver/categories/`, {
        method: 'GET',
        signal: controller.signal,
      });
      clearTimeout(tid);
      if (resp.ok || resp.status < 500) {
        markOnline();
      } else {
        triggerShake();
      }
    } catch {
      triggerShake();
    } finally {
      setChecking(false);
    }
  };

  const tiltDeg = tiltAnim.interpolate({
    inputRange: [-1, 1],
    outputRange: ['-8deg', '8deg'],
  });

  return (
    <>
      {showBackOnlineToast && (
        <View style={styles.backOnlineWrap} pointerEvents="none">
          <View style={styles.backOnlinePill}>
            <Icon library="Ionicons" name="wifi" size={16} color="#FFFFFF" />
            <Typography variant="xs" weight="bold" color="#FFFFFF" style={{ marginLeft: 6 }}>
              Back Online! Signal Restored
            </Typography>
          </View>
        </View>
      )}

      {isOffline && isDismissed && (
        <View style={styles.offlineTopWrap} pointerEvents="box-none">
          <TouchableOpacity
            style={styles.offlineTopPill}
            onPress={() => setIsDismissed(false)}
            activeOpacity={0.9}
          >
            <View style={styles.offlineTopDot} />
            <Icon library="Ionicons" name="cloud-offline-outline" size={15} color="#FFFFFF" />
            <Typography variant="xs" weight="bold" color="#FFFFFF" style={{ marginLeft: 6 }}>
              No Network Connection
            </Typography>
            <View style={styles.offlineTopAction}>
              <Typography variant="xs" weight="bold" color="#FEE2E2">
                Details
              </Typography>
            </View>
          </TouchableOpacity>
        </View>
      )}

      <Modal
        visible={isOffline && !isDismissed}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setIsDismissed(true)}
      >
        <View style={styles.backdrop}>
          <Animated.View style={[styles.card, { backgroundColor: colors.surfaceCard, borderColor: colors.border, transform: [{ translateX: shakeAnim }] }]}>
            <TouchableOpacity
              style={[styles.closeBtn, { backgroundColor: colors.surface, borderColor: colors.border }]}
              onPress={() => setIsDismissed(true)}
              activeOpacity={0.75}
              accessibilityLabel="Close offline notice"
            >
              <Icon library="Ionicons" name="close" size={20} color={colors.textSecondary} />
            </TouchableOpacity>
            <View style={styles.illustrationStage}>
              <Animated.View
                style={[
                  styles.rippleRing,
                  {
                    transform: [
                      {
                        scale: rippleAnim.interpolate({
                          inputRange: [0, 1],
                          outputRange: [0.9, 1.75],
                        }),
                      },
                    ],
                    opacity: rippleAnim.interpolate({
                      inputRange: [0, 0.7, 1],
                      outputRange: [0.5, 0.18, 0],
                    }),
                  },
                ]}
              />

              <Animated.View
                style={[
                  styles.iconBubble,
                  {
                    transform: [{ translateY: floatAnim }, { rotate: tiltDeg }],
                  },
                ]}
              >
                <Icon library="Ionicons" name="cloud-offline-outline" size={44} color="#DC2626" />
              </Animated.View>

              <View style={styles.miniBoltBadge}>
                <Icon library="Ionicons" name="cellular-outline" size={14} color="#D97706" />
              </View>
            </View>

            <View style={styles.statusChip}>
              <View style={styles.offlineDot} />
              <Typography variant="xs" weight="bold" color="#B91C1C">
                NO NETWORK CONNECTION
              </Typography>
            </View>

            <Typography variant="h2" weight="bold" color={colors.textPrimary} align="center" style={{ marginTop: 10 }}>
              Whoa, Signal Took a Break!
            </Typography>

            <Typography variant="body2" color={colors.textSecondary} align="center" style={styles.subtitle}>
              Your ride radar can&apos;t reach the road right now. Turn on Wi-Fi or Mobile Data to get rolling again!
            </Typography>

            <TouchableOpacity
              style={[styles.retryBtn, { backgroundColor: colors.primary }]}
              onPress={handleRetry}
              disabled={checking}
              activeOpacity={0.85}
            >
              {checking ? (
                <ActivityIndicator size="small" color={Colors.white} />
              ) : (
                <>
                  <Icon library="Ionicons" name="refresh" size={18} color={Colors.white} />
                  <Typography variant="body2" weight="bold" color={Colors.white} style={{ marginLeft: 8 }}>
                    Check Connection
                  </Typography>
                </>
              )}
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.dismissBtn, { borderColor: colors.border }]}
              onPress={() => setIsDismissed(true)}
              activeOpacity={0.75}
            >
              <Typography variant="body2" weight="semiBold" color={colors.textSecondary}>
                Close
              </Typography>
            </TouchableOpacity>
          </Animated.View>
        </View>
      </Modal>
    </>
  );
};

const styles = StyleSheet.create({
  backOnlineWrap: {
    position: 'absolute',
    top: 48,
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 9999,
  },
  backOnlinePill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#16A34A',
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 999,
    ...Shadows.lg,
  },
  offlineTopWrap: {
    position: 'absolute',
    top: Platform.OS === 'ios' ? 52 : 14,
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 9999,
  },
  offlineTopPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#DC2626',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: '#FCA5A5',
    ...Shadows.lg,
  },
  offlineTopDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: '#FEF2F2',
    marginRight: 7,
  },
  offlineTopAction: {
    marginLeft: 10,
    paddingLeft: 10,
    borderLeftWidth: 1,
    borderLeftColor: 'rgba(255, 255, 255, 0.3)',
  },
  closeBtn: {
    position: 'absolute',
    top: 14,
    right: 14,
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 20,
  },
  dismissBtn: {
    width: '100%',
    height: 42,
    borderRadius: Radii.lg,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 10,
  },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.68)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: Spacing.lg,
  },
  card: {
    width: '100%',
    maxWidth: 380,
    backgroundColor: Colors.white,
    borderRadius: 28,
    paddingHorizontal: 24,
    paddingTop: 28,
    paddingBottom: 24,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#FEE2E2',
    ...Shadows.xl,
  },
  illustrationStage: {
    width: 112,
    height: 112,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  rippleRing: {
    position: 'absolute',
    width: 86,
    height: 86,
    borderRadius: 43,
    backgroundColor: 'rgba(239, 68, 68, 0.18)',
    borderWidth: 1.5,
    borderColor: '#FCA5A5',
  },
  iconBubble: {
    width: 88,
    height: 88,
    borderRadius: 44,
    backgroundColor: '#FEF2F2',
    borderWidth: 2,
    borderColor: '#FECACA',
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.md,
  },
  miniBoltBadge: {
    position: 'absolute',
    right: 6,
    bottom: 8,
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: '#FEF3C7',
    borderWidth: 2,
    borderColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusChip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF2F2',
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: '#FECACA',
    gap: 6,
  },
  offlineDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: '#DC2626',
  },
  subtitle: {
    marginTop: 8,
    marginBottom: 20,
    lineHeight: 20,
  },
  retryBtn: {
    width: '100%',
    height: 48,
    borderRadius: Radii.lg,
    backgroundColor: Colors.primary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
});

export default OfflineNetworkModal;
