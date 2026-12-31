import { useRef, useState } from 'react';
import { Linking, Platform, Share } from 'react-native';
import { triggerSOS } from '../services/tripService';
import { currentPosition } from '../services/nearbyPlaces';

export function useEmergency(rideId: string | null) {
  const [visible, setVisible] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<'share' | 'record' | null>(null);
  const locked = useRef(false);

  const call = async () => {
    try {
      await Linking.openURL('tel:112');
    } catch {
      setMessage('Could not open a dialer. Dial 112 manually from a phone.');
    }
  };

  const withLocation = async (action: 'share' | 'record') => {
    if (locked.current) return;
    locked.current = true;
    setBusy(action);
    setMessage('Getting your current location…');
    try {
      const { latitude, longitude, accuracyMeters } = await currentPosition();
      if (action === 'share') {
        const text = 'I need help. My location is https://www.google.com/maps/search/?api=1&query=' +
          encodeURIComponent(latitude + ',' + longitude);
        setMessage('');
        if (Platform.OS === 'web') {
          if (navigator.share) await navigator.share({ text });
          else setMessage(text);
        } else {
          await Share.share({ message: text });
        }
      } else {
        setMessage('Recording your location with Tazki…');
        const result = await triggerSOS(latitude, longitude, 'Emergency SOS', rideId, accuracyMeters);
        setMessage(result.fromDb && result.data?.success && result.data.alertId
          ? 'Alert recorded, not dispatched. Call 112 for immediate help. Reference ' + result.data.alertId.slice(0, 8)
          : 'Tazki could not confirm the alert. Retry or call 112.');
      }
    } catch {
      setMessage('Could not complete this action. Check location access and retry, or call 112.');
    } finally {
      locked.current = false;
      setBusy(null);
    }
  };

  return {
    open: () => { if (!locked.current) setMessage(''); setVisible(true); },
    sheet: {
      visible,
      onClose: () => setVisible(false),
      title: 'Emergency SOS',
      description: 'For emergency help, dial 112. Recording an alert saves your location with Tazki. It does not contact police or your contacts.',
      message,
      actions: [
        { label: 'Open dialer · 112', variant: 'danger' as const, onPress: call },
        { label: 'Share my location', variant: 'outline' as const, onPress: () => withLocation('share'), disabled: !!busy, loading: busy === 'share' },
        { label: 'Record alert with Tazki', onPress: () => withLocation('record'), disabled: !!busy, loading: busy === 'record' },
      ],
    },
  };
}
