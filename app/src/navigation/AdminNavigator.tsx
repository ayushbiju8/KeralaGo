import React, { useState, useEffect, useCallback } from 'react';
import { View, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator, Alert, Modal, TextInput } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAuth } from '../hooks/useAuth';
import { Typography, Button, Badge, Card, Icon, ShimmerImage } from '../components/atoms';
import { Colors, Spacing, Radii, Shadows } from '../constants/theme';
import { fetchDriverKycList, reviewDriver, reviewDocument, readPrivateKycImage, type DriverKycReview } from '../services/kycService';
import { fetchSafetyQueue, transitionSafetyAlert, type SosAlert } from '../services/safetyService';

type KycFilter = 'PENDING' | 'ALL' | 'APPROVED' | 'REJECTED';

export default function AdminNavigator() {
  const { user, logout } = useAuth();
  const [filter, setFilter] = useState<KycFilter>('PENDING');
  const [drivers, setDrivers] = useState<DriverKycReview[]>([]);
  const [summary, setSummary] = useState<{ total: number; pending: number; approved: number; rejected: number }>({
    total: 0,
    pending: 0,
    approved: 0,
    rejected: 0,
  });
  const [selectedDriver, setSelectedDriver] = useState<DriverKycReview | null>(null);
  const [rejectionReason, setRejectionReason] = useState<string>('');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [busyDriverId, setBusyDriverId] = useState<string>('');
  const [busyDocId, setBusyDocId] = useState<string>('');
  const [issuerReference, setIssuerReference] = useState('');
  const [documentExpiry, setDocumentExpiry] = useState('');
  const [evidence, setEvidence] = useState<{ id: string; uri: string } | null>(null);
  const [reviewError, setReviewError] = useState('');
  const [kycError, setKycError] = useState('');
  const [queue, setQueue] = useState<SosAlert[] | null>(null);
  const [queueBusy, setQueueBusy] = useState(false);
  const [queueError, setQueueError] = useState('');
  const [queueSimulation, setQueueSimulation] = useState(false);
  const [operatorReason, setOperatorReason] = useState('');
  const refreshQueue = async (simulation: boolean) => {
    setQueueBusy(true); setQueueError(''); setQueue(null); setQueueSimulation(simulation); setOperatorReason('');
    try {
      const res = await fetchSafetyQueue(simulation);
      if (!res.fromDb || !res.data) throw new Error(res.error || 'Safety queue unavailable.');
      setQueue(res.data.alerts);
    } catch (err) {
      setQueueError(err instanceof Error ? err.message : 'Safety queue unavailable.');
    } finally { setQueueBusy(false); }
  };
  const operatorTransition = async (alert: SosAlert) => {
    if (operatorReason.trim().length < 5) { setQueueError('Enter the operator action and reason.'); return; }
    setQueueBusy(true); setQueueError('');
    try {
      const res = await transitionSafetyAlert(alert.id, alert.status === 'TRIGGERED' ? 'ACKNOWLEDGED' : 'RESOLVED', operatorReason.trim());
      if (!res.fromDb || !res.data?.success) throw new Error(res.error || 'Could not record action.');
      await refreshQueue(queueSimulation);
    } catch (err) { setQueueError(err instanceof Error ? err.message : 'Could not record action.'); }
    finally { setQueueBusy(false); }
  };
  const openEvidence = async (id: string) => {
    setBusyDocId(id); setEvidence(null); setReviewError(''); setIssuerReference(''); setDocumentExpiry('');
    try { setEvidence({ id, uri: await readPrivateKycImage(id) }); }
    catch (err) { setReviewError(err instanceof Error ? err.message : 'Could not read private evidence.'); }
    finally { setBusyDocId(''); }
  };

  const loadKycList = useCallback(async (activeFilter: KycFilter) => {
    setIsLoading(true); setKycError('');
    try {
      const res = await fetchDriverKycList(activeFilter);
      if (res.fromDb && res.data?.drivers) {
        setDrivers(res.data.drivers);
        if (res.data.summary) setSummary(res.data.summary);
        setSelectedDriver((prev) =>
          prev ? res.data!.drivers.find(item => item.driverId === prev.driverId) || null : null
        );
      } else { setKycError(res.error || 'Verification queue unavailable.'); }
    } catch {
      setKycError('Verification queue unavailable.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadKycList(filter);
  }, [filter, loadKycList]);

  const handleReviewDriver = async (driverId: string, action: 'APPROVE' | 'REJECT', reasonText?: string) => {
    setBusyDriverId(driverId);
    try {
      const reason = (reasonText || rejectionReason).trim();
      if (reason.length < 5) { Alert.alert('Reason required', 'Record the review decision and reason.'); return; }
      const res = await reviewDriver(driverId, action, reason);
      if (res.data?.success) {
        Alert.alert('Updated', res.data.message || `Driver ${action.toLowerCase()}d.`);
        setSelectedDriver(null); setEvidence(null);
        setRejectionReason('');
        loadKycList(filter);
      } else {
        Alert.alert('Error', res.error || 'Could not update driver status.');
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
      if (rejectionReason.trim().length < 5 || (action === 'APPROVE' &&
          (evidence?.id !== docId || issuerReference.trim().length < 5 || !documentExpiry.trim()))) {
        Alert.alert('Review evidence required', 'Inspect the file, independently validate with the issuer, and record the reference, expiry and reason.'); return;
      }
      const res = await reviewDocument(docId, action, rejectionReason.trim(), issuerReference.trim(), documentExpiry.trim());
      if (res.data?.success) {
        await loadKycList(filter);
      } else {
        Alert.alert('Error', res.error || 'Could not update document status.');
      }
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Document action failed.');
    } finally {
      setBusyDocId('');
    }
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
        </View>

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
                {user?.phone || 'Staff account'}
              </Typography>
              <Badge variant="success" label="Staff access • permission checked" size="sm" style={{ marginTop: Spacing.xs, alignSelf: 'flex-start' }} />
            </View>
          </View>

          <Typography variant="caption" color={Colors.textMuted} style={{ marginTop: Spacing.sm }}>Use the verified staff tools below for operations.</Typography>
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

          {kycError ? <Typography variant="caption" color={Colors.danger}>{kycError}</Typography> : null}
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
                  Identity: {d.aadhaarMasked} • DL: {d.licenseNumber}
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
                      setRejectionReason(''); setEvidence(null); setIssuerReference(''); setDocumentExpiry(''); setReviewError('');
                      setSelectedDriver(d);
                    }}
                  >
                    <Typography variant="xs" weight="bold" color={Colors.white}>
                      Inspect Details & Files
                    </Typography>
                  </TouchableOpacity>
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
          onRequestClose={() => { setSelectedDriver(null); setEvidence(null); }}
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
                <TouchableOpacity onPress={() => { setSelectedDriver(null); setEvidence(null); }} style={{ padding: 6 }}>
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
                  <Typography variant="caption" color={Colors.textPrimary}>Identity: {selectedDriver?.aadhaarMasked}</Typography>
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
                        Make & Model: {selectedDriver.vehicle.make} {selectedDriver.vehicle.model}
                      </Typography>
                      <Typography variant="caption" color={Colors.textPrimary}>
                        Category: {selectedDriver.vehicle.category} • Color: {selectedDriver.vehicle.color}
                      </Typography>
                    </View>
                  </>
                )}

                <Typography variant="xs" weight="bold" color={Colors.textMuted} style={styles.sectionLabel}>
                  APPLIED DOCUMENTS & FILES ({selectedDriver?.documents?.length || 0})
                </Typography>
                {(selectedDriver?.documents || []).map((doc) => (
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
                    {evidence && evidence.id === doc.id ? (
                      <>
                        <ShimmerImage source={{ uri: evidence.uri }} resizeMode="contain" style={{ width: '100%', height: 220 }} />
                        <Typography variant="caption" color={Colors.textSecondary}>
                          Only approve after checking the independent issuer record.
                        </Typography>
                        <TextInput style={styles.reasonInput} value={issuerReference} onChangeText={setIssuerReference}
                          placeholder="Independent issuer reference" accessibilityLabel="Issuer reference" />
                        <TextInput style={styles.reasonInput} value={documentExpiry} onChangeText={setDocumentExpiry}
                          placeholder="Verified valid until (YYYY-MM-DD)" accessibilityLabel="Document expiry" />
                      </>
                    ) : null}
                    {reviewError ? <Typography variant="caption" color={Colors.textSecondary}>{reviewError}</Typography> : null}
                    <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                      {doc.hasPrivateEvidence ? (
                        <TouchableOpacity
                          style={[styles.docBtn, { backgroundColor: '#E2E8F0' }]}
                          onPress={() => openEvidence(doc.id)}
                        >
                          <Typography variant="xs" weight="bold" color="#0F172A">Open File</Typography>
                        </TouchableOpacity>
                      ) : null}
                      <TouchableOpacity
                        style={[styles.docBtn, { backgroundColor: '#16A34A' }]}
                        disabled={busyDocId === doc.id || evidence?.id !== doc.id || doc.status !== 'PENDING'}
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
                  REVIEW DECISION REASON (REQUIRED)
                </Typography>
                <TextInput
                  style={styles.reasonInput}
                  value={rejectionReason}
                  onChangeText={setRejectionReason}
                  placeholderTextColor={Colors.placeholder}
                  placeholder="Issuer verification / decision reason"
                />
              </ScrollView>

              <View style={{ flexDirection: 'row', gap: 10, marginTop: Spacing.md }}>
                <TouchableOpacity
                  style={[styles.kycActionBtn, { backgroundColor: '#16A34A', paddingVertical: 12 }]}
                  disabled={busyDriverId === selectedDriver?.driverId || !selectedDriver?.canApprove}
                  onPress={() => { if (selectedDriver) handleReviewDriver(selectedDriver.driverId, 'APPROVE'); }}
                >
                  <Typography variant="body2" weight="bold" color={Colors.white}>
                    Approve Driver
                  </Typography>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.kycActionBtn, { backgroundColor: '#DC2626', paddingVertical: 12 }]}
                  disabled={busyDriverId === selectedDriver?.driverId}
                  onPress={() => { if (selectedDriver) handleReviewDriver(selectedDriver.driverId, 'REJECT', rejectionReason); }}
                >
                  <Typography variant="body2" weight="bold" color={Colors.white}>
                    Reject Driver
                  </Typography>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>

        <Card shadow="sm" radius="lg" style={styles.card}>
          <Typography variant="h4" weight="bold">Safety operator queue</Typography>
          <Typography variant="caption" color={Colors.textSecondary}>
            Requires designated operator permissions. An in-app record does not dispatch police or emergency contacts.
            Actual emergency assistance is through 112. Review and action require an operator.
          </Typography>
          <Button label="Load active alerts" disabled={queueBusy} loading={queueBusy && !queueSimulation}
            onPress={() => refreshQueue(false)} fullWidth style={{ marginTop: Spacing.md }} />
          <Button label="Load simulated alerts" variant="outline" disabled={queueBusy}
            onPress={() => refreshQueue(true)} fullWidth style={{ marginTop: Spacing.sm }} />
          {queueError ? <Typography variant="caption" color={Colors.danger}>{queueError}</Typography> : null}
          {queue !== null && queue.length === 0 ? (
            <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: Spacing.md }}>No unresolved alerts.</Typography>
          ) : null}
          {queue?.map(alert => (
            <View key={alert.id} style={styles.docCard}>
              <Badge label={alert.simulation ? 'SIMULATION' : alert.status} variant={alert.simulation ? 'neutral' : 'warning'} />
              <Typography variant="body2" weight="bold">{alert.message}</Typography>
              <Typography variant="caption">Location: {alert.latitude}, {alert.longitude} · accuracy {alert.accuracyMeters ?? 'unknown'} m</Typography>
              <Typography variant="caption" color={Colors.textSecondary}>{alert.createdAt}</Typography>
              <TextInput style={styles.reasonInput} value={operatorReason} onChangeText={setOperatorReason}
                accessibilityLabel="Safety operator action and reason" placeholder="Action taken and reason" />
              <Button label={alert.status === 'TRIGGERED' ? 'Acknowledge record' : 'Resolve record'}
                disabled={queueBusy || operatorReason.trim().length < 5} onPress={() => operatorTransition(alert)} />
            </View>
          ))}
          {queue !== null ? <Button label="Hide private alert records" variant="outline" onPress={() => setQueue(null)}
            fullWidth style={{ marginTop: Spacing.sm }} /> : null}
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
