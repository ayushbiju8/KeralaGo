import React, { useState, useEffect, useCallback } from 'react';
import { View, StyleSheet, ScrollView, Linking, TouchableOpacity, ActivityIndicator, Alert, Modal, TextInput } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAuth } from '../hooks/useAuth';
import { Typography, Button, Badge, Card, Icon } from '../components/atoms';
import { SegmentTabs } from '../components/molecules';
import { Colors, Spacing, Radii, Shadows } from '../constants/theme';
import { API_BASE_URL, apiGet, apiPost } from '../services/apiClient';
import AdminComplaintsPage from '../pages/admin/AdminComplaintsPage';

const DJANGO_ADMIN_URL = API_BASE_URL.replace(/\/api\/?$/, '/admin/');

type KycFilter = 'PENDING' | 'ALL' | 'APPROVED' | 'REJECTED';

export default function AdminNavigator() {
  const { user, logout } = useAuth();
  const [adminTab, setAdminTab] = useState<'kyc' | 'complaints'>('kyc');
  const [filter, setFilter] = useState<KycFilter>('PENDING');
  const [drivers, setDrivers] = useState<any[]>([]);
  const [summary, setSummary] = useState<{ total: number; pending: number; approved: number; rejected: number }>({
    total: 0,
    pending: 0,
    approved: 0,
    rejected: 0,
  });
  const [selectedDriver, setSelectedDriver] = useState<any | null>(null);
  const [rejectionReason, setRejectionReason] = useState<string>('');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [busyDriverId, setBusyDriverId] = useState<string>('');
  const [busyDocId, setBusyDocId] = useState<string>('');
  const [broadcastTitle, setBroadcastTitle] = useState<string>('');
  const [broadcastBody, setBroadcastBody] = useState<string>('');
  const [broadcastType, setBroadcastType] = useState<'ANNOUNCEMENT' | 'DISCOUNT' | 'SAFETY'>('ANNOUNCEMENT');
  const [broadcastTarget, setBroadcastTarget] = useState<'ALL' | 'USER' | 'DRIVER'>('ALL');
  const [isBroadcasting, setIsBroadcasting] = useState<boolean>(false);
  const [broadcastFeedback, setBroadcastFeedback] = useState<{ type: 'error' | 'success'; message: string } | null>(null);

  const loadKycList = useCallback(async (activeFilter: KycFilter) => {
    setIsLoading(true);
    try {
      const query = activeFilter === 'ALL' ? '' : `?status=${activeFilter}`;
      const res = await apiGet<any>(`/admin/driver-kyc/${query}`, null);
      if (res.data?.drivers) {
        setDrivers(res.data.drivers);
        if (res.data.summary) setSummary(res.data.summary);
        setSelectedDriver((prev: any) =>
          prev ? res.data.drivers.find((item: any) => item.driverId === prev.driverId) || null : null
        );
      }
    } catch {
      // Keep existing state
    } finally {
      setIsLoading(false);
    }
  }, []);

  const handleSendBroadcast = async () => {
    setBroadcastFeedback(null);
    if (!broadcastTitle.trim() || !broadcastBody.trim()) {
      setBroadcastFeedback({ type: 'error', message: 'Enter both a notification title and message.' });
      return;
    }
    setIsBroadcasting(true);
    try {
      const res = await apiPost<any>('/notifications/broadcast/', {
        title: broadcastTitle.trim(),
        body: broadcastBody.trim(),
        type: broadcastType,
        targetRole: broadcastTarget,
      });
      if (res.data?.success) {
        setBroadcastTitle('');
        setBroadcastBody('');
        setBroadcastFeedback({
          type: 'success',
          message: `Broadcast saved & pushed to ${res.data.sentCount ?? 0} registered device(s).`,
        });
      } else {
        setBroadcastFeedback({ type: 'error', message: res.error || 'Could not send broadcast.' });
      }
    } catch (err: any) {
      setBroadcastFeedback({ type: 'error', message: err?.message || 'Network error sending broadcast.' });
    } finally {
      setIsBroadcasting(false);
    }
  };

  useEffect(() => {
    loadKycList(filter);
  }, [filter, loadKycList]);

  const handleReviewDriver = async (driverId: string, action: 'APPROVE' | 'REJECT', reasonText?: string) => {
    setBusyDriverId(driverId);
    try {
      const res = await apiPost<any>(`/admin/driver-kyc/${driverId}/review/`, {
        action,
        reason: action === 'REJECT' ? (reasonText || rejectionReason || 'Rejected during admin manual review') : '',
      });
      if (res.data?.success) {
        Alert.alert('Updated', res.data.message || `Driver ${action.toLowerCase()}d.`);
        setSelectedDriver(null);
        setRejectionReason('');
        loadKycList(filter);
      } else {
        Alert.alert('Error', res.data?.error || res.error || 'Could not update driver status.');
      }
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Action failed.');
    } finally {
      setBusyDriverId('');
    }
  };

  const handleReviewDocument = async (docId: string, action: 'APPROVE' | 'REJECT') => {
    setBusyDocId(docId);
    try {
      const res = await apiPost<any>(`/admin/driver-documents/${docId}/verify/`, {
        action,
        reason: action === 'REJECT' ? (rejectionReason || 'Document invalid or unreadable') : '',
      });
      if (res.data?.success) {
        await loadKycList(filter);
      } else {
        Alert.alert('Error', res.data?.error || res.error || 'Could not update document status.');
      }
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Document action failed.');
    } finally {
      setBusyDocId('');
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
            Tazki Admin Console
          </Typography>
          <Typography variant="body2" color={Colors.textSecondary}>
            Operations, Driver KYC & Fleet Governance
          </Typography>
          <View style={{ width: '100%', marginTop: Spacing.md }}>
            <SegmentTabs
              options={[
                { id: 'kyc', label: 'KYC & Broadcast' },
                { id: 'complaints', label: 'Complaints & Actions' },
              ]}
              selectedId={adminTab}
              onSelect={(id) => setAdminTab(id as 'kyc' | 'complaints')}
              variant="green"
            />
          </View>
        </View>

        {adminTab === 'complaints' ? (
          <View style={{ width: '100%' }}>
            <AdminComplaintsPage />
          </View>
        ) : (
          <>

        {/* Admin Card */}
        <Card shadow="md" radius="xl" style={styles.card}>
          <View style={styles.row}>
            <View style={styles.avatarCircle}>
              <Icon library="Ionicons" name="shield-checkmark" size={32} color={Colors.white} />
            </View>
            <View style={{ marginLeft: Spacing.md, flex: 1 }}>
              <Typography variant="h4" weight="bold" color={Colors.textPrimary}>
                {user?.name || 'Tazki Admin'}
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

        {/* Manual Driver Verification & Approval Dashboard */}
        <Card shadow="md" radius="xl" style={[styles.card, { marginTop: Spacing.lg }]}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: Spacing.sm }}>
            <View style={{ flex: 1 }}>
              <Typography variant="h4" weight="bold" color={Colors.textPrimary}>
                Driver Verification Requests
              </Typography>
              <Typography variant="caption" color={Colors.textSecondary}>
                Admin-Only Approval • Inspect details & files one by one
              </Typography>
            </View>
            <TouchableOpacity onPress={() => loadKycList(filter)} style={{ padding: 6 }}>
              <Icon library="Ionicons" name="refresh" size={20} color={Colors.primary} />
            </TouchableOpacity>
          </View>

          {/* Total Request Summary Counts */}
          <View style={styles.summaryRow}>
            {[
              { key: 'ALL' as KycFilter, label: 'Total', count: summary.total, color: '#0F172A' },
              { key: 'PENDING' as KycFilter, label: 'Pending', count: summary.pending, color: '#B45309' },
              { key: 'APPROVED' as KycFilter, label: 'Approved', count: summary.approved, color: '#15803D' },
              { key: 'REJECTED' as KycFilter, label: 'Rejected', count: summary.rejected, color: '#B91C1C' },
            ].map((box) => (
              <TouchableOpacity
                key={box.key}
                style={[styles.summaryBox, filter === box.key && styles.summaryBoxActive]}
                onPress={() => setFilter(box.key)}
              >
                <Typography variant="h4" weight="bold" color={box.color}>
                  {box.count}
                </Typography>
                <Typography variant="xs" color={Colors.textSecondary}>
                  {box.label}
                </Typography>
              </TouchableOpacity>
            ))}
          </View>

          {isLoading ? (
            <ActivityIndicator size="small" color={Colors.primary} style={{ marginVertical: Spacing.lg }} />
          ) : drivers.length === 0 ? (
            <Typography variant="body2" color={Colors.textMuted} align="center" style={{ marginVertical: Spacing.lg }}>
              No driver requests in this category.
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
                  Aadhaar: {d.aadhaarMasked} • DL: {d.licenseNumber}
                </Typography>

                {d.vehicle && (
                  <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                    Vehicle: {d.vehicle.plate} ({d.vehicle.make} {d.vehicle.model}) • {d.vehicle.ownershipType}
                  </Typography>
                )}

                <Typography variant="caption" color={Colors.textMuted} style={{ marginTop: 2 }}>
                  Applied Files: {Array.isArray(d.documents) ? d.documents.length : 0} document(s)
                </Typography>

                <View style={{ flexDirection: 'row', gap: 8, marginTop: Spacing.sm }}>
                  <TouchableOpacity
                    style={[styles.kycActionBtn, { backgroundColor: Colors.primary }]}
                    onPress={() => {
                      setRejectionReason(d.kycRejectionReason || '');
                      setSelectedDriver(d);
                    }}
                  >
                    <Typography variant="xs" weight="bold" color={Colors.white}>
                      Inspect Details & Files
                    </Typography>
                  </TouchableOpacity>
                  {d.approvalStatus !== 'APPROVED' && (
                    <TouchableOpacity
                      style={[styles.kycActionBtn, { backgroundColor: '#16A34A' }]}
                      disabled={busyDriverId === d.driverId}
                      onPress={() => handleReviewDriver(d.driverId, 'APPROVE')}
                    >
                      <Typography variant="xs" weight="bold" color={Colors.white}>
                        Approve
                      </Typography>
                    </TouchableOpacity>
                  )}
                </View>
              </View>
            ))
          )}
        </Card>

        {/* One-by-One Driver Request Detail & Files Modal */}
        <Modal
          visible={Boolean(selectedDriver)}
          animationType="slide"
          transparent={true}
          onRequestClose={() => setSelectedDriver(null)}
        >
          <View style={styles.modalBackdrop}>
            <View style={styles.modalSheet}>
              <View style={styles.modalHeader}>
                <View style={{ flex: 1 }}>
                  <Typography variant="h4" weight="bold" color={Colors.textPrimary}>
                    {selectedDriver?.name || 'Driver Request'}
                  </Typography>
                  <Typography variant="caption" color={Colors.textSecondary}>
                    {selectedDriver?.phone} • Status: {selectedDriver?.approvalStatus}
                  </Typography>
                </View>
                <TouchableOpacity onPress={() => setSelectedDriver(null)} style={{ padding: 6 }}>
                  <Icon library="Ionicons" name="close" size={22} color={Colors.textSecondary} />
                </TouchableOpacity>
              </View>

              <ScrollView showsVerticalScrollIndicator={false} style={{ maxHeight: '78%' }}>
                <Typography variant="xs" weight="bold" color={Colors.textMuted} style={styles.sectionLabel}>
                  APPLICANT DETAILS
                </Typography>
                <View style={styles.detailBox}>
                  <Typography variant="caption" color={Colors.textPrimary}>Name: {selectedDriver?.name}</Typography>
                  <Typography variant="caption" color={Colors.textPrimary}>Phone: {selectedDriver?.phone}</Typography>
                  <Typography variant="caption" color={Colors.textPrimary}>Email: {selectedDriver?.email || 'N/A'}</Typography>
                  <Typography variant="caption" color={Colors.textPrimary}>DOB: {selectedDriver?.dateOfBirth || 'N/A'}</Typography>
                  <Typography variant="caption" color={Colors.textPrimary}>Aadhaar: {selectedDriver?.aadhaarMasked}</Typography>
                  <Typography variant="caption" color={Colors.textPrimary}>Driving License: {selectedDriver?.licenseNumber}</Typography>
                </View>

                {selectedDriver?.vehicle && (
                  <>
                    <Typography variant="xs" weight="bold" color={Colors.textMuted} style={styles.sectionLabel}>
                      VEHICLE DETAILS
                    </Typography>
                    <View style={styles.detailBox}>
                      <Typography variant="caption" color={Colors.textPrimary}>
                        Plate: {selectedDriver.vehicle.plate} ({selectedDriver.vehicle.ownershipType})
                      </Typography>
                      <Typography variant="caption" color={Colors.textPrimary}>
                        Make & Model: {selectedDriver.vehicle.make} {selectedDriver.vehicle.model} ({selectedDriver.vehicle.year})
                      </Typography>
                      <Typography variant="caption" color={Colors.textPrimary}>
                        Category: {selectedDriver.vehicle.category} • Color: {selectedDriver.vehicle.color}
                      </Typography>
                    </View>
                  </>
                )}

                {selectedDriver?.bankDetails && (
                  <>
                    <Typography variant="xs" weight="bold" color={Colors.textMuted} style={styles.sectionLabel}>
                      BANK PAYOUT DETAILS
                    </Typography>
                    <View style={styles.detailBox}>
                      <Typography variant="caption" color={Colors.textPrimary}>
                        Holder: {selectedDriver.bankDetails.accountHolderName || 'N/A'}
                      </Typography>
                      <Typography variant="caption" color={Colors.textPrimary}>
                        Account: {selectedDriver.bankDetails.accountNumber || 'N/A'} • IFSC: {selectedDriver.bankDetails.ifsc || 'N/A'}
                      </Typography>
                    </View>
                  </>
                )}

                <Typography variant="xs" weight="bold" color={Colors.textMuted} style={styles.sectionLabel}>
                  APPLIED DOCUMENTS & FILES ({selectedDriver?.documents?.length || 0})
                </Typography>
                {(selectedDriver?.documents || []).map((doc: any) => (
                  <View key={doc.id} style={styles.docCard}>
                    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                      <Typography variant="body2" weight="bold" color={Colors.textPrimary}>
                        {doc.title}
                      </Typography>
                      <Badge
                        variant={doc.status === 'APPROVED' ? 'success' : doc.status === 'REJECTED' ? 'danger' : 'warning'}
                        label={doc.status}
                        size="sm"
                      />
                    </View>
                    <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                      Number: {doc.number}
                    </Typography>
                    <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                      {doc.fileUrl ? (
                        <TouchableOpacity
                          style={[styles.docBtn, { backgroundColor: '#E2E8F0' }]}
                          onPress={() => Linking.openURL(doc.fileUrl).catch(() => {})}
                        >
                          <Typography variant="xs" weight="bold" color="#0F172A">Open File</Typography>
                        </TouchableOpacity>
                      ) : null}
                      <TouchableOpacity
                        style={[styles.docBtn, { backgroundColor: '#16A34A' }]}
                        disabled={busyDocId === doc.id}
                        onPress={() => handleReviewDocument(doc.id, 'APPROVE')}
                      >
                        <Typography variant="xs" weight="bold" color={Colors.white}>Approve Doc</Typography>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.docBtn, { backgroundColor: '#DC2626' }]}
                        disabled={busyDocId === doc.id}
                        onPress={() => handleReviewDocument(doc.id, 'REJECT')}
                      >
                        <Typography variant="xs" weight="bold" color={Colors.white}>Reject Doc</Typography>
                      </TouchableOpacity>
                    </View>
                  </View>
                ))}

                <Typography variant="xs" weight="bold" color={Colors.textMuted} style={styles.sectionLabel}>
                  REJECTION REASON (IF REJECTING)
                </Typography>
                <TextInput
                  style={styles.reasonInput}
                  value={rejectionReason}
                  onChangeText={setRejectionReason}
                  placeholderTextColor={Colors.placeholder}
                  placeholder="Optional reason for rejecting this driver application"
                />
              </ScrollView>

              <View style={{ flexDirection: 'row', gap: 10, marginTop: Spacing.md }}>
                <TouchableOpacity
                  style={[styles.kycActionBtn, { backgroundColor: '#16A34A', paddingVertical: 12 }]}
                  disabled={busyDriverId === selectedDriver?.driverId}
                  onPress={() => handleReviewDriver(selectedDriver.driverId, 'APPROVE')}
                >
                  <Typography variant="body2" weight="bold" color={Colors.white}>
                    Approve Driver
                  </Typography>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.kycActionBtn, { backgroundColor: '#DC2626', paddingVertical: 12 }]}
                  disabled={busyDriverId === selectedDriver?.driverId}
                  onPress={() => handleReviewDriver(selectedDriver.driverId, 'REJECT', rejectionReason)}
                >
                  <Typography variant="body2" weight="bold" color={Colors.white}>
                    Reject Driver
                  </Typography>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>

        {/* Admin Push Notification Broadcast */}
        <Card style={{ marginTop: Spacing.lg, padding: Spacing.base }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 10 }}>
            <Icon library="Ionicons" name="megaphone-outline" size={20} color={Colors.primary} />
            <Typography variant="h4" weight="bold" color={Colors.textPrimary} style={{ marginLeft: 8 }}>
              Push Notification Broadcast
            </Typography>
          </View>
          <Typography variant="xs" color={Colors.textSecondary} style={{ marginBottom: 10 }}>
            Send real notifications to users&apos; phones and in-app Notification Center.
          </Typography>

          <View style={{ flexDirection: 'row', gap: 8, marginBottom: 10 }}>
            {(['ANNOUNCEMENT', 'DISCOUNT', 'SAFETY'] as const).map((t) => (
              <TouchableOpacity
                key={t}
                onPress={() => setBroadcastType(t)}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 14,
                  backgroundColor: broadcastType === t ? Colors.primary : '#F1F5F9',
                }}
              >
                <Typography variant="xs" weight="bold" color={broadcastType === t ? Colors.white : Colors.textSecondary}>
                  {t}
                </Typography>
              </TouchableOpacity>
            ))}
          </View>

          <View style={{ flexDirection: 'row', gap: 8, marginBottom: 10 }}>
            {(['ALL', 'USER', 'DRIVER'] as const).map((r) => (
              <TouchableOpacity
                key={r}
                onPress={() => setBroadcastTarget(r)}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 14,
                  borderWidth: 1,
                  borderColor: broadcastTarget === r ? Colors.primary : '#CBD5E1',
                  backgroundColor: broadcastTarget === r ? '#ECFDF5' : '#FFFFFF',
                }}
              >
                <Typography variant="xs" weight="bold" color={broadcastTarget === r ? Colors.primary : Colors.textSecondary}>
                  Target: {r}
                </Typography>
              </TouchableOpacity>
            ))}
          </View>

          <TextInput
            style={styles.reasonInput}
            value={broadcastTitle}
            onChangeText={setBroadcastTitle}
            placeholder="Notification title (e.g. Weekend Offer)"
            placeholderTextColor="#94A3B8"
          />
          <TextInput
            style={[styles.reasonInput, { minHeight: 70, marginTop: 8 }]}
            value={broadcastBody}
            onChangeText={setBroadcastBody}
            placeholder="Write the message to push to phones..."
            placeholderTextColor="#94A3B8"
            multiline
          />

          {broadcastFeedback && (
            <Typography
              variant="xs"
              weight="semiBold"
              color={broadcastFeedback.type === 'error' ? '#DC2626' : '#16A34A'}
              style={{ marginTop: 8 }}
            >
              {broadcastFeedback.message}
            </Typography>
          )}

          <Button
            label={isBroadcasting ? 'Sending Push...' : 'Send Push Notification'}
            variant="primary"
            size="md"
            fullWidth
            disabled={isBroadcasting}
            onPress={handleSendBroadcast}
            style={{ marginTop: 12 }}
          />
        </Card>
          </>
        )}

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
  summaryRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: Spacing.md,
  },
  summaryBox: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: Radii.md,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    alignItems: 'center',
  },
  summaryBoxActive: {
    borderColor: Colors.primary,
    backgroundColor: Colors.mintLight,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.55)',
    justifyContent: 'flex-end',
  },
  modalSheet: {
    backgroundColor: Colors.white,
    borderTopLeftRadius: Radii.xl,
    borderTopRightRadius: Radii.xl,
    padding: Spacing.lg,
    maxHeight: '90%',
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: Spacing.md,
  },
  sectionLabel: {
    marginTop: Spacing.md,
    marginBottom: 6,
  },
  detailBox: {
    backgroundColor: Colors.surface,
    padding: Spacing.sm,
    borderRadius: Radii.md,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 3,
  },
  docCard: {
    backgroundColor: Colors.surface,
    padding: Spacing.sm,
    borderRadius: Radii.md,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 8,
  },
  docBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: Radii.sm,
  },
  reasonInput: {
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: Radii.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13,
    color: Colors.textPrimary,
    backgroundColor: Colors.white,
  },
});
