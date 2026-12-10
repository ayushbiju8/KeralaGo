/**
 * KeralaGo Upfront Fare Calculator
 *
 * Models Uber & Rapido India (Kerala) upfront pricing:
 *   Fare = (BaseFare + max(0, DistanceKm - BaseDistanceKm) * PerKmRate + DurationMins * PerMinRate)
 *          * SurgeMultiplier + PlatformFee
 * Rounded to the nearest ₹5 with a minimum fare floor per service tier.
 */

export type ServiceCategoryId = 'ride' | 'bike' | 'auto' | 'share' | 'pink' | 'package';

export interface FareTariff {
  baseFare: number;
  baseDistanceKm: number;
  perKmRate: number;
  perMinRate: number;
  minFare: number;
  platformFee: number;
}

export interface FareEstimate {
  priceMin: number;
  priceMax: number;
  priceFormatted: string;
  surgeMultiplier: number;
  isSurgeActive: boolean;
}

export const SERVICE_TARIFFS: Record<ServiceCategoryId, FareTariff> = {
  bike: {
    baseFare: 20,
    baseDistanceKm: 1.5,
    perKmRate: 9,
    perMinRate: 0.75,
    minFare: 25,
    platformFee: 3,
  },
  auto: {
    baseFare: 30,
    baseDistanceKm: 1.5,
    perKmRate: 15,
    perMinRate: 1.0,
    minFare: 35,
    platformFee: 5,
  },
  ride: {
    baseFare: 50,
    baseDistanceKm: 2.0,
    perKmRate: 18,
    perMinRate: 1.5,
    minFare: 65,
    platformFee: 8,
  },
  share: {
    baseFare: 35,
    baseDistanceKm: 2.0,
    perKmRate: 12,
    perMinRate: 1.0,
    minFare: 45,
    platformFee: 5,
  },
  pink: {
    baseFare: 50,
    baseDistanceKm: 2.0,
    perKmRate: 18,
    perMinRate: 1.5,
    minFare: 65,
    platformFee: 8,
  },
  package: {
    baseFare: 25,
    baseDistanceKm: 2.0,
    perKmRate: 10,
    perMinRate: 0.5,
    minFare: 30,
    platformFee: 5,
  },
};

const roundTo5 = (amount: number): number => Math.round(amount / 5) * 5;

/**
 * Returns the current time-of-day demand multiplier (peak commute / late-night).
 */
export function getTimeSurgeMultiplier(date: Date = new Date()): number {
  const mins = date.getHours() * 60 + date.getMinutes();
  const isMorningPeak = mins >= 8 * 60 && mins <= 10 * 60 + 30;
  const isEveningPeak = mins >= 17 * 60 + 30 && mins <= 20 * 60 + 30;
  const isLateNight = mins >= 22 * 60 + 30 || mins < 5 * 60 + 30;

  if (isLateNight) return 1.2;
  if (isMorningPeak || isEveningPeak) return 1.15;
  return 1.0;
}

/**
 * Computes an Uber/Rapido-style upfront fare estimate for a given service category.
 */
export function calculateServiceFare(
  category: ServiceCategoryId,
  distanceKm: number,
  durationMins?: number,
  date: Date = new Date()
): FareEstimate {
  const tariff = SERVICE_TARIFFS[category] || SERVICE_TARIFFS.ride;
  const safeKm = Math.max(0.5, distanceKm);
  const safeMins = durationMins != null && durationMins > 0 ? durationMins : Math.max(4, Math.round(safeKm * 2.5));
  const surgeMultiplier = getTimeSurgeMultiplier(date);

  const extraKm = Math.max(0, safeKm - tariff.baseDistanceKm);
  const raw =
    (tariff.baseFare + extraKm * tariff.perKmRate + safeMins * tariff.perMinRate) * surgeMultiplier +
    tariff.platformFee;

  const priceMin = roundTo5(Math.max(tariff.minFare, raw));
  const priceMax = priceMin;

  return {
    priceMin,
    priceMax,
    priceFormatted: `₹${priceMin}`,
    surgeMultiplier,
    isSurgeActive: surgeMultiplier > 1.0,
  };
}
