import React, { useEffect, useMemo, useState } from 'react';
import {
  Modal,
  View,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  Linking,
  Platform,
  Alert,
  ScrollView,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Typography, Icon, Button } from '../atoms';
import { Colors, Spacing, Radii } from '../../constants/theme';
import {
  RazorpayOrderResponse,
  VerifyPaymentResponse,
  verifyRazorpayPayment,
} from '../../services/paymentService';

let WebViewComponent: any = null;
if (Platform.OS !== 'web') {
  try {
    WebViewComponent = require('react-native-webview').WebView;
  } catch {
    WebViewComponent = null;
  }
}

const UPI_INTENT_PREFIXES = [
  'upi://',
  'tez://',
  'gpay://',
  'phonepe://',
  'paytmmp://',
  'bhim://',
  'credpay://',
  'intent://',
];

interface RazorpayCheckoutModalProps {
  visible: boolean;
  order: RazorpayOrderResponse | null;
  onClose: () => void;
  onSuccess: (result: VerifyPaymentResponse) => void;
}

export const RazorpayCheckoutModal: React.FC<RazorpayCheckoutModalProps> = ({
  visible,
  order,
  onClose,
  onSuccess,
}) => {
  const [verifying, setVerifying] = useState(false);
  const [webLoading, setWebLoading] = useState(true);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  useEffect(() => {
    setVerifyError(null);
  }, [order?.orderId, visible]);

  const checkoutHtml = useMemo(() => {
    if (!order || order.isSandbox || !order.keyId) return '';
    const options = {
      key: order.keyId,
      amount: order.amount,
      currency: order.currency || 'INR',
      name: order.name || 'KeralaGO',
      description: order.description || 'KeralaGO Payment',
      order_id: order.orderId,
      prefill: {
        name: order.prefill?.name || 'Customer',
        contact: order.prefill?.contact || '',
        email: order.prefill?.email || '',
      },
      theme: {
        color: '#10B981',
      },
      config: {
        display: {
          blocks: {
            upi: {
              name: 'Pay via UPI Apps',
              instruments: [{ method: 'upi' }],
            },
          },
          sequence: ['block.upi'],
          preferences: {
            show_default_blocks: true,
          },
        },
      },
    };

    return `<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0" />
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #F8FAFC; display: flex; align-items: center; justify-content: center; height: 100vh; }
    .loader { text-align: center; color: #0F4A2B; font-weight: 600; font-size: 15px; }
  </style>
</head>
<body>
  <div class="loader">Opening Razorpay UPI Checkout...</div>
  <script src="https://checkout.razorpay.com/v1/checkout.js"></script>
  <script>
    (function() {
      var opts = ${JSON.stringify(options)};
      opts.handler = function(response) {
        window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'PAYMENT_SUCCESS',
          payload: response
        }));
      };
      opts.modal = {
        ondismiss: function() {
          window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'PAYMENT_DISMISSED'
          }));
        }
      };
      var rzp = new Razorpay(opts);
      rzp.on('payment.failed', function(resp) {
        window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'PAYMENT_FAILED',
          payload: resp && resp.error ? resp.error : { description: 'Payment failed' }
        }));
      });
      rzp.open();
    })();
  </script>
</body>
</html>`;
  }, [order]);

  const handleVerifiedSuccess = async (
    razorpay_order_id: string,
    razorpay_payment_id: string,
    razorpay_signature: string
  ) => {
    if (!order) return;
    setVerifyError(null);
    setVerifying(true);
    try {
      const verified = await verifyRazorpayPayment({
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
        purpose: order.purpose,
        rideId: order.rideId,
        amount: order.amountInr,
      });
      onSuccess(verified);
    } catch (err: any) {
      const msg = err?.message || 'Could not verify payment.';
      setVerifyError(msg);
      if (Platform.OS !== 'web') {
        Alert.alert('Verification Failed', msg);
      }
    } finally {
      setVerifying(false);
    }
  };

  const handleShouldStartLoad = (request: any): boolean => {
    const url = String(request?.url || '');
    const isUpiIntent = UPI_INTENT_PREFIXES.some((prefix) =>
      url.toLowerCase().startsWith(prefix)
    );
    if (isUpiIntent) {
      Linking.openURL(url).catch(() => {
        Alert.alert(
          'UPI App Not Found',
          'No supported UPI app (GPay, PhonePe, Paytm, BHIM) was found on this device. Please use UPI ID or QR instead.'
        );
      });
      return false;
    }
    return true;
  };

  const handleWebViewMessage = async (event: any) => {
    try {
      const msg = JSON.parse(event?.nativeEvent?.data || '{}');
      if (msg.type === 'PAYMENT_SUCCESS' && msg.payload) {
        await handleVerifiedSuccess(
          msg.payload.razorpay_order_id,
          msg.payload.razorpay_payment_id,
          msg.payload.razorpay_signature
        );
      } else if (msg.type === 'PAYMENT_FAILED') {
        Alert.alert('Payment Failed', msg.payload?.description || 'Transaction was declined.');
        onClose();
      } else if (msg.type === 'PAYMENT_DISMISSED') {
        onClose();
      }
    } catch {
      // Ignore non-JSON messages
    }
  };

  if (!order) return null;

  const showSandbox = order.isSandbox || !order.keyId || Platform.OS === 'web' || !WebViewComponent;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <SafeAreaView
          edges={['top', 'bottom']}
          style={[styles.sheetContainer, !showSandbox && styles.sheetContainerFull]}
        >
          <View style={styles.header}>
            <View style={styles.brandRow}>
              <View style={styles.emeraldDot} />
              <View style={{ flexShrink: 1 }}>
                <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                  KeralaGO UPI Pay
                </Typography>
                <Typography variant="caption" color={Colors.textSecondary} numberOfLines={1}>
                  {order.description} • ₹{order.amountInr}
                </Typography>
              </View>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn} disabled={verifying}>
              <Icon library="Ionicons" name="close" size={22} color={Colors.textPrimary} />
            </TouchableOpacity>
          </View>

          {verifying ? (
            <View style={styles.centerBox}>
              <ActivityIndicator size="large" color={Colors.primary} />
              <Typography variant="body1" weight="semiBold" color={Colors.textPrimary} style={{ marginTop: 14 }}>
                Verifying UPI payment...
              </Typography>
            </View>
          ) : showSandbox ? (
            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={styles.sandboxScrollContent}
            >
              <View style={styles.sandboxCard}>
                <View style={styles.upiBadge}>
                  <Icon library="Ionicons" name="shield-checkmark" size={26} color={Colors.primary} />
                </View>
                <Typography variant="h3" weight="bold" color={Colors.textPrimary} align="center" style={{ marginTop: 10 }}>
                  {order.isSandbox ? 'Razorpay Sandbox Mode' : 'Complete UPI Payment'}
                </Typography>
                <Typography variant="body2" color={Colors.textSecondary} align="center" style={{ marginTop: 6 }}>
                  {order.isSandbox
                    ? 'RAZORPAY_KEY_ID is not configured yet. Simulate a verified UPI payment below or add your Razorpay keys in backend/.env & Render.'
                    : 'Web checkout preview — confirm simulated payment.'}
                </Typography>

                <View style={styles.amountPill}>
                  <Typography variant="h1" weight="extraBold" color={Colors.primary}>
                    ₹{order.amountInr}
                  </Typography>
                  <Typography variant="caption" color={Colors.textMuted} style={{ marginTop: 2 }}>
                    Order: {order.orderId}
                  </Typography>
                </View>

                {verifyError ? (
                  <View style={styles.errorBanner}>
                    <Icon library="Ionicons" name="alert-circle" size={16} color="#DC2626" />
                    <Typography variant="caption" color="#B91C1C" style={{ flex: 1, marginLeft: 8 }}>
                      {verifyError}
                    </Typography>
                  </View>
                ) : null}

                <Button
                  label={`Pay ₹${order.amountInr} via UPI (Sandbox)`}
                  variant="primary"
                  size="lg"
                  fullWidth
                  onPress={() =>
                    handleVerifiedSuccess(
                      order.orderId,
                      `pay_sandbox_${Date.now()}`,
                      'sandbox_signature'
                    )
                  }
                />
                <Button
                  label="Cancel"
                  variant="ghost"
                  size="md"
                  fullWidth
                  onPress={onClose}
                  style={{ marginTop: 6 }}
                />
              </View>
            </ScrollView>
          ) : (
            <View style={{ flex: 1 }}>
              {webLoading && (
                <View style={styles.loadingOverlay}>
                  <ActivityIndicator size="large" color={Colors.primary} />
                </View>
              )}
              <WebViewComponent
                source={{ html: checkoutHtml, baseUrl: 'https://checkout.razorpay.com' }}
                originWhitelist={['*']}
                javaScriptEnabled={true}
                domStorageEnabled={true}
                onLoadEnd={() => setWebLoading(false)}
                onShouldStartLoadWithRequest={handleShouldStartLoad}
                onMessage={handleWebViewMessage}
                style={{ flex: 1, backgroundColor: '#F8FAFC' }}
              />
            </View>
          )}
        </SafeAreaView>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.72)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: Spacing.base,
  },
  sheetContainer: {
    width: '100%',
    maxWidth: 480,
    maxHeight: '92%',
    alignSelf: 'center',
    backgroundColor: '#F8FAFC',
    opacity: 1,
    borderRadius: Radii.xl,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  sheetContainerFull: {
    height: '92%',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.base,
    paddingVertical: Spacing.sm,
    backgroundColor: Colors.white,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, marginRight: 8 },
  emeraldDot: { width: 12, height: 12, borderRadius: 6, backgroundColor: Colors.primary },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  centerBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: Spacing['2xl'],
    paddingHorizontal: Spacing.xl,
  },
  sandboxScrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: Spacing.base,
  },
  sandboxCard: {
    backgroundColor: Colors.white,
    borderRadius: Radii.xl,
    padding: Spacing.lg,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  upiBadge: {
    width: 50,
    height: 50,
    borderRadius: 25,
    backgroundColor: '#ECFDF5',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
  },
  amountPill: {
    backgroundColor: '#F0FDF4',
    borderRadius: Radii.lg,
    paddingVertical: Spacing.md,
    paddingHorizontal: Spacing.base,
    alignItems: 'center',
    marginVertical: Spacing.md,
    borderWidth: 1,
    borderColor: '#BBF7D0',
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: Radii.md,
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.md,
    marginBottom: Spacing.md,
  },
  loadingOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#F8FAFC',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 5,
  },
});

export default RazorpayCheckoutModal;
