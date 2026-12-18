import { useState, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider, useAuth } from "./lib/auth-context";
import { LoginPage } from "./pages/login";
import { TeltechLedger } from "./TeltechLedger";
import { Loader } from "./components/Loader";
import { Router } from "wouter";
import { Toaster } from "sonner";
import { motion, AnimatePresence, MotionConfig } from "framer-motion";
import { WebhookSync } from "./components/WebhookSync";
import { FinanceUiRoot } from "./components/finance-ui";
import { isBiometricsEnabled } from "./lib/biometrics";
import { BiometricLockScreen } from "./components/BiometricLockScreen";
import { MOTION_EASE } from "./lib/motion";
import { useIsMobile } from "./hooks/use-mobile";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, staleTime: 30_000 },
  },
});

function AppInner() {
  const { isLoading, isAuthenticated, user, logout } = useAuth();
  const [loaderFinished, setLoaderFinished] = useState(false);
  const [isBiometricLocked, setIsBiometricLocked] = useState(() => isBiometricsEnabled());

  useEffect(() => {
    const handleStorage = () => {
      if (!isBiometricsEnabled()) {
        setIsBiometricLocked(false);
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  return (
    <AnimatePresence mode="wait">
      {isLoading || !loaderFinished ? (
        <motion.div
          key="loader-view"
          initial={{ opacity: 1 }}
          exit={{ opacity: 0, scale: 1.015 }}
          transition={{ duration: 0.24, ease: MOTION_EASE.iosSheet }}
          style={{ position: "fixed", inset: 0, width: "100%", height: "100dvh", background: "#0d0d0d", zIndex: "var(--z-lock)" as any }}
        >
          <Loader isReady={!isLoading} onFinish={() => setLoaderFinished(true)} />
        </motion.div>
      ) : !isAuthenticated ? (
        <motion.div
          key="login-view"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.22, ease: MOTION_EASE.iosSheet }}
          style={{ width: "100%", height: "100dvh", minHeight: "100dvh", overflow: "hidden" }}
        >
          <LoginPage onFaceIdSuccess={() => setIsBiometricLocked(false)} />
        </motion.div>
      ) : isBiometricLocked ? (
        <motion.div
          key="biometric-lock-view"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, scale: 0.985 }}
          transition={{ duration: 0.22, ease: MOTION_EASE.iosSheet }}
          style={{ position: "fixed", inset: 0, width: "100%", height: "100dvh", zIndex: "var(--z-lock)" as any }}
        >
          <BiometricLockScreen
            userName={user?.name}
            userEmail={user?.email}
            avatarUrl={user?.avatarUrl}
            onUnlock={() => setIsBiometricLocked(false)}
            onFallbackPassword={() => {
              setIsBiometricLocked(false);
              logout();
            }}
          />
        </motion.div>
      ) : (
        <motion.div
          key="ledger-view"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.22, ease: MOTION_EASE.iosSheet }}
          style={{ width: "100%", height: "100%" }}
        >
          <TeltechLedger />
          <WebhookSync />
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function ResponsiveToaster() {
  const isMobile = useIsMobile();
  return (
    <Toaster
      theme="dark"
      position={isMobile ? "top-center" : "bottom-right"}
      toastOptions={{
        style: {
          background: "#1a1a1d",
          border: "1px solid rgba(255,255,255,0.1)",
          color: "#f4f4f5",
          borderRadius: 12,
        },
      }}
    />
  );
}

export default function App() {
  return (
    <MotionConfig reducedMotion="user">
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <Router>
            <FinanceUiRoot>
              <AppInner />
              <ResponsiveToaster />
            </FinanceUiRoot>
          </Router>
        </AuthProvider>
      </QueryClientProvider>
    </MotionConfig>
  );
}
