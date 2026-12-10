import React, { useState } from 'react';
import {
  View,
  StyleSheet,
  Image,
  TouchableOpacity,
  Dimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Typography, Button, Icon, Badge } from '../../components/atoms';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';

const { width: SCREEN_WIDTH } = Dimensions.get('window');

const rideImg = require('../../assets/services/ride.png');
const packageImg = require('../../assets/services/package.png');
const pinkRideImg = require('../../assets/services/pink_ride.png');

interface LandingSlide {
  id: string;
  tag: string;
  title: string;
  description: string;
  image: any;
}

const LANDING_SLIDES: LandingSlide[] = [
  {
    id: 'rides',
    tag: 'Quick Rides',
    title: 'Fast & Reliable\nEveryday Rides',
    description:
      'Book Autos, Bikes, and Cabs across Kerala in seconds with upfront fares and live tracking.',
    image: rideImg,
  },
  {
    id: 'delivery',
    tag: 'Package Delivery',
    title: 'Send Parcels\nDoor-to-Door',
    description:
      'Same-day delivery of packages by our verified captains with real-time pickup and drop updates.',
    image: packageImg,
  },
  {
    id: 'safety',
    tag: 'Safe & Verified',
    title: 'Pink Ride &\nTrusted Captains',
    description:
      'Women-only Pink Rides, verified drivers, and 24/7 SOS support for every journey.',
    image: pinkRideImg,
  },
];

export interface TazkiLandingPageProps {
  onContinue: () => void;
}

const TazkiLandingPage: React.FC<TazkiLandingPageProps> = ({ onContinue }) => {
  const [activeIndex, setActiveIndex] = useState(0);
  const currentSlide = LANDING_SLIDES[activeIndex];
  const isLastSlide = activeIndex === LANDING_SLIDES.length - 1;

  const handlePrimaryPress = () => {
    if (!isLastSlide) {
      setActiveIndex((prev) => prev + 1);
    } else {
      onContinue();
    }
  };

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      {/* Top Skip Action */}
      <View style={styles.topRow}>
        <Badge label="Smart Mobility" variant="success" size="sm" />
        <TouchableOpacity onPress={onContinue} activeOpacity={0.7} style={styles.skipBtn}>
          <Typography variant="body2" weight="semiBold" color={Colors.primary}>
            Skip
          </Typography>
        </TouchableOpacity>
      </View>

      {/* Centered Brand Wordmark ("tazki") */}
      <View style={styles.brandSection}>
        <View style={styles.logoMarkWrap}>
          <View style={styles.logoCrownDot} />
          <View style={styles.brandRow}>
            <View style={styles.logoIconCircle}>
              <Icon library="Ionicons" name="flash" size={20} color={Colors.white} />
            </View>
            <Typography variant="h1" weight="bold" color={Colors.textPrimary} style={styles.brandTitle}>
              tazki
            </Typography>
          </View>
        </View>
        <Typography variant="body2" weight="medium" color={Colors.textSecondary} style={styles.introducingText}>
          Introducing
        </Typography>
      </View>

      {/* Hero Illustration Card */}
      <View style={styles.heroSection}>
        <View style={styles.heroBackdrop}>
          <View style={styles.heroInnerCircle}>
            <Image source={currentSlide.image} style={styles.heroImage} resizeMode="contain" />
          </View>
        </View>

        <View style={styles.slideTagWrap}>
          <Typography variant="caption" weight="bold" color={Colors.primary}>
            {currentSlide.tag.toUpperCase()}
          </Typography>
        </View>

        <Typography variant="h2" weight="bold" color={Colors.textPrimary} style={styles.slideTitle}>
          {currentSlide.title}
        </Typography>

        <Typography variant="body2" color={Colors.textSecondary} style={styles.slideDesc}>
          {currentSlide.description}
        </Typography>

        {/* Pagination Dots */}
        <View style={styles.dotsRow}>
          {LANDING_SLIDES.map((slide, idx) => {
            const isActive = idx === activeIndex;
            return (
              <TouchableOpacity
                key={slide.id}
                onPress={() => setActiveIndex(idx)}
                activeOpacity={0.8}
                style={[styles.dot, isActive ? styles.dotActive : styles.dotInactive]}
              />
            );
          })}
        </View>
      </View>

      {/* Bottom CTA */}
      <View style={styles.bottomActions}>
        <Button
          label={isLastSlide ? 'Get Started' : 'Next'}
          variant="primary"
          size="lg"
          fullWidth
          onPress={handlePrimaryPress}
          rightIcon={
            <Icon
              library="Ionicons"
              name={isLastSlide ? 'arrow-forward' : 'chevron-forward'}
              size={18}
              color={Colors.white}
            />
          }
        />

        <TouchableOpacity onPress={onContinue} activeOpacity={0.7} style={styles.signInLink}>
          <Typography variant="caption" color={Colors.textSecondary}>
            Already have an account?{' '}
            <Typography variant="caption" weight="bold" color={Colors.primary}>
              Continue to Sign In
            </Typography>
          </Typography>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: Colors.white,
    paddingHorizontal: Spacing.xl,
    justifyContent: 'space-between',
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: Spacing.sm,
  },
  skipBtn: {
    paddingHorizontal: Spacing.sm,
    paddingVertical: Spacing.xs,
  },
  brandSection: {
    alignItems: 'center',
    marginTop: Spacing.sm,
  },
  logoMarkWrap: {
    alignItems: 'center',
  },
  logoCrownDot: {
    width: 10,
    height: 4,
    borderRadius: 2,
    backgroundColor: Colors.primaryVibrant,
    marginBottom: 4,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  logoIconCircle: {
    width: 34,
    height: 34,
    borderRadius: 12,
    backgroundColor: Colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.sm,
  },
  brandTitle: {
    fontSize: 32,
    letterSpacing: -0.8,
  },
  introducingText: {
    marginTop: Spacing.xs,
    letterSpacing: 0.4,
  },
  heroSection: {
    alignItems: 'center',
    paddingVertical: Spacing.sm,
  },
  heroBackdrop: {
    width: Math.min(SCREEN_WIDTH * 0.56, 220),
    height: Math.min(SCREEN_WIDTH * 0.56, 220),
    borderRadius: 110,
    backgroundColor: '#EDF7F0',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: Spacing.lg,
  },
  heroInnerCircle: {
    width: Math.min(SCREEN_WIDTH * 0.42, 168),
    height: Math.min(SCREEN_WIDTH * 0.42, 168),
    borderRadius: 84,
    backgroundColor: '#DFF2E7',
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.sm,
  },
  heroImage: {
    width: '74%',
    height: '74%',
  },
  slideTagWrap: {
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: Colors.mintBorder,
    borderRadius: Radii.full,
    paddingHorizontal: Spacing.md,
    paddingVertical: 4,
    marginBottom: Spacing.sm,
  },
  slideTitle: {
    textAlign: 'center',
    lineHeight: 28,
    marginBottom: Spacing.sm,
  },
  slideDesc: {
    textAlign: 'center',
    lineHeight: 20,
    paddingHorizontal: Spacing.sm,
    maxWidth: 320,
  },
  dotsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginTop: Spacing.lg,
  },
  dot: {
    height: 7,
    borderRadius: 4,
  },
  dotActive: {
    width: 22,
    backgroundColor: Colors.primary,
  },
  dotInactive: {
    width: 7,
    backgroundColor: '#CBD5E1',
  },
  bottomActions: {
    paddingBottom: Spacing.base,
    gap: Spacing.md,
  },
  signInLink: {
    alignItems: 'center',
    paddingVertical: Spacing.xs,
  },
});

export default TazkiLandingPage;
