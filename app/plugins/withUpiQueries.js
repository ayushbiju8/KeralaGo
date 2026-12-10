const { withAndroidManifest } = require('@expo/config-plugins');

const UPI_SCHEMES = ['upi', 'tez', 'phonepe', 'paytmmp', 'bhim', 'credpay'];

/**
 * Adds Android 11+ <queries> intent schemes so Linking.openURL('upi://pay?...')
 * and Razorpay UPI Intent smoothly launch Google Pay, PhonePe, Paytm, and BHIM.
 */
module.exports = function withUpiQueries(config) {
  return withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    if (!Array.isArray(manifest.queries)) {
      manifest.queries = [{}];
    }
    const queryBlock = manifest.queries[0];
    if (!Array.isArray(queryBlock.intent)) {
      queryBlock.intent = [];
    }

    const existingSchemes = new Set(
      queryBlock.intent
        .flatMap((i) => i.data || [])
        .map((d) => d.$?.['android:scheme'])
        .filter(Boolean)
    );

    for (const scheme of UPI_SCHEMES) {
      if (!existingSchemes.has(scheme)) {
        queryBlock.intent.push({
          action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
          category: [{ $: { 'android:name': 'android.intent.category.BROWSABLE' } }],
          data: [{ $: { 'android:scheme': scheme } }],
        });
      }
    }

    return mod;
  });
};
