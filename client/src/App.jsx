import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AppProvider, useApp } from './context/AppContext';
import CustomerDashboard from './pages/CustomerDashboard';
import { ErrorPage, OfflinePage } from './pages/ErrorOfflinePages';
import { ForgotPasswordPage, ResetPasswordPage } from './pages/ForgotResetPages';
import LoginPage from './pages/LoginPage';
import ManagerCustomers from './pages/ManagerCustomers';
import ManagerDashboard from './pages/ManagerDashboard';
import ManagerExpenses from './pages/ManagerExpenses';

function RoleRoute({ role, children }) {
  const { sessionLoaded, user } = useApp();
  if (!sessionLoaded) {
    return (
      <div className="sr-page-loader" style={{ minHeight: '100vh' }}>
        <span className="sr-spinner" style={{ width: 28, height: 28 }} />
        <span>Loading Sonamonir Rannaghor...</span>
      </div>
    );
  }
  if (!user) return <Navigate to="/" replace />;
  if (user.role !== role) {
    return (
      <ErrorPage
        code={403}
        title="Access Restricted"
        message={`This portal requires a ${role} account. You are signed in as ${user.role}.`}
      />
    );
  }
  return children;
}

function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<LoginPage />} />
      <Route path="/login" element={<Navigate to="/" replace />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route path="/offline" element={<OfflinePage />} />

      <Route
        path="/customer"
        element={
          <RoleRoute role="customer">
            <CustomerDashboard />
          </RoleRoute>
        }
      />

      <Route
        path="/manager"
        element={
          <RoleRoute role="manager">
            <ManagerDashboard />
          </RoleRoute>
        }
      />
      <Route
        path="/manager/customers"
        element={
          <RoleRoute role="manager">
            <ManagerCustomers />
          </RoleRoute>
        }
      />
      <Route
        path="/manager/expenses"
        element={
          <RoleRoute role="manager">
            <ManagerExpenses />
          </RoleRoute>
        }
      />

      <Route path="*" element={<ErrorPage code={404} title="Page Not Found" message="We couldn't find that page." />} />
    </Routes>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AppProvider>
        <AppRoutes />
      </AppProvider>
    </BrowserRouter>
  );
}
