import React, { useState, useEffect } from 'react';
import {
  View,
  StyleSheet,
  Modal,
  ScrollView,
  TouchableOpacity,
  TextInput,
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { Typography, Icon, Button, Card } from '../atoms';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';
import { useAuth } from '../../hooks/useAuth';
import { apiPost } from '../../services/apiClient';
import { pickAndUploadImage } from '../../services/mediaUploadService';

export interface DriverRegistrationModalProps {
  visible: boolean;
  onClose: () => void;
  onSuccess?: () => void;
}

const KERALA_DISTRICTS = [
  'Ernakulam',
  'Thiruvananthapuram',
  'Kozhikode',
  'Thrissur',
  'Kottayam',
  'Kollam',
  'Palakkad',
  'Malappuram',
  'Kannur',
  'Alappuzha',
  'Idukki',
  'Pathanamthitta',
  'Kasaragod',
  'Wayanad',
];

const VEHICLE_CATEGORIES = [
  {
    code: 'AUTO',
    name: 'Kerala Auto',
    icon: 'rickshaw',
    iconLibrary: 'MaterialCommunityIcons' as const,
    capacity: 3,
    description: '3-seater meter auto • 0% platform commission',
    popularModel: 'Bajaj RE / TVS King',
  },
  {
    code: 'STANDARD',
    name: 'Tazki Ride',
    icon: 'car',
    iconLibrary: 'Ionicons' as const,
    capacity: 4,
    description: '4-seater sedan / hatchback • AC preferred',
    popularModel: 'Maruti Dzire / WagonR',
  },
  {
    code: 'BIKE',
    name: 'Tazki Bike',
    icon: 'bicycle',
    iconLibrary: 'Ionicons' as const,
    capacity: 1,
    description: 'Single passenger swift urban transit',
    popularModel: 'Hero Splendor / Honda Activa',
  },
  {
    code: 'PINK',
    name: 'Pink Ride',
    icon: 'shield-checkmark',
    iconLibrary: 'Ionicons' as const,
    capacity: 4,
    description: 'Exclusive for verified women drivers',
    popularModel: 'Hyundai Aura / Tata Tiago',
  },
];

const KERALA_BANKS = [
  'State Bank of India (SBI)',
  'Federal Bank',
  'HDFC Bank',
  'Canara Bank',
  'South Indian Bank',
  'Kerala Gramin Bank',
];

export const DriverRegistrationModal: React.FC<DriverRegistrationModalProps> = ({
  visible,
  onClose,
  onSuccess,
}) => {
  const { user, registerDriver } = useAuth();

  const [step, setStep] = useState<number>(1);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isCompleted, setIsCompleted] = useState<boolean>(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [apiBanner, setApiBanner] = useState<{ type: 'error' | 'success'; message: string } | null>(null);

  const clearFieldError = (key: string) => {
    setFieldErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setApiBanner(null);
  };

  const renderFieldError = (key: string) => {
    const msg = fieldErrors[key];
    if (!msg) return null;
    return (
      <Typography variant="xs" color="#DC2626" weight="semiBold" style={{ marginTop: 4, marginBottom: 4 }}>
        {msg}
      </Typography>
    );
  };

  // Form State
  const [mobileNumber, setMobileNumber] = useState<string>(user?.phone || '');
  const [district, setDistrict] = useState<string>('Ernakulam');
  const [licenseNumber, setLicenseNumber] = useState<string>('');
  const [dateOfBirth, setDateOfBirth] = useState<string>('');
  const [aadhaarNumber, setAadhaarNumber] = useState<string>('');
  const [aadhaarRefId, setAadhaarRefId] = useState<string>('');
  const [aadhaarOtp, setAadhaarOtp] = useState<string>('');
  const [aadhaarOtpSent, setAadhaarOtpSent] = useState<boolean>(false);
  const [isAadhaarVerified, setIsAadhaarVerified] = useState<boolean>(false);
  const [isDlVerified, setIsDlVerified] = useState<boolean>(false);
  const [isRcVerified, setIsRcVerified] = useState<boolean>(false);
  const [rcOwnerName, setRcOwnerName] = useState<string>('');
  const [kycBusy, setKycBusy] = useState<string>('');
  const [aadhaarUrl, setAadhaarUrl] = useState<string>('');
  const [dlUrl, setDlUrl] = useState<string>('');
  const [rcUrl, setRcUrl] = useState<string>('');
  const [insuranceUrl, setInsuranceUrl] = useState<string>('');
  const [uploadingDoc, setUploadingDoc] = useState<string>('');
  const [ownershipType, setOwnershipType] = useState<'OWNED' | 'RENTED'>('OWNED');
  const [approvalResult, setApprovalResult] = useState<{
    approvalStatus?: string;
    needsManualReview?: boolean;
    reviewFlagReason?: string;
    message?: string;
  } | null>(null);
  const [experienceYears, setExperienceYears] = useState<number>(3);

  const [categoryCode, setCategoryCode] = useState<string>('AUTO');
  const [regNumber, setRegNumber] = useState<string>('');
  const [make, setMake] = useState<string>('');
  const [model, setModel] = useState<string>('');
  const [manufactureYear, setManufactureYear] = useState<string>('');
  const [color, setColor] = useState<string>('');
  const [capacity, setCapacity] = useState<number>(3);

  const [bankName, setBankName] = useState<string>('State Bank of India (SBI)');
  const [bankAccountHolder, setBankAccountHolder] = useState<string>(user?.name || '');
  const [bankAccountNumber, setBankAccountNumber] = useState<string>('');
  const [bankIfsc, setBankIfsc] = useState<string>('');

  const selectedCategory = VEHICLE_CATEGORIES.find((c) => c.code === categoryCode) || VEHICLE_CATEGORIES[0];

  useEffect(() => {
    if (user?.phone) {
      setMobileNumber(user.phone);
    }
  }, [user?.phone]);

  const handleCategorySelect = (cat: typeof VEHICLE_CATEGORIES[0]) => {
    setCategoryCode(cat.code);
    setCapacity(cat.capacity);
  };

  const handleSendAadhaarOtp = async () => {
    setApiBanner(null);
    const cleaned = aadhaarNumber.replace(/[\s\-]+/g, '');
    if (cleaned.length !== 12 || !/^\d{12}$/.test(cleaned)) {
      setFieldErrors((prev) => ({ ...prev, aadhaarNumber: 'Enter a valid 12-digit Aadhaar number.' }));
      setApiBanner({ type: 'error', message: 'Enter a valid 12-digit Aadhaar number.' });
      return;
    }
    setKycBusy('aadhaar_send');
    try {
      const res = await apiPost<any>('/driver/kyc/aadhaar/send-otp/', { aadhaar_number: cleaned });
      if (res.data?.success) {
        setAadhaarRefId(res.data.refId || '');
        setAadhaarOtpSent(true);
        clearFieldError('aadhaarNumber');
        setApiBanner({ type: 'success', message: res.data.message || 'OTP sent to your Aadhaar-linked mobile.' });
      } else {
        const msg = res.data?.message || res.error || 'Could not send Aadhaar OTP.';
        setFieldErrors((prev) => ({ ...prev, aadhaarNumber: msg }));
        setApiBanner({ type: 'error', message: msg });
      }
    } catch (err: any) {
      const msg = err?.message || 'Could not send Aadhaar OTP.';
      setFieldErrors((prev) => ({ ...prev, aadhaarNumber: msg }));
      setApiBanner({ type: 'error', message: msg });
    } finally {
      setKycBusy('');
    }
  };

  const handleVerifyAadhaarOtp = async () => {
    setApiBanner(null);
    if (!/^\d{6}$/.test(aadhaarOtp.trim())) {
      setFieldErrors((prev) => ({ ...prev, aadhaarOtp: 'Enter the 6-digit Aadhaar OTP.' }));
      setApiBanner({ type: 'error', message: 'Enter the 6-digit Aadhaar OTP.' });
      return;
    }
    setKycBusy('aadhaar_verify');
    try {
      const res = await apiPost<any>('/driver/kyc/aadhaar/verify-otp/', {
        aadhaar_number: aadhaarNumber.replace(/[\s\-]+/g, ''),
        ref_id: aadhaarRefId,
        otp: aadhaarOtp.trim(),
      });
      if (res.data?.success) {
        setIsAadhaarVerified(true);
        clearFieldError('aadhaarOtp');
        clearFieldError('aadhaarNumber');
        setApiBanner({ type: 'success', message: `Aadhaar verified (${res.data.maskedAadhaar || 'confirmed'}).` });
      } else {
        const msg = res.data?.message || res.error || 'Invalid Aadhaar OTP.';
        setFieldErrors((prev) => ({ ...prev, aadhaarOtp: msg }));
        setApiBanner({ type: 'error', message: msg });
      }
    } catch (err: any) {
      const msg = err?.message || 'Aadhaar OTP verification failed.';
      setFieldErrors((prev) => ({ ...prev, aadhaarOtp: msg }));
      setApiBanner({ type: 'error', message: msg });
    } finally {
      setKycBusy('');
    }
  };

  const handleVerifyDl = async () => {
    setApiBanner(null);
    if (!licenseNumber.trim()) {
      setFieldErrors((prev) => ({ ...prev, licenseNumber: 'Enter your Driving License number first.' }));
      setApiBanner({ type: 'error', message: 'Enter your Driving License number first.' });
      return;
    }
    setKycBusy('dl');
    try {
      const res = await apiPost<any>('/driver/kyc/verify-dl/', {
        license_number: licenseNumber.trim(),
        date_of_birth: dateOfBirth.trim(),
      });
      if (res.data?.success) {
        setIsDlVerified(true);
        if (res.data.licenseNumber) setLicenseNumber(res.data.licenseNumber);
        clearFieldError('licenseNumber');
        setApiBanner({ type: 'success', message: `Driving License ${res.data.licenseNumber || licenseNumber} verified.` });
      } else {
        const msg = res.data?.message || res.error || 'Invalid Driving License.';
        setFieldErrors((prev) => ({ ...prev, licenseNumber: msg }));
        setApiBanner({ type: 'error', message: msg });
      }
    } catch (err: any) {
      const msg = err?.message || 'Could not verify Driving License.';
      setFieldErrors((prev) => ({ ...prev, licenseNumber: msg }));
      setApiBanner({ type: 'error', message: msg });
    } finally {
      setKycBusy('');
    }
  };

  const handleVerifyRc = async () => {
    setApiBanner(null);
    if (!regNumber.trim()) {
      setFieldErrors((prev) => ({ ...prev, regNumber: 'Enter your Vehicle Registration Number first.' }));
      setApiBanner({ type: 'error', message: 'Enter your Vehicle Registration Number first.' });
      return;
    }
    setKycBusy('rc');
    try {
      const res = await apiPost<any>('/driver/kyc/verify-rc/', {
        registration_number: regNumber.trim(),
      });
      if (res.data?.success) {
        setIsRcVerified(true);
        if (res.data.registrationNumber) setRegNumber(res.data.registrationNumber);
        if (res.data.make) setMake(res.data.make);
        if (res.data.model) setModel(res.data.model);
        if (res.data.ownerName) setRcOwnerName(res.data.ownerName);
        clearFieldError('regNumber');
        setApiBanner({ type: 'success', message: `Vehicle ${res.data.registrationNumber} verified via Vahan.` });
      } else {
        const msg = res.data?.message || res.error || 'Invalid Vehicle RC.';
        setFieldErrors((prev) => ({ ...prev, regNumber: msg }));
        setApiBanner({ type: 'error', message: msg });
      }
    } catch (err: any) {
      const msg = err?.message || 'Could not verify Vehicle RC.';
      setFieldErrors((prev) => ({ ...prev, regNumber: msg }));
      setApiBanner({ type: 'error', message: msg });
    } finally {
      setKycBusy('');
    }
  };

  const handleUploadDocImage = async (
    docKey: 'aadhaarUrl' | 'dlUrl' | 'rcUrl' | 'insuranceUrl',
    setter: (val: string) => void,
    label: string
  ) => {
    setApiBanner(null);
    setUploadingDoc(docKey);
    try {
      const res = await pickAndUploadImage({ folder: 'keralago/driver-docs' });
      if (res.cancelled) return;
      if (res.success && res.url) {
        setter(res.url);
        clearFieldError(docKey);
        setApiBanner({ type: 'success', message: `${label} uploaded to Cloudinary.` });
      } else {
        const msg = res.error || `Could not upload ${label}.`;
        setFieldErrors((prev) => ({ ...prev, [docKey]: msg }));
        setApiBanner({ type: 'error', message: msg });
      }
    } finally {
      setUploadingDoc('');
    }
  };

  const validateStep = (targetStep: number): boolean => {
    const errors: Record<string, string> = {};

    if (targetStep === 1) {
      let digits = mobileNumber.replace(/\D/g, '');
      if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
      else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
      if (!/^[6-9]\d{9}$/.test(digits)) {
        errors.mobileNumber = 'Enter a valid 10-digit Indian mobile number (starts with 6-9).';
      }

      const aadDigits = aadhaarNumber.replace(/[\s\-]+/g, '');
      if (!/^\d{12}$/.test(aadDigits) || /^(\d)\1{11}$/.test(aadDigits)) {
        errors.aadhaarNumber = 'Enter a valid 12-digit Aadhaar number.';
      }

      const dobTrim = dateOfBirth.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dobTrim)) {
        errors.dateOfBirth = 'Enter Date of Birth in YYYY-MM-DD format.';
      } else {
        const parsedDob = new Date(`${dobTrim}T00:00:00Z`);
        const [y, m, d] = dobTrim.split('-').map(Number);
        const validCal =
          !Number.isNaN(parsedDob.getTime()) &&
          parsedDob.getUTCFullYear() === y &&
          parsedDob.getUTCMonth() + 1 === m &&
          parsedDob.getUTCDate() === d;
        if (!validCal) {
          errors.dateOfBirth = 'Enter a valid calendar date.';
        } else {
          const age = (Date.now() - parsedDob.getTime()) / (365.25 * 24 * 3600 * 1000);
          if (age < 18 || age > 80) {
            errors.dateOfBirth = 'Driver age must be between 18 and 80 years.';
          }
        }
      }

      const dlClean = licenseNumber.replace(/[\s\-]+/g, '').toUpperCase();
      if (!/^[A-Z]{2}\d{2}[A-Z0-9]{6,13}$/.test(dlClean)) {
        errors.licenseNumber = 'Enter a valid Indian Driving License (e.g. KL-07-2022-0045892).';
      }
    } else if (targetStep === 2) {
      const rcClean = regNumber.replace(/[\s\-]+/g, '').toUpperCase();
      if (!/^[A-Z]{2}\d{1,2}[A-Z]{1,3}\d{4}$/.test(rcClean)) {
        errors.regNumber = 'Enter a valid RC plate number (e.g. KL 07 CA 4589).';
      }
      if (make.trim().length < 2) {
        errors.make = 'Vehicle make is required.';
      }
      if (model.trim().length < 2) {
        errors.model = 'Vehicle model is required.';
      }
      const yr = parseInt(manufactureYear.trim(), 10);
      const maxYear = new Date().getFullYear() + 1;
      if (!/^\d{4}$/.test(manufactureYear.trim()) || yr < 1995 || yr > maxYear) {
        errors.manufactureYear = `Enter a valid year (1995–${maxYear}).`;
      }
      if (color.trim().length < 2) {
        errors.color = 'Vehicle color is required.';
      }
    } else if (targetStep === 3) {
      const urlFields: Array<[string, string]> = [
        ['aadhaarUrl', aadhaarUrl],
        ['dlUrl', dlUrl],
        ['rcUrl', rcUrl],
        ['insuranceUrl', insuranceUrl],
      ];
      urlFields.forEach(([k, val]) => {
        const v = val.trim();
        if (v && !/^https?:\/\/.+/i.test(v)) {
          errors[k] = 'Document URL must start with http:// or https://';
        }
      });
    } else if (targetStep === 4) {
      if (bankAccountHolder.trim().length < 2) {
        errors.bankAccountHolder = 'Account holder name is required.';
      }
      const acctDigits = bankAccountNumber.replace(/\s+/g, '');
      if (!/^\d{9,18}$/.test(acctDigits)) {
        errors.bankAccountNumber = 'Enter a valid 9 to 18-digit bank account number.';
      }
      const ifscClean = bankIfsc.trim().toUpperCase();
      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscClean)) {
        errors.bankIfsc = 'Enter a valid 11-character IFSC (e.g. SBIN0001234).';
      }
    }

    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      const firstError = Object.values(errors)[0];
      setApiBanner({ type: 'error', message: firstError });
      return false;
    }
    setApiBanner(null);
    return true;
  };

  const handleNext = () => {
    if (!validateStep(step)) return;
    if (step < 5) {
      setStep(step + 1);
    }
  };

  const handleBack = () => {
    setApiBanner(null);
    if (step > 1) {
      setStep(step - 1);
    } else {
      onClose();
    }
  };

  const handleSubmit = async () => {
    setApiBanner(null);
    setIsSubmitting(true);
    try {
      const res = await registerDriver({
        phone: mobileNumber.trim() || undefined,
        license_number: licenseNumber.trim(),
        aadhaar_number: aadhaarNumber.replace(/[\s\-]+/g, '') || undefined,
        date_of_birth: dateOfBirth.trim() || undefined,
        ownership_type: ownershipType,
        district,
        experience_years: experienceYears,
        vehicle_category_code: categoryCode,
        registration_number: regNumber.trim().toUpperCase(),
        make: make.trim(),
        model: model.trim(),
        manufacture_year: parseInt(manufactureYear, 10) || 2023,
        color: color.trim(),
        capacity,
        bank_name: bankName,
        bank_account_holder_name: bankAccountHolder.trim(),
        bank_account_number: bankAccountNumber.trim(),
        bank_ifsc: bankIfsc.trim().toUpperCase(),
        documents: {
          aadhaarUrl: aadhaarUrl.trim() || undefined,
          dlUrl: dlUrl.trim() || undefined,
          rcUrl: rcUrl.trim() || undefined,
          insuranceUrl: insuranceUrl.trim() || undefined,
        },
      });

      if (res.success) {
        setApprovalResult({
          approvalStatus: res.approvalStatus,
          needsManualReview: res.needsManualReview,
          reviewFlagReason: res.reviewFlagReason,
          message: res.message,
        });
        setIsCompleted(true);
        if (onSuccess) onSuccess();
      } else {
        setApiBanner({
          type: 'error',
          message: res.message || 'Could not complete registration. Please review your details and try again.',
        });
      }
    } catch (err: any) {
      setApiBanner({
        type: 'error',
        message: err?.message || 'An error occurred during submission. Please check connection.',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const renderProgressHeader = () => (
    <View style={styles.header}>
      <View style={styles.headerTop}>
        <TouchableOpacity onPress={handleBack} style={styles.closeBtn} activeOpacity={0.7}>
          <Icon library="Ionicons" name={step === 1 ? 'close' : 'arrow-back'} size={20} color="#0F172A" />
        </TouchableOpacity>
        <View style={styles.headerTitleWrap}>
          <Typography variant="body1" weight="bold" color="#0F172A">
            {isCompleted ? 'Partner Activated' : 'Become a Driver Partner'}
          </Typography>
          <Typography variant="xs" color={Colors.textSecondary}>
            {isCompleted ? 'Instant Platform Onboarding' : `Step ${step} of 5 • Uber-style Instant Setup`}
          </Typography>
        </View>
        <View style={{ width: 36 }} />
      </View>

      {!isCompleted && (
        <View style={styles.progressTrack}>
          {[1, 2, 3, 4, 5].map((s) => (
            <View
              key={s}
              style={[
                styles.progressBarSegment,
                s <= step ? styles.progressBarActive : styles.progressBarInactive,
              ]}
            />
          ))}
        </View>
      )}
    </View>
  );

  return (
    <Modal visible={visible} animationType="slide" transparent={false} onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.modalRoot}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        {renderProgressHeader()}

        <ScrollView
          style={styles.scrollArea}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {/* ═══════════════════════════════════════════════════════════════════════
              SUCCESS CELEBRATION SCREEN
             ═══════════════════════════════════════════════════════════════════════ */}
          {isCompleted ? (
            <View style={styles.successContainer}>
              <View style={styles.successIconBadge}>
                <Icon library="Ionicons" name="checkmark-circle" size={68} color={Colors.primary} />
              </View>

              <Typography variant="h2" weight="bold" color="#0F172A" align="center" style={{ marginTop: 20 }}>
                Application Sent to Admin!
              </Typography>
              <Typography variant="body1" color="#475569" align="center" style={{ marginTop: 8, paddingHorizontal: 20 }}>
                {approvalResult?.message || `Your driver application and ${selectedCategory.name} (${regNumber}) have been submitted for Admin verification.`}
              </Typography>

              <View style={{
                marginTop: 14,
                padding: 12,
                borderRadius: 12,
                backgroundColor: '#FEF3C7',
                borderWidth: 1,
                borderColor: '#F59E0B',
                width: '100%',
              }}>
                <Typography variant="xs" weight="bold" color="#92400E">
                  Pending Admin Approval (No Auto-Approval)
                </Typography>
                <Typography variant="xs" color="#78350F" style={{ marginTop: 4 }}>
                  {approvalResult?.reviewFlagReason || 'An Admin will review your Aadhaar, Driving License, Vehicle RC, and attached files before activating your account.'}
                </Typography>
              </View>

              <Card style={styles.successCard}>
                <View style={styles.successCardRow}>
                  <Typography variant="xs" color={Colors.textSecondary}>Partner Name</Typography>
                  <Typography variant="body2" weight="bold" color="#0F172A">{user?.name || 'Driver Partner'}</Typography>
                </View>
                <View style={styles.successCardRow}>
                  <Typography variant="xs" color={Colors.textSecondary}>Vehicle Plate</Typography>
                  <Typography variant="body2" weight="bold" color="#0F4A2B">{regNumber}</Typography>
                </View>
                <View style={styles.successCardRow}>
                  <Typography variant="xs" color={Colors.textSecondary}>Service Category</Typography>
                  <Typography variant="body2" weight="bold" color="#0F172A">{selectedCategory.name}</Typography>
                </View>
                <View style={[styles.successCardRow, { borderBottomWidth: 0 }]}>
                  <Typography variant="xs" color={Colors.textSecondary}>Payout Account</Typography>
                  <Typography variant="body2" weight="bold" color="#0F172A">{bankName.split('(')[0]}</Typography>
                </View>
              </Card>

              <TouchableOpacity
                style={styles.launchConsoleBtn}
                onPress={() => {
                  onClose();
                }}
                activeOpacity={0.85}
              >
                <Typography variant="body1" weight="bold" color="#FFFFFF">
                  Launch Driver Console 🚀
                </Typography>
              </TouchableOpacity>
            </View>
          ) : (
            <>
              {/* ═══════════════════════════════════════════════════════════════════════
                  STEP 1: DRIVER PROFILE & LICENSE
                 ═══════════════════════════════════════════════════════════════════════ */}
              {step === 1 && (
                <View style={styles.stepContainer}>
                  <View style={styles.stepBanner}>
                    <Icon library="MaterialCommunityIcons" name="card-account-details-outline" size={26} color="#0F4A2B" />
                    <View style={{ marginLeft: 12, flex: 1 }}>
                      <Typography variant="body1" weight="bold" color="#0F4A2B">
                        Driver & License Profile
                      </Typography>
                      <Typography variant="xs" color="#2D5A3F">
                        Provide official Kerala MVD registered details
                      </Typography>
                    </View>
                  </View>

                  <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                    FULL NAME (AS PER LICENSE)
                  </Typography>
                  <TextInput
                    style={[styles.input, { backgroundColor: '#F8FAFC' }]}
                    value={user?.name || ''}
                    editable={false}
                    placeholder="Full Name"
                    placeholderTextColor="#94A3B8"
                  />

                  <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                    MOBILE NUMBER *
                  </Typography>
                  <TextInput
                    style={[
                      styles.input,
                      user?.phone ? { backgroundColor: '#F8FAFC' } : null,
                      fieldErrors.mobileNumber ? { borderColor: '#DC2626', marginBottom: 0 } : null,
                    ]}
                    value={mobileNumber}
                    onChangeText={(t) => {
                      setMobileNumber(t);
                      clearFieldError('mobileNumber');
                    }}
                    editable={!user?.phone}
                    keyboardType="phone-pad"
                    maxLength={14}
                    placeholder="10-digit mobile (e.g. 9876543210)"
                    placeholderTextColor="#94A3B8"
                  />
                  {renderFieldError('mobileNumber')}

                  <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                    AADHAAR NUMBER (12-DIGIT) *
                  </Typography>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <TextInput
                      style={[
                        styles.input,
                        { flex: 1, marginBottom: 0 },
                        fieldErrors.aadhaarNumber ? { borderColor: '#DC2626' } : null,
                      ]}
                      value={aadhaarNumber}
                      onChangeText={(t) => {
                        setAadhaarNumber(t);
                        setIsAadhaarVerified(false);
                        clearFieldError('aadhaarNumber');
                      }}
                      placeholder="12-digit Aadhaar (e.g. 9999 9999 0019)"
                      placeholderTextColor="#94A3B8"
                      keyboardType="number-pad"
                      maxLength={14}
                      editable={!isAadhaarVerified}
                    />
                    <TouchableOpacity
                      style={{
                        backgroundColor: isAadhaarVerified ? '#16A34A' : '#0F4A2B',
                        paddingHorizontal: 14,
                        paddingVertical: 12,
                        borderRadius: 10,
                      }}
                      onPress={handleSendAadhaarOtp}
                      disabled={isAadhaarVerified || kycBusy === 'aadhaar_send'}
                    >
                      <Typography variant="xs" weight="bold" color="#FFFFFF">
                        {isAadhaarVerified ? 'Verified ✓' : kycBusy === 'aadhaar_send' ? 'Sending...' : 'Send OTP'}
                      </Typography>
                    </TouchableOpacity>
                  </View>
                  {renderFieldError('aadhaarNumber')}

                  {aadhaarOtpSent && !isAadhaarVerified && (
                    <View style={{ marginTop: 10 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                        <TextInput
                          style={[
                            styles.input,
                            { flex: 1, marginBottom: 0 },
                            fieldErrors.aadhaarOtp ? { borderColor: '#DC2626' } : null,
                          ]}
                          value={aadhaarOtp}
                          onChangeText={(t) => {
                            setAadhaarOtp(t);
                            clearFieldError('aadhaarOtp');
                          }}
                          placeholder="Enter 6-digit OTP (Sandbox: 123456)"
                          placeholderTextColor="#94A3B8"
                          keyboardType="number-pad"
                          maxLength={6}
                        />
                        <TouchableOpacity
                          style={{
                            backgroundColor: '#0F4A2B',
                            paddingHorizontal: 14,
                            paddingVertical: 12,
                            borderRadius: 10,
                          }}
                          onPress={handleVerifyAadhaarOtp}
                          disabled={kycBusy === 'aadhaar_verify'}
                        >
                          <Typography variant="xs" weight="bold" color="#FFFFFF">
                            {kycBusy === 'aadhaar_verify' ? 'Checking...' : 'Verify OTP'}
                          </Typography>
                        </TouchableOpacity>
                      </View>
                      {renderFieldError('aadhaarOtp')}
                    </View>
                  )}

                  <Typography variant="xs" weight="bold" color="#64748B" style={styles.fieldLabel}>
                    DATE OF BIRTH (YYYY-MM-DD) *
                  </Typography>
                  <TextInput
                    style={[
                      styles.input,
                      fieldErrors.dateOfBirth ? { borderColor: '#DC2626', marginBottom: 0 } : null,
                    ]}
                    value={dateOfBirth}
                    onChangeText={(t) => {
                      setDateOfBirth(t);
                      clearFieldError('dateOfBirth');
                    }}
                    placeholder="1994-05-15"
                    placeholderTextColor="#94A3B8"
                  />
                  {renderFieldError('dateOfBirth')}

                  <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                    DRIVING LICENSE NUMBER *
                  </Typography>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <TextInput
                      style={[
                        styles.input,
                        { flex: 1, marginBottom: 0 },
                        fieldErrors.licenseNumber ? { borderColor: '#DC2626' } : null,
                      ]}
                      value={licenseNumber}
                      onChangeText={(t) => {
                        setLicenseNumber(t);
                        setIsDlVerified(false);
                        clearFieldError('licenseNumber');
                      }}
                      placeholder="e.g. KL-07-2022-0045892"
                      placeholderTextColor="#94A3B8"
                      autoCapitalize="characters"
                    />
                    <TouchableOpacity
                      style={{
                        backgroundColor: isDlVerified ? '#16A34A' : '#0F4A2B',
                        paddingHorizontal: 14,
                        paddingVertical: 12,
                        borderRadius: 10,
                      }}
                      onPress={handleVerifyDl}
                      disabled={kycBusy === 'dl'}
                    >
                      <Typography variant="xs" weight="bold" color="#FFFFFF">
                        {isDlVerified ? 'Verified ✓' : kycBusy === 'dl' ? 'Checking...' : 'Verify DL'}
                      </Typography>
                    </TouchableOpacity>
                  </View>
                  {renderFieldError('licenseNumber')}

                  <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                    OPERATING KERALA DISTRICT *
                  </Typography>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.pillsScroll}>
                    {KERALA_DISTRICTS.map((d) => (
                      <TouchableOpacity
                        key={d}
                        style={[
                          styles.pill,
                          district === d ? styles.pillActive : styles.pillInactive,
                        ]}
                        onPress={() => setDistrict(d)}
                        activeOpacity={0.7}
                      >
                        <Typography
                          variant="xs"
                          weight="bold"
                          color={district === d ? '#FFFFFF' : '#475569'}
                        >
                          {d}
                        </Typography>
                      </TouchableOpacity>
                    ))}
                  </ScrollView>

                  <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                    YEARS OF DRIVING EXPERIENCE
                  </Typography>
                  <View style={styles.expRow}>
                    {[1, 2, 3, 5, 8].map((yr) => (
                      <TouchableOpacity
                        key={yr}
                        style={[
                          styles.expBtn,
                          experienceYears === yr ? styles.expBtnActive : styles.expBtnInactive,
                        ]}
                        onPress={() => setExperienceYears(yr)}
                      >
                        <Typography
                          variant="xs"
                          weight="bold"
                          color={experienceYears === yr ? '#FFFFFF' : '#475569'}
                        >
                          {yr}+ yrs
                        </Typography>
                      </TouchableOpacity>
                    ))}
                  </View>
                </View>
              )}

              {/* ═══════════════════════════════════════════════════════════════════════
                  STEP 2: VEHICLE DETAILS & CATEGORY
                 ═══════════════════════════════════════════════════════════════════════ */}
              {step === 2 && (
                <View style={styles.stepContainer}>
                  <View style={styles.stepBanner}>
                    <Icon library="Ionicons" name="car-sport-outline" size={26} color="#0F4A2B" />
                    <View style={{ marginLeft: 12, flex: 1 }}>
                      <Typography variant="body1" weight="bold" color="#0F4A2B">
                        Select Vehicle Category
                      </Typography>
                      <Typography variant="xs" color="#2D5A3F">
                        Choose the transit service you intend to operate
                      </Typography>
                    </View>
                  </View>

                  <View style={styles.catGrid}>
                    {VEHICLE_CATEGORIES.map((cat) => {
                      const isSelected = categoryCode === cat.code;
                      return (
                        <TouchableOpacity
                          key={cat.code}
                          style={[
                            styles.catCard,
                            isSelected ? styles.catCardActive : styles.catCardInactive,
                          ]}
                          onPress={() => handleCategorySelect(cat)}
                          activeOpacity={0.8}
                        >
                          <View style={styles.catCardTop}>
                            <View style={[styles.catIconWrap, isSelected && { backgroundColor: '#0F4A2B' }]}>
                              <Icon
                                library={cat.iconLibrary}
                                name={cat.icon}
                                size={22}
                                color={isSelected ? '#FFFFFF' : '#0F4A2B'}
                              />
                            </View>
                            <View style={styles.capacityBadge}>
                              <Icon library="Ionicons" name="people" size={12} color="#0F4A2B" />
                              <Typography variant="xs" weight="bold" color="#0F4A2B" style={{ marginLeft: 3 }}>
                                {cat.capacity}
                              </Typography>
                            </View>
                          </View>

                          <Typography variant="body2" weight="bold" color="#0F172A" style={{ marginTop: 8 }}>
                            {cat.name}
                          </Typography>
                          <Typography variant="xs" color={Colors.textSecondary} style={{ marginTop: 2 }}>
                            {cat.description}
                          </Typography>
                        </TouchableOpacity>
                      );
                    })}
                  </View>

                  <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                    VEHICLE OWNERSHIP *
                  </Typography>
                  <View style={{ flexDirection: 'row', gap: 10, marginBottom: 12 }}>
                    {(['OWNED', 'RENTED'] as const).map((type) => {
                      const active = ownershipType === type;
                      return (
                        <TouchableOpacity
                          key={type}
                          style={{
                            flex: 1,
                            paddingVertical: 12,
                            borderRadius: 10,
                            borderWidth: 1.5,
                            borderColor: active ? '#0F4A2B' : '#CBD5E1',
                            backgroundColor: active ? '#ECFDF5' : '#FFFFFF',
                            alignItems: 'center',
                          }}
                          onPress={() => setOwnershipType(type)}
                        >
                          <Typography variant="xs" weight="bold" color={active ? '#0F4A2B' : '#475569'}>
                            {type === 'OWNED' ? 'Owned by Me' : 'Rented / Leased'}
                          </Typography>
                        </TouchableOpacity>
                      );
                    })}
                  </View>

                  {ownershipType === 'RENTED' && (
                    <View style={{
                      backgroundColor: '#FEF3C7',
                      borderColor: '#F59E0B',
                      borderWidth: 1,
                      borderRadius: 10,
                      padding: 12,
                      marginBottom: 14,
                    }}>
                      <Typography variant="xs" weight="bold" color="#92400E">
                        Rented Vehicle Notice
                      </Typography>
                      <Typography variant="xs" color="#78350F" style={{ marginTop: 4 }}>
                        Rented vehicles are flagged for Admin review to verify owner consent/NOC before your driver account is approved.
                      </Typography>
                    </View>
                  )}

                  <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                    REGISTRATION NUMBER (NUMBER PLATE) *
                  </Typography>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <TextInput
                      style={[
                        styles.input,
                        { flex: 1, marginBottom: 0 },
                        fieldErrors.regNumber ? { borderColor: '#DC2626' } : null,
                      ]}
                      value={regNumber}
                      onChangeText={(t) => {
                        setRegNumber(t);
                        setIsRcVerified(false);
                        clearFieldError('regNumber');
                      }}
                      placeholder="e.g. KL 07 CA 4589"
                      placeholderTextColor="#94A3B8"
                      autoCapitalize="characters"
                    />
                    <TouchableOpacity
                      style={{
                        backgroundColor: isRcVerified ? '#16A34A' : '#0F4A2B',
                        paddingHorizontal: 14,
                        paddingVertical: 12,
                        borderRadius: 10,
                      }}
                      onPress={handleVerifyRc}
                      disabled={kycBusy === 'rc'}
                    >
                      <Typography variant="xs" weight="bold" color="#FFFFFF">
                        {isRcVerified ? 'Verified ✓' : kycBusy === 'rc' ? 'Checking...' : 'Verify RC'}
                      </Typography>
                    </TouchableOpacity>
                  </View>
                  {renderFieldError('regNumber')}
                  {rcOwnerName ? (
                    <Typography variant="xs" color="#0F4A2B" style={{ marginTop: 4, marginBottom: 6 }}>
                      RC Registered Owner: {rcOwnerName}
                    </Typography>
                  ) : null}

                  <View style={styles.formRow}>
                    <View style={{ flex: 1, marginRight: 8 }}>
                      <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                        MAKE (MANUFACTURER) *
                      </Typography>
                      <TextInput
                        style={[styles.input, fieldErrors.make ? { borderColor: '#DC2626', marginBottom: 0 } : null]}
                        value={make}
                        onChangeText={(t) => {
                          setMake(t);
                          clearFieldError('make');
                        }}
                        placeholder="e.g. Bajaj, Maruti"
                        placeholderTextColor="#94A3B8"
                      />
                      {renderFieldError('make')}
                    </View>
                    <View style={{ flex: 1, marginLeft: 8 }}>
                      <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                        MODEL *
                      </Typography>
                      <TextInput
                        style={[styles.input, fieldErrors.model ? { borderColor: '#DC2626', marginBottom: 0 } : null]}
                        value={model}
                        onChangeText={(t) => {
                          setModel(t);
                          clearFieldError('model');
                        }}
                        placeholder="e.g. RE Compact, Dzire"
                        placeholderTextColor="#94A3B8"
                      />
                      {renderFieldError('model')}
                    </View>
                  </View>

                  <View style={styles.formRow}>
                    <View style={{ flex: 1, marginRight: 8 }}>
                      <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                        YEAR *
                      </Typography>
                      <TextInput
                        style={[styles.input, fieldErrors.manufactureYear ? { borderColor: '#DC2626', marginBottom: 0 } : null]}
                        value={manufactureYear}
                        onChangeText={(t) => {
                          setManufactureYear(t);
                          clearFieldError('manufactureYear');
                        }}
                        placeholder="2023"
                        placeholderTextColor="#94A3B8"
                        keyboardType="numeric"
                        maxLength={4}
                      />
                      {renderFieldError('manufactureYear')}
                    </View>
                    <View style={{ flex: 1, marginLeft: 8 }}>
                      <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                        COLOR *
                      </Typography>
                      <TextInput
                        style={[styles.input, fieldErrors.color ? { borderColor: '#DC2626', marginBottom: 0 } : null]}
                        value={color}
                        onChangeText={(t) => {
                          setColor(t);
                          clearFieldError('color');
                        }}
                        placeholder="Yellow & Green"
                        placeholderTextColor="#94A3B8"
                      />
                      {renderFieldError('color')}
                    </View>
                  </View>
                </View>
              )}

              {/* ═══════════════════════════════════════════════════════════════════════
                  STEP 3: DOCUMENT VERIFICATION PREVIEW
                 ═══════════════════════════════════════════════════════════════════════ */}
              {step === 3 && (
                <View style={styles.stepContainer}>
                  <View style={styles.stepBanner}>
                    <Icon library="Ionicons" name="shield-checkmark-outline" size={26} color="#0F4A2B" />
                    <View style={{ marginLeft: 12, flex: 1 }}>
                      <Typography variant="body1" weight="bold" color="#0F4A2B">
                        Submitted Documents for Admin Review
                      </Typography>
                      <Typography variant="xs" color="#2D5A3F">
                        Attach file links (optional) — Admin reviews all files before approval
                      </Typography>
                    </View>
                  </View>

                  {[
                    {
                      key: 'aadhaarUrl' as const,
                      label: 'AADHAAR DOCUMENT PHOTO / URL (OPTIONAL)',
                      shortName: 'Aadhaar',
                      value: aadhaarUrl,
                      setter: setAadhaarUrl,
                      placeholder: 'https://... (or tap Upload)',
                    },
                    {
                      key: 'dlUrl' as const,
                      label: 'DRIVING LICENSE PHOTO / URL (OPTIONAL)',
                      shortName: 'Driving License',
                      value: dlUrl,
                      setter: setDlUrl,
                      placeholder: 'https://... (or tap Upload)',
                    },
                    {
                      key: 'rcUrl' as const,
                      label: 'VEHICLE RC PHOTO / URL (OPTIONAL)',
                      shortName: 'Vehicle RC',
                      value: rcUrl,
                      setter: setRcUrl,
                      placeholder: 'https://... (or tap Upload)',
                    },
                    {
                      key: 'insuranceUrl' as const,
                      label: 'INSURANCE PHOTO / URL (OPTIONAL)',
                      shortName: 'Insurance',
                      value: insuranceUrl,
                      setter: setInsuranceUrl,
                      placeholder: 'https://... (or tap Upload)',
                    },
                  ].map((item) => (
                    <View key={item.key} style={{ marginBottom: 10 }}>
                      <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                        {item.label}
                      </Typography>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                        <TextInput
                          style={[
                            styles.input,
                            { flex: 1, marginBottom: 0 },
                            fieldErrors[item.key] ? { borderColor: '#DC2626' } : null,
                          ]}
                          value={item.value}
                          onChangeText={(t) => {
                            item.setter(t);
                            clearFieldError(item.key);
                          }}
                          placeholderTextColor="#94A3B8"
                          placeholder={item.placeholder}
                          autoCapitalize="none"
                        />
                        <TouchableOpacity
                          style={{
                            backgroundColor: item.value ? '#16A34A' : '#0F4A2B',
                            paddingHorizontal: 12,
                            paddingVertical: 12,
                            borderRadius: 10,
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 4,
                          }}
                          onPress={() => handleUploadDocImage(item.key, item.setter, item.shortName)}
                          disabled={uploadingDoc === item.key}
                        >
                          <Icon
                            library="Ionicons"
                            name={item.value ? 'checkmark-circle' : 'cloud-upload-outline'}
                            size={15}
                            color="#FFFFFF"
                          />
                          <Typography variant="xs" weight="bold" color="#FFFFFF">
                            {uploadingDoc === item.key ? 'Uploading...' : item.value ? 'Uploaded' : 'Upload'}
                          </Typography>
                        </TouchableOpacity>
                      </View>
                      {item.value && /^https?:\/\//i.test(item.value) ? (
                        <Image
                          source={{ uri: item.value }}
                          style={{
                            width: 72,
                            height: 48,
                            borderRadius: 8,
                            marginTop: 6,
                            backgroundColor: '#F1F5F9',
                          }}
                          resizeMode="cover"
                        />
                      ) : null}
                      {renderFieldError(item.key)}
                    </View>
                  ))}

                  {[
                    {
                      title: 'Driving License',
                      subtitle: `License No: ${licenseNumber}`,
                      status: 'PENDING ADMIN',
                      icon: 'id-card-outline',
                    },
                    {
                      title: 'Registration Certificate (RC)',
                      subtitle: `Plate: ${regNumber} • ${make} ${model}`,
                      status: 'PENDING ADMIN',
                      icon: 'document-text-outline',
                    },
                    {
                      title: 'Commercial Insurance Policy',
                      subtitle: 'Valid until Nov 2027 • National Insurance',
                      status: 'ACTIVE',
                      icon: 'shield-outline',
                    },
                    {
                      title: 'State Pollution (PUC)',
                      subtitle: 'Valid until Apr 2027 • Green Certified',
                      status: 'ACTIVE',
                      icon: 'leaf-outline',
                    },
                  ].map((doc, idx) => (
                    <View key={idx} style={styles.docCard}>
                      <View style={styles.docLeft}>
                        <View style={styles.docIconWrap}>
                          <Icon library="Ionicons" name={doc.icon} size={20} color="#0F4A2B" />
                        </View>
                        <View style={{ marginLeft: 12 }}>
                          <Typography variant="body2" weight="bold" color="#0F172A">
                            {doc.title}
                          </Typography>
                          <Typography variant="xs" color={Colors.textSecondary}>
                            {doc.subtitle}
                          </Typography>
                        </View>
                      </View>
                      <View style={styles.verifiedBadge}>
                        <Icon library="Ionicons" name="checkmark-circle" size={14} color="#059669" />
                        <Typography variant="xs" weight="bold" color="#059669" style={{ marginLeft: 4 }}>
                          {doc.status}
                        </Typography>
                      </View>
                    </View>
                  ))}

                  <View style={styles.fastTrackNotice}>
                    <Icon library="Ionicons" name="flash" size={16} color="#F59E0B" />
                    <Typography variant="xs" color="#78350F" style={{ marginLeft: 8, flex: 1 }}>
                      Fast-Track Partner Activation enabled. Your documents are verified instantly for testing and live dispatch.
                    </Typography>
                  </View>
                </View>
              )}

              {/* ═══════════════════════════════════════════════════════════════════════
                  STEP 4: BANK ACCOUNT FOR PAYOUTS
                 ═══════════════════════════════════════════════════════════════════════ */}
              {step === 4 && (
                <View style={styles.stepContainer}>
                  <View style={styles.stepBanner}>
                    <Icon library="Ionicons" name="wallet-outline" size={26} color="#0F4A2B" />
                    <View style={{ marginLeft: 12, flex: 1 }}>
                      <Typography variant="body1" weight="bold" color="#0F4A2B">
                        Daily Payout Bank Details
                      </Typography>
                      <Typography variant="xs" color="#2D5A3F">
                        Earned trip fares are disbursed directly every night
                      </Typography>
                    </View>
                  </View>

                  <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                    SELECT BANK *
                  </Typography>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.pillsScroll}>
                    {KERALA_BANKS.map((b) => (
                      <TouchableOpacity
                        key={b}
                        style={[
                          styles.pill,
                          bankName === b ? styles.pillActive : styles.pillInactive,
                        ]}
                        onPress={() => setBankName(b)}
                        activeOpacity={0.7}
                      >
                        <Typography
                          variant="xs"
                          weight="bold"
                          color={bankName === b ? '#FFFFFF' : '#475569'}
                        >
                          {b}
                        </Typography>
                      </TouchableOpacity>
                    ))}
                  </ScrollView>

                  <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                    ACCOUNT HOLDER NAME *
                  </Typography>
                  <TextInput
                    style={[styles.input, fieldErrors.bankAccountHolder ? { borderColor: '#DC2626', marginBottom: 0 } : null]}
                    value={bankAccountHolder}
                    onChangeText={(t) => {
                      setBankAccountHolder(t);
                      clearFieldError('bankAccountHolder');
                    }}
                    placeholder="Account Holder Name"
                    placeholderTextColor="#94A3B8"
                  />
                  {renderFieldError('bankAccountHolder')}

                  <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                    BANK ACCOUNT NUMBER *
                  </Typography>
                  <TextInput
                    style={[styles.input, fieldErrors.bankAccountNumber ? { borderColor: '#DC2626', marginBottom: 0 } : null]}
                    value={bankAccountNumber}
                    onChangeText={(t) => {
                      setBankAccountNumber(t);
                      clearFieldError('bankAccountNumber');
                    }}
                    placeholder="Account Number"
                    placeholderTextColor="#94A3B8"
                    keyboardType="numeric"
                  />
                  {renderFieldError('bankAccountNumber')}

                  <Typography variant="xs" weight="bold" color={Colors.textSecondary} style={styles.fieldLabel}>
                    IFSC CODE *
                  </Typography>
                  <TextInput
                    style={[styles.input, fieldErrors.bankIfsc ? { borderColor: '#DC2626', marginBottom: 0 } : null]}
                    value={bankIfsc}
                    onChangeText={(t) => {
                      setBankIfsc(t);
                      clearFieldError('bankIfsc');
                    }}
                    placeholder="e.g. SBIN0001234"
                    placeholderTextColor="#94A3B8"
                    autoCapitalize="characters"
                    maxLength={11}
                  />
                  {renderFieldError('bankIfsc')}
                </View>
              )}

              {/* ═══════════════════════════════════════════════════════════════════════
                  STEP 5: REVIEW & ACTIVATE
                 ═══════════════════════════════════════════════════════════════════════ */}
              {step === 5 && (
                <View style={styles.stepContainer}>
                  <View style={styles.stepBanner}>
                    <Icon library="Ionicons" name="ribbon-outline" size={26} color="#0F4A2B" />
                    <View style={{ marginLeft: 12, flex: 1 }}>
                      <Typography variant="body1" weight="bold" color="#0F4A2B">
                        Review Partner Application
                      </Typography>
                      <Typography variant="xs" color="#2D5A3F">
                        One-click partner onboarding and vehicle link
                      </Typography>
                    </View>
                  </View>

                  <Card style={styles.reviewCard}>
                    <Typography variant="body2" weight="bold" color="#0F172A" style={{ marginBottom: 12 }}>
                      Summary of Registration
                    </Typography>

                    <View style={styles.reviewRow}>
                      <Typography variant="xs" color={Colors.textSecondary}>Driver</Typography>
                      <Typography variant="xs" weight="bold" color="#0F172A">{user?.name} ({mobileNumber || user?.phone})</Typography>
                    </View>

                    <View style={styles.reviewRow}>
                      <Typography variant="xs" color={Colors.textSecondary}>District</Typography>
                      <Typography variant="xs" weight="bold" color="#0F172A">{district}</Typography>
                    </View>

                    <View style={styles.reviewRow}>
                      <Typography variant="xs" color={Colors.textSecondary}>Driving License</Typography>
                      <Typography variant="xs" weight="bold" color="#0F172A">{licenseNumber}</Typography>
                    </View>

                    <View style={styles.reviewRow}>
                      <Typography variant="xs" color={Colors.textSecondary}>Vehicle</Typography>
                      <Typography variant="xs" weight="bold" color="#0F4A2B">{make} {model} ({regNumber})</Typography>
                    </View>

                    <View style={styles.reviewRow}>
                      <Typography variant="xs" color={Colors.textSecondary}>Category</Typography>
                      <Typography variant="xs" weight="bold" color="#0F172A">{selectedCategory.name}</Typography>
                    </View>

                    <View style={[styles.reviewRow, { borderBottomWidth: 0 }]}>
                      <Typography variant="xs" color={Colors.textSecondary}>Payout Bank</Typography>
                      <Typography variant="xs" weight="bold" color="#0F172A">{bankName.split('(')[0]} •••• {bankAccountNumber.slice(-4)}</Typography>
                    </View>
                  </Card>

                  <View style={styles.agreementNotice}>
                    <Icon library="Ionicons" name="information-circle-outline" size={18} color="#0F4A2B" />
                    <Typography variant="xs" color="#2D5A3F" style={{ marginLeft: 8, flex: 1, lineHeight: 18 }}>
                      By tapping Activate, you agree to the Tazki Driver Partner terms, zero surge fare regulations, and customer safety commitments.
                    </Typography>
                  </View>
                </View>
              )}
            </>
          )}
        </ScrollView>

        {/* ── Inline API / Validation Feedback Banner ── */}
        {!isCompleted && apiBanner && (
          <View
            style={{
              marginHorizontal: Spacing.base,
              marginBottom: 8,
              paddingHorizontal: 12,
              paddingVertical: 10,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: apiBanner.type === 'error' ? '#FECACA' : '#BBF7D0',
              backgroundColor: apiBanner.type === 'error' ? '#FEF2F2' : '#F0FDF4',
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <Icon
              library="Ionicons"
              name={apiBanner.type === 'error' ? 'alert-circle' : 'checkmark-circle'}
              size={18}
              color={apiBanner.type === 'error' ? '#DC2626' : '#16A34A'}
            />
            <Typography
              variant="xs"
              weight="semiBold"
              color={apiBanner.type === 'error' ? '#991B1B' : '#166534'}
              style={{ flex: 1 }}
            >
              {apiBanner.message}
            </Typography>
          </View>
        )}

        {/* ── Persistent Bottom Action Buttons ── */}
        {!isCompleted && (
          <View style={styles.bottomBar}>
            {step > 1 && (
              <TouchableOpacity
                style={styles.backButton}
                onPress={handleBack}
                disabled={isSubmitting}
                activeOpacity={0.7}
              >
                <Typography variant="body2" weight="bold" color="#475569">
                  Back
                </Typography>
              </TouchableOpacity>
            )}

            <TouchableOpacity
              style={[
                styles.primaryBtn,
                step === 1 && { flex: 1 },
                isSubmitting && { opacity: 0.8 },
              ]}
              onPress={step === 5 ? handleSubmit : handleNext}
              disabled={isSubmitting}
              activeOpacity={0.85}
            >
              {isSubmitting ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <Typography variant="body2" weight="bold" color="#FFFFFF">
                  {step === 5 ? 'Activate Driver Account 🚖' : 'Continue →'}
                </Typography>
              )}
            </TouchableOpacity>
          </View>
        )}
      </KeyboardAvoidingView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  modalRoot: {
    flex: 1,
    backgroundColor: '#FFFFFF',
  },
  header: {
    paddingTop: Platform.OS === 'ios' ? 54 : 20,
    paddingHorizontal: 20,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
    backgroundColor: '#FFFFFF',
  },
  headerTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitleWrap: {
    alignItems: 'center',
  },
  progressTrack: {
    flexDirection: 'row',
    gap: 6,
    marginTop: 14,
  },
  progressBarSegment: {
    flex: 1,
    height: 4,
    borderRadius: 2,
  },
  progressBarActive: {
    backgroundColor: '#0F4A2B',
  },
  progressBarInactive: {
    backgroundColor: '#E2E8F0',
  },
  scrollArea: {
    flex: 1,
  },
  scrollContent: {
    padding: 20,
    paddingBottom: 40,
  },
  stepContainer: {
    flex: 1,
  },
  stepBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#E8F5E9',
    padding: 14,
    borderRadius: 12,
    marginBottom: 20,
    borderWidth: 1,
    borderColor: '#C8E6C9',
  },
  fieldLabel: {
    marginTop: 14,
    marginBottom: 6,
    letterSpacing: 0.5,
  },
  input: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1.5,
    borderColor: '#E2E8F0',
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 14,
    color: '#0F172A',
    fontWeight: '500',
  },
  pillsScroll: {
    marginTop: 4,
    marginBottom: 6,
  },
  pill: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    marginRight: 8,
    borderWidth: 1,
  },
  pillActive: {
    backgroundColor: '#0F4A2B',
    borderColor: '#0F4A2B',
  },
  pillInactive: {
    backgroundColor: '#F8FAFC',
    borderColor: '#E2E8F0',
  },
  expRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 6,
  },
  expBtn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 8,
    alignItems: 'center',
    borderWidth: 1,
  },
  expBtnActive: {
    backgroundColor: '#0F4A2B',
    borderColor: '#0F4A2B',
  },
  expBtnInactive: {
    backgroundColor: '#F8FAFC',
    borderColor: '#E2E8F0',
  },
  catGrid: {
    gap: 12,
    marginBottom: 10,
  },
  catCard: {
    padding: 14,
    borderRadius: 12,
    borderWidth: 1.5,
  },
  catCardActive: {
    borderColor: '#0F4A2B',
    backgroundColor: '#F0FDF4',
  },
  catCardInactive: {
    borderColor: '#E2E8F0',
    backgroundColor: '#FFFFFF',
  },
  catCardTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  catIconWrap: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#E8F5E9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  capacityBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#E8F5E9',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 12,
  },
  formRow: {
    flexDirection: 'row',
    marginTop: 6,
  },
  docCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 14,
    backgroundColor: '#F8FAFC',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 12,
  },
  docLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  docIconWrap: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#E8F5E9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  verifiedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#A7F3D0',
  },
  fastTrackNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF3C7',
    padding: 12,
    borderRadius: 10,
    marginTop: 8,
    borderWidth: 1,
    borderColor: '#FDE68A',
  },
  reviewCard: {
    padding: 16,
    borderRadius: 12,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 16,
  },
  reviewRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  agreementNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#E8F5E9',
    padding: 12,
    borderRadius: 10,
  },
  bottomBar: {
    flexDirection: 'row',
    padding: 16,
    borderTopWidth: 1,
    borderTopColor: '#E2E8F0',
    backgroundColor: '#FFFFFF',
    gap: 12,
  },
  backButton: {
    paddingVertical: 14,
    paddingHorizontal: 20,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtn: {
    flex: 2,
    backgroundColor: '#0F4A2B',
    paddingVertical: 14,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  successContainer: {
    alignItems: 'center',
    paddingVertical: 20,
  },
  successIconBadge: {
    width: 100,
    height: 100,
    borderRadius: 50,
    backgroundColor: '#E8F5E9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  successCard: {
    width: '100%',
    padding: 16,
    marginTop: 24,
    borderRadius: 12,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  successCardRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  launchConsoleBtn: {
    width: '100%',
    backgroundColor: '#0F4A2B',
    paddingVertical: 16,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 24,
  },
});

export default DriverRegistrationModal;

