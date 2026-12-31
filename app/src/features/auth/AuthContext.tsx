import { Alert } from 'react-native';
import React, { createContext, useContext, useState, useCallback, useEffect, ReactNode } from 'react';
import { User, UserRole } from '../../types/user';
import {
  sendOtpApi,
  verifyOtpApi,
  googleSignInApi,
  updateUserProfileApi,
  fetchUserProfileApi,
  registerDriverPartnerApi,
  registerCustomerAccountApi,
  switchUserRoleApi,
  deleteAccountApi,
  logoutSessionApi,
  DriverRegistrationPayload,
  CustomerRegistrationPayload,
  GoogleAuthParams,
  GoogleLinkRequiredError,
  SendOtpResponse,
  SendOtpParams,
  VerifyOtpParams,
} from '../../services/authApi';
import { setAuthToken, setRefreshToken, setSessionListener, refreshAuthSession, getAuthToken, getRefreshToken, apiPost } from '../../services/apiClient';
import { telemetrySocket } from '../../services/telemetrySocket';
import { registerForPushNotificationsAsync } from '../../services/pushNotifications';
import { saveAuthSession, loadAuthSession, clearAuthSession } from '../../services/sessionStorage';

export interface AuthContextType {
  user: User | null;
  token: string | null;
  isLoading: boolean;
  isRestoringSession: boolean;
  isDriver: boolean;
  isCustomer: boolean;
  canSwitchRole: boolean;
  isDriverRegistrationOpen: boolean;
  openDriverRegistration: () => void;
  closeDriverRegistration: () => void;
  registerDriver: (payload: DriverRegistrationPayload) => Promise<import('../../services/authApi').DriverRegistrationResponse>;
  registerCustomerAccount: (payload: CustomerRegistrationPayload) => Promise<{ success: boolean; message?: string }>;
  login: (role?: UserRole) => void;
  loginWithCredentials: (
    target: string | VerifyOtpParams,
    otp?: string,
    role?: UserRole,
    name?: string
  ) => Promise<{ success: boolean; message?: string }>;
  loginWithGoogle: (params: GoogleAuthParams) => Promise<{ success: boolean; message?: string; linkRequired?: boolean }>;
  sendOtp: (
    target: string | SendOtpParams,
    role?: UserRole
  ) => Promise<SendOtpResponse>;
  updateProfile: (name: string, paymentMethod?: string, gender?: 'MALE' | 'FEMALE' | 'OTHER') => Promise<boolean>;
  logout: () => void;
  deleteAccount: () => Promise<{ success: boolean; message?: string }>;
  setRole: (role: UserRole) => void;
  toggleRole: () => void;
  toggleDriverDuty: () => void;
  refreshProfile: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isRestoringSession, setIsRestoringSession] = useState(true);
  const [isDriverRegistrationOpen, setIsDriverRegistrationOpen] = useState<boolean>(false);

  // Server validates every persisted session before exposing a role to navigation.
  useEffect(() => {
    let mounted = true;
    setSessionListener((credentials) => {
      if (!mounted) return;
      if (credentials) {
        setToken(credentials.token);
        setUser(credentials.user);
        void saveAuthSession(credentials.token, credentials.user, credentials.refresh_token);
      } else {
        telemetrySocket.disconnect();
        setToken(null);
        setUser(null);
        void clearAuthSession();
      }
    });
    loadAuthSession().then(async ({ token: savedToken, refresh }) => {
      if (!mounted || !refresh) {
        if (mounted) void clearAuthSession();
        return;
      }
      setAuthToken(savedToken);
      setRefreshToken(refresh);
      const fresh = savedToken ? await fetchUserProfileApi() : null;
      if (!mounted) return;
      if (fresh) {
        const validatedToken = getAuthToken();
        setToken(validatedToken);
        setUser(fresh);
        await saveAuthSession(validatedToken, fresh, getRefreshToken());
      } else if (getRefreshToken() && await refreshAuthSession()) {
        // The listener applies the authenticated profile and rotated credentials.
      } else {
        setAuthToken(null);
        setRefreshToken(null);
        await clearAuthSession();
      }
    }).finally(() => { if (mounted) setIsRestoringSession(false); });
    return () => {
      mounted = false;
      setSessionListener(null);
    };
  }, []);

  useEffect(() => {
    if (user?.id) {
      registerForPushNotificationsAsync().catch(() => {});
    }
  }, [user?.id]);

  const isDriver = !!(user && (user.is_driver || user.role === 'DRIVER'));
  const isCustomer = !!(user && (user.is_customer ?? user.role === 'USER'));
  const canSwitchRole = isDriver && isCustomer;

  const openDriverRegistration = useCallback(() => {
    setIsDriverRegistrationOpen(true);
  }, []);

  const closeDriverRegistration = useCallback(() => {
    setIsDriverRegistrationOpen(false);
  }, []);

  // Send OTP linked to MSG91 SMS or Gmail SMTP Email
  const sendOtp = useCallback(
    async (
      target: string | SendOtpParams,
      role: UserRole = 'USER'
    ): Promise<SendOtpResponse> => {
      setIsLoading(true);
      try {
        const res = await sendOtpApi(target, role);
        return res;
      } finally {
        setIsLoading(false);
      }
    },
    []
  );

  // Login with OTP verified against database & MSG91/SMTP
  const loginWithCredentials = useCallback(
    async (
      target: string | VerifyOtpParams,
      otp?: string,
      role: UserRole = 'USER',
      name?: string
    ): Promise<{ success: boolean; message?: string }> => {
      setIsLoading(true);
      try {
        let res = await verifyOtpApi(target, otp, role, name);
        if (res.success && res.user) {
          telemetrySocket.disconnect();
          setAuthToken(res.token);
          setRefreshToken(res.refresh_token);
          // Linking is an explicit user choice made after Google proved its
          // identity; the OTP must now prove the existing account ownership.
          if (typeof target === 'object' && target.googleLink) {
            try {
              const linked = await googleSignInApi(target.googleLink);
              if (linked.success && linked.user) res = linked;
            } catch {
              // OTP sign-in remains valid even if the optional link expired.
            }
          }
          setUser(res.user);
          setToken(res.token);
          setAuthToken(res.token);
          setRefreshToken(res.refresh_token);
          await saveAuthSession(res.token, res.user, res.refresh_token);
          registerForPushNotificationsAsync().catch(() => {});
          return { success: true };
        }
        return { success: false, message: res.message || 'Verification failed' };
      } catch (err: any) {
        return { success: false, message: err.message || 'Login error' };
      } finally {
        setIsLoading(false);
      }
    },
    []
  );

  // Legacy callbacks must never synthesize an authenticated role.
  const login = useCallback((_role: UserRole = 'USER') => {}, []);

  // Register Driver Partner (Uber-style onboarding)
  const registerDriver = useCallback(
    async (payload: DriverRegistrationPayload): Promise<import('../../services/authApi').DriverRegistrationResponse> => {
      setIsLoading(true);
      try {
        const res = await registerDriverPartnerApi(payload);
        if (res.success && res.user) {
          const updatedUser = res.user;
          telemetrySocket.disconnect();
          setUser(updatedUser);
          const activeTok = res.token || getAuthToken();
          if (res.token) {
            setToken(res.token);
            setAuthToken(res.token);
          }
          saveAuthSession(activeTok, updatedUser);
          setIsDriverRegistrationOpen(false);
          if (res.approvalStatus !== 'APPROVED') {
            Alert.alert('Application submitted', res.message || 'Complete private document verification. Your account is pending approval.');
          }
          return res;
        }
        return { success: false, message: res.message || 'Driver registration failed' };
      } catch (err: any) {
        return { success: false, message: err.message || 'Network error' };
      } finally {
        setIsLoading(false);
      }
    },
    []
  );

  const registerCustomerAccount = useCallback(
    async (payload: CustomerRegistrationPayload): Promise<{ success: boolean; message?: string }> => {
      setIsLoading(true);
      try {
        const res = await registerCustomerAccountApi(payload);
        if (res.success && res.user) {
          setUser((prev) => {
            const next = { ...(prev || {}), ...res.user! };
            saveAuthSession(getAuthToken(), next);
            return next;
          });
          return { success: true, message: res.message };
        }
        return { success: false, message: res.message || 'Could not enable customer mode.' };
      } catch (err: any) {
        return { success: false, message: err.message || 'Network error' };
      } finally {
        setIsLoading(false);
      }
    },
    []
  );

  const loginWithGoogle = useCallback(
    async (params: GoogleAuthParams): Promise<{ success: boolean; message?: string; linkRequired?: boolean }> => {
      setIsLoading(true);
      try {
        const res = await googleSignInApi(params);
        if (res.success && res.token && res.user) {
          telemetrySocket.disconnect();
          setToken(res.token);
          setAuthToken(res.token);
          setRefreshToken(res.refresh_token);
          setUser(res.user);
          await saveAuthSession(res.token, res.user, res.refresh_token);
          registerForPushNotificationsAsync().catch(() => {});
          return { success: true };
        }
        return { success: false, message: res.message || 'Google Sign-In failed.' };
      } catch (err: any) {
        return { success: false, message: err.message || 'Google Sign-In error', linkRequired: err instanceof GoogleLinkRequiredError };
      } finally {
        setIsLoading(false);
      }
    },
    []
  );

  // Update profile and persist directly to database
  const updateProfile = useCallback(
    async (name: string, paymentMethod?: string, gender?: 'MALE' | 'FEMALE' | 'OTHER'): Promise<boolean> => {
      if (!user) return false;
      const ok = await updateUserProfileApi(
        name,
        paymentMethod,
        gender
      );
      if (!ok) return false;
      setUser((prev) => {
        if (!prev) return null;
        return {
          ...prev,
          name: name || prev.name,
          defaultPaymentMethod: paymentMethod || prev.defaultPaymentMethod,
          gender: gender || prev.gender,
        };
      });
      return ok;
    },
    [user]
  );

  // Re-fetch profile dynamically from database via Bearer token
  const refreshProfile = useCallback(async () => {
    if (!user) return;
    const fresh = await fetchUserProfileApi();
    if (fresh) {
      setUser((prev) => (prev ? { ...prev, ...fresh } : fresh));
    }
  }, [user]);

  const logout = useCallback(() => {
    const refresh = getRefreshToken();
    const access = getAuthToken();
    telemetrySocket.disconnect();
    setUser(null);
    setToken(null);
    setAuthToken(null);
    setRefreshToken(null);
    setIsDriverRegistrationOpen(false);
    void clearAuthSession();
    void logoutSessionApi(refresh, access);
  }, []);

  const deleteAccount = useCallback(async (): Promise<{ success: boolean; message?: string }> => {
    const res = await deleteAccountApi();
    if (res.success) {
      telemetrySocket.disconnect();
      setUser(null);
      setToken(null);
      setAuthToken(null);
      setRefreshToken(null);
      setIsDriverRegistrationOpen(false);
      await clearAuthSession();
    }
    return res;
  }, []);

  const setRole = useCallback((role: UserRole) => {
    if (role === 'ADMIN') return;
    void switchUserRoleApi(role).then((res) => {
      if (res.success && res.user && res.token) {
        telemetrySocket.disconnect();
        setAuthToken(res.token);
        setToken(res.token);
        setUser(res.user);
        void saveAuthSession(res.token, res.user);
      } else {
        Alert.alert('Could not switch mode', res.message || 'Please try again.');
      }
    });
  }, []);

  const toggleRole = useCallback(() => {
    if (!user || !canSwitchRole) return;
    setRole(user.role === 'DRIVER' ? 'USER' : 'DRIVER');
  }, [user, canSwitchRole, setRole]);

  const toggleDriverDuty = useCallback(() => {
    setUser((prev) => {
      if (!prev || prev.role !== 'DRIVER') return prev;
      return {
        ...prev,
        isOnline: !prev.isOnline,
      };
    });

    apiPost<{ success?: boolean; isOnline?: boolean; error?: string }>('/driver/duty/toggle/', {})
      .then((res) => {
        if (res.data && typeof res.data.isOnline === 'boolean') {
          setUser((prev) => {
            if (!prev || prev.role !== 'DRIVER') return prev;
            const next = { ...prev, isOnline: res.data!.isOnline };
            if (getAuthToken()) saveAuthSession(getAuthToken(), next);
            return next;
          });
        } else if (res.error) {
          // Revert optimistic toggle if backend rejected (e.g., pending approval)
          setUser((prev) => {
            if (!prev || prev.role !== 'DRIVER') return prev;
            return { ...prev, isOnline: !prev.isOnline };
          });
        }
      })
      .catch(() => {});
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        isLoading,
        isRestoringSession,
        isDriver,
        isCustomer,
        canSwitchRole,
        isDriverRegistrationOpen,
        openDriverRegistration,
        closeDriverRegistration,
        registerDriver,
        registerCustomerAccount,
        login,
        loginWithCredentials,
        loginWithGoogle,
        sendOtp,
        updateProfile,
        refreshProfile,
        logout,
        deleteAccount,
        setRole,
        toggleRole,
        toggleDriverDuty,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextType {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}

export default AuthContext;
