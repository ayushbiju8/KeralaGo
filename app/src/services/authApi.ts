import { Platform } from 'react-native';
import { User, UserRole } from '../types/user';
import { setAuthToken, getAuthToken, API_BASE_URL } from './apiClient';

const API_BASE = API_BASE_URL;

async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 45000
): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error('Request timed out. Please try again.');
    }
    throw err;
  } finally {
    clearTimeout(id);
  }
}

export interface SendOtpParams {
  mode?: 'LOGIN' | 'REGISTER';
  mobileNumber?: string;
  email?: string;
  role?: UserRole;
  fullName?: string;
}

export interface SendOtpResponse {
  success: boolean;
  message: string;
  channel?: 'EMAIL' | 'MOBILE';
  identifier?: string;
  mobile_number?: string;
  email?: string;
  request_id?: string;
  dev_otp?: string;
  user_exists?: boolean;
  role?: UserRole;
  full_name?: string;
  mode?: 'LOGIN' | 'REGISTER';
}

export interface VerifyOtpParams {
  mode?: 'LOGIN' | 'REGISTER';
  mobileNumber?: string;
  email?: string;
  otp: string;
  requestId?: string;
  request_id?: string;
  role?: UserRole;
  fullName?: string;
}

export interface VerifyOtpResponse {
  success: boolean;
  token: string;
  token_type?: string;
  user: User;
  message?: string;
  mode?: 'LOGIN' | 'REGISTER';
}

export const sendOtpApi = async (
  target: string | SendOtpParams,
  defaultRole: UserRole = 'USER'
): Promise<SendOtpResponse> => {
  const isObject = typeof target === 'object' && target !== null;
  const rawMobile = isObject ? target.mobileNumber : target;
  const rawEmail = isObject ? target.email : undefined;
  const role = (isObject ? target.role : defaultRole) || defaultRole;
  const mode = isObject && target.mode ? target.mode : 'LOGIN';
  const fullName = isObject ? target.fullName : undefined;

  const requestBody: any = { mode, role };
  if (rawEmail) {
    requestBody.email = rawEmail.trim().toLowerCase();
  } else if (rawMobile) {
    requestBody.mobile_number = rawMobile.trim();
  }
  if (fullName) {
    requestBody.full_name = fullName.trim();
  }

  const res = await fetchWithTimeout(`${API_BASE}/auth/send-otp/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok || data.success === false) {
    const errorMsg =
      data.message ||
      data.detail ||
      (typeof data === 'object' ? Object.values(data).flat().join(' ') : 'Failed to send OTP');
    throw new Error(errorMsg);
  }

  return data;
};

export const verifyOtpApi = async (
  target: string | VerifyOtpParams,
  code?: string,
  defaultRole: UserRole = 'USER',
  defaultName?: string
): Promise<VerifyOtpResponse> => {
  const isObject = typeof target === 'object' && target !== null;
  const rawMobile = isObject ? target.mobileNumber : target;
  const rawEmail = isObject ? target.email : undefined;
  const otp = isObject ? target.otp : code || '';
  const role = (isObject ? target.role : defaultRole) || defaultRole;
  const fullName = isObject ? target.fullName : defaultName;
  const mode = isObject && target.mode ? target.mode : 'LOGIN';

  const requestBody: any = {
    mode: mode,
    otp: otp.trim(),
    role: role,
    full_name: fullName,
  };
  const reqId = isObject ? (target.requestId || target.request_id) : undefined;
  if (reqId) {
    requestBody.request_id = reqId.trim();
  }
  if (rawEmail) {
    requestBody.email = rawEmail.trim().toLowerCase();
  } else if (rawMobile) {
    requestBody.mobile_number = rawMobile.trim();
  }

  const res = await fetchWithTimeout(`${API_BASE}/auth/verify-otp/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok || !data.success) {
    const errorMsg =
      data.message ||
      data.detail ||
      (typeof data === 'object' ? Object.values(data).flat().join(' ') : 'OTP verification failed');
    throw new Error(errorMsg);
  }

  // Store token for subsequent authenticated API calls
  if (data.token) {
    setAuthToken(data.token);
  }

  return data;
};

export const fetchUserProfileApi = async (
  mobileNumber?: string,
  userId?: string,
  email?: string
): Promise<User | null> => {
  try {
    const params = new URLSearchParams();
    if (mobileNumber) params.append('mobile_number', mobileNumber);
    if (userId) params.append('user_id', userId);
    if (email) params.append('email', email);

    const headers: Record<string, string> = {};
    const token = getAuthToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const query = params.toString() ? `?${params.toString()}` : '';
    const res = await fetchWithTimeout(`${API_BASE}/auth/profile/${query}`, {
      headers,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return {
      id: data.id,
      name: data.name,
      phone: data.phone,
      email: data.email,
      role: data.role,
      avatar: data.avatar,
      gender: data.gender,
      rating: data.rating ?? 4.88,
      totalRides: data.totalRides ?? 34,
      isOnline: data.is_driver ? true : undefined,
    };
  } catch (err) {
    console.warn('[authApi] fetchUserProfile error:', err);
    return null;
  }
};

export const updateUserProfileApi = async (
  identifier: { mobileNumber?: string; email?: string } | string,
  fullName?: string,
  defaultPaymentMethod?: string,
  gender?: string
): Promise<boolean> => {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = getAuthToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const body: any = {
      full_name: fullName,
      default_payment_method: defaultPaymentMethod,
      gender: gender,
    };
    if (typeof identifier === 'object') {
      if (identifier.mobileNumber) body.mobile_number = identifier.mobileNumber;
      if (identifier.email) body.email = identifier.email;
    } else {
      body.mobile_number = identifier;
    }

    const res = await fetchWithTimeout(`${API_BASE}/auth/profile/`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(body),
    });
    return res.ok;
  } catch (err) {
    console.warn('[authApi] updateUserProfile error:', err);
    return false;
  }
};



export interface DriverRegistrationPayload {
  license_number: string;
  aadhaar_number?: string;
  date_of_birth?: string;
  ownership_type?: 'OWNED' | 'RENTED';
  district?: string;
  experience_years?: number;
  vehicle_category_code: string;
  registration_number: string;
  make: string;
  model: string;
  manufacture_year?: number;
  color?: string;
  capacity?: number;
  bank_name?: string;
  bank_account_number?: string;
  bank_ifsc?: string;
  bank_account_holder_name?: string;
}

export interface DriverRegistrationResponse {
  success: boolean;
  message?: string;
  user?: User;
  token?: string;
  vehicle?: any;
  approvalStatus?: string;
  needsManualReview?: boolean;
  scheduledApprovalAt?: string | null;
  reviewFlagReason?: string;
}

export const fetchVehicleCategoriesApi = async (): Promise<any[]> => {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/driver/categories/`);
    if (res.ok) {
      const data = await res.json();
      return data.categories || [];
    }
    return [];
  } catch (err) {
    console.warn('[authApi] fetchVehicleCategories error:', err);
    return [];
  }
};

export const registerDriverPartnerApi = async (
  payload: DriverRegistrationPayload
): Promise<DriverRegistrationResponse> => {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = getAuthToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const res = await fetchWithTimeout(`${API_BASE}/driver/register/`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      if (data.token) {
        setAuthToken(data.token);
      }
      return {
        success: true,
        message: data.message,
        user: data.user,
        token: data.token,
        vehicle: data.vehicle,
        approvalStatus: data.approvalStatus,
        needsManualReview: data.needsManualReview,
        scheduledApprovalAt: data.scheduledApprovalAt,
        reviewFlagReason: data.reviewFlagReason,
      };
    }
    return {
      success: false,
      message: data.message || 'Driver registration failed',
    };
  } catch (err: any) {
    console.warn('[authApi] registerDriverPartner error:', err);
    return {
      success: false,
      message: err.message || 'Network error during driver registration',
    };
  }
};

export const switchUserRoleApi = async (
  role?: UserRole
): Promise<{ success: boolean; role?: UserRole; user?: User; token?: string; message?: string }> => {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = getAuthToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const res = await fetchWithTimeout(`${API_BASE}/auth/switch-role/`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ role }),
    });

    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      if (data.token) {
        setAuthToken(data.token);
      }
      return {
        success: true,
        role: data.role,
        user: data.user,
        token: data.token,
      };
    }
    return {
      success: false,
      message: data.message || 'Failed to switch role',
    };
  } catch (err: any) {
    console.warn('[authApi] switchUserRole error:', err);
    return {
      success: false,
      message: err.message || 'Network error during role switch',
    };
  }
};

export interface CustomerRegistrationPayload {
  full_name: string;
  email?: string;
  gender: 'MALE' | 'FEMALE' | 'OTHER';
  default_payment_method: 'UPI' | 'CASH';
}

export const registerCustomerAccountApi = async (
  payload: CustomerRegistrationPayload
): Promise<{ success: boolean; message?: string; user?: User }> => {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = getAuthToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    const res = await fetchWithTimeout(`${API_BASE}/customer/register/`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      return { success: true, message: data.message, user: data.user };
    }
    return { success: false, message: data.message || 'Could not enable customer mode.' };
  } catch (err: any) {
    return { success: false, message: err.message || 'Network error enabling customer mode.' };
  }
};

export const deleteAccountApi = async (): Promise<{ success: boolean; message?: string }> => {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = getAuthToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    const res = await fetchWithTimeout(`${API_BASE}/auth/account/`, {
      method: 'DELETE',
      headers,
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      return { success: true, message: data.message };
    }
    return { success: false, message: data.message || 'Could not delete account.' };
  } catch (err: any) {
    return { success: false, message: err.message || 'Network error deleting account.' };
  }
};
