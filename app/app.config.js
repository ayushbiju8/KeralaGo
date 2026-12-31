// Build-time Maps SDK credentials are client-visible by design. Use separate
// application-restricted Android (package/SHA) and iOS (bundle) keys; never
// supply a server API secret to Expo. Keep the existing static config intact.
module.exports = ({ config }) => {
  if (process.env.EAS_BUILD_PROFILE === 'preview') {
    const api = process.env.EXPO_PUBLIC_API_URL || '';
    const transport = process.env.EXPO_PUBLIC_TELEMETRY_URL || '';
    if (!api.startsWith('https://') || !transport.startsWith('https://') ||
        api.includes('keralago-backend.onrender.com') || transport.includes('keralago-telemetry.onrender.com')) {
      throw new Error('Preview requires explicit non-production HTTPS API and telemetry URLs in the EAS preview environment.');
    }
  }
  const androidKey = process.env.GOOGLE_MAPS_ANDROID_API_KEY;
  const iosKey = process.env.GOOGLE_MAPS_IOS_API_KEY;
  const plugins = [...(config.plugins || [])];
  if (androidKey || iosKey) {
    plugins.push(['react-native-maps', {
      ...(androidKey ? { androidGoogleMapsApiKey: androidKey } : {}),
      ...(iosKey ? { iosGoogleMapsApiKey: iosKey } : {}),
    }]);
  }
  return {
    ...config,
    plugins,
    android: { ...config.android, ...(androidKey ? {config: {...config.android?.config, googleMaps: {apiKey: androidKey}}} : {}) },
    ios: { ...config.ios, ...(iosKey ? {config: {...config.ios?.config, googleMapsApiKey: iosKey}} : {}) },
  };
};
