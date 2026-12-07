import React from 'react';
import { AuthProvider, useAuth } from './context/AuthContext.js';
import { PosProvider } from './context/PosContext.js';
import { LoginView } from './components/LoginView.js';
import { AppShell } from './components/AppShell.js';
import { Loader2 } from 'lucide-react';

const MainLayout: React.FC = () => {
  const { isAuthenticated, isLoading } = useAuth();

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-900 flex flex-col items-center justify-center text-white space-y-3">
        <div className="w-10 h-10 rounded-xl bg-emerald-500 flex items-center justify-center font-bold text-xl text-white shadow-md">
          Rx
        </div>
        <div className="flex items-center space-x-2 text-xs text-slate-400">
          <Loader2 className="w-4 h-4 animate-spin text-emerald-500" />
          <span>Connecting to Lanka Health POS...</span>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <LoginView />;
  }

  return <AppShell />;
};

export default function App() {
  return (
    <AuthProvider>
      <PosProvider>
        <MainLayout />
      </PosProvider>
    </AuthProvider>
  );
}
