import { useEffect, useRef, useState } from 'react';
import { Linking } from 'react-native';
import { currentPosition, findNearby, placeQueries, type NearbyPlace, type PlaceKind } from '../services/nearbyPlaces';
import { submitSupportTicket } from '../services/tripService';

export const pickupAreas = [
  ['Ernakulam Junction', 'South railway station'],
  ['Ernakulam Town', 'North railway station'],
  ['Vyttila Mobility Hub', 'Bus and metro connections'],
  ['Infopark Kochi', 'Kakkanad offices'],
  ['Lulu Mall Edappally', 'Shopping and metro'],
  ['Aluva Metro Station', 'Metro and airport connections'],
  ['Cochin International Airport', 'Nedumbassery arrivals'],
  ['Fort Kochi Ferry Station', 'Ferry and visitor traffic'],
  ['Marine Drive Kochi', 'Waterfront and shopping'],
] as const;

type Panel = PlaceKind | 'High Demand Areas' | 'Driver Support';
const fuel: PlaceKind[] = ['Fuel', 'CNG'];
const care: PlaceKind[] = ['Workshops', 'Car wash'];

export function useDriverActions() {
  const [panel, setPanel] = useState<Panel | null>(null);
  const [places, setPlaces] = useState<NearbyPlace[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [recenter, setRecenter] = useState(0);
  const [locationError, setLocationError] = useState(false);
  const locating = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [description, setDescription] = useState('');
  const [ticket, setTicket] = useState('');
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const kind = panel && panel !== 'High Demand Areas' && panel !== 'Driver Support' ? panel : null;
  const options = kind && fuel.includes(kind) ? fuel : care;

  function open(next: Panel | null) {
    if (next === panel) return;
    setError('');
    setPlaces([]);
    setLoading(!!next && next in placeQueries);
    setPanel(next);
    if (!next) setTicket('');
  }

  useEffect(() => {
    if (!kind) return;
    let active = true;
    const controller = new AbortController();
    async function search(category: PlaceKind) {
      setLoading(true);
      setError('');
      try {
        const center = await currentPosition();
        if (!active) return;
        const results = await findNearby(category, center, controller);
        if (active) setPlaces(results);
      } catch {
        if (active) setError('Could not load nearby places. Check location access and your connection, then retry.');
      } finally {
        if (active) setLoading(false);
      }
    }
    void search(kind);
    return () => { active = false; controller.abort(); };
  }, [kind, attempt]);

  async function locate(update: (point: { lat: number; lng: number }) => void) {
    if (locating.current) return;
    locating.current = true;
    setLocationError(false);
    try {
      const { latitude, longitude } = await currentPosition();
      update({ lat: latitude, lng: longitude });
      setRecenter(n => n + 1);
    } catch {
      setLocationError(true);
    } finally {
      locating.current = false;
    }
  }

  async function openMap(destination?: string, placeId?: string) {
    const base = 'https://www.google.com/maps/';
    const url = destination
      ? base + 'dir/?api=1&travelmode=driving&destination=' + encodeURIComponent(destination) +
        (placeId ? '&destination_place_id=' + encodeURIComponent(placeId) : '')
      : base + 'search/?api=1&query=' + encodeURIComponent(kind ? placeQueries[kind] + ' near me' : 'my location');
    try {
      await Linking.openURL(url);
    } catch {
      setError('Could not open Google Maps. Check your browser and try again.');
    }
  }

  async function sendTicket() {
    if (!description.trim() || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError('');
    try {
      const result = await submitSupportTicket('Driver support', 'GENERAL', description.trim());
      if (!result.fromDb || !result.data?.success || !result.data.ticketId) throw new Error();
      setTicket(result.data.ticketId);
      setDescription('');
    } catch {
      setError('Could not confirm your ticket. Check your connection and try again.');
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  return {
    recenter, locate, locationError, dismissLocationError: () => setLocationError(false),
    panel, open, kind, options, places, loading, error, openMap, retry: () => setAttempt(n => n + 1),
    description, setDescription, ticket, sending, sendTicket,
  };
}
