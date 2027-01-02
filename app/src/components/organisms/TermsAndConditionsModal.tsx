import React, { useState } from 'react';
import {
  Modal,
  View,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
} from 'react-native';
import Typography from '../atoms/Typography';
import Icon from '../atoms/Icon';
import Button from '../atoms/Button';
import { useTheme } from '../../features/theme';
import { TERMS_PREAMBLE, TERMS_SECTIONS } from '../../constants/termsAndConditions';
import { Spacing, Radii, Shadows } from '../../constants/theme';

export interface TermsAndConditionsModalProps {
  visible: boolean;
  onClose: () => void;
  onAccept?: () => void;
}

const TermsAndConditionsModal: React.FC<TermsAndConditionsModalProps> = ({
  visible,
  onClose,
  onAccept,
}) => {
  const { colors } = useTheme();
  const [showFull, setShowFull] = useState<boolean>(false);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <View style={[styles.card, { backgroundColor: colors.surfaceCard, borderColor: colors.border }]}>
          <View style={[styles.header, { borderBottomColor: colors.border }]}>
            <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1 }}>
              <View style={[styles.iconBadge, { backgroundColor: colors.mint }]}>
                <Icon library="Ionicons" name="document-text-outline" size={20} color={colors.primary} />
              </View>
              <View style={{ marginLeft: 10, flex: 1 }}>
                <Typography variant="h4" weight="bold" color={colors.textPrimary}>
                  Terms &amp; Conditions
                </Typography>
                <Typography variant="xs" color={colors.textMuted}>
                  Tazki (KeralaGo) Rider &amp; Driver Agreement
                </Typography>
              </View>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn} activeOpacity={0.75}>
              <Icon library="Ionicons" name="close" size={20} color={colors.textSecondary} />
            </TouchableOpacity>
          </View>

          <ScrollView style={styles.bodyScroll} showsVerticalScrollIndicator={true}>
            <View style={[styles.preambleBox, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <Typography variant="caption" weight="bold" color={colors.primary} style={{ marginBottom: 4 }}>
                PREAMBLE
              </Typography>
              <Typography variant="body2" color={colors.textPrimary} style={{ lineHeight: 20 }}>
                {TERMS_PREAMBLE}
              </Typography>

              <TouchableOpacity
                onPress={() => setShowFull((prev) => !prev)}
                style={styles.showMoreBtn}
                activeOpacity={0.75}
              >
                <Typography variant="caption" weight="bold" color={colors.primary}>
                  {showFull ? 'Show Less ▲' : 'Show More (Read Full Terms & Conditions) ▼'}
                </Typography>
              </TouchableOpacity>
            </View>

            {showFull && (
              <View style={styles.sectionsList}>
                {TERMS_SECTIONS.map((sec) => (
                  <View
                    key={sec.id}
                    style={[styles.sectionItem, { borderBottomColor: colors.border }]}
                  >
                    <Typography variant="body2" weight="bold" color={colors.textPrimary} style={{ marginBottom: 4 }}>
                      {sec.title}
                    </Typography>
                    <Typography variant="caption" color={colors.textSecondary} style={{ lineHeight: 19 }}>
                      {sec.body}
                    </Typography>
                  </View>
                ))}
              </View>
            )}
          </ScrollView>

          <View style={[styles.footer, { borderTopColor: colors.border }]}>
            {onAccept ? (
              <Button
                label="Accept & Continue"
                variant="primary"
                size="md"
                fullWidth
                onPress={() => {
                  onAccept();
                  onClose();
                }}
              />
            ) : (
              <Button label="Close" variant="primary" size="md" fullWidth onPress={onClose} />
            )}
          </View>
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: Spacing.base,
  },
  card: {
    width: '100%',
    maxWidth: 460,
    maxHeight: '86%',
    borderRadius: Radii['2xl'],
    borderWidth: 1,
    overflow: 'hidden',
    ...Shadows.xl,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.base,
    paddingVertical: Spacing.md,
    borderBottomWidth: 1,
  },
  iconBadge: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeBtn: {
    padding: 6,
  },
  bodyScroll: {
    paddingHorizontal: Spacing.base,
    paddingVertical: Spacing.md,
  },
  preambleBox: {
    borderRadius: Radii.lg,
    borderWidth: 1,
    padding: Spacing.md,
  },
  showMoreBtn: {
    marginTop: Spacing.sm,
    paddingTop: Spacing.xs,
    alignSelf: 'flex-start',
  },
  sectionsList: {
    marginTop: Spacing.md,
    gap: Spacing.md,
    paddingBottom: Spacing.sm,
  },
  sectionItem: {
    paddingBottom: Spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  footer: {
    padding: Spacing.base,
    borderTopWidth: 1,
  },
});

export default TermsAndConditionsModal;
