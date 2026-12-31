import React, { useState, useEffect } from 'react';
import {
  View,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
  Modal,
  TextInput,
} from 'react-native';
import { apiGet } from '../../services/apiClient';
import { uploadPrivateKycDocument, type KycDocumentType } from '../../services/kycService';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  Typography,
  Card,
  Icon,
  Button,
  Badge,
  ShimmerImage,
} from '../../components/atoms';
import { InfoRow } from '../../components/molecules';
import {
  NavigationHeader,
  DriverRegistrationModal,
  DocumentVerificationRow,
} from '../../components/organisms';
import { useAuth } from '../../hooks/useAuth';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';

export interface DriverVehicleDetailsPageProps {
  onBack?: () => void;
}

const DriverVehicleDetailsPage: React.FC<DriverVehicleDetailsPageProps> = ({
  onBack,
}) => {
  const { isDriverRegistrationOpen, openDriverRegistration, closeDriverRegistration } = useAuth();
  const [vehicleData, setVehicleData] = useState<any>(null);
  const [complianceData, setComplianceData] = useState<any>(null);
  const [documents, setDocuments] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [documentsError, setDocumentsError] = useState<string | null>(null);

  const loadVehicleData = () => {
    setIsLoading(true);
    apiGet<any>('/driver/vehicle/', null).then((res) => {
      if (res.data && res.data.vehicle) {
        setVehicleData(res.data.vehicle);
        setComplianceData(res.data.compliance);
      } else {
        setVehicleData(null);
        setComplianceData(null);
      }
      setIsLoading(false);
    }).catch(() => {
      setVehicleData(null);
      setIsLoading(false);
    });
  };

  const loadDocuments = () => {
    setDocumentsError(null);
    apiGet<any[]>('/driver/documents/', []).then((res) => {
      if (res.fromDb && res.data) setDocuments(res.data);
      else { setDocuments([]); setDocumentsError(res.error || 'Could not load document status.'); }
    }).catch(() => { setDocuments([]); setDocumentsError('Could not load document status.'); });
  };

  useEffect(() => {
    let isMounted = true;
    Promise.all([
      apiGet<any>('/driver/vehicle/', null),
      apiGet<any[]>('/driver/documents/', []),
    ]).then(([vehRes, docRes]) => {
      if (isMounted) {
        if (vehRes.data && vehRes.data.vehicle) {
          setVehicleData(vehRes.data.vehicle);
          setComplianceData(vehRes.data.compliance);
        } else {
          setVehicleData(null);
          setComplianceData(null);
        }
        if (docRes.fromDb && docRes.data) {
          setDocuments(docRes.data);
        } else if (vehRes.data?.vehicle) {
          setDocumentsError(docRes.error || 'Could not load document status.');
        }
        setIsLoading(false);
      }
    }).catch(() => {
      if (isMounted) {
        setVehicleData(null);
        setIsLoading(false);
      }
    });
    return () => { isMounted = false; };
  }, []);

  const [uploadType, setUploadType] = useState<KycDocumentType | null>(null);
  const [uploadReference, setUploadReference] = useState('');
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const handleUploadDocument = (docType: KycDocumentType) => {
    setUploadReference(docType === 'RC' ? vehicleData?.plate || '' : '');
    setUploadError('');
    setUploadType(docType);
  };
  const submitUpload = async () => {
    if (!uploadType || uploadBusy || !uploadReference.trim()) return;
    setUploadBusy(true);
    setUploadError('');
    try {
      const result = await uploadPrivateKycDocument(uploadType, uploadReference.trim());
      if (result) {
        setUploadType(null);
        setUploadReference('');
        Alert.alert('Submitted', 'Private evidence received. Your driver approval requires independent review.');
        loadDocuments();
        loadVehicleData();
      }
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : 'Upload could not be completed. Retry.');
    } finally {
      setUploadBusy(false);
    }
  };

  const handleEditPress = () => {
    openDriverRegistration();
  };

  const handleOpenKycUpload = () => {
    Alert.alert(
      'Driver KYC Verification',
      'Select document to upload or update:',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Alternative identity proof', onPress: () => handleUploadDocument('IDENTITY') },
        { text: 'Driving License', onPress: () => handleUploadDocument('DRIVING_LICENSE') },
        { text: 'Vehicle RC Book', onPress: () => handleUploadDocument('RC') },
        { text: 'Commercial Insurance', onPress: () => handleUploadDocument('INSURANCE') },
        { text: 'Pollution Certificate (PUC)', onPress: () => handleUploadDocument('POLICE_CLEARANCE') },
      ]
    );
  };

  return (
    <View style={styles.root}>
      <SafeAreaView edges={['top']} style={styles.safeHeaderArea}>
        <NavigationHeader
          title="Vehicle Details"
          showBack={true}
          onBack={onBack}
          rightActions={
            <TouchableOpacity onPress={handleEditPress} activeOpacity={0.7} style={styles.editBtn}>
              <Typography variant="body2" weight="bold" color={Colors.primary}>
                {vehicleData ? 'Edit Details' : 'Register'}
              </Typography>
            </TouchableOpacity>
          }
        />
      </SafeAreaView>

      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
      >
        {isLoading ? (
          <View style={{ paddingVertical: 60, alignItems: 'center' }}>
            <ActivityIndicator size="large" color={Colors.primary} />
            <Typography variant="body2" color={Colors.textMuted} style={{ marginTop: 12 }}>
              Loading vehicle details from backend...
            </Typography>
          </View>
        ) : !vehicleData ? (
          <View style={{ paddingVertical: 60, alignItems: 'center', paddingHorizontal: 24 }}>
            <Icon library="Ionicons" name="car-outline" size={54} color={Colors.textMuted} />
            <Typography variant="h3" weight="bold" color={Colors.textPrimary} style={{ marginTop: 16 }}>
              No Vehicle Registered
            </Typography>
            <Typography variant="body2" color={Colors.textMuted} align="center" style={{ marginTop: 8, lineHeight: 20 }}>
              You do not have any registered vehicle under this account. Please upload your RC and vehicle documents to become a registered partner.
            </Typography>
            <TouchableOpacity
              onPress={openDriverRegistration}
              style={{
                marginTop: 24,
                backgroundColor: Colors.primary,
                paddingVertical: 12,
                paddingHorizontal: 24,
                borderRadius: 8,
              }}
            >
              <Typography variant="body2" weight="bold" color={Colors.white}>
                Register a Vehicle
              </Typography>
            </TouchableOpacity>
          </View>
        ) : (
          <>
            {/* ── Top Vehicle Showcase ── */}
            <View style={styles.vehicleShowcase}>
              <View style={styles.vehicleBadgeWrap}>
                <Icon library="Ionicons" name="car-sport" size={32} color={Colors.primary} />
              </View>
              <Typography variant="h2" weight="bold" color={Colors.textPrimary} align="center" style={styles.vehicleName}>
                {vehicleData.make} {vehicleData.model}
              </Typography>
              <View style={styles.plateTag}>
                <Typography variant="body2" weight="bold" color="#0F4A2B">
                  {vehicleData.plate}
                </Typography>
              </View>
            </View>

            {/* ── Specifications & Legal Verification Status Card with InfoRow ── */}
            <Card style={styles.detailsCard}>
              <InfoRow label="Vehicle Category" value={vehicleData.category || 'Standard Taxi / Auto'} rightContent="text" />
              <InfoRow label="Make & Brand" value={vehicleData.make} rightContent="text" />
              <InfoRow label="Model" value={vehicleData.model} rightContent="text" />
              <InfoRow label="Color" value={vehicleData.color} rightContent="text" />
              <InfoRow
                label="Registration Number"
                value={vehicleData.plate}
                rightContent="text"
                valueColor={Colors.textPrimary}
              />
              <InfoRow label="Year of Manufacture" value={String(vehicleData.year || '2022')} rightContent="text" />
              <InfoRow label="Seating Capacity" value={`${vehicleData.seatingCapacity || 4} Passengers`} rightContent="text" />
              <InfoRow
                label="RC Status"
                rightNode={
                  <Badge variant={complianceData?.rcStatus === 'VERIFIED' ? 'success' : 'warning'}
                    label={complianceData?.rcStatus === 'VERIFIED' ? 'Verified' : 'Review required'}
                    size="sm" />
                }
              />
              <InfoRow
                label="Insurance Status"
                rightNode={
                  <Badge variant={complianceData?.insuranceStatus === 'VERIFIED' ? 'success' : 'warning'}
                    label={complianceData?.insuranceStatus === 'VERIFIED' ? 'Verified' : 'Review required'}
                    size="sm" />
                }
              />
              <InfoRow
                label="Pollution (PUC) Status"
                rightNode={
                  <Badge variant={complianceData?.pollutionStatus === 'VERIFIED' ? 'success' : 'warning'}
                    label={complianceData?.pollutionStatus === 'VERIFIED' ? 'Verified' : 'Review required'}
                    size="sm" />
                }
                showDivider={false}
              />
            </Card>

            <View style={{ marginHorizontal: Spacing.base, marginTop: 16 }}>
              <Button
                label="Resubmit Vehicle Application"
                variant="primary"
                size="md"
                fullWidth
                onPress={handleEditPress}
              />
            </View>

            {/* ── KYC Compliance Documents Section ── */}
            <View style={{ paddingHorizontal: Spacing.base, marginTop: Spacing.lg, marginBottom: Spacing.sm }}>
              <Typography variant="body1" weight="bold" color={Colors.textPrimary}>
                KYC & Compliance Documents
              </Typography>
              <Typography variant="caption" color={Colors.textSecondary}>
                Private documents • verification required before activation
              </Typography>
            </View>

            <Card style={styles.detailsCard}>
              {documentsError ? (
                <>
                  <Typography variant="caption" color={Colors.danger}>{documentsError}</Typography>
                  <Button label="Retry" variant="outline" onPress={loadDocuments} />
                </>
              ) : documents.length > 0 ? (
                documents.filter(doc => doc.type !== 'AADHAAR').map((doc, idx, visibleDocs) => (
                  <TouchableOpacity
                    key={doc.type || idx}
                    activeOpacity={0.8}
                    onPress={() => handleUploadDocument(doc.type)}
                  >
                    <DocumentVerificationRow
                      label={doc.title}
                      status={doc.status === 'APPROVED' ? 'verified' : (doc.status === 'REJECTED' || doc.status === 'EXPIRED' ? 'rejected' : 'pending')}
                      showDivider={idx < visibleDocs.length - 1}
                    />
                  </TouchableOpacity>
                ))
              ) : (
                <View style={{ paddingVertical: 18, alignItems: 'center' }}>
                  <Typography variant="caption" color={Colors.textMuted}>
                    No documents uploaded yet. Tap below to upload.
                  </Typography>
                  <Button
                    label="Upload KYC Documents"
                    variant="outline"
                    size="sm"
                    onPress={handleOpenKycUpload}
                    style={{ marginTop: 10 }}
                  />
                </View>
              )}
            </Card>
          </>
        )}
      </ScrollView>

      <Modal visible={uploadType !== null} transparent animationType="fade"
        onRequestClose={() => { if (!uploadBusy) setUploadType(null); }}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Typography variant="h3" weight="bold">Private document submission</Typography>
            <Typography variant="body2" color={Colors.textSecondary} style={{ marginVertical: Spacing.md }}>
              Select a JPEG/PNG under 1.5 MB. By continuing you consent to private review by authorized staff
              and up to 30 days of encrypted evidence retention. Use alternative identity proof, not Aadhaar.
              A replacement returns your application to pending.
            </Typography>
            <TextInput style={styles.modalInput} value={uploadReference} onChangeText={setUploadReference}
              placeholder={uploadType === 'IDENTITY' ? 'Last 4 characters only' : 'Document reference'}
              accessibilityLabel="Document reference" maxLength={uploadType === 'IDENTITY' ? 4 : 100}
              editable={!uploadBusy} autoCapitalize="characters" />
            {uploadError ? <Typography variant="caption" color={Colors.danger}>{uploadError}</Typography> : null}
            <Button label="Consent and choose image" loading={uploadBusy} disabled={!uploadReference.trim() || uploadBusy}
              onPress={submitUpload} fullWidth style={{ marginTop: Spacing.md }} />
            <Button label="Cancel" variant="outline" disabled={uploadBusy} onPress={() => setUploadType(null)}
              fullWidth style={{ marginTop: Spacing.sm }} />
          </View>
        </View>
      </Modal>

      {/* ── Driver / Vehicle Registration Modal ── */}
      <DriverRegistrationModal
        visible={isDriverRegistrationOpen}
        onClose={closeDriverRegistration}
        onSuccess={() => { loadVehicleData(); loadDocuments(); }}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#F8FAF8',
  },
  safeHeaderArea: {
    backgroundColor: Colors.white,
  },
  editBtn: {
    paddingHorizontal: Spacing.xs,
    paddingVertical: 2,
  },
  scrollContent: {
    paddingBottom: Spacing['3xl'],
  },

  // ── Top Vehicle Showcase ──
  vehicleShowcase: {
    alignItems: 'center',
    paddingVertical: Spacing.xl,
    paddingHorizontal: Spacing.base,
  },
  vehicleBadgeWrap: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: '#DCFCE7',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  vehicleName: {
    marginBottom: 6,
  },
  plateTag: {
    backgroundColor: '#ECFDF5',
    borderWidth: 1.5,
    borderColor: '#0F4A2B',
    paddingHorizontal: 14,
    paddingVertical: 4,
    borderRadius: 8,
  },

  // ── Details Card ──
  detailsCard: {
    backgroundColor: Colors.white,
    marginHorizontal: Spacing.base,
    borderRadius: Radii.xl,
    paddingHorizontal: Spacing.base,
    borderWidth: 1,
    borderColor: '#EFF3F0',
    ...Shadows.sm,
  },
  verifiedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#DCFCE7',
    paddingHorizontal: Spacing.sm,
    paddingVertical: 3,
    borderRadius: Radii.full,
  },

  // ── Modal Styles ──
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: Spacing.base,
  },
  modalCard: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: '#FFFFFF',
    borderRadius: 24,
    padding: 20,
    ...Shadows.lg,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 16,
  },
  inputLabel: {
    letterSpacing: 0.5,
    marginBottom: 6,
  },
  modalInput: {
    borderWidth: 1.5,
    borderColor: '#E2E8F0',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 14,
    color: '#0F172A',
    backgroundColor: '#FFFFFF',
  },
});

export default DriverVehicleDetailsPage;
