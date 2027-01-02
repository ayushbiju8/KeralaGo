import React, { useState, useEffect } from 'react';
import {
  View,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as WebBrowser from 'expo-web-browser';
import * as Google from 'expo-auth-session/providers/google';
import { useAuth } from '../../hooks/useAuth';
import { useTheme } from '../../features/theme';
import { Typography, Button, Badge, Icon, Card } from '../../components/atoms';
import { TermsAndConditionsModal } from '../../components/organisms';
import { TERMS_PREAMBLE } from '../../constants/termsAndConditions';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';
import { UserRole } from '../../types/user';

WebBrowser.maybeCompleteAuthSession();

type AuthTab = 'LOGIN' | 'REGISTER';

interface PresetAccount {
  label: string;
  identifier: string;
  role: UserRole;
  desc: string;
}

const IS_DEV_MODE = typeof __DEV__ !== 'undefined' && __DEV__;

const PRESET_ACCOUNTS: PresetAccount[] = IS_DEV_MODE
  ? [
      { label: 'Verified Gmail', identifier: 'couplespaceofficial@gmail.com', role: 'USER', desc: 'Gmail SMTP' },
    ]
  : [];

const AuthScreen: React.FC = () => {
  const { loginWithCredentials, loginWithGoogle, sendOtp, isLoading } = useAuth();
  const { colors, isDark } = useTheme();

  // Tab: LOGIN vs REGISTER
  const [activeTab, setActiveTab] = useState<AuthTab>('LOGIN');
  const [step, setStep] = useState<'INPUT' | 'OTP'>('INPUT');

  // Form Fields
  const [fullName, setFullName] = useState<string>('');
  const [emailAddress, setEmailAddress] = useState<string>('');
  const [selectedRole, setSelectedRole] = useState<UserRole>('USER');

  // Verification state
  const [otpCode, setOtpCode] = useState<string>('');
  const [demoHint, setDemoHint] = useState<string>('');
  const [infoMessage, setInfoMessage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [resendTimer, setResendTimer] = useState<number>(30);
  const [acceptedTerms, setAcceptedTerms] = useState<boolean>(false);
  const [termsModalVisible, setTermsModalVisible] = useState<boolean>(false);

  const googleWebClientId = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID || '';
  const googleAndroidClientId = process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID || googleWebClientId;
  const googleIosClientId = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID || googleWebClientId;
  const isGoogleConfigured =
    Platform.OS === 'android'
      ? Boolean(googleAndroidClientId)
      : Platform.OS === 'ios'
      ? Boolean(googleIosClientId)
      : Boolean(googleWebClientId);

  const [googleRequest, googleResponse, promptGoogleAsync] = Google.useAuthRequest({
    webClientId: googleWebClientId || 'unconfigured-web-client-id',
    androidClientId: googleAndroidClientId || 'unconfigured-android-client-id',
    iosClientId: googleIosClientId || 'unconfigured-ios-client-id',
  });

  useEffect(() => {
    if (googleResponse?.type === 'success') {
      const idToken = googleResponse.authentication?.idToken || (googleResponse.params as any)?.id_token;
      const accessToken = googleResponse.authentication?.accessToken;
      if (idToken || accessToken) {
        setErrorMessage('');
        loginWithGoogle({ idToken, accessToken, role: selectedRole })
          .then((res) => {
            if (!res.success) {
              setErrorMessage(res.message || 'Google Sign-In failed.');
            }
          })
          .catch((err: any) => {
            setErrorMessage(err?.message || 'Google Sign-In failed.');
          });
      } else {
        setErrorMessage('Google did not return an authentication token.');
      }
    } else if (googleResponse?.type === 'error') {
      setErrorMessage(googleResponse.error?.message || 'Google Sign-In was cancelled or failed.');
    }
  }, [googleResponse, loginWithGoogle, selectedRole]);

  useEffect(() => {
    let interval: any = null;
    if (step === 'OTP' && resendTimer > 0) {
      interval = setInterval(() => {
        setResendTimer((prev) => prev - 1);
      }, 1000);
    }
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [step, resendTimer]);

  const switchTab = (tab: AuthTab) => {
    setActiveTab(tab);
    setErrorMessage('');
    setInfoMessage('');
    setStep('INPUT');
    setOtpCode('');
  };

  const handleSendOtp = async () => {
    setErrorMessage('');
    setInfoMessage('');

    if (activeTab === 'REGISTER' && !fullName.trim()) {
      setErrorMessage('Please enter your Full Name to register.');
      return;
    }
    if (activeTab === 'REGISTER' && !acceptedTerms) {
      setErrorMessage('Please read and accept Tazki Terms & Conditions to register.');
      return;
    }

    const cleanEmail = emailAddress.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@') || !cleanEmail.includes('.')) {
      setErrorMessage('Please enter a valid email address.');
      return;
    }

    try {
      const res = await sendOtp({
        mode: activeTab,
        email: cleanEmail,
        role: selectedRole,
        fullName: activeTab === 'REGISTER' ? fullName.trim() : undefined,
      });

      if (res && res.success) {
        setInfoMessage(res.message || `Verification code sent to ${cleanEmail}`);
        setDemoHint(res.dev_otp || '');
        setOtpCode('');
        setStep('OTP');
        setResendTimer(30);
      } else {
        setErrorMessage(res?.message || 'Failed to dispatch verification email.');
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Error communicating with authentication server.');
    }
  };

  const handleVerifyOtp = async () => {
    setErrorMessage('');
    if (!otpCode || otpCode.trim().length === 0) {
      setErrorMessage('Please enter the 4-digit verification code.');
      return;
    }

    try {
      const res = await loginWithCredentials({
        mode: activeTab,
        email: emailAddress.trim().toLowerCase(),
        otp: otpCode.trim(),
        role: selectedRole,
        fullName: activeTab === 'REGISTER' ? fullName.trim() : undefined,
      });
      if (!res.success) {
        setErrorMessage(res.message || 'Invalid verification code. Please check and try again.');
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Verification failed. Please check the code.');
    }
  };

  const handleGooglePress = () => {
    setErrorMessage('');
    if (activeTab === 'REGISTER' && !acceptedTerms) {
      setErrorMessage('Please read and accept Tazki Terms & Conditions to register.');
      return;
    }
    if (!isGoogleConfigured) {
      setErrorMessage(
        'Google Sign-In is not configured yet. Add EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID to app/.env and restart Expo.'
      );
      return;
    }
    promptGoogleAsync();
  };

  const handleSelectPreset = (preset: PresetAccount) => {
    setSelectedRole(preset.role);
    setEmailAddress(preset.identifier);
    setErrorMessage('');
  };

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: colors.background }]}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.inner}
      >
        <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
          {/* Brand Header */}
          <View style={styles.brandContainer}>
            <Typography variant="h1" weight="bold" color={colors.primary} align="center">
              Tazki
            </Typography>
            <Typography variant="body1" color={colors.textSecondary} align="center">
              God&apos;s Own Ride-Hailing Platform
            </Typography>
          </View>

          {/* Form Card */}
          <Card shadow="md" style={[styles.card, { backgroundColor: colors.surfaceCard, borderColor: colors.border }]}>
            {/* Top Switcher: Login vs Register */}
            {step === 'INPUT' && (
              <View style={[styles.authTabSwitcher, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                <TouchableOpacity
                  style={[styles.authTab, activeTab === 'LOGIN' && { backgroundColor: colors.primary }]}
                  onPress={() => switchTab('LOGIN')}
                  activeOpacity={0.8}
                >
                  <Icon
                    library="Ionicons"
                    name="log-in-outline"
                    size="sm"
                    color={activeTab === 'LOGIN' ? Colors.white : colors.textSecondary}
                  />
                  <Typography
                    variant="body2"
                    weight="bold"
                    color={activeTab === 'LOGIN' ? Colors.white : colors.textSecondary}
                  >
                    Login
                  </Typography>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[styles.authTab, activeTab === 'REGISTER' && { backgroundColor: colors.primary }]}
                  onPress={() => switchTab('REGISTER')}
                  activeOpacity={0.8}
                >
                  <Icon
                    library="Ionicons"
                    name="person-add-outline"
                    size="sm"
                    color={activeTab === 'REGISTER' ? Colors.white : Colors.textSecondary}
                  />
                  <Typography
                    variant="body2"
                    weight="bold"
                    color={activeTab === 'REGISTER' ? Colors.white : Colors.textSecondary}
                  >
                    Register
                  </Typography>
                </TouchableOpacity>
              </View>
            )}

            {/* Error Banner */}
            {errorMessage ? (
              <View style={styles.errorBanner}>
                <Icon library="Ionicons" name="alert-circle" size={20} color={Colors.danger} />
                <Typography variant="caption" color={Colors.danger} style={{ marginLeft: Spacing.xs, flex: 1, lineHeight: 18 }}>
                  {errorMessage}
                </Typography>
              </View>
            ) : null}

            {/* Info Banner */}
            {infoMessage && step === 'OTP' ? (
              <View style={styles.infoBanner}>
                <Icon library="Ionicons" name="checkmark-circle" size={18} color={Colors.primary} />
                <Typography variant="caption" color={Colors.primary} style={{ marginLeft: Spacing.xs, flex: 1 }}>
                  {infoMessage}
                </Typography>
              </View>
            ) : null}

            {step === 'INPUT' ? (
              <>
                <Typography variant="h4" weight="bold" color={Colors.textPrimary} style={{ marginTop: Spacing.sm }}>
                  {activeTab === 'LOGIN' ? 'Login to Tazki' : 'Register New Account'}
                </Typography>
                <Typography variant="caption" color={Colors.textMuted} style={{ marginBottom: Spacing.md }}>
                  {activeTab === 'LOGIN'
                    ? 'Sign in with your email address or Google account'
                    : 'Create your account with your full name and email'}
                </Typography>

                {/* Registration: Full Name */}
                {activeTab === 'REGISTER' && (
                  <>
                    <Typography variant="label" weight="semiBold" color={Colors.textSecondary} style={{ marginBottom: Spacing.xs }}>
                      Full Name *
                    </Typography>
                    <View style={styles.inputRow}>
                      <View style={styles.inputPrefix}>
                        <Icon library="Ionicons" name="person" size={18} color={Colors.primary} />
                      </View>
                      <TextInput
                        style={styles.textInput}
                        value={fullName}
                        onChangeText={setFullName}
                        placeholderTextColor={Colors.placeholder}
                        placeholder="e.g. Ayush Biju"
                        autoCapitalize="words"
                      />
                    </View>
                  </>
                )}

                {/* Email Address Input */}
                <Typography variant="label" weight="semiBold" color={Colors.textSecondary} style={{ marginTop: Spacing.sm, marginBottom: Spacing.xs }}>
                  Email Address *
                </Typography>
                <View style={styles.inputRow}>
                  <View style={styles.inputPrefix}>
                    <Icon library="Ionicons" name="mail" size={18} color={Colors.primary} />
                  </View>
                  <TextInput
                    style={styles.textInput}
                    keyboardType="email-address"
                    autoCapitalize="none"
                    value={emailAddress}
                    onChangeText={setEmailAddress}
                    placeholderTextColor={Colors.placeholder}
                    placeholder="e.g. name@example.com"
                  />
                </View>

                {/* Role Selector */}
                <Typography variant="label" weight="semiBold" color={Colors.textSecondary} style={{ marginTop: Spacing.base, marginBottom: Spacing.xs }}>
                  Access Role:
                </Typography>
                <View style={styles.roleTabs}>
                  <TouchableOpacity
                    style={[styles.roleTab, selectedRole === 'USER' && styles.roleTabActive]}
                    onPress={() => setSelectedRole('USER')}
                  >
                    <Icon
                      library="Ionicons"
                      name="person"
                      size="sm"
                      color={selectedRole === 'USER' ? Colors.white : Colors.textSecondary}
                    />
                    <Typography
                      variant="caption"
                      weight="semiBold"
                      color={selectedRole === 'USER' ? Colors.white : Colors.textSecondary}
                    >
                      Customer
                    </Typography>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={[styles.roleTab, selectedRole === 'DRIVER' && styles.roleTabActive]}
                    onPress={() => setSelectedRole('DRIVER')}
                  >
                    <Icon
                      library="MaterialCommunityIcons"
                      name="steering"
                      size="sm"
                      color={selectedRole === 'DRIVER' ? Colors.white : Colors.textSecondary}
                    />
                    <Typography
                      variant="caption"
                      weight="semiBold"
                      color={selectedRole === 'DRIVER' ? Colors.white : Colors.textSecondary}
                    >
                      Driver Partner
                    </Typography>
                  </TouchableOpacity>

                  {activeTab === 'LOGIN' && (
                    <TouchableOpacity
                      style={[styles.roleTab, selectedRole === 'ADMIN' && styles.roleTabActive]}
                      onPress={() => setSelectedRole('ADMIN')}
                    >
                      <Icon
                        library="Ionicons"
                        name="shield-checkmark"
                        size="sm"
                        color={selectedRole === 'ADMIN' ? Colors.white : Colors.textSecondary}
                      />
                      <Typography
                        variant="caption"
                        weight="semiBold"
                        color={selectedRole === 'ADMIN' ? Colors.white : Colors.textSecondary}
                      >
                        Admin
                      </Typography>
                    </TouchableOpacity>
                  )}
                </View>

                {/* Existing DB Accounts (For quick test in LOGIN mode) */}
                {activeTab === 'LOGIN' && PRESET_ACCOUNTS.length > 0 && (
                  <>
                    <Typography variant="caption" weight="medium" color={Colors.textMuted} style={{ marginTop: Spacing.base, marginBottom: Spacing.xs }}>
                      Quick-Fill Email Account:
                    </Typography>
                    <View style={styles.chipsRow}>
                      {PRESET_ACCOUNTS.map((acc) => {
                        const isMatch = emailAddress === acc.identifier;
                        return (
                          <TouchableOpacity
                            key={acc.identifier}
                            style={[styles.seedChip, isMatch && styles.seedChipActive]}
                            onPress={() => handleSelectPreset(acc)}
                          >
                            <Typography
                              variant="caption"
                              weight={isMatch ? 'bold' : 'medium'}
                              color={isMatch ? Colors.primary : Colors.textSecondary}
                            >
                              {acc.label} ({acc.desc})
                            </Typography>
                          </TouchableOpacity>
                        );
                      })}
                    </View>
                  </>
                )}

                {/* Mandatory Terms & Conditions Preamble + Checkbox during Registration */}
                {activeTab === 'REGISTER' && (
                  <View
                    style={{
                      marginTop: Spacing.md,
                      padding: Spacing.md,
                      borderRadius: Radii.lg,
                      backgroundColor: colors.surface,
                      borderWidth: 1,
                      borderColor: !acceptedTerms && errorMessage.includes('Terms') ? Colors.danger : colors.border,
                    }}
                  >
                    <Typography variant="xs" weight="bold" color={colors.primary} style={{ marginBottom: 4 }}>
                      TERMS &amp; CONDITIONS (PREAMBLE)
                    </Typography>
                    <Typography variant="caption" color={colors.textSecondary} style={{ lineHeight: 18 }}>
                      {TERMS_PREAMBLE}
                    </Typography>
                    <TouchableOpacity
                      onPress={() => setTermsModalVisible(true)}
                      style={{ marginTop: 6, alignSelf: 'flex-start' }}
                      activeOpacity={0.75}
                    >
                      <Typography variant="caption" weight="bold" color={colors.primary}>
                        Show More (Read Full Terms &amp; Conditions) →
                      </Typography>
                    </TouchableOpacity>

                    <TouchableOpacity
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        marginTop: Spacing.sm,
                        paddingTop: Spacing.sm,
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: colors.border,
                      }}
                      onPress={() => {
                        setAcceptedTerms((prev) => !prev);
                        if (errorMessage.includes('Terms')) setErrorMessage('');
                      }}
                      activeOpacity={0.8}
                    >
                      <Icon
                        library="Ionicons"
                        name={acceptedTerms ? 'checkbox' : 'square-outline'}
                        size={20}
                        color={acceptedTerms ? colors.primary : colors.textMuted}
                      />
                      <Typography variant="caption" weight="semiBold" color={colors.textPrimary} style={{ marginLeft: 8, flex: 1 }}>
                        I have read and agree to Tazki&apos;s Terms &amp; Conditions *
                      </Typography>
                    </TouchableOpacity>
                  </View>
                )}

                {/* Submit Button */}
                <Button
                  label={
                    isLoading
                      ? 'Sending Code...'
                      : activeTab === 'LOGIN'
                      ? 'Send Login Code'
                      : 'Register & Send Code'
                  }
                  variant="primary"
                  size="lg"
                  fullWidth
                  loading={isLoading}
                  onPress={handleSendOtp}
                  style={{ marginTop: Spacing.lg }}
                />

                {/* Divider + Sign in with Google */}
                <View style={{ flexDirection: 'row', alignItems: 'center', marginVertical: Spacing.md }}>
                  <View style={{ flex: 1, height: 1, backgroundColor: Colors.border }} />
                  <Typography variant="caption" color={Colors.textMuted} style={{ marginHorizontal: Spacing.sm }}>
                    OR
                  </Typography>
                  <View style={{ flex: 1, height: 1, backgroundColor: Colors.border }} />
                </View>

                <TouchableOpacity
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    borderWidth: 1.5,
                    borderColor: Colors.border,
                    borderRadius: Radii.md,
                    paddingVertical: 13,
                    backgroundColor: Colors.white,
                    gap: 10,
                  }}
                  activeOpacity={0.85}
                  disabled={isLoading || (isGoogleConfigured && !googleRequest)}
                  onPress={handleGooglePress}
                >
                  <Icon library="Ionicons" name="logo-google" size={18} color="#DB4437" />
                  <Typography variant="body2" weight="bold" color={Colors.textPrimary}>
                    Continue with Google
                  </Typography>
                </TouchableOpacity>

                {/* Tab switch link */}
                <View style={styles.switchLinkContainer}>
                  <Typography variant="body2" color={Colors.textSecondary}>
                    {activeTab === 'LOGIN' ? "Don't have an account? " : 'Already registered? '}
                  </Typography>
                  <TouchableOpacity onPress={() => switchTab(activeTab === 'LOGIN' ? 'REGISTER' : 'LOGIN')}>
                    <Typography variant="body2" weight="bold" color={Colors.primary}>
                      {activeTab === 'LOGIN' ? 'Register here' : 'Login here'}
                    </Typography>
                  </TouchableOpacity>
                </View>
              </>
            ) : (
              <>
                {/* Step 2: Enter OTP */}
                <View style={styles.otpHeaderRow}>
                  <View style={{ flex: 1 }}>
                    <Typography variant="h4" weight="bold" color={Colors.textPrimary}>
                      {activeTab === 'LOGIN' ? 'Verify Login' : 'Verify Registration'}
                    </Typography>
                    <Typography variant="caption" color={Colors.textMuted} style={{ marginTop: 2 }}>
                      {`Code sent to ${emailAddress}`}
                    </Typography>
                  </View>
                  <TouchableOpacity onPress={() => setStep('INPUT')} style={styles.editBtn}>
                    <Typography variant="caption" weight="semiBold" color={Colors.primary}>
                      Edit Details
                    </Typography>
                  </TouchableOpacity>
                </View>

                {demoHint ? (
                  <View style={styles.hintContainer}>
                    <Badge variant="neutral" label={`Demo Code: ${demoHint}`} size="sm" />
                  </View>
                ) : null}

                {/* OTP Input - Starts Empty */}
                <TextInput
                  style={styles.otpInput}
                  keyboardType="number-pad"
                  value={otpCode}
                  onChangeText={setOtpCode}
                  placeholderTextColor={Colors.placeholder}
                  placeholder="• • • •"
                  maxLength={6}
                  autoFocus
                />

                {/* Timer & Resend */}
                <View style={styles.resendRow}>
                  {resendTimer > 0 ? (
                    <Typography variant="caption" color={Colors.textMuted}>
                      Resend code in {resendTimer}s
                    </Typography>
                  ) : (
                    <TouchableOpacity onPress={handleSendOtp} disabled={isLoading}>
                      <Typography variant="caption" weight="bold" color={Colors.primary}>
                        Resend Code
                      </Typography>
                    </TouchableOpacity>
                  )}
                </View>

                {/* Mandatory Terms & Conditions Preamble + Checkbox during Registration */}
                {activeTab === 'REGISTER' && (
                  <View
                    style={{
                      marginTop: Spacing.md,
                      padding: Spacing.md,
                      borderRadius: Radii.lg,
                      backgroundColor: colors.surface,
                      borderWidth: 1,
                      borderColor: !acceptedTerms && errorMessage.includes('Terms') ? Colors.danger : colors.border,
                    }}
                  >
                    <Typography variant="xs" weight="bold" color={colors.primary} style={{ marginBottom: 4 }}>
                      TERMS &amp; CONDITIONS (PREAMBLE)
                    </Typography>
                    <Typography variant="caption" color={colors.textSecondary} style={{ lineHeight: 18 }}>
                      {TERMS_PREAMBLE}
                    </Typography>
                    <TouchableOpacity
                      onPress={() => setTermsModalVisible(true)}
                      style={{ marginTop: 6, alignSelf: 'flex-start' }}
                      activeOpacity={0.75}
                    >
                      <Typography variant="caption" weight="bold" color={colors.primary}>
                        Show More (Read Full Terms &amp; Conditions) →
                      </Typography>
                    </TouchableOpacity>

                    <TouchableOpacity
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        marginTop: Spacing.sm,
                        paddingTop: Spacing.sm,
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: colors.border,
                      }}
                      onPress={() => {
                        setAcceptedTerms((prev) => !prev);
                        if (errorMessage.includes('Terms')) setErrorMessage('');
                      }}
                      activeOpacity={0.8}
                    >
                      <Icon
                        library="Ionicons"
                        name={acceptedTerms ? 'checkbox' : 'square-outline'}
                        size={20}
                        color={acceptedTerms ? colors.primary : colors.textMuted}
                      />
                      <Typography variant="caption" weight="semiBold" color={colors.textPrimary} style={{ marginLeft: 8, flex: 1 }}>
                        I have read and agree to Tazki&apos;s Terms &amp; Conditions *
                      </Typography>
                    </TouchableOpacity>
                  </View>
                )}

                {/* Submit Button */}
                <Button
                  label={
                    isLoading
                      ? 'Verifying...'
                      : activeTab === 'LOGIN'
                      ? `Sign In as ${selectedRole}`
                      : `Complete Registration`
                  }
                  variant="primary"
                  size="lg"
                  fullWidth
                  loading={isLoading}
                  onPress={handleVerifyOtp}
                  style={{ marginTop: Spacing.base }}
                />

                <Button
                  label="Back"
                  variant="ghost"
                  size="sm"
                  fullWidth
                  onPress={() => setStep('INPUT')}
                  style={{ marginTop: Spacing.xs }}
                />
              </>
            )}
          </Card>
        </ScrollView>
      </KeyboardAvoidingView>

      <TermsAndConditionsModal
        visible={termsModalVisible}
        onClose={() => setTermsModalVisible(false)}
        onAccept={activeTab === 'REGISTER' ? () => setAcceptedTerms(true) : undefined}
      />
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.surface,
  },
  inner: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: Spacing.base,
    paddingVertical: Spacing.xl,
    justifyContent: 'center',
    flexGrow: 1,
  },
  brandContainer: {
    alignItems: 'center',
    marginBottom: Spacing.lg,
  },
  card: {
    backgroundColor: Colors.white,
    borderRadius: Radii['2xl'],
    padding: Spacing.lg,
    ...Shadows.md,
    borderWidth: 1,
    borderColor: Colors.borderLight,
  },
  authTabSwitcher: {
    flexDirection: 'row',
    backgroundColor: Colors.surface,
    borderRadius: Radii.lg,
    padding: 4,
    marginBottom: Spacing.md,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  authTab: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: Radii.md,
    gap: Spacing.xs,
  },
  authTabActive: {
    backgroundColor: Colors.primary,
    ...Shadows.sm,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: Radii.md,
    padding: Spacing.md,
    marginBottom: Spacing.md,
  },
  infoBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#A7F3D0',
    borderRadius: Radii.md,
    padding: Spacing.sm,
    marginBottom: Spacing.md,
  },
  channelRow: {
    flexDirection: 'row',
    gap: Spacing.xs,
    marginBottom: Spacing.xs,
  },
  channelBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.xs,
    paddingVertical: Spacing.sm,
    borderRadius: Radii.md,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  channelBtnActive: {
    backgroundColor: Colors.primary,
    borderColor: Colors.primary,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1.5,
    borderColor: Colors.border,
    borderRadius: Radii.lg,
    backgroundColor: Colors.surface,
    overflow: 'hidden',
    marginBottom: Spacing.sm,
  },
  inputPrefix: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.md,
    backgroundColor: Colors.surface,
    borderRightWidth: 1,
    borderRightColor: Colors.border,
    justifyContent: 'center',
    alignItems: 'center',
  },
  textInput: {
    flex: 1,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.md,
    fontSize: 16,
    color: Colors.textPrimary,
  },
  roleTabs: {
    flexDirection: 'row',
    gap: Spacing.xs,
  },
  roleTab: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.xs,
    paddingVertical: Spacing.sm,
    borderRadius: Radii.md,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  roleTabActive: {
    backgroundColor: Colors.primary,
    borderColor: Colors.primary,
  },
  chipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.xs,
    marginTop: Spacing.xs,
  },
  seedChip: {
    paddingHorizontal: Spacing.sm,
    paddingVertical: 6,
    borderRadius: Radii.full,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  seedChipActive: {
    backgroundColor: Colors.mintLight,
    borderColor: Colors.primary,
  },
  switchLinkContainer: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: Spacing.lg,
  },
  otpHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: Spacing.md,
  },
  editBtn: {
    padding: Spacing.xs,
  },
  hintContainer: {
    alignItems: 'center',
    marginBottom: Spacing.sm,
  },
  otpInput: {
    borderWidth: 2,
    borderColor: Colors.primary,
    borderRadius: Radii.lg,
    paddingVertical: Spacing.md,
    fontSize: 24,
    fontWeight: 'bold',
    letterSpacing: 8,
    textAlign: 'center',
    color: Colors.textPrimary,
    backgroundColor: Colors.surface,
    marginVertical: Spacing.md,
  },
  resendRow: {
    alignItems: 'center',
    marginBottom: Spacing.md,
  },
});

export default AuthScreen;
