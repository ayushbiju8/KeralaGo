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
  DriverRegistrationPayload,
  CustomerRegistrationPayload,
  GoogleAuthParams,
  SendOtpResponse,
  SendOtpParams,
  VerifyOtpParams,
} from '../../services/authApi';
import { setAuthToken, apiPost } from '../../services/apiClient';
import { registerForPushNotificationsAsync } from '../../services/pushNotifications';
import { saveAuthSession, loadAuthSession, clearAuthSession } from '../../services/sessionStorage';

export interface AuthContextType {
  user: User | null;
  token: string | null;
  isLoading: boolean;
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
  loginWithGoogle: (params: GoogleAuthParams) => Promise<{ success: boolean; message?: string }>;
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
  const [isDriverRegistrationOpen, setIsDriverRegistrationOpen] = useState<boolean>(false);

  // Hydrate persisted session from SecureStore / localStorage on app boot
  useEffect(() => {
    let mounted = true;
    loadAuthSession().then(({ token: savedToken, user: savedUser }) => {
      if (!mounted) return;
      if (savedToken && savedUser) {
        setAuthToken(savedToken);
        setToken(savedToken);
        setUser(savedUser);
        registerForPushNotificationsAsync().catch(() => {});
        fetchUserProfileApi(savedUser.phone, savedUser.id, savedUser.email)
          .then((fresh) => {
            if (mounted && fresh) {
              const merged = { ...savedUser, ...fresh };
              setUser(merged);
              saveAuthSession(savedToken, merged);
            }
          })
          .catch(() => {});
      }
    });
    return () => {
      mounted = false;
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
        const res = await verifyOtpApi(target, otp, role, name);
        if (res.success && res.user) {
          setUser(res.user);
          setToken(res.token);
          setAuthToken(res.token);
          saveAuthSession(res.token, res.user);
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

  // Quick login stub - only allowed if user is already authenticated
  const login = useCallback((role: UserRole = 'USER') => {
    setUser((prev) => (prev ? { ...prev, role } : null));
  }, []);

  // Register Driver Partner (Uber-style onboarding)
  const registerDriver = useCallback(
    async (payload: DriverRegistrationPayload): Promise<import('../../services/authApi').DriverRegistrationResponse> => {
      setIsLoading(true);
      try {
        const enrichedPayload: DriverRegistrationPayload = {
          ...payload,
          ...(payload.phone ? { phone: payload.phone } : user?.phone ? { phone: user.phone } : {}),
          ...(user?.id ? { user_id: user.id } : {}),
        };
        const res = await registerDriverPartnerApi(enrichedPayload);
        if (res.success && res.user) {
          const updatedUser = { ...res.user, is_driver: true, is_customer: true };
          setUser(updatedUser);
          const activeTok = res.token || token;
          if (res.token) {
            setToken(res.token);
            setAuthToken(res.token);
          }
          saveAuthSession(activeTok, updatedUser);
          setIsDriverRegistrationOpen(false);
          return { success: true, message: res.message, vehicle: res.vehicle };
        }
        return { success: false, message: res.message || 'Driver registration failed' };
      } catch (err: any) {
        return { success: false, message: err.message || 'Network error' };
      } finally {
        setIsLoading(false);
      }
    },
    [token]
  );

  const registerCustomerAccount = useCallback(
    async (payload: CustomerRegistrationPayload): Promise<{ success: boolean; message?: string }> => {
      setIsLoading(true);
      try {
        const res = await registerCustomerAccountApi(payload);
        if (res.success && res.user) {
          setUser((prev) => {
            const next = { ...(prev || {}), ...res.user!, is_driver: true, is_customer: true };
            saveAuthSession(token, next);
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
    async (params: GoogleAuthParams): Promise<{ success: boolean; message?: string }> => {
      setIsLoading(true);
      try {
        const res = await googleSignInApi(params);
        if (res.success && res.token && res.user) {
          setToken(res.token);
          setAuthToken(res.token);
          setUser(res.user);
          saveAuthSession(res.token, res.user);
          registerForPushNotificationsAsync().catch(() => {});
          return { success: true };
        }
        return { success: false, message: res.message || 'Google Sign-In failed.' };
      } catch (err: any) {
        return { success: false, message: err.message || 'Google Sign-In error' };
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
        { mobileNumber: user.phone, email: user.email },
        name,
        paymentMethod,
        gender
      );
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
    const fresh = await fetchUserProfileApi(user.phone, user.id, user.email);
    if (fresh) {
      setUser((prev) => (prev ? { ...prev, ...fresh } : fresh));
    }
  }, [user]);

  const logout = useCallback(() => {
    setUser(null);
    setToken(null);
    setAuthToken(null);
    setIsDriverRegistrationOpen(false);
    clearAuthSession();
  }, []);

  const deleteAccount = useCallback(async (): Promise<{ success: boolean; message?: string }> => {
    const res = await deleteAccountApi();
    if (res.success) {
      setUser(null);
      setToken(null);
      setAuthToken(null);
      setIsDriverRegistrationOpen(false);
      await clearAuthSession();
    }
    return res;
  }, []);

  const setRole = useCallback((role: UserRole) => {
    setUser((prev) => {
      if (!prev) return null;
      return {
        ...prev,
        role,
        isOnline: role === 'DRIVER' ? (prev.isOnline ?? true) : undefined,
      };
    });
  }, []);

  // Seamless switch ONLY for dual-role accounts (both Driver and Customer)
  const toggleRole = useCallback(() => {
    setUser((prev) => {
      if (!prev) return null;
      const hasDriver = !!(prev.is_driver || prev.role === 'DRIVER');
      const hasCustomer = !!(prev.is_customer ?? prev.role === 'USER');
      if (!hasDriver || !hasCustomer) {
        return prev;
      }

      if (prev.role === 'DRIVER') {
        switchUserRoleApi('USER').catch(() => {});
        return {
          ...prev,
          role: 'USER',
          isOnline: undefined,
        };
      }

      switchUserRoleApi('DRIVER').catch(() => {});
      return {
        ...prev,
        role: 'DRIVER',
        isOnline: prev.isOnline ?? true,
      };
    });
  }, []);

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
            if (token) saveAuthSession(token, next);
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
  }, [token]);

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        isLoading,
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
