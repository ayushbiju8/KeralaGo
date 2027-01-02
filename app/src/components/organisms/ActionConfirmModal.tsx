import React from 'react';
import {
  Modal,
  View,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  TouchableWithoutFeedback,
} from 'react-native';
import Typography from '../atoms/Typography';
import Icon from '../atoms/Icon';
import { Colors, Spacing, Radii, Shadows } from '../../constants/theme';
import { useTheme } from '../../features/theme';

export type ActionConfirmVariant = 'danger' | 'warning' | 'success' | 'info';

export interface ActionConfirmModalProps {
  visible: boolean;
  variant?: ActionConfirmVariant;
  iconName?: string;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string | null;
  loading?: boolean;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

const VARIANT_CONFIG: Record<
  ActionConfirmVariant,
  { icon: string; iconBg: string; iconColor: string; btnBg: string }
> = {
  danger: {
    icon: 'trash-outline',
    iconBg: '#FEE2E2',
    iconColor: '#DC2626',
    btnBg: '#DC2626',
  },
  warning: {
    icon: 'log-out-outline',
    iconBg: '#FEF3C7',
    iconColor: '#D97706',
    btnBg: '#D97706',
  },
  success: {
    icon: 'checkmark-circle-outline',
    iconBg: '#DCFCE7',
    iconColor: '#16A34A',
    btnBg: Colors.primary,
  },
  info: {
    icon: 'information-circle-outline',
    iconBg: '#ECFDF5',
    iconColor: Colors.primary,
    btnBg: Colors.primary,
  },
};

const ActionConfirmModal: React.FC<ActionConfirmModalProps> = ({
  visible,
  variant = 'info',
  iconName,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  loading = false,
  onConfirm,
  onCancel,
}) => {
  const { colors } = useTheme();
  const cfg = VARIANT_CONFIG[variant];
  const resolvedIcon = iconName || cfg.icon;
  const resolvedBtnBg = variant === 'success' || variant === 'info' ? colors.primary : cfg.btnBg;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={() => {
        if (!loading) onCancel();
      }}
    >
      <TouchableWithoutFeedback
        onPress={() => {
          if (!loading) onCancel();
        }}
      >
        <View style={styles.backdrop}>
          <TouchableWithoutFeedback>
            <View style={[styles.card, { backgroundColor: colors.surfaceCard, borderColor: colors.border }]}>
              <View style={[styles.iconCircle, { backgroundColor: cfg.iconBg }]}>
                <Icon
                  library="Ionicons"
                  name={resolvedIcon as any}
                  size={28}
                  color={cfg.iconColor}
                />
              </View>

              <Typography
                variant="h3"
                weight="bold"
                color={colors.textPrimary}
                align="center"
                style={styles.title}
              >
                {title}
              </Typography>

              <Typography
                variant="body2"
                color={colors.textSecondary}
                align="center"
                style={styles.message}
              >
                {message}
              </Typography>

              <View style={styles.actionRow}>
                {cancelLabel !== null && (
                  <TouchableOpacity
                    style={[styles.cancelBtn, { backgroundColor: colors.surface, borderColor: colors.border }]}
                    onPress={onCancel}
                    disabled={loading}
                    activeOpacity={0.75}
                  >
                    <Typography variant="body2" weight="semiBold" color={colors.textSecondary}>
                      {cancelLabel}
                    </Typography>
                  </TouchableOpacity>
                )}

                <TouchableOpacity
                  style={[
                    styles.confirmBtn,
                    { backgroundColor: resolvedBtnBg },
                    cancelLabel === null && { flex: 1 },
                    loading && { opacity: 0.75 },
                  ]}
                  onPress={onConfirm}
                  disabled={loading}
                  activeOpacity={0.8}
                >
                  {loading ? (
                    <ActivityIndicator size="small" color={Colors.white} />
                  ) : (
                    <Typography variant="body2" weight="bold" color={Colors.white}>
                      {confirmLabel}
                    </Typography>
                  )}
                </TouchableOpacity>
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
    backgroundColor: 'rgba(15, 23, 42, 0.54)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: Spacing.lg,
  },
  card: {
    width: '100%',
    maxWidth: 380,
    backgroundColor: Colors.white,
    borderRadius: Radii['2xl'],
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.base,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    ...Shadows.xl,
  },
  iconCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: Spacing.md,
  },
  title: {
    marginBottom: Spacing.xs,
  },
  message: {
    lineHeight: 20,
    marginBottom: Spacing.lg,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '100%',
    gap: 10,
  },
  cancelBtn: {
    flex: 1,
    height: 46,
    borderRadius: Radii.lg,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  confirmBtn: {
    flex: 1,
    height: 46,
    borderRadius: Radii.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

export default ActionConfirmModal;
