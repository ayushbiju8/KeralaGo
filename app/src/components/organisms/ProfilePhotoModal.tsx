import React from 'react';
import {
  Modal,
  View,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  TouchableWithoutFeedback,
} from 'react-native';
import { Image } from 'expo-image';
import Typography from '../atoms/Typography';
import Icon from '../atoms/Icon';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';

export interface ProfilePhotoModalProps {
  visible: boolean;
  imageUri?: string | null;
  name?: string;
  busy?: boolean;
  onClose: () => void;
  onEditPhoto: () => void | Promise<void>;
  onDeletePhoto: () => void | Promise<void>;
}

const ProfilePhotoModal: React.FC<ProfilePhotoModalProps> = ({
  visible,
  imageUri,
  name = 'User',
  busy = false,
  onClose,
  onEditPhoto,
  onDeletePhoto,
}) => {
  const hasPhoto = Boolean(imageUri && String(imageUri).trim());
  const initials = name
    .trim()
    .split(' ')
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('') || 'K';

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={() => {
        if (!busy) onClose();
      }}
    >
      <TouchableWithoutFeedback
        onPress={() => {
          if (!busy) onClose();
        }}
      >
        <View style={styles.backdrop}>
          <TouchableWithoutFeedback>
            <View style={styles.card}>
              <View style={styles.header}>
                <Typography variant="h3" weight="bold" color={Colors.textPrimary}>
                  Profile Photo
                </Typography>
                <TouchableOpacity onPress={onClose} disabled={busy} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                  <Icon library="Ionicons" name="close" size={22} color={Colors.textSecondary} />
                </TouchableOpacity>
              </View>

              <View style={styles.previewWrap}>
                {hasPhoto ? (
                  <Image
                    source={{ uri: String(imageUri) }}
                    style={styles.previewImage}
                    contentFit="cover"
                    transition={200}
                  />
                ) : (
                  <View style={styles.initialsCircle}>
                    <Typography variant="h1" weight="bold" color="#FFFFFF" style={{ fontSize: 52 }}>
                      {initials}
                    </Typography>
                  </View>
                )}
              </View>

              <View style={styles.actionRow}>
                <TouchableOpacity
                  style={styles.editBtn}
                  onPress={onEditPhoto}
                  disabled={busy}
                  activeOpacity={0.8}
                >
                  {busy ? (
                    <ActivityIndicator size="small" color={Colors.white} />
                  ) : (
                    <>
                      <Icon library="Ionicons" name="camera-outline" size={18} color={Colors.white} />
                      <Typography variant="body2" weight="bold" color={Colors.white}>
                        {hasPhoto ? 'Change Photo' : 'Add Photo'}
                      </Typography>
                    </>
                  )}
                </TouchableOpacity>

                {hasPhoto && (
                  <TouchableOpacity
                    style={styles.deleteBtn}
                    onPress={onDeletePhoto}
                    disabled={busy}
                    activeOpacity={0.8}
                  >
                    <Icon library="Ionicons" name="trash-outline" size={18} color="#DC2626" />
                    <Typography variant="body2" weight="bold" color="#DC2626">
                      Delete
                    </Typography>
                  </TouchableOpacity>
                )}
              </View>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.65)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: Spacing.lg,
  },
  card: {
    width: '100%',
    maxWidth: 380,
    backgroundColor: Colors.white,
    borderRadius: Radii['2xl'],
    padding: Spacing.lg,
    ...Shadows.xl,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.base,
  },
  previewWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: Spacing.lg,
  },
  previewImage: {
    width: 220,
    height: 220,
    borderRadius: 110,
    backgroundColor: '#F1F5F9',
    borderWidth: 3,
    borderColor: '#DCFCE7',
  },
  initialsCircle: {
    width: 180,
    height: 180,
    borderRadius: 90,
    backgroundColor: Colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionRow: {
    flexDirection: 'row',
    gap: 10,
  },
  editBtn: {
    flex: 1,
    height: 46,
    borderRadius: Radii.lg,
    backgroundColor: Colors.primary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  deleteBtn: {
    height: 46,
    paddingHorizontal: 16,
    borderRadius: Radii.lg,
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
});

export default ProfilePhotoModal;
