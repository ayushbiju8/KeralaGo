import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Alert,
  Modal,
  TextInput,
  Switch,
  Platform,
  ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTheme } from '../../features/theme';
import { useAuth } from '../../hooks/useAuth';
import {
  Typography,
  Card,
  Avatar,
  Divider,
  Icon,
  Badge,
  Button,
} from '../../components/atoms';
import { InfoRow } from '../../components/molecules';
import {
  NavigationHeader,
  BottomTabBar,
  TabItem,
  ActionConfirmModal,
  ActionConfirmVariant,
  ProfilePhotoModal,
} from '../../components/organisms';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';
import { apiGet, apiPatch, apiPost } from '../../services/apiClient';
import { pickAndUploadImage } from '../../services/mediaUploadService';

export interface DriverProfilePageProps {
  onBack?: () => void;
  onNavigateVehicleDetails?: () => void;
  activeTab?: string;
  onTabPress?: (id: string) => void;
  tabs?: TabItem[];
}

interface DriverDocumentItem {
  id: string;
  type: string;
  title: string;
  number: string;
  status: string;
  updatedAt: string;
}

const DRIVER_BANKS = [
  'State Bank of India (SBI)',
  'Federal Bank',
  'HDFC Bank',
  'Canara Bank',
  'South Indian Bank',
  'Kerala Gramin Bank',
];

const NAVIGATION_PROVIDERS = ['Google Maps', 'Apple Maps', 'Waze'];

const DriverProfilePage: React.FC<DriverProfilePageProps> = ({
  onBack,
  onNavigateVehicleDetails,
  activeTab = 'profile',
  onTabPress = () => {},
  tabs = [],
}) => {
  const { user, canSwitchRole, toggleRole, registerCustomerAccount, refreshProfile, logout, deleteAccount } = useAuth();
  const { isDark, colors, toggleDarkMode } = useTheme();

  // ── Driver Profile Data ──
  const [driverData, setDriverData] = useState<any>(null);
  const [documents, setDocuments] = useState<DriverDocumentItem[]>([]);
  const [isLoadingProfile, setIsLoadingProfile] = useState<boolean>(true);

  // ── Modal Visibility States ──
  const [personalModalVisible, setPersonalModalVisible] = useState<boolean>(false);
  const [documentsModalVisible, setDocumentsModalVisible] = useState<boolean>(false);
  const [bankModalVisible, setBankModalVisible] = useState<boolean>(false);
  const [supportModalVisible, setSupportModalVisible] = useState<boolean>(false);
  const [customerRegModalVisible, setCustomerRegModalVisible] = useState<boolean>(false);
  const [custName, setCustName] = useState<string>(user?.name || '');
  const [custEmail, setCustEmail] = useState<string>(user?.email || '');
  const [custGender, setCustGender] = useState<'MALE' | 'FEMALE' | 'OTHER'>(user?.gender || 'MALE');
  const [custPayment, setCustPayment] = useState<'UPI' | 'CASH'>('UPI');
  const [isRegisteringCustomer, setIsRegisteringCustomer] = useState<boolean>(false);
  const [uploadedAvatarUrl, setUploadedAvatarUrl] = useState<string | null>(null);
  const [photoModalVisible, setPhotoModalVisible] = useState<boolean>(false);
  const [isPhotoBusy, setIsPhotoBusy] = useState<boolean>(false);
  const [servicesModalVisible, setServicesModalVisible] = useState<boolean>(false);
  const [showAddServiceForm, setShowAddServiceForm] = useState<boolean>(false);
  const [newSvcCategory, setNewSvcCategory] = useState<string>('bike');
  const [newSvcPlate, setNewSvcPlate] = useState<string>('');
  const [newSvcMake, setNewSvcMake] = useState<string>('');
  const [newSvcModel, setNewSvcModel] = useState<string>('');
  const [newSvcColor, setNewSvcColor] = useState<string>('');
  const [isServiceBusy, setIsServiceBusy] = useState<boolean>(false);
  const [confirmModal, setConfirmModal] = useState<{
    visible: boolean;
    variant: ActionConfirmVariant;
    iconName?: string;
    title: string;
    message: string;
    confirmLabel?: string;
    cancelLabel?: string | null;
    loading?: boolean;
    onConfirm: () => void | Promise<void>;
  }>({
    visible: false,
    variant: 'info',
    title: '',
    message: '',
    onConfirm: () => {},
  });
  const closeConfirmModal = () => setConfirmModal((prev) => ({ ...prev, visible: false, loading: false }));

  // ── Personal Details Form State ──
  const [nameInput, setNameInput] = useState<string>(user?.name || '');
  const [emailInput, setEmailInput] = useState<string>(user?.email || '');
  const [licenseInput, setLicenseInput] = useState<string>('');
  const [navProvider, setNavProvider] = useState<string>('Google Maps');
  const [autoAccept, setAutoAccept] = useState<boolean>(false);
  const [isSavingPersonal, setIsSavingPersonal] = useState<boolean>(false);

  // ── Bank Payout Details Form State ──
  const [bankName, setBankName] = useState<string>('State Bank of India (SBI)');
  const [bankHolder, setBankHolder] = useState<string>('');
  const [bankAccount, setBankAccount] = useState<string>('');
  const [bankIfsc, setBankIfsc] = useState<string>('');
  const [isSavingBank, setIsSavingBank] = useState<boolean>(false);

  // Fetch full driver profile from backend
  const loadDriverProfile = useCallback(async () => {
    setIsLoadingProfile(true);
    try {
      const res = await apiGet<any>('/driver/profile/', null);
      if (res.data) {
        setDriverData(res.data);
        const d = res.data.driver;
        if (d) {
          setNameInput(d.name || user?.name || '');
          setEmailInput(d.email || user?.email || '');
          setLicenseInput(d.licenseNumber || '');
          setNavProvider(d.navigationProvider || 'Google Maps');
          setAutoAccept(!!d.autoAcceptRides);
          setBankHolder(d.bankAccountHolder || d.name || '');
          setBankAccount(d.bankAccountNumber || '');
          setBankIfsc(d.bankIfsc || '');
        }
        if (res.data.documents) {
          setDocuments(res.data.documents);
        }
      }
    } catch {
      // Keep existing data
    } finally {
      setIsLoadingProfile(false);
    }
  }, [user]);

  useEffect(() => {
    loadDriverProfile();
  }, [loadDriverProfile]);

  // Save Personal Details
  const handleSavePersonal = async () => {
    if (!nameInput.trim()) {
      Alert.alert('Required', 'Please enter your name.');
      return;
    }
    setIsSavingPersonal(true);
    try {
      await apiPatch('/driver/profile/update/', {
        name: nameInput.trim(),
        email: emailInput.trim(),
        licenseNumber: licenseInput.trim(),
        navigationProvider: navProvider,
        autoAcceptRides: autoAccept,
      });
      if (refreshProfile) await refreshProfile();
      await loadDriverProfile();
      setPersonalModalVisible(false);
      Alert.alert('Success', 'Personal information updated successfully.');
    } catch (err: any) {
      Alert.alert('Error', err.message || 'Could not update personal details.');
    } finally {
      setIsSavingPersonal(false);
    }
  };

  // Save Bank Details
  const handleSaveBank = async () => {
    if (!bankAccount.trim() || !bankIfsc.trim() || !bankHolder.trim()) {
      Alert.alert('Required Fields', 'Please enter account holder name, account number, and IFSC code.');
      return;
    }
    setIsSavingBank(true);
    try {
      await apiPatch('/driver/profile/update/', {
        bankAccountHolder: bankHolder.trim(),
        bankAccountNumber: bankAccount.trim(),
        bankIfsc: bankIfsc.trim().toUpperCase(),
      });
      await loadDriverProfile();
      setBankModalVisible(false);
      Alert.alert('Success', 'Bank payout details updated successfully.');
    } catch (err: any) {
      Alert.alert('Error', err.message || 'Could not update bank details.');
    } finally {
      setIsSavingBank(false);
    }
  };

  const handleLogout = () => {
    setConfirmModal({
      visible: true,
      variant: 'warning',
      iconName: 'log-out-outline',
      title: 'Log Out',
      message: 'Are you sure you want to log out of KeralaGo Driver?',
      confirmLabel: 'Log Out',
      cancelLabel: 'Cancel',
      onConfirm: () => {
        closeConfirmModal();
        logout();
      },
    });
  };

  const handleDeleteAccount = () => {
    setConfirmModal({
      visible: true,
      variant: 'danger',
      iconName: 'trash-outline',
      title: 'Delete Account',
      message: 'Permanently delete your KeralaGO Driver account? This cannot be undone.',
      confirmLabel: 'Delete Forever',
      cancelLabel: 'Cancel',
      onConfirm: async () => {
        setConfirmModal((prev) => ({ ...prev, loading: true }));
        const res = await deleteAccount();
        if (!res.success) {
          setConfirmModal({
            visible: true,
            variant: 'danger',
            iconName: 'alert-circle-outline',
            title: 'Cannot Delete Account',
            message: res.message || 'Please try again.',
            confirmLabel: 'OK',
            cancelLabel: null,
            loading: false,
            onConfirm: closeConfirmModal,
          });
        } else {
          closeConfirmModal();
        }
      },
    });
  };

  const driverInfo = driverData?.driver;
  const resolvedAvatarUri =
    uploadedAvatarUrl === '' ? null : (uploadedAvatarUrl || driverInfo?.avatar || user?.avatar || null);

  const handleUploadAvatar = async () => {
    setIsPhotoBusy(true);
    try {
      const up = await pickAndUploadImage({
        folder: 'keralago/avatars',
        allowsEditing: true,
        aspect: [1, 1],
      });
      if (up.cancelled) return;
      if (!up.success || !up.url) {
        setConfirmModal({
          visible: true,
          variant: 'danger',
          iconName: 'alert-circle-outline',
          title: 'Photo Upload Failed',
          message: up.error || 'Could not upload profile photo.',
          confirmLabel: 'OK',
          cancelLabel: null,
          onConfirm: closeConfirmModal,
        });
        return;
      }
      setUploadedAvatarUrl(up.url);
      const saveRes = await apiPatch<any>('/driver/profile/update/', { avatar: up.url });
      if (saveRes.error || !saveRes.data?.success) {
        setConfirmModal({
          visible: true,
          variant: 'danger',
          iconName: 'alert-circle-outline',
          title: 'Could Not Save Photo',
          message: saveRes.error || 'Image uploaded to Cloudinary, but failed to save to your driver profile.',
          confirmLabel: 'OK',
          cancelLabel: null,
          onConfirm: closeConfirmModal,
        });
        return;
      }
      await Promise.all([loadDriverProfile(), refreshProfile()]);
      setPhotoModalVisible(false);
      setConfirmModal({
        visible: true,
        variant: 'success',
        iconName: 'checkmark-circle-outline',
        title: 'Profile Photo Updated',
        message: 'Your driver profile photo has been uploaded and saved.',
        confirmLabel: 'Done',
        cancelLabel: null,
        onConfirm: closeConfirmModal,
      });
    } finally {
      setIsPhotoBusy(false);
    }
  };

  const handleDeleteAvatar = async () => {
    setIsPhotoBusy(true);
    try {
      setUploadedAvatarUrl('');
      const saveRes = await apiPatch<any>('/driver/profile/update/', { avatar: '' });
      if (saveRes.error || !saveRes.data?.success) {
        setConfirmModal({
          visible: true,
          variant: 'danger',
          iconName: 'alert-circle-outline',
          title: 'Could Not Delete Photo',
          message: saveRes.error || 'Failed to remove driver profile photo.',
          confirmLabel: 'OK',
          cancelLabel: null,
          onConfirm: closeConfirmModal,
        });
        return;
      }
      await Promise.all([loadDriverProfile(), refreshProfile()]);
      setPhotoModalVisible(false);
      setConfirmModal({
        visible: true,
        variant: 'success',
        iconName: 'checkmark-circle-outline',
        title: 'Profile Photo Removed',
        message: 'Your driver profile photo has been deleted.',
        confirmLabel: 'Done',
        cancelLabel: null,
        onConfirm: closeConfirmModal,
      });
    } finally {
      setIsPhotoBusy(false);
    }
  };
  const vehicleInfo = driverData?.vehicle;
  const driverVehicles: any[] = driverData?.vehicles || [];
  const availableCategories: any[] = driverData?.availableCategories?.length
    ? driverData.availableCategories
    : [
        { code: 'bike', name: 'KeralaGO Bike', capacity: 1 },
        { code: 'auto', name: 'Kerala Auto', capacity: 3 },
        { code: 'ride', name: 'KeralaGO Ride', capacity: 4 },
        { code: 'pink', name: 'Pink Ride (Women)', capacity: 4, isWomensOnly: true },
        { code: 'share', name: 'Share Taxi', capacity: 4 },
        { code: 'package', name: 'Package Delivery', capacity: 1 },
      ];

  const handleSwitchService = async (vehicleId: string) => {
    if (isServiceBusy) return;
    setIsServiceBusy(true);
    try {
      const res = await apiPost<any>('/driver/vehicles/switch/', { vehicle_id: vehicleId });
      if (res.data?.success) {
        await loadDriverProfile();
        setConfirmModal({
          visible: true,
          variant: 'success',
          iconName: 'checkmark-circle-outline',
          title: 'Service Switched',
          message: res.data.message || 'Your active ride service has been updated.',
          confirmLabel: 'OK',
          cancelLabel: null,
          onConfirm: closeConfirmModal,
        });
      } else {
        setConfirmModal({
          visible: true,
          variant: 'danger',
          iconName: 'alert-circle-outline',
          title: 'Cannot Switch Service',
          message: res.data?.error || res.error || 'Could not switch service.',
          confirmLabel: 'OK',
          cancelLabel: null,
          onConfirm: closeConfirmModal,
        });
      }
    } finally {
      setIsServiceBusy(false);
    }
  };

  const handleAddService = async () => {
    if (!newSvcPlate.trim() || !newSvcMake.trim() || !newSvcModel.trim()) {
      setConfirmModal({
        visible: true,
        variant: 'warning',
        iconName: 'alert-circle-outline',
        title: 'Required Fields',
        message: 'Please enter registration number, make, and model.',
        confirmLabel: 'OK',
        cancelLabel: null,
        onConfirm: closeConfirmModal,
      });
      return;
    }
    setIsServiceBusy(true);
    try {
      const res = await apiPost<any>('/driver/vehicles/add/', {
        vehicle_category_code: newSvcCategory,
        registration_number: newSvcPlate.trim().toUpperCase(),
        make: newSvcMake.trim(),
        model: newSvcModel.trim(),
        color: newSvcColor.trim() || 'Standard',
        set_active: true,
      });
      if (res.data?.success) {
        setShowAddServiceForm(false);
        setNewSvcPlate('');
        setNewSvcMake('');
        setNewSvcModel('');
        setNewSvcColor('');
        await loadDriverProfile();
        setConfirmModal({
          visible: true,
          variant: 'success',
          iconName: 'checkmark-circle-outline',
          title: 'Service Added & Activated',
          message: res.data.message || 'You will now receive requests for this service.',
          confirmLabel: 'Done',
          cancelLabel: null,
          onConfirm: closeConfirmModal,
        });
      } else {
        setConfirmModal({
          visible: true,
          variant: 'danger',
          iconName: 'alert-circle-outline',
          title: 'Could Not Add Service',
          message: res.data?.error || res.error || 'Please check your vehicle details.',
          confirmLabel: 'OK',
          cancelLabel: null,
          onConfirm: closeConfirmModal,
        });
      }
    } finally {
      setIsServiceBusy(false);
    }
  };

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <SafeAreaView edges={['top']} style={[styles.safeHeaderArea, { backgroundColor: colors.surface }]}>
        <NavigationHeader
          title="Profile"
          showBack={true}
          onBack={onBack}
        />
      </SafeAreaView>

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollContent}>
        {/* ── Driver Header: Avatar, Name, Rating ── */}
        <View style={[styles.profileHeader, { backgroundColor: colors.surface, borderBottomColor: colors.border }]}>
          <TouchableOpacity onPress={() => setPhotoModalVisible(true)} activeOpacity={0.8} style={{ position: 'relative' }}>
            <Avatar
              key={resolvedAvatarUri || 'initials'}
              name={driverInfo?.name || user?.name || 'Driver Partner'}
              src={resolvedAvatarUri}
              size="xl"
              online={driverInfo?.isOnline ?? user?.isOnline ?? false}
              style={styles.avatar}
            />
            <View
              style={{
                position: 'absolute',
                right: 4,
                bottom: 12,
                width: 26,
                height: 26,
                borderRadius: 13,
                backgroundColor: colors.primary,
                alignItems: 'center',
                justifyContent: 'center',
                borderWidth: 2,
                borderColor: colors.surface,
              }}
            >
              <Icon library="Ionicons" name="camera" size={13} color="#FFFFFF" />
            </View>
          </TouchableOpacity>

          <View style={styles.nameRow}>
            <Typography variant="h3" weight="bold" color={colors.textPrimary}>
              {driverInfo?.name || user?.name || 'Driver Partner'}
            </Typography>
          </View>

          <View style={styles.ratingRow}>
            <Typography variant="body2" weight="bold" color={colors.textPrimary}>
              {driverInfo?.rating ? Number(driverInfo.rating).toFixed(1) : (user?.rating ? Number(user.rating).toFixed(1) : 'No rating yet')}
            </Typography>
            {(driverInfo?.rating || user?.rating) && (
              <Icon library="Ionicons" name="star" size={15} color="#EAB308" style={{ marginHorizontal: 3 }} />
            )}
            <Typography variant="caption" color={colors.textSecondary}>
              ({driverInfo?.totalTrips ?? user?.totalRides ?? 0} trips)
            </Typography>
          </View>
        </View>

        {/* ── Dark Mode Toggle (Just below Driver Name Banner) ── */}
        <Card bordered style={{ marginHorizontal: Spacing.base, marginTop: Spacing.md, marginBottom: Spacing.xs }}>
          <InfoRow
            iconName="moon-outline"
            iconColor={colors.primary}
            label="Dark Mode"
            rightContent="switch"
            switchValue={isDark}
            onSwitchChange={toggleDarkMode}
            onPress={toggleDarkMode}
            showDivider={false}
          />
        </Card>

        {/* ── 3-Column Stats Card ── */}
        <Card style={styles.statsCard}>
          <View style={styles.statsCol}>
            <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
              {driverInfo?.totalTrips ?? user?.totalRides ?? 0}
            </Typography>
            <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
              Total Trips
            </Typography>
          </View>

          <Divider orientation="vertical" style={styles.statsDivider} />

          <View style={styles.statsCol}>
            <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
              {driverInfo?.rating ? Number(driverInfo.rating).toFixed(1) : (user?.rating ? Number(user.rating).toFixed(1) : '—')}
            </Typography>
            <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
              Rating
            </Typography>
          </View>

          <Divider orientation="vertical" style={styles.statsDivider} />

          <View style={styles.statsCol}>
            <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
              Partner
            </Typography>
            <Typography variant="caption" color={Colors.textSecondary} style={{ marginTop: 2 }}>
              Status
            </Typography>
          </View>
        </Card>

        {/* ── Switch to Passenger Mode (dual-role) OR Register as Customer (driver-only) ── */}
        {canSwitchRole ? (
          <TouchableOpacity style={styles.switchRiderCard} onPress={toggleRole} activeOpacity={0.8}>
            <View style={styles.switchRiderLeft}>
              <View style={styles.switchRiderIconBadge}>
                <Icon library="Ionicons" name="person" size={20} color="#0F4A2B" />
              </View>
              <View style={{ marginLeft: 12, flex: 1 }}>
                <Typography variant="body1" weight="bold" color="#0F172A">
                  Switch to Passenger Mode
                </Typography>
                <Typography variant="xs" color={Colors.textSecondary}>
                  Book rides as a passenger using this account
                </Typography>
              </View>
            </View>
            <View style={styles.switchRiderBtnPill}>
              <Typography variant="xs" weight="bold" color="#0F4A2B">
                Switch →
              </Typography>
            </View>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            style={styles.switchRiderCard}
            onPress={() => setCustomerRegModalVisible(true)}
            activeOpacity={0.8}
          >
            <View style={styles.switchRiderLeft}>
              <View style={styles.switchRiderIconBadge}>
                <Icon library="Ionicons" name="person-add" size={20} color="#0F4A2B" />
              </View>
              <View style={{ marginLeft: 12, flex: 1 }}>
                <Typography variant="body1" weight="bold" color="#0F172A">
                  Become a Customer Too
                </Typography>
                <Typography variant="xs" color={Colors.textSecondary}>
                  Register passenger details to book rides on this account
                </Typography>
              </View>
            </View>
            <View style={styles.switchRiderBtnPill}>
              <Typography variant="xs" weight="bold" color="#0F4A2B">
                Register →
              </Typography>
            </View>
          </TouchableOpacity>
        )}

        {/* ── Menu List with Real Database Integrations ── */}
        <Card style={styles.menuCard}>
          <InfoRow
            iconName="id-card-outline"
            label="Personal Information"
            value={driverInfo?.licenseNumber ? `License: ${driverInfo.licenseNumber}` : undefined}
            rightContent="chevron"
            onPress={() => setPersonalModalVisible(true)}
          />
          <InfoRow
            iconName="swap-horizontal-outline"
            label="My Services & Vehicles"
            value={
              vehicleInfo
                ? `Active: ${vehicleInfo.category}${driverVehicles.length > 1 ? ` (${driverVehicles.length} total)` : ''}`
                : 'Add & Switch Services'
            }
            rightContent="chevron"
            onPress={() => {
              setShowAddServiceForm(false);
              setServicesModalVisible(true);
            }}
          />
          <InfoRow
            iconName="car-outline"
            label="Vehicle Details"
            value={vehicleInfo ? `${vehicleInfo.plate} • ${vehicleInfo.make} ${vehicleInfo.model}` : 'Register Vehicle'}
            rightContent="chevron"
            onPress={onNavigateVehicleDetails}
          />
          <InfoRow
            iconName="document-text-outline"
            label="Compliance & Documents"
            rightNode={
              <View style={styles.badgeChevronWrap}>
                <Badge
                  variant="success"
                  label={documents.length > 0 ? `${documents.length} Verified` : 'Verified'}
                  size="sm"
                  style={{ marginRight: Spacing.xs }}
                />
                <Icon library="Ionicons" name="chevron-forward" size="sm" color={Colors.textMuted} />
              </View>
            }
            onPress={() => setDocumentsModalVisible(true)}
          />
          <InfoRow
            iconName="business-outline"
            label="Bank Account & Payouts"
            value={
              driverInfo?.bankAccountNumber
                ? `•••• ${driverInfo.bankAccountNumber.slice(-4)} (${driverInfo.bankIfsc})`
                : 'Link Bank Account'
            }
            rightContent="chevron"
            onPress={() => setBankModalVisible(true)}
          />
          <InfoRow
            iconName="help-circle-outline"
            label="Driver Help & Support"
            rightContent="chevron"
            onPress={() => setSupportModalVisible(true)}
          />
          <InfoRow
            iconName="log-out-outline"
            iconColor={Colors.danger}
            label="Log Out"
            labelColor={Colors.danger}
            rightNode={<Icon library="Ionicons" name="chevron-forward" size="sm" color={Colors.danger} />}
            showDivider={true}
            onPress={handleLogout}
          />
          <InfoRow
            iconName="trash-outline"
            iconColor="#BE123C"
            label="Delete Account"
            labelColor="#BE123C"
            rightNode={<Icon library="Ionicons" name="chevron-forward" size="sm" color="#BE123C" />}
            showDivider={false}
            onPress={handleDeleteAccount}
          />
        </Card>
      </ScrollView>

      {/* ── Bottom Tab Bar ── */}
      {tabs.length > 0 && (
        <BottomTabBar tabs={tabs} activeTabId={activeTab} onTabPress={onTabPress} />
      )}

      {/* ═══════════════════════════════════════════════════════════════════════
          1. DRIVER PERSONAL INFORMATION MODAL
         ═══════════════════════════════════════════════════════════════════════ */}
      <Modal visible={personalModalVisible} transparent animationType="fade" onRequestClose={() => setPersonalModalVisible(false)}>
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { maxHeight: '85%' }]}>
            <View style={styles.modalHeader}>
              <Typography variant="h3" weight="bold" color="#0F172A">
                Driver Personal Details
              </Typography>
              <TouchableOpacity onPress={() => setPersonalModalVisible(false)}>
                <Icon library="Ionicons" name="close" size={22} color="#64748B" />
              </TouchableOpacity>
            </View>

            <ScrollView showsVerticalScrollIndicator={false}>
              <Typography variant="caption" weight="semiBold" color={Colors.textSecondary} style={styles.inputLabel}>
                FULL NAME *
              </Typography>
              <TextInput
                style={styles.modalInput}
                value={nameInput}
                onChangeText={setNameInput}
                placeholder="Partner Name"
                placeholderTextColor="#94A3B8"
              />

              <Typography variant="caption" weight="semiBold" color={Colors.textSecondary} style={[styles.inputLabel, { marginTop: 12 }]}>
                EMAIL ADDRESS
              </Typography>
              <TextInput
                style={styles.modalInput}
                value={emailInput}
                onChangeText={setEmailInput}
                placeholder="e.g. driver@keralago.in"
                placeholderTextColor="#94A3B8"
                keyboardType="email-address"
                autoCapitalize="none"
              />

              <Typography variant="caption" weight="semiBold" color={Colors.textSecondary} style={[styles.inputLabel, { marginTop: 12 }]}>
                PHONE NUMBER (VERIFIED)
              </Typography>
              <TextInput
                style={[styles.modalInput, { backgroundColor: '#F1F5F9' }]}
                value={driverInfo?.phone || user?.phone || ''}
                editable={false}
              />

              <Typography variant="caption" weight="semiBold" color={Colors.textSecondary} style={[styles.inputLabel, { marginTop: 12 }]}>
                DRIVING LICENSE NUMBER *
              </Typography>
              <TextInput
                style={styles.modalInput}
                value={licenseInput}
                onChangeText={setLicenseInput}
                placeholder="e.g. KL-07-2022-0045892"
                placeholderTextColor="#94A3B8"
                autoCapitalize="characters"
              />

              <Typography variant="caption" weight="semiBold" color={Colors.textSecondary} style={[styles.inputLabel, { marginTop: 12 }]}>
                DEFAULT NAVIGATION APP
              </Typography>
              <View style={{ flexDirection: 'row', gap: 6, marginBottom: 12 }}>
                {NAVIGATION_PROVIDERS.map((p) => (
                  <TouchableOpacity
                    key={p}
                    style={[styles.pill, navProvider === p ? styles.pillActive : styles.pillInactive]}
                    onPress={() => setNavProvider(p)}
                  >
                    <Typography variant="xs" weight="bold" color={navProvider === p ? '#FFFFFF' : '#475569'}>
                      {p}
                    </Typography>
                  </TouchableOpacity>
                ))}
              </View>

              <View style={styles.prefRow}>
                <View style={{ flex: 1 }}>
                  <Typography variant="body2" weight="bold" color="#0F172A">
                    Auto-Accept Rides
                  </Typography>
                  <Typography variant="xs" color={Colors.textSecondary}>
                    Automatically accept trip pings in active route
                  </Typography>
                </View>
                <Switch
                  value={autoAccept}
                  onValueChange={setAutoAccept}
                  trackColor={{ false: '#CBD5E1', true: '#86EFAC' }}
                  thumbColor={autoAccept ? '#16A34A' : '#F1F5F9'}
                />
              </View>

              <View style={{ marginTop: 20 }}>
                <Button
                  label={isSavingPersonal ? 'Saving...' : 'Save Changes'}
                  variant="primary"
                  size="md"
                  fullWidth
                  disabled={isSavingPersonal}
                  onPress={handleSavePersonal}
                />
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* ═══════════════════════════════════════════════════════════════════════
          2. DRIVER DOCUMENTS & COMPLIANCE MODAL
         ═══════════════════════════════════════════════════════════════════════ */}
      <Modal visible={documentsModalVisible} transparent animationType="fade" onRequestClose={() => setDocumentsModalVisible(false)}>
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { maxHeight: '85%' }]}>
            <View style={styles.modalHeader}>
              <Typography variant="h3" weight="bold" color="#0F172A">
                Compliance & Documents
              </Typography>
              <TouchableOpacity onPress={() => setDocumentsModalVisible(false)}>
                <Icon library="Ionicons" name="close" size={22} color="#64748B" />
              </TouchableOpacity>
            </View>

            <ScrollView showsVerticalScrollIndicator={false}>
              <View style={styles.mvdBadge}>
                <Icon library="Ionicons" name="shield-checkmark" size={18} color="#059669" />
                <Typography variant="xs" weight="bold" color="#065F46" style={{ marginLeft: 6 }}>
                  Verified with Kerala Motor Vehicles Department (MVD)
                </Typography>
              </View>

              {documents.length === 0 ? (
                <View style={{ paddingVertical: 24, alignItems: 'center' }}>
                  <Icon library="Ionicons" name="document-text-outline" size={36} color="#94A3B8" />
                  <Typography variant="body2" color={Colors.textSecondary} style={{ marginTop: 8 }}>
                    No documents uploaded yet.
                  </Typography>
                </View>
              ) : (
                documents.map((doc) => (
                  <View key={doc.id} style={styles.docItemCard}>
                    <View style={styles.docLeftCol}>
                      <View style={styles.docIconWrap}>
                        <Icon library="Ionicons" name="document-text" size={20} color="#0F4A2B" />
                      </View>
                      <View style={{ marginLeft: 12, flex: 1 }}>
                        <Typography variant="body2" weight="bold" color="#0F172A">
                          {doc.title}
                        </Typography>
                        <Typography variant="xs" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                          {doc.number}
                        </Typography>
                        <Typography variant="xs" color={Colors.textSecondary} style={{ marginTop: 1 }}>
                          Verified on {doc.updatedAt}
                        </Typography>
                      </View>
                    </View>
                    <Badge
                      variant={doc.status === 'APPROVED' ? 'success' : 'warning'}
                      label={doc.status === 'APPROVED' ? 'Verified' : doc.status}
                      size="sm"
                    />
                  </View>
                ))
              )}

              <View style={{ marginTop: 16 }}>
                <Button
                  label="Done"
                  variant="outline"
                  size="md"
                  fullWidth
                  onPress={() => setDocumentsModalVisible(false)}
                />
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* ═══════════════════════════════════════════════════════════════════════
          3. BANK ACCOUNT & DAILY PAYOUTS MODAL
         ═══════════════════════════════════════════════════════════════════════ */}
      <Modal visible={bankModalVisible} transparent animationType="fade" onRequestClose={() => setBankModalVisible(false)}>
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { maxHeight: '85%' }]}>
            <View style={styles.modalHeader}>
              <View>
                <Typography variant="h3" weight="bold" color="#0F172A">
                  Bank Account & Payouts
                </Typography>
                <Typography variant="xs" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                  Daily earnings disbursed directly at midnight
                </Typography>
              </View>
              <TouchableOpacity onPress={() => setBankModalVisible(false)}>
                <Icon library="Ionicons" name="close" size={22} color="#64748B" />
              </TouchableOpacity>
            </View>

            <ScrollView showsVerticalScrollIndicator={false}>
              <Typography variant="caption" weight="semiBold" color={Colors.textSecondary} style={styles.inputLabel}>
                SELECT BANK
              </Typography>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
                {DRIVER_BANKS.map((b) => (
                  <TouchableOpacity
                    key={b}
                    style={[styles.pill, bankName === b ? styles.pillActive : styles.pillInactive]}
                    onPress={() => setBankName(b)}
                  >
                    <Typography variant="xs" weight="bold" color={bankName === b ? '#FFFFFF' : '#475569'}>
                      {b}
                    </Typography>
                  </TouchableOpacity>
                ))}
              </ScrollView>

              <Typography variant="caption" weight="semiBold" color={Colors.textSecondary} style={styles.inputLabel}>
                ACCOUNT HOLDER NAME *
              </Typography>
              <TextInput
                style={styles.modalInput}
                value={bankHolder}
                onChangeText={setBankHolder}
                placeholder="As per bank passbook"
                placeholderTextColor="#94A3B8"
              />

              <Typography variant="caption" weight="semiBold" color={Colors.textSecondary} style={[styles.inputLabel, { marginTop: 12 }]}>
                BANK ACCOUNT NUMBER *
              </Typography>
              <TextInput
                style={styles.modalInput}
                value={bankAccount}
                onChangeText={setBankAccount}
                placeholder="e.g. 39820194821"
                placeholderTextColor="#94A3B8"
                keyboardType="numeric"
              />

              <Typography variant="caption" weight="semiBold" color={Colors.textSecondary} style={[styles.inputLabel, { marginTop: 12 }]}>
                IFSC CODE *
              </Typography>
              <TextInput
                style={styles.modalInput}
                value={bankIfsc}
                onChangeText={setBankIfsc}
                placeholder="e.g. SBIN0001234"
                placeholderTextColor="#94A3B8"
                autoCapitalize="characters"
              />

              <View style={styles.payoutNotice}>
                <Icon library="Ionicons" name="cash-outline" size={18} color="#0F4A2B" />
                <Typography variant="xs" color="#2D5A3F" style={{ marginLeft: 8, flex: 1, lineHeight: 18 }}>
                  Tazki settles 100% of driver fares directly via NEFT/IMPS with zero commission on meter auto rides.
                </Typography>
              </View>

              <View style={{ marginTop: 20 }}>
                <Button
                  label={isSavingBank ? 'Saving...' : 'Save Bank Details'}
                  variant="primary"
                  size="md"
                  fullWidth
                  disabled={isSavingBank}
                  onPress={handleSaveBank}
                />
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* ═══════════════════════════════════════════════════════════════════════
          5. DRIVER HELP & SUPPORT MODAL
         ═══════════════════════════════════════════════════════════════════════ */}
      <Modal visible={supportModalVisible} transparent animationType="fade" onRequestClose={() => setSupportModalVisible(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <Typography variant="h3" weight="bold" color="#0F172A">
                Driver Partner Support
              </Typography>
              <TouchableOpacity onPress={() => setSupportModalVisible(false)}>
                <Icon library="Ionicons" name="close" size={22} color="#64748B" />
              </TouchableOpacity>
            </View>

            <View style={{ gap: 12 }}>
              <View style={styles.helplineBanner}>
                <Icon library="Ionicons" name="call" size={20} color="#0F4A2B" />
                <View style={{ marginLeft: 10, flex: 1 }}>
                  <Typography variant="body2" weight="bold" color="#0F4A2B">
                    Driver Support: 0484-2889900
                  </Typography>
                  <Typography variant="xs" color="#2D5A3F">
                    24x7 Dedicated Partner Operations Desk
                  </Typography>
                </View>
              </View>

              <View style={styles.faqCard}>
                <Typography variant="body2" weight="bold" color="#0F172A">
                  Daily Payout Schedule
                </Typography>
                <Typography variant="xs" color={Colors.textSecondary} style={{ marginTop: 4, lineHeight: 18 }}>
                  Earnings from UPI and in-app payments are credited directly to your registered bank account every night at 11:59 PM.
                </Typography>
              </View>

              <View style={styles.faqCard}>
                <Typography variant="body2" weight="bold" color="#0F172A">
                  Zero Commission Policy
                </Typography>
                <Typography variant="xs" color={Colors.textSecondary} style={{ marginTop: 4, lineHeight: 18 }}>
                  Kerala Auto drivers keep 100% of standard government meter fares with 0% platform deductions.
                </Typography>
              </View>
            </View>
          </View>
        </View>
      </Modal>

      {/* ── Register as Customer Modal (for Driver-only accounts wanting both roles) ── */}
      <Modal
        visible={customerRegModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setCustomerRegModalVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <Typography variant="h3" weight="bold" color="#0F172A">
                Register as a Customer
              </Typography>
              <TouchableOpacity onPress={() => setCustomerRegModalVisible(false)}>
                <Icon library="Ionicons" name="close" size={22} color="#64748B" />
              </TouchableOpacity>
            </View>
            <Typography variant="xs" color={Colors.textSecondary} style={{ marginBottom: 12 }}>
              Fill in your passenger details to enable booking rides and switching between Driver & Customer modes.
            </Typography>

            <Typography variant="xs" weight="bold" color="#0F172A" style={{ marginBottom: 4 }}>
              Full Name
            </Typography>
            <TextInput
              style={styles.modalInput}
              value={custName}
              onChangeText={setCustName}
              placeholder="Enter your full name"
              placeholderTextColor="#94A3B8"
            />

            <Typography variant="xs" weight="bold" color="#0F172A" style={{ marginTop: 10, marginBottom: 4 }}>
              Email (Optional)
            </Typography>
            <TextInput
              style={styles.modalInput}
              value={custEmail}
              onChangeText={setCustEmail}
              placeholder="you@example.com"
              placeholderTextColor="#94A3B8"
              keyboardType="email-address"
              autoCapitalize="none"
            />

            <Typography variant="xs" weight="bold" color="#0F172A" style={{ marginTop: 10, marginBottom: 6 }}>
              Gender
            </Typography>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {(['MALE', 'FEMALE', 'OTHER'] as const).map((g) => (
                <TouchableOpacity
                  key={g}
                  onPress={() => setCustGender(g)}
                  style={{
                    flex: 1,
                    paddingVertical: 8,
                    borderRadius: 10,
                    borderWidth: 1.5,
                    borderColor: custGender === g ? '#0F4A2B' : '#E2E8F0',
                    backgroundColor: custGender === g ? '#ECFDF5' : '#FFFFFF',
                    alignItems: 'center',
                  }}
                >
                  <Typography variant="xs" weight="bold" color={custGender === g ? '#0F4A2B' : '#64748B'}>
                    {g}
                  </Typography>
                </TouchableOpacity>
              ))}
            </View>

            <Typography variant="xs" weight="bold" color="#0F172A" style={{ marginTop: 10, marginBottom: 6 }}>
              Preferred Payment
            </Typography>
            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 16 }}>
              {(['UPI', 'CASH'] as const).map((pm) => (
                <TouchableOpacity
                  key={pm}
                  onPress={() => setCustPayment(pm)}
                  style={{
                    flex: 1,
                    paddingVertical: 8,
                    borderRadius: 10,
                    borderWidth: 1.5,
                    borderColor: custPayment === pm ? '#0F4A2B' : '#E2E8F0',
                    backgroundColor: custPayment === pm ? '#ECFDF5' : '#FFFFFF',
                    alignItems: 'center',
                  }}
                >
                  <Typography variant="xs" weight="bold" color={custPayment === pm ? '#0F4A2B' : '#64748B'}>
                    {pm}
                  </Typography>
                </TouchableOpacity>
              ))}
            </View>

            <Button
              label={isRegisteringCustomer ? 'Enabling...' : 'Enable Customer Mode'}
              variant="primary"
              fullWidth
              disabled={isRegisteringCustomer}
              onPress={async () => {
                if (!custName.trim()) {
                  setConfirmModal({
                    visible: true,
                    variant: 'warning',
                    iconName: 'alert-circle-outline',
                    title: 'Name Required',
                    message: 'Please enter your full name.',
                    confirmLabel: 'OK',
                    cancelLabel: null,
                    onConfirm: closeConfirmModal,
                  });
                  return;
                }
                setIsRegisteringCustomer(true);
                const res = await registerCustomerAccount({
                  full_name: custName.trim(),
                  email: custEmail.trim() || undefined,
                  gender: custGender,
                  default_payment_method: custPayment,
                });
                setIsRegisteringCustomer(false);
                if (res.success) {
                  setCustomerRegModalVisible(false);
                  setConfirmModal({
                    visible: true,
                    variant: 'success',
                    iconName: 'checkmark-circle-outline',
                    title: 'Dual Role Enabled',
                    message: 'You can now switch between Driver and Customer modes anytime.',
                    confirmLabel: 'Great',
                    cancelLabel: null,
                    onConfirm: closeConfirmModal,
                  });
                } else {
                  setConfirmModal({
                    visible: true,
                    variant: 'danger',
                    iconName: 'alert-circle-outline',
                    title: 'Could Not Enable',
                    message: res.message || 'Please try again.',
                    confirmLabel: 'OK',
                    cancelLabel: null,
                    onConfirm: closeConfirmModal,
                  });
                }
              }}
            />
          </View>
        </View>
      </Modal>

      {/* ── My Services & Vehicles (Add / Switch) Modal ── */}
      <Modal
        visible={servicesModalVisible}
        animationType="slide"
        transparent
        onRequestClose={() => setServicesModalVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { maxHeight: '85%' }]}>
            <View style={styles.modalHeader}>
              <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
                My Services & Vehicles
              </Typography>
              <TouchableOpacity onPress={() => setServicesModalVisible(false)}>
                <Icon library="Ionicons" name="close" size={24} color={Colors.textSecondary} />
              </TouchableOpacity>
            </View>

            <Typography variant="xs" color={Colors.textSecondary} style={{ marginBottom: 12 }}>
              You only receive ride requests matching your active service. Switch anytime or add another vehicle.
            </Typography>

            <ScrollView showsVerticalScrollIndicator={false} style={{ maxHeight: 380 }}>
              {driverVehicles.map((veh: any) => (
                <View
                  key={veh.id}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: 12,
                    borderRadius: 14,
                    borderWidth: 1.5,
                    borderColor: veh.isActive ? '#16A34A' : '#E2E8F0',
                    backgroundColor: veh.isActive ? '#F0FDF4' : '#FFFFFF',
                    marginBottom: 10,
                  }}
                >
                  <View style={{ flex: 1, paddingRight: 10 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Typography variant="body2" weight="bold" color={Colors.textPrimary}>
                        {veh.category}
                      </Typography>
                      {veh.isActive && (
                        <Badge variant="success" label="ACTIVE" size="sm" />
                      )}
                    </View>
                    <Typography variant="xs" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                      {veh.make} {veh.model} • {veh.plate}
                    </Typography>
                  </View>

                  {!veh.isActive && (
                    <TouchableOpacity
                      style={{
                        backgroundColor: Colors.primary,
                        paddingHorizontal: 14,
                        paddingVertical: 8,
                        borderRadius: 10,
                      }}
                      disabled={isServiceBusy}
                      onPress={() => handleSwitchService(veh.id)}
                    >
                      <Typography variant="xs" weight="bold" color={Colors.white}>
                        {isServiceBusy ? '...' : 'Switch'}
                      </Typography>
                    </TouchableOpacity>
                  )}
                </View>
              ))}

              {showAddServiceForm ? (
                <View
                  style={{
                    marginTop: 6,
                    padding: 12,
                    borderRadius: 14,
                    backgroundColor: '#F8FAFC',
                    borderWidth: 1,
                    borderColor: '#E2E8F0',
                  }}
                >
                  <Typography variant="caption" weight="bold" color={Colors.textPrimary} style={{ marginBottom: 8 }}>
                    Select Service Category
                  </Typography>
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                    {availableCategories.map((cat: any) => {
                      const active = newSvcCategory.toLowerCase() === String(cat.code).toLowerCase();
                      return (
                        <TouchableOpacity
                          key={cat.code}
                          style={{
                            paddingHorizontal: 12,
                            paddingVertical: 7,
                            borderRadius: 16,
                            borderWidth: 1,
                            borderColor: active ? Colors.primary : '#CBD5E1',
                            backgroundColor: active ? '#DCFCE7' : '#FFFFFF',
                          }}
                          onPress={() => setNewSvcCategory(cat.code)}
                        >
                          <Typography
                            variant="xs"
                            weight="bold"
                            color={active ? Colors.primary : Colors.textSecondary}
                          >
                            {cat.name}
                          </Typography>
                        </TouchableOpacity>
                      );
                    })}
                  </View>

                  <TextInput
                    style={styles.modalInput}
                    value={newSvcPlate}
                    onChangeText={setNewSvcPlate}
                    placeholder="Registration Plate (e.g. KL 07 CD 1234)"
                    placeholderTextColor="#94A3B8"
                    autoCapitalize="characters"
                  />
                  <TextInput
                    style={[styles.modalInput, { marginTop: 8 }]}
                    value={newSvcMake}
                    onChangeText={setNewSvcMake}
                    placeholder="Vehicle Make (e.g. Honda, Bajaj, Maruti)"
                    placeholderTextColor="#94A3B8"
                  />
                  <TextInput
                    style={[styles.modalInput, { marginTop: 8 }]}
                    value={newSvcModel}
                    onChangeText={setNewSvcModel}
                    placeholder="Vehicle Model (e.g. Activa, RE Auto, Swift)"
                    placeholderTextColor="#94A3B8"
                  />
                  <TextInput
                    style={[styles.modalInput, { marginTop: 8 }]}
                    value={newSvcColor}
                    onChangeText={setNewSvcColor}
                    placeholder="Color (optional)"
                    placeholderTextColor="#94A3B8"
                  />

                  <View style={{ flexDirection: 'row', gap: 10, marginTop: 12 }}>
                    <Button
                      label="Cancel"
                      variant="outline"
                      size="sm"
                      style={{ flex: 1 }}
                      onPress={() => setShowAddServiceForm(false)}
                    />
                    <Button
                      label={isServiceBusy ? 'Saving...' : 'Save & Activate'}
                      variant="primary"
                      size="sm"
                      style={{ flex: 1 }}
                      disabled={isServiceBusy}
                      onPress={handleAddService}
                    />
                  </View>
                </View>
              ) : (
                <Button
                  label="+ Add New Service"
                  variant="outline"
                  fullWidth
                  style={{ marginTop: 4 }}
                  onPress={() => setShowAddServiceForm(true)}
                />
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>

      <ProfilePhotoModal
        visible={photoModalVisible}
        imageUri={resolvedAvatarUri}
        name={driverInfo?.name || user?.name || 'Driver Partner'}
        busy={isPhotoBusy}
        onClose={() => setPhotoModalVisible(false)}
        onEditPhoto={handleUploadAvatar}
        onDeletePhoto={handleDeleteAvatar}
      />

      <ActionConfirmModal
        visible={confirmModal.visible}
        variant={confirmModal.variant}
        iconName={confirmModal.iconName}
        title={confirmModal.title}
        message={confirmModal.message}
        confirmLabel={confirmModal.confirmLabel}
        cancelLabel={confirmModal.cancelLabel}
        loading={confirmModal.loading}
        onConfirm={confirmModal.onConfirm}
        onCancel={closeConfirmModal}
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
  scrollContent: {
    paddingBottom: Spacing['3xl'],
  },
  profileHeader: {
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: Spacing.lg,
  },
  avatar: {
    alignSelf: 'center',
    marginBottom: Spacing.md,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
  },
  ratingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 4,
  },
  statsCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingVertical: Spacing.md,
    paddingHorizontal: Spacing.base,
    marginHorizontal: Spacing.base,
    marginBottom: Spacing.md,
    backgroundColor: Colors.white,
    borderRadius: Radii.xl,
    borderWidth: 1,
    borderColor: '#EFF3F0',
    ...Shadows.sm,
  },
  statsCol: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statsDivider: {
    height: 36,
  },
  switchRiderCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#EDF8F1',
    borderRadius: 16,
    padding: 16,
    marginHorizontal: Spacing.base,
    marginBottom: Spacing.md,
    borderWidth: 1.5,
    borderColor: '#BBF7D0',
  },
  switchRiderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  switchRiderIconBadge: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  switchRiderBtnPill: {
    paddingVertical: 6,
    paddingHorizontal: 12,
    backgroundColor: '#FFFFFF',
    borderRadius: Radii.full,
    borderWidth: 1,
    borderColor: '#A7F3D0',
  },
  menuCard: {
    backgroundColor: Colors.white,
    marginHorizontal: Spacing.base,
    borderRadius: Radii.xl,
    paddingHorizontal: Spacing.base,
    borderWidth: 1,
    borderColor: '#EFF3F0',
    ...Shadows.sm,
  },
  badgeChevronWrap: {
    flexDirection: 'row',
    alignItems: 'center',
  },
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
  prefRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  pill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    borderWidth: 1,
    marginRight: 6,
  },
  pillActive: {
    backgroundColor: '#0F4A2B',
    borderColor: '#0F4A2B',
  },
  pillInactive: {
    backgroundColor: '#FFFFFF',
    borderColor: '#CBD5E1',
  },
  mvdBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    padding: 10,
    borderRadius: 10,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#A7F3D0',
  },
  docItemCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#F8FAFC',
    borderRadius: 14,
    padding: 14,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  docLeftCol: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  docIconWrap: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#EDF8F1',
    alignItems: 'center',
    justifyContent: 'center',
  },
  payoutNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#E8F5E9',
    padding: 12,
    borderRadius: 10,
    marginTop: 14,
  },
  helplineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EDF8F1',
    borderWidth: 1,
    borderColor: '#BBF7D0',
    padding: 14,
    borderRadius: 12,
  },
  faqCard: {
    backgroundColor: '#F8FAFC',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
});

export default DriverProfilePage;
