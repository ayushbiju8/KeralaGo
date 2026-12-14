import { Platform } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { apiPost } from './apiClient';

export interface UploadImageOptions {
  folder?: string;
  allowsEditing?: boolean;
  aspect?: [number, number];
  quality?: number;
}

export interface UploadImageResult {
  success: boolean;
  url?: string;
  publicId?: string;
  error?: string;
  cancelled?: boolean;
}

interface CloudinarySignatureResponse {
  success: boolean;
  cloudName: string;
  apiKey: string;
  timestamp: number;
  signature: string;
  folder: string;
}

/**
 * Picks an image from the device library (Web + iOS + Android) and uploads it to Cloudinary.
 * Prefers server-signed uploads via Django `/api/uploads/cloudinary-signature/` and falls back
 * to `EXPO_PUBLIC_CLOUDINARY_UPLOAD_PRESET` if configured.
 */
export async function pickAndUploadImage(
  options: UploadImageOptions = {}
): Promise<UploadImageResult> {
  const {
    folder = 'keralago/driver-docs',
    allowsEditing = false,
    aspect,
    quality = 0.8,
  } = options;

  try {
    if (Platform.OS !== 'web') {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        return {
          success: false,
          error: 'Photo library permission is required to upload images.',
        };
      }
    }

    const picked = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing,
      aspect,
      quality,
    });

    if (picked.canceled || !picked.assets || picked.assets.length === 0) {
      return { success: false, cancelled: true };
    }

    const asset = picked.assets[0];
    return await uploadAssetToCloudinary(asset, folder);
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Could not select or upload image.',
    };
  }
}

export async function uploadAssetToCloudinary(
  asset: ImagePicker.ImagePickerAsset,
  folder = 'keralago/driver-docs'
): Promise<UploadImageResult> {
  const envCloudName = (process.env.EXPO_PUBLIC_CLOUDINARY_CLOUD_NAME || '').trim();
  const envUploadPreset = (process.env.EXPO_PUBLIC_CLOUDINARY_UPLOAD_PRESET || '').trim();

  if (!envCloudName) {
    return {
      success: false,
      error:
        'Cloudinary Cloud Name is missing (EXPO_PUBLIC_CLOUDINARY_CLOUD_NAME). Check app/.env and restart Expo.',
    };
  }

  const buildFormData = async () => {
    const fd = new FormData();
    const fileName = asset.fileName || `keralago_${Date.now()}.jpg`;
    const mimeType = asset.mimeType || 'image/jpeg';

    if (Platform.OS === 'web') {
      const resp = await fetch(asset.uri);
      const blob = await resp.blob();
      fd.append('file', blob, fileName);
    } else {
      fd.append('file', {
        uri: asset.uri,
        name: fileName,
        type: mimeType,
      } as any);
    }
    return fd;
  };

  const uploadUrl = `https://api.cloudinary.com/v1_1/${envCloudName}/image/upload`;

  // 1. If an unsigned preset is configured in app/.env, upload directly without hitting backend first
  let unsignedError = '';
  if (envUploadPreset) {
    try {
      const fd = await buildFormData();
      fd.append('folder', folder);
      fd.append('upload_preset', envUploadPreset);

      const uploadResp = await fetch(uploadUrl, { method: 'POST', body: fd });
      const data = await uploadResp.json().catch(() => ({}));
      if (uploadResp.ok && data?.secure_url) {
        return { success: true, url: data.secure_url, publicId: data.public_id };
      }
      unsignedError = data?.error?.message || `HTTP ${uploadResp.status}`;
    } catch (err: any) {
      unsignedError = err?.message || 'Network error uploading to Cloudinary.';
    }
  }

  // 2. Try server-signed upload via Django (/api/uploads/cloudinary-signature/)
  let sigError = '';
  try {
    const sigRes = await apiPost<CloudinarySignatureResponse>('/uploads/cloudinary-signature/', {
      folder,
    });
    if (sigRes.data?.success && sigRes.data.signature && sigRes.data.cloudName) {
      const fd = await buildFormData();
      fd.append('folder', sigRes.data.folder || folder);
      fd.append('api_key', sigRes.data.apiKey);
      fd.append('timestamp', String(sigRes.data.timestamp));
      fd.append('signature', sigRes.data.signature);

      const signedResp = await fetch(
        `https://api.cloudinary.com/v1_1/${sigRes.data.cloudName}/image/upload`,
        { method: 'POST', body: fd }
      );
      const signedData = await signedResp.json().catch(() => ({}));
      if (signedResp.ok && signedData?.secure_url) {
        return { success: true, url: signedData.secure_url, publicId: signedData.public_id };
      }
      sigError = signedData?.error?.message || `Cloudinary signed upload HTTP ${signedResp.status}`;
    } else {
      sigError = sigRes.error || 'Server upload signature endpoint unavailable.';
    }
  } catch (err: any) {
    sigError = err?.message || 'Could not reach upload signature endpoint.';
  }

  return {
    success: false,
    error: unsignedError
      ? `Cloudinary upload failed: ${unsignedError}${sigError ? ` (Server fallback: ${sigError})` : ''}`
      : sigError || 'Cloudinary upload failed. Please check your upload preset and backend deployment.',
  };
}
