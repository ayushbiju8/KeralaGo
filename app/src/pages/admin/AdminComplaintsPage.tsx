import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  TextInput,
  Alert,
} from 'react-native';
import { Typography, Badge, Card, Icon, Button, Avatar } from '../../components/atoms';
import { Colors, Spacing, Radii } from '../../constants/theme';
import { apiGet, apiPost } from '../../services/apiClient';
import { useTheme } from '../../features/theme';

interface ComplaintTicket {
  dbId: string;
  ticketId: string;
  rideId: string;
  rideDbId: string;
  category: string;
  subject: string;
  description: string;
  status: string;
  reporterName: string;
  reporterPhone: string;
  createdAt: string;
}

interface GroupedDriverComplaints {
  driverUserId: string;
  driverId: string;
  driverName: string;
  driverPhone: string;
  driverEmail: string;
  driverAvatar?: string | null;
  licenseNumber: string;
  isActive: boolean;
  isOnline: boolean;
  approvalStatus: string;
  accountStatus: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';
  rejectionReason: string;
  totalReports: number;
  openReports: number;
  complaints: ComplaintTicket[];
}

export const AdminComplaintsPage: React.FC = () => {
  const { colors } = useTheme();
  const [accounts, setAccounts] = useState<GroupedDriverComplaints[]>([]);
  const [summary, setSummary] = useState({
    totalAccounts: 0,
    totalComplaints: 0,
    openComplaints: 0,
    suspendedAccounts: 0,
    deactivatedAccounts: 0,
  });
  const [loading, setLoading] = useState<boolean>(true);
  const [expandedDriverId, setExpandedDriverId] = useState<string | null>(null);
  const [actionReason, setActionReason] = useState<string>('');
  const [busyDriverId, setBusyDriverId] = useState<string>('');

  const loadComplaints = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiGet<any>('/admin/complaints/', null);
      if (res.data?.accounts) {
        setAccounts(res.data.accounts);
        if (res.data.summary) setSummary(res.data.summary);
      }
    } catch {
      // Keep current list on transient error
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadComplaints();
  }, [loadComplaints]);

  const handleAccountAction = async (
    driverId: string,
    driverName: string,
    action: 'SUSPEND' | 'DEACTIVATE' | 'REACTIVATE',
  ) => {
    setBusyDriverId(driverId);
    try {
      const res = await apiPost<any>(`/admin/drivers/${driverId}/account-action/`, {
        action,
        reason:
          actionReason.trim() ||
          (action === 'SUSPEND'
            ? 'Suspended by Admin due to repeated passenger complaints.'
            : action === 'DEACTIVATE'
            ? 'Permanently deactivated by Admin due to policy violations.'
            : ''),
      });
      if (res.data?.success) {
        setActionReason('');
        await loadComplaints();
        Alert.alert('Account Updated', `${driverName} has been ${action.toLowerCase()}ed.`);
      } else {
        Alert.alert('Action Failed', res.data?.error || res.error || 'Could not update account.');
      }
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Network error updating driver account.');
    } finally {
      setBusyDriverId('');
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.container} showsVerticalScrollIndicator={false}>
      <Card shadow="md" radius="xl" style={{ padding: Spacing.base, marginBottom: Spacing.md }}>
        <View style={styles.headerRow}>
          <View style={{ flex: 1 }}>
            <Typography variant="h4" weight="bold" color={colors.textPrimary}>
              Reported Driver Accounts
            </Typography>
            <Typography variant="caption" color={colors.textSecondary}>
              Complaints grouped by driver account for rapid moderation
            </Typography>
          </View>
          <TouchableOpacity onPress={loadComplaints} style={{ padding: 6 }}>
            <Icon library="Ionicons" name="refresh" size={20} color={colors.primary} />
          </TouchableOpacity>
        </View>

        <View style={styles.summaryRow}>
          <View style={[styles.summaryTile, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Typography variant="h4" weight="bold" color={colors.textPrimary}>{summary.totalAccounts}</Typography>
            <Typography variant="xs" color={colors.textSecondary}>Accounts</Typography>
          </View>
          <View style={[styles.summaryTile, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Typography variant="h4" weight="bold" color="#D97706">{summary.openComplaints}</Typography>
            <Typography variant="xs" color={colors.textSecondary}>Open</Typography>
          </View>
          <View style={[styles.summaryTile, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Typography variant="h4" weight="bold" color="#DC2626">{summary.suspendedAccounts}</Typography>
            <Typography variant="xs" color={colors.textSecondary}>Suspended</Typography>
          </View>
          <View style={[styles.summaryTile, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Typography variant="h4" weight="bold" color="#991B1B">{summary.deactivatedAccounts}</Typography>
            <Typography variant="xs" color={colors.textSecondary}>Deactivated</Typography>
          </View>
        </View>
      </Card>

      {loading ? (
        <ActivityIndicator size="large" color={colors.primary} style={{ marginVertical: 28 }} />
      ) : accounts.length === 0 ? (
        <Card bordered style={{ padding: Spacing.xl, alignItems: 'center' }}>
          <Icon library="Ionicons" name="checkmark-shield-outline" size={32} color={colors.primary} />
          <Typography variant="body1" weight="bold" color={colors.textPrimary} style={{ marginTop: 8 }}>
            No Driver Complaints Yet
          </Typography>
          <Typography variant="caption" color={colors.textSecondary} align="center" style={{ marginTop: 4 }}>
            Customer ride complaints will appear here grouped by driver account.
          </Typography>
        </Card>
      ) : (
        accounts.map((acc) => {
          const isExpanded = expandedDriverId === acc.driverUserId;
          const isBusy = busyDriverId === acc.driverId;
          const statusVariant =
            acc.accountStatus === 'ACTIVE'
              ? 'success'
              : acc.accountStatus === 'SUSPENDED'
              ? 'warning'
              : 'danger';

          return (
            <Card key={acc.driverUserId} bordered shadow="sm" radius="xl" style={styles.accountCard}>
              <TouchableOpacity
                onPress={() => setExpandedDriverId(isExpanded ? null : acc.driverUserId)}
                activeOpacity={0.8}
                style={styles.accountHeader}
              >
                <Avatar src={acc.driverAvatar} name={acc.driverName} size="md" />
                <View style={{ flex: 1, marginLeft: 12 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <Typography variant="body1" weight="bold" color={colors.textPrimary}>
                      {acc.driverName}
                    </Typography>
                    <Badge variant={statusVariant} label={acc.accountStatus} size="sm" />
                  </View>
                  <Typography variant="xs" color={colors.textSecondary} style={{ marginTop: 2 }}>
                    {acc.driverPhone || acc.driverEmail} • License: {acc.licenseNumber || 'N/A'}
                  </Typography>
                  <View style={{ flexDirection: 'row', gap: 8, marginTop: 6 }}>
                    <Badge variant="danger" label={`${acc.totalReports} Total Report${acc.totalReports === 1 ? '' : 's'}`} size="sm" />
                    <Badge variant="warning" label={`${acc.openReports} Open`} size="sm" />
                  </View>
                </View>
                <Icon
                  library="Ionicons"
                  name={isExpanded ? 'chevron-up' : 'chevron-down'}
                  size={20}
                  color={colors.textSecondary}
                />
              </TouchableOpacity>

              {isExpanded && (
                <View style={[styles.expandedBody, { borderTopColor: colors.border }]}>
                  {acc.rejectionReason ? (
                    <View style={styles.reasonBanner}>
                      <Typography variant="xs" weight="bold" color="#991B1B">
                        Current Restriction Reason: {acc.rejectionReason}
                      </Typography>
                    </View>
                  ) : null}

                  <Typography variant="caption" weight="bold" color={colors.textSecondary} style={{ marginBottom: 8 }}>
                    ALL COMPLAINTS AGAINST THIS ACCOUNT ({acc.complaints.length})
                  </Typography>

                  {acc.complaints.map((c) => (
                    <View
                      key={c.dbId}
                      style={[styles.ticketRow, { backgroundColor: colors.surface, borderColor: colors.border }]}
                    >
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Typography variant="xs" weight="bold" color={colors.primary}>
                          {c.ticketId} • {c.rideId}
                        </Typography>
                        <Badge variant={c.status === 'OPEN' ? 'danger' : 'neutral'} label={c.status} size="sm" />
                      </View>
                      <Typography variant="body2" weight="bold" color={colors.textPrimary} style={{ marginTop: 4 }}>
                        {c.subject} ({c.category})
                      </Typography>
                      <Typography variant="caption" color={colors.textSecondary} style={{ marginTop: 2 }}>
                        {c.description}
                      </Typography>
                      <Typography variant="xs" color={colors.textMuted} style={{ marginTop: 4 }}>
                        Reported by {c.reporterName} ({c.reporterPhone || 'N/A'}) •{' '}
                        {new Date(c.createdAt).toLocaleString()}
                      </Typography>
                    </View>
                  ))}

                  <TextInput
                    style={[
                      styles.reasonInput,
                      { backgroundColor: colors.surface, borderColor: colors.border, color: colors.textPrimary },
                    ]}
                    placeholder="Admin action reason (shown to driver)..."
                    placeholderTextColor={colors.placeholder}
                    value={actionReason}
                    onChangeText={setActionReason}
                  />

                  <View style={styles.actionBtnRow}>
                    {acc.accountStatus !== 'SUSPENDED' && (
                      <Button
                        label={isBusy ? 'Working...' : 'Suspend'}
                        variant="outline"
                        size="sm"
                        disabled={isBusy}
                        onPress={() => handleAccountAction(acc.driverId, acc.driverName, 'SUSPEND')}
                        style={{ flex: 1, borderColor: '#D97706' }}
                      />
                    )}
                    {acc.accountStatus !== 'DEACTIVATED' && (
                      <Button
                        label={isBusy ? 'Working...' : 'Deactivate'}
                        variant="danger"
                        size="sm"
                        disabled={isBusy}
                        onPress={() => handleAccountAction(acc.driverId, acc.driverName, 'DEACTIVATE')}
                        style={{ flex: 1 }}
                      />
                    )}
                    {acc.accountStatus !== 'ACTIVE' && (
                      <Button
                        label={isBusy ? 'Working...' : 'Reactivate'}
                        variant="primary"
                        size="sm"
                        disabled={isBusy}
                        onPress={() => handleAccountAction(acc.driverId, acc.driverName, 'REACTIVATE')}
                        style={{ flex: 1 }}
                      />
                    )}
                  </View>
                </View>
              )}
            </Card>
          );
        })
      )}
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  container: {
    paddingBottom: Spacing['3xl'],
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.sm,
  },
  summaryRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: Spacing.xs,
  },
  summaryTile: {
    flex: 1,
    borderWidth: 1,
    borderRadius: Radii.md,
    paddingVertical: 8,
    alignItems: 'center',
  },
  accountCard: {
    marginBottom: Spacing.md,
    padding: Spacing.base,
  },
  accountHeader: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  expandedBody: {
    marginTop: Spacing.md,
    paddingTop: Spacing.md,
    borderTopWidth: 1,
  },
  reasonBanner: {
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: Radii.md,
    padding: 8,
    marginBottom: 10,
  },
  ticketRow: {
    borderWidth: 1,
    borderRadius: Radii.md,
    padding: 10,
    marginBottom: 8,
  },
  reasonInput: {
    borderWidth: 1,
    borderRadius: Radii.md,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13,
    marginTop: 6,
    marginBottom: 10,
  },
  actionBtnRow: {
    flexDirection: 'row',
    gap: 8,
  },
});

export default AdminComplaintsPage;
