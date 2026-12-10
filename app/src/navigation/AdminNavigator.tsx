import React, { useState, useEffect, useCallback } from 'react';
import { View, StyleSheet, ScrollView, Linking, TouchableOpacity, ActivityIndicator, Alert } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAuth } from '../hooks/useAuth';
import { Typography, Button, Badge, Card, Icon } from '../components/atoms';
import { Colors, Spacing, Radii, Shadows } from '../constants/theme';
import { API_BASE_URL, apiGet, apiPost } from '../services/apiClient';

const DJANGO_ADMIN_URL = API_BASE_URL.replace(/\/api\/?$/, '/admin/');

type KycFilter = 'FLAGGED' | 'ALL' | 'PENDING' | 'APPROVED';

export default function AdminNavigator() {
  const { user, logout } = useAuth();
  const [filter, setFilter] = useState<KycFilter>('FLAGGED');
  const [drivers, setDrivers] = useState<any[]>([]);
  const [kycProvider, setKycProvider] = useState<string>('SANDBOX');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [busyDriverId, setBusyDriverId] = useState<string>('');

  const loadKycList = useCallback(async (activeFilter: KycFilter) => {
    setIsLoading(true);
    try {
      const query =
        activeFilter === 'FLAGGED'
          ? '?flagged=true'
          : activeFilter === 'ALL'
          ? ''
          : `?status=${activeFilter}`;
      const res = await apiGet<any>(`/admin/driver-kyc/${query}`, null);
      if (res.data?.drivers) {
        setDrivers(res.data.drivers);
        if (res.data.provider) setKycProvider(res.data.provider);
      }
    } catch {
      // Keep existing state
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadKycList(filter);
  }, [filter, loadKycList]);

  const handleReviewDriver = async (driverId: string, action: 'APPROVE' | 'REJECT') => {
    setBusyDriverId(driverId);
    try {
      const res = await apiPost<any>(`/admin/driver-kyc/${driverId}/review/`, {
        action,
        reason: action === 'REJECT' ? 'Rejected during admin manual KYC review' : '',
      });
      if (res.data?.success) {
        Alert.alert('Updated', res.data.message || `Driver ${action.toLowerCase()}d.`);
        loadKycList(filter);
      } else {
        Alert.alert('Error', res.data?.error || res.error || 'Could not update driver KYC status.');
      }
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Action failed.');
    } finally {
      setBusyDriverId('');
    }
  };

  const handleOpenDjangoAdmin = () => {
    Linking.openURL(DJANGO_ADMIN_URL);
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        {/* Header */}
        <View style={styles.header}>
          <Badge variant="warning" label="ADMINISTRATOR PORTAL" size="md" />
          <Typography variant="h2" weight="bold" color={Colors.primary} style={{ marginTop: Spacing.sm }}>
            KeralaGO Admin Console
          </Typography>
          <Typography variant="body2" color={Colors.textSecondary}>
            Operations, Driver KYC & Fleet Governance
          </Typography>
        </View>

        {/* Admin Card */}
        <Card shadow="md" radius="xl" style={styles.card}>
          <View style={styles.row}>
            <View style={styles.avatarCircle}>
              <Icon library="Ionicons" name="shield-checkmark" size={32} color={Colors.white} />
            </View>
            <View style={{ marginLeft: Spacing.md, flex: 1 }}>
              <Typography variant="h4" weight="bold" color={Colors.textPrimary}>
                {user?.name || 'KeralaGO Admin'}
              </Typography>
              <Typography variant="caption" color={Colors.textMuted}>
                {user?.phone || '+91 99999 99999'}
              </Typography>
              <Badge variant="success" label="Role: Superuser (ADMIN)" size="sm" style={{ marginTop: Spacing.xs, alignSelf: 'flex-start' }} />
            </View>
          </View>

          <View style={styles.statsContainer}>
            <View style={styles.statBox}>
              <Typography variant="h3" weight="bold" color={Colors.primary}>
                38
              </Typography>
              <Typography variant="caption" color={Colors.textSecondary}>
                DB Tables
              </Typography>
            </View>
            <View style={styles.statBox}>
              <Typography variant="h3" weight="bold" color={Colors.primary}>
                7
              </Typography>
              <Typography variant="caption" color={Colors.textSecondary}>
                Seeded Accounts
              </Typography>
            </View>
            <View style={styles.statBox}>
              <Typography variant="h3" weight="bold" color={Colors.primary}>
                100%
              </Typography>
              <Typography variant="caption" color={Colors.textSecondary}>
                RBAC Enforced
              </Typography>
            </View>
          </View>

          <Button
            label="Open Django Web Admin"
            variant="primary"
            size="lg"
            fullWidth
            onPress={handleOpenDjangoAdmin}
            style={{ marginTop: Spacing.base }}
          />

          <Typography variant="caption" color={Colors.textMuted} align="center" style={{ marginTop: Spacing.sm }}>
            Django Admin URL: {DJANGO_ADMIN_URL}
          </Typography>
        </Card>

        {/* Manual Driver KYC & 7-Day Review Dashboard */}
        <Card shadow="md" radius="xl" style={[styles.card, { marginTop: Spacing.lg }]}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: Spacing.sm }}>
            <View style={{ flex: 1 }}>
              <Typography variant="h4" weight="bold" color={Colors.textPrimary}>
                Driver KYC & Manual Review
              </Typography>
              <Typography variant="caption" color={Colors.textSecondary}>
                Provider: {kycProvider} • Aadhaar, DL, RC & Rented 7-Day Queue
              </Typography>
            </View>
            <TouchableOpacity onPress={() => loadKycList(filter)} style={{ padding: 6 }}>
              <Icon library="Ionicons" name="refresh" size={20} color={Colors.primary} />
            </TouchableOpacity>
          </View>

          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: Spacing.md }}>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {([
                { id: 'FLAGGED', label: 'Flagged / 7-Day' },
                { id: 'PENDING', label: 'Pending' },
                { id: 'APPROVED', label: 'Approved' },
                { id: 'ALL', label: 'All Drivers' },
              ] as const).map((tab) => {
                const active = filter === tab.id;
                return (
                  <TouchableOpacity
                    key={tab.id}
                    onPress={() => setFilter(tab.id)}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 7,
                      borderRadius: Radii.md,
                      backgroundColor: active ? Colors.primary : Colors.surface,
                      borderWidth: 1,
                      borderColor: active ? Colors.primary : '#E2E8F0',
                    }}
                  >
                    <Typography variant="xs" weight="bold" color={active ? Colors.white : Colors.textSecondary}>
                      {tab.label}
                    </Typography>
                  </TouchableOpacity>
                );
              })}
            </View>
          </ScrollView>

          {isLoading ? (
            <ActivityIndicator size="small" color={Colors.primary} style={{ marginVertical: Spacing.lg }} />
          ) : drivers.length === 0 ? (
            <Typography variant="body2" color={Colors.textMuted} align="center" style={{ marginVertical: Spacing.lg }}>
              No drivers in this queue.
            </Typography>
          ) : (
            drivers.map((d) => (
              <View key={d.driverId} style={styles.kycItemCard}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Typography variant="body2" weight="bold" color={Colors.textPrimary}>
                    {d.name} ({d.phone})
                  </Typography>
                  <Badge
                    variant={d.approvalStatus === 'APPROVED' ? 'success' : d.approvalStatus === 'REJECTED' ? 'danger' : 'warning'}
                    label={d.approvalStatus}
                    size="sm"
                  />
                </View>

                <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 4 }}>
                  Aadhaar: {d.aadhaarMasked} {d.isAadhaarVerified ? '✓' : '(Unverified)'} • DL: {d.licenseNumber} {d.isDlVerified ? '✓' : ''}
                </Typography>

                {d.vehicle && (
                  <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                    Vehicle: {d.vehicle.plate} ({d.vehicle.make} {d.vehicle.model}) • {d.vehicle.ownershipType} {d.vehicle.isRcVerified ? '• RC ✓' : ''}
                  </Typography>
                )}

                {d.reviewFlagReason ? (
                  <Typography variant="caption" color="#B45309" style={{ marginTop: 4 }}>
                    Flag: {d.reviewFlagReason}
                  </Typography>
                ) : null}

                {d.scheduledApprovalAt ? (
                  <Typography variant="caption" color={Colors.textMuted} style={{ marginTop: 2 }}>
                    7-Day Auto-Approval At: {new Date(d.scheduledApprovalAt).toLocaleDateString()}
                  </Typography>
                ) : null}

                <View style={{ flexDirection: 'row', gap: 8, marginTop: Spacing.sm }}>
                  <TouchableOpacity
                    style={[styles.kycActionBtn, { backgroundColor: '#16A34A' }]}
                    disabled={busyDriverId === d.driverId}
                    onPress={() => handleReviewDriver(d.driverId, 'APPROVE')}
                  >
                    <Typography variant="xs" weight="bold" color={Colors.white}>
                      Approve Now
                    </Typography>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.kycActionBtn, { backgroundColor: '#DC2626' }]}
                    disabled={busyDriverId === d.driverId}
                    onPress={() => handleReviewDriver(d.driverId, 'REJECT')}
                  >
                    <Typography variant="xs" weight="bold" color={Colors.white}>
                      Reject
                    </Typography>
                  </TouchableOpacity>
                </View>
              </View>
            ))
          )}
        </Card>

        {/* Logout CTA */}
        <Button
          label="Sign Out of Admin"
          variant="outline"
          size="md"
          fullWidth
          onPress={logout}
          style={{ marginTop: Spacing.xl }}
        />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.surface,
  },
  content: {
    padding: Spacing.base,
    alignItems: 'center',
    justifyContent: 'center',
    flexGrow: 1,
  },
  header: {
    alignItems: 'center',
    marginBottom: Spacing.xl,
  },
  card: {
    width: '100%',
    padding: Spacing.lg,
    borderRadius: Radii.lg,
    backgroundColor: Colors.white,
    ...Shadows.md,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  avatarCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: Colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statsContainer: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginVertical: Spacing.lg,
    backgroundColor: Colors.mintLight,
    padding: Spacing.md,
    borderRadius: Radii.md,
  },
  statBox: {
    alignItems: 'center',
    flex: 1,
  },
  kycItemCard: {
    padding: Spacing.md,
    borderRadius: Radii.md,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: Spacing.sm,
  },
  kycActionBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: Radii.sm,
    alignItems: 'center',
  },
});
