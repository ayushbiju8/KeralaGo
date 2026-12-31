import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { Platform } from 'react-native';
import { apiGet, apiPost, getAuthToken } from './apiClient';

const MAX_BYTES = 1536 * 1024;
export type KycDocumentType = 'IDENTITY' | 'DRIVING_LICENSE' | 'RC' | 'INSURANCE' | 'POLICE_CLEARANCE';
type UploadGrant = { uploadToken: string; consentVersion: string };
type Submission = { success: boolean; documentId: string };
export type KycDocument = {
  id: string; type: KycDocumentType; title: string; status: string; number?: string;
  provider?: string; hasPrivateEvidence: boolean; expiresAt?: string;
};
export type DriverKycReview = {
  driverId: string; name: string; phone: string; licenseNumber: string; aadhaarMasked: string;
  approvalStatus: string; canApprove: boolean; needsManualReview: boolean; kycRejectionReason?: string;
  reviewFlagReason?: string; vehicle?: { plate: string; make: string; model: string; ownershipType: string; category: string; color: string };
  documents: KycDocument[];
};

async function base64FromPicker(asset: DocumentPicker.DocumentPickerAsset): Promise<string> {
  if (asset.size && asset.size > MAX_BYTES) throw new Error('Choose a JPEG or PNG smaller than 1.5 MB.');
  if (Platform.OS === 'web') {
    if (!asset.file) throw new Error('The selected image is unavailable.');
    if (asset.file.size > MAX_BYTES) throw new Error('Choose a smaller image.');
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read image.'));
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result.split(',')[1] : '';
        if (result) resolve(result); else reject(new Error('Could not read image.'));
      };
      reader.readAsDataURL(asset.file!);
    });
  }
  const image = new File(asset.uri);
  try {
    if (image.size > MAX_BYTES) throw new Error('Choose a smaller image.');
    return await image.base64();
  } finally {
    // The native picker copies to app cache; remove only that temporary copy after reading.
    try { image.delete(); } catch {}
  }
}

/** Invoked only after the applicant explicitly chooses private review + upload. */
export async function uploadPrivateKycDocument(type: KycDocumentType, reference: string): Promise<Submission | null> {
  // The OS picker may outlive a sign-out/account change. Never submit a file
  // chosen for an earlier auth context with the next account's credentials.
  const initiatingToken = getAuthToken();
  if (!initiatingToken) throw new Error('Sign in before selecting a document.');
  const assertSameApplicant = () => {
    if (getAuthToken() !== initiatingToken) throw new Error('Your session changed. Select the image again.');
  };
  const picked = await DocumentPicker.getDocumentAsync({ type: ['image/jpeg', 'image/png'], copyToCacheDirectory: true });
  if (picked.canceled) return null;
  const base64 = await base64FromPicker(picked.assets[0]);
  assertSameApplicant();
  const grant = await apiPost<UploadGrant>('/driver/documents/upload-grant/', { documentType: type, consent: true });
  if (!grant.fromDb || !grant.data) throw new Error(grant.error || 'Private document intake is unavailable.');
  assertSameApplicant();
  const submitted = await apiPost<Submission>('/driver/documents/upload/', {
    uploadToken: grant.data.uploadToken, consentVersion: grant.data.consentVersion,
    documentNumber: reference, imageBase64: base64,
  });
  if (!submitted.fromDb || !submitted.data?.success) throw new Error(submitted.error || 'Document was not submitted.');
  return submitted.data;
}

export async function readPrivateKycImage(id: string): Promise<string> {
  const response = await apiGet<{ imageDataUri: string } | null>(`/driver/documents/${id}/evidence/`, null);
  const image = response.data?.imageDataUri;
  if (!response.fromDb || !image?.startsWith('data:image/jpeg;base64,')) throw new Error(response.error || 'Evidence unavailable.');
  return image;
}

export function fetchDriverKycList(filter: string) {
  return apiGet<{ drivers: DriverKycReview[]; summary: { total: number; pending: number; approved: number; rejected: number } } | null>(
    `/admin/driver-kyc/${filter === 'ALL' ? '' : '?status=' + encodeURIComponent(filter)}`, null);
}

export function reviewDriver(id: string, action: 'APPROVE' | 'REJECT', reason: string) {
  return apiPost<{ success: boolean; message?: string }>(`/admin/driver-kyc/${id}/review/`, { action, reason });
}

export function reviewDocument(id: string, action: 'APPROVE' | 'REJECT', reason: string, issuerReference: string, expiresAt: string) {
  return apiPost<{ success: boolean; message?: string }>(`/admin/driver-documents/${id}/verify/`,
    { action, reason, issuerReference, expiresAt, issuerChecked: action === 'APPROVE' });
}
