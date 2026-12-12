import { apiPost } from './apiClient';

export type PaymentPurpose = 'RIDE_PAYMENT' | 'WALLET_TOPUP';

export interface CreateOrderPayload {
  amount: number;
  purpose: PaymentPurpose;
  rideId?: string;
}

export interface RazorpayOrderResponse {
  orderId: string;
  amount: number; // paise
  amountInr: number;
  currency: string;
  receipt: string;
  keyId: string;
  isSandbox: boolean;
  name: string;
  description: string;
  purpose: PaymentPurpose;
  rideId: string | null;
  prefill: {
    name: string;
    contact: string;
    email?: string;
  };
  theme: {
    color: string;
  };
}

export interface VerifyPaymentPayload {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
  purpose: PaymentPurpose;
  rideId?: string | null;
  amount?: number;
}

export interface VerifyPaymentResponse {
  success: boolean;
  status: string;
  paymentStatus?: string;
  paymentMethod?: string;
  gatewayReference?: string;
  balance?: number;
  amount?: number;
}

export async function createPaymentOrder(
  payload: CreateOrderPayload
): Promise<RazorpayOrderResponse> {
  const res = await apiPost<RazorpayOrderResponse>('/payments/create-order/', {
    amount: payload.amount,
    purpose: payload.purpose,
    ride_id: payload.rideId,
  });

  if (res.error || !res.data) {
    throw new Error(res.error || 'Could not create payment order');
  }
  return res.data;
}

export async function verifyRazorpayPayment(
  payload: VerifyPaymentPayload
): Promise<VerifyPaymentResponse> {
  const res = await apiPost<VerifyPaymentResponse>('/payments/verify/', {
    razorpay_order_id: payload.razorpay_order_id,
    razorpay_payment_id: payload.razorpay_payment_id,
    razorpay_signature: payload.razorpay_signature,
    purpose: payload.purpose,
    ride_id: payload.rideId,
    amount: payload.amount,
  });

  if (res.error || !res.data?.success) {
    throw new Error(res.error || 'Payment verification failed');
  }
  return res.data;
}

export async function confirmCashCollection(rideId: string): Promise<VerifyPaymentResponse> {
  const res = await apiPost<VerifyPaymentResponse>(`/rides/${rideId}/confirm-cash/`, {});
  if (res.error || !res.data?.success) {
    throw new Error(res.error || 'Could not confirm cash collection');
  }
  return res.data;
}

export async function selectCashPayment(rideId: string): Promise<VerifyPaymentResponse> {
  const res = await apiPost<VerifyPaymentResponse>(`/rides/${rideId}/pay-cash/`, {});
  if (res.error || !res.data?.success) {
    throw new Error(res.error || 'Could not settle ride via Cash');
  }
  return res.data;
}
