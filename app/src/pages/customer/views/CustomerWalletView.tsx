import React, { useState, useEffect } from 'react';
import { View, StyleSheet, ScrollView, Alert } from 'react-native';
import { fetchCustomerDashboard } from '../../../services/tripService';
import { createPaymentOrder, RazorpayOrderResponse, VerifyPaymentResponse } from '../../../services/paymentService';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  Typography,
  Card,
  Button,
  Badge,
  Icon,
  Divider,
  Skeleton,
} from '../../../components/atoms';
import { PaymentOptionItem, WalletCardSkeleton, TripItemSkeleton } from '../../../components/molecules';
import { NavigationHeader, RazorpayCheckoutModal } from '../../../components/organisms';
import { Colors, Spacing, Radii } from '../../../constants/theme';
const DEFAULT_PAYMENT_OPTIONS = [
  { id: 'upi', title: 'UPI (GPay, PhonePe, Paytm)', subtitle: 'Instant 0% transaction fee', iconName: 'flash-outline' },
  { id: 'card', title: 'Credit / Debit Card', subtitle: 'Visa, MasterCard, RuPay', iconName: 'card-outline' },
];

const CustomerWalletView: React.FC = () => {
  const [selectedMethod, setSelectedMethod] = useState<string>('upi');
  const [topUpEnabled, setTopUpEnabled] = useState(false);
  const [reconciliationRequired, setReconciliationRequired] = useState(false);
  const [balance, setBalance] = useState<number>(0);
  const [cashbackEarned, setCashbackEarned] = useState<number>(0);
  const [greenEcoKm, setGreenEcoKm] = useState<number>(0);
  const [paymentOptions, setPaymentOptions] = useState<any[]>(DEFAULT_PAYMENT_OPTIONS);
  const [transactions, setTransactions] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [checkoutOrder, setCheckoutOrder] = useState<RazorpayOrderResponse | null>(null);

  useEffect(() => {
    let isMounted = true;
    fetchCustomerDashboard()
      .then((res) => {
        if (isMounted && res.data?.wallet) {
          setTopUpEnabled(Boolean(res.data.wallet.topUpEnabled));
          setReconciliationRequired(Boolean(res.data.wallet.reconciliationRequired));
          if (typeof res.data.wallet.balance === 'number') {
            setBalance(res.data.wallet.balance);
          }
          if (typeof res.data.wallet.cashbackEarned === 'number') {
            setCashbackEarned(res.data.wallet.cashbackEarned);
          }
          if (typeof res.data.wallet.greenEcoKm === 'number') {
            setGreenEcoKm(res.data.wallet.greenEcoKm);
          }
          if (Array.isArray(res.data.wallet.paymentOptions) && res.data.wallet.paymentOptions.length > 0) {
            setPaymentOptions(res.data.wallet.paymentOptions);
          }
          if (Array.isArray(res.data.wallet.transactions)) {
            setTransactions(res.data.wallet.transactions);
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (isMounted) setIsLoading(false);
      });
    return () => {
      isMounted = false;
    };
  }, []);

  const handleAddMoney = () => {
    Alert.alert(
      'Top-Up Tazki Wallet',
      'Select top-up amount via Razorpay / UPI Intent (GPay, PhonePe, Paytm):',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: '+ ₹200',
          onPress: () => executeTopUp(200),
        },
        {
          text: '+ ₹500',
          onPress: () => executeTopUp(500),
        },
        {
          text: '+ ₹1,000',
          onPress: () => executeTopUp(1000),
        },
      ]
    );
  };

  const executeTopUp = async (amount: number) => {
    try {
      const order = await createPaymentOrder({
        amount,
        purpose: 'WALLET_TOPUP',
      });
      setCheckoutOrder(order);
    } catch (err: any) {
      Alert.alert('Top-up Error', err?.message || 'Could not initiate UPI payment');
    }
  };

  const handleTopUpSuccess = (result: VerifyPaymentResponse) => {
    setCheckoutOrder(null);
    // Never manufacture local credits or a success receipt on a retry.
    if (typeof result.balance === 'number') setBalance(result.balance);
    fetchCustomerDashboard().then(res => {
      if (res.data?.wallet) {
        setBalance(res.data.wallet.balance);
        setTransactions(res.data.wallet.transactions || []);
      }
    }).catch(() => {});
    Alert.alert('Payment verified', 'Your verified wallet balance is updated.');

  };

  return (
    <View style={styles.root}>
      <SafeAreaView edges={['top']} style={styles.safeHeader}>
        <NavigationHeader
          title="Tazki Wallet"
          showBack={false}
        />
      </SafeAreaView>

      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
      >
        {isLoading ? (
          <>
            <WalletCardSkeleton />
            <View style={{ paddingHorizontal: Spacing.base, marginTop: Spacing.lg }}>
              <Skeleton width={140} height={18} variant="text" style={{ marginBottom: Spacing.md }} />
              <TripItemSkeleton />
              <TripItemSkeleton />
            </View>
          </>
        ) : (
          <>
            {/* ── Balance Hero Card ── */}
            <Card shadow="md" radius="xl" style={styles.balanceCard}>
              <View style={styles.balanceHeaderRow}>
                <View>
                  <Typography variant="body2" color="rgba(255, 255, 255, 0.7)">
                    {reconciliationRequired ? 'Balance under review' : 'Available Balance'}
                  </Typography>
                  <Typography variant="h1" weight="extraBold" color={Colors.white}>
                    ₹{balance.toFixed(2)}
                  </Typography>
                </View>
                <View style={styles.walletIconCircle}>
                  <Icon library="Ionicons" name="wallet" size={28} color={Colors.mint} />
                </View>
              </View>

              <View style={styles.ecoCreditsRow}>
                <Badge
                  variant="success"
                  label={`+₹${cashbackEarned.toFixed(0)} Cashback Earned`}
                  size="md"
                />
                <Badge
                  variant="primary"
                  label={`${greenEcoKm} Green KM`}
                  size="md"
                />
              </View>

              <View style={styles.balanceActionsRow}>
                <Button
                  label={reconciliationRequired ? "Balance under review" : topUpEnabled ? "+ Add Money" : "Top-up unavailable"}
                  disabled={reconciliationRequired || !topUpEnabled}
                  variant="secondary"
                  size="md"
                  onPress={handleAddMoney}
                  style={{ flex: 1 }}
                />
                <Button
                  label="Transfer to Bank"
                  variant="ghost"
                  size="md"
                  onPress={() => Alert.alert('Unavailable', 'Bank transfers are not enabled. No money has been sent.')}
                  labelStyle={{ color: Colors.white }}
                  style={{ flex: 1, borderColor: 'rgba(255, 255, 255, 0.3)', borderWidth: 1 }}
                />
              </View>
            </Card>

            {/* ── Saved Payment Methods ── */}
            <Typography variant="h4" weight="bold" color={Colors.textPrimary} style={styles.sectionTitle}>
              Saved Payment Methods
            </Typography>

            <Card shadow="sm" radius="lg" style={styles.methodsCard}>
              {paymentOptions.map((opt: any, index: number) => (
                <PaymentOptionItem
                  key={opt.id}
                  label={opt.title}
                  subtitle={opt.subtitle}
                  iconName={opt.iconName}
                  iconLibrary="Ionicons"
                  iconColor={Colors.primary}
                  iconBg={Colors.mintLight}
                  selected={selectedMethod === opt.id}
                  onSelect={() => setSelectedMethod(opt.id)}
                  showDivider={index < paymentOptions.length - 1}
                />
              ))}
            </Card>

        {/* ── Recent Transactions ── */}
        <Typography variant="h4" weight="bold" color={Colors.textPrimary} style={styles.sectionTitle}>
          Recent Activity
        </Typography>

        <Card shadow="sm" radius="lg" style={styles.transactionsCard}>
          {transactions.length === 0 ? (
            <View style={{ paddingVertical: 24, alignItems: 'center' }}>
              <Icon library="Ionicons" name="receipt-outline" size={32} color={Colors.textMuted} />
              <Typography variant="body2" color={Colors.textMuted} style={{ marginTop: 8 }}>
                No recent transactions
              </Typography>
            </View>
          ) : (
            transactions.map((tx, index) => (
              <View key={tx.id}>
                <View style={styles.txRow}>
                  <View style={[styles.txIconCircle, { backgroundColor: tx.isCredit ? Colors.mintLight : Colors.surface }]}>
                    <Icon
                      library="Ionicons"
                      name={tx.isCredit ? 'arrow-down' : 'arrow-up'}
                      size={16}
                      color={tx.isCredit ? Colors.primary : Colors.textMuted}
                    />
                  </View>
                  <View style={styles.txInfo}>
                    <Typography variant="body2" weight="semiBold" color={Colors.textPrimary}>
                      {tx.title}
                    </Typography>
                    <Typography variant="caption" color={Colors.textMuted}>
                      {tx.date} • {tx.type}
                    </Typography>
                  </View>
                  <Typography
                    variant="body1"
                    weight="bold"
                    color={tx.isCredit ? Colors.primary : Colors.textPrimary}
                  >
                    {tx.amount}
                  </Typography>
                </View>
                {index < transactions.length - 1 && <Divider spacing={4} />}
              </View>
            ))
          )}
        </Card>
      </>
    )}
  </ScrollView>

  <RazorpayCheckoutModal
    visible={Boolean(checkoutOrder)}
    order={checkoutOrder}
    onClose={() => setCheckoutOrder(null)}
    onSuccess={handleTopUpSuccess}
  />
</View>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: Colors.background,
  },
  safeHeader: {
    backgroundColor: Colors.white,
  },
  scrollContent: {
    padding: Spacing.base,
    paddingBottom: Spacing['3xl'],
  },
  balanceCard: {
    backgroundColor: Colors.primaryDark,
    padding: Spacing.lg,
    marginBottom: Spacing.lg,
  },
  balanceHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  walletIconCircle: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: 'rgba(255, 255, 255, 0.15)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  ecoCreditsRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
    marginTop: Spacing.md,
  },
  balanceActionsRow: {
    flexDirection: 'row',
    gap: Spacing.md,
    marginTop: Spacing.lg,
  },
  sectionTitle: {
    marginTop: Spacing.md,
    marginBottom: Spacing.sm,
  },
  methodsCard: {
    backgroundColor: Colors.white,
    paddingHorizontal: Spacing.sm,
  },
  transactionsCard: {
    backgroundColor: Colors.white,
    padding: Spacing.md,
  },
  txRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: Spacing.sm,
  },
  txIconCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  txInfo: {
    flex: 1,
    marginLeft: Spacing.sm,
  },
});

export default CustomerWalletView;
