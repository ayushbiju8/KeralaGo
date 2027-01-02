/**
 * Molecule: ServiceCategoryCard
 *
 * Individual tile in the 2×4 service grid on the Customer Home screen.
 * Displays: icon/illustration container, service label, optional badge.
 *
 * Services: Ride, Bike, Auto, Pink Ride, Package, Share Taxi, Rentals, Schedule Ride
 *
 * Reference: Customer Home screen — "Suggestions" grid
 */

import React from 'react';
import {
  TouchableOpacity,
  View,
  StyleSheet,
  ViewStyle,
  ImageSourcePropType,
} from 'react-native';
import Icon, { IconLibrary } from '../atoms/Icon';
import Typography from '../atoms/Typography';
import ShimmerImage from '../atoms/ShimmerImage';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';
import { useTheme } from '../../features/theme';

export interface ServiceCategoryCardProps {
  /** Service label */
  label: string;
  /** Ionicons icon name */
  iconName?: string;
  /** Icon library */
  iconLibrary?: IconLibrary;
  /** Icon color */
  iconColor?: string;
  /** Icon container background */
  iconBg?: string;
  /** Optional badge content (e.g. pink shield for Pink Ride) */
  badge?: React.ReactNode;
  /** Show a top-right slanted "SOON" corner ribbon for unreleased services */
  comingSoon?: boolean;
  /** Custom ribbon text (defaults to "SOON") */
  comingSoonLabel?: string;
  /** Optional image asset (e.g. 3D vehicle render) */
  imageSource?: ImageSourcePropType;
  /** Optional scale multiplier for imageSize (e.g. 1.15) */
  imageScale?: number;
  /** Optional custom graphic element */
  customGraphic?: React.ReactNode;
  /** Press handler */
  onPress?: () => void;
  /** Override style */
  style?: ViewStyle;
}

const ServiceCategoryCard: React.FC<ServiceCategoryCardProps> = ({
  label,
  iconName = 'car',
  iconLibrary = 'Ionicons',
  iconColor,
  iconBg,
  badge,
  comingSoon = false,
  comingSoonLabel = 'SOON',
  imageSource,
  imageScale = 1,
  customGraphic,
  onPress,
  style,
}) => {
  const { colors, isDark } = useTheme();
  const resolvedIconColor = iconColor ?? colors.primary;
  const resolvedBg = iconBg ?? (isDark ? colors.surfaceCard : '#EDF8F1');
  return (
    <TouchableOpacity
      style={[
        styles.card,
        { backgroundColor: resolvedBg },
        isDark && { borderWidth: 1, borderColor: colors.border },
        style,
      ]}
      onPress={onPress}
      activeOpacity={0.75}
    >
      {/* Top Graphic / Illustration */}
      <View style={[styles.graphicWrap, comingSoon && { opacity: 0.68 }]}>
        {imageSource ? (
          <ShimmerImage
            source={imageSource}
            style={[
              styles.imageAsset,
              imageScale !== 1 && {
                width: Math.round(56 * imageScale),
                height: Math.round(42 * imageScale),
              },
            ]}
            resizeMode="contain"
            fallbackIconName={iconName}
            fallbackIconLibrary={iconLibrary}
          />
        ) : customGraphic ? (
          customGraphic
        ) : (
          <Icon library={iconLibrary} name={iconName} size={28} color={resolvedIconColor} />
        )}
      </View>

      {/* Top-right slanted corner ribbon for unreleased services */}
      {comingSoon && (
        <View style={styles.comingSoonRibbon} pointerEvents="none">
          <Typography
            variant="xs"
            weight="extraBold"
            color="#FFFFFF"
            align="center"
            style={styles.comingSoonText}
          >
            {comingSoonLabel}
          </Typography>
        </View>
      )}

      {/* Optional Badge (e.g. pink shield on top right) */}
      {badge && <View style={styles.badgeWrap}>{badge}</View>}

      {/* Label */}
      <Typography
        variant="caption"
        weight="semiBold"
        color={colors.textPrimary}
        align="center"
        numberOfLines={2}
        style={styles.label}
      >
        {label}
      </Typography>
    </TouchableOpacity>
  );
};

const styles = StyleSheet.create({
  card: {
    width: '23%',
    minHeight: 92,
    borderRadius: Radii.lg,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
    paddingHorizontal: 3,
    position: 'relative',
    overflow: 'hidden',
  },
  comingSoonRibbon: {
    position: 'absolute',
    top: 9,
    right: -24,
    width: 82,
    paddingVertical: 2,
    backgroundColor: '#D97706',
    transform: [{ rotate: '38deg' }],
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 5,
    ...Shadows.sm,
  },
  comingSoonText: {
    fontSize: 8,
    lineHeight: 10,
    letterSpacing: 0.6,
  },
  graphicWrap: {
    width: 60,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  imageAsset: {
    width: 56,
    height: 42,
  },
  badgeWrap: {
    position: 'absolute',
    top: 4,
    right: 4,
    zIndex: 2,
  },
  label: {
    marginTop: 3,
    fontSize: 11,
    lineHeight: 14,
  },
});

export default ServiceCategoryCard;
