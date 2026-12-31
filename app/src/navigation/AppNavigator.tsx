import React, { useEffect, useState } from 'react';
import { View } from 'react-native';
import { useAuth } from '../hooks/useAuth';
import AuthNavigator from './AuthNavigator';
import UserNavigator from './UserNavigator';
import DriverNavigator from './DriverNavigator';
import AdminNavigator from './AdminNavigator';
import TazkiLandingPage from '../pages/auth/TazkiLandingPage';
import { loadAuthSession, loadLandingSeen, saveLandingSeen } from '../services/sessionStorage';

export default function AppNavigator() {
  const { user, isRestoringSession } = useAuth();
  const [isBooting, setIsBooting] = useState(true);
  const [hasSeenLanding, setHasSeenLanding] = useState(false);

  useEffect(() => {
    let mounted = true;
    Promise.all([loadLandingSeen(), loadAuthSession()])
      .then(([seen, session]) => {
        if (!mounted) return;
        // If user already has a persisted session or already dismissed landing, skip it
        setHasSeenLanding(seen || !!(session.token && session.user));
        setIsBooting(false);
      })
      .catch(() => {
        if (mounted) setIsBooting(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const handleContinueFromLanding = () => {
    setHasSeenLanding(true);
    saveLandingSeen();
  };

  if (isBooting || isRestoringSession) {
    return <View style={{ flex: 1, backgroundColor: '#FFFFFF' }} />;
  }

  // First-launch Landing Page ("tazki") shown until dismissed & persisted in device storage
  if (!user && !hasSeenLanding) {
    return <TazkiLandingPage onContinue={handleContinueFromLanding} />;
  }

  // Authentication Guard: if user is not authenticated, show Auth flow
  if (!user) {
    return <AuthNavigator />;
  }

  // RBAC Guard: Route user strictly based on verified database role
  switch (user.role) {
    case 'USER':
      return <UserNavigator />;

    case 'DRIVER':
      return <DriverNavigator />;

    case 'ADMIN':
      return <AdminNavigator />;

    default:
      return <AuthNavigator />;
  }
}

