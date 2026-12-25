import { lazy, Suspense } from 'react';
import { Spin } from 'antd';
import { Navigate, Route, Routes } from 'react-router-dom';
import { PortalLayout } from './layouts/PortalLayout';
import { HomePage } from './pages/Home';
import { LoginPage } from './pages/Login';

const AppFramePage = lazy(() => import('./pages/AppFrame').then((m) => ({ default: m.AppFramePage })));
const RegisterPage = lazy(() => import('./pages/Register').then((m) => ({ default: m.RegisterPage })));
const ForgotPage = lazy(() => import('./pages/Forgot').then((m) => ({ default: m.ForgotPage })));
const MfaSetupPage = lazy(() => import('./pages/MfaSetup').then((m) => ({ default: m.MfaSetupPage })));
const ForceChangePasswordPage = lazy(() =>
  import('./pages/ForceChangePassword').then((m) => ({ default: m.ForceChangePasswordPage })),
);
const AccountPage = lazy(() => import('./pages/Account').then((m) => ({ default: m.AccountPage })));
const AdminPage = lazy(() => import('./pages/Admin').then((m) => ({ default: m.AdminPage })));
const RunToolPage = lazy(() => import('./pages/RunTool').then((m) => ({ default: m.RunToolPage })));
const GuidePage = lazy(() => import('./pages/Guide').then((m) => ({ default: m.GuidePage })));
const AgentPublishPage = lazy(() => import('./pages/AgentPublish').then((m) => ({ default: m.AgentPublishPage })));

function PageFallback() {
  return (
    <div style={{ textAlign: 'center', padding: 64 }}>
      <Spin />
    </div>
  );
}

export default function App() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Routes>
        <Route element={<PortalLayout />}>
          <Route path="/" element={<HomePage />} />
          <Route path="/open/:id" element={<AppFramePage />} />
          <Route path="/run/:id" element={<RunToolPage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/forgot" element={<ForgotPage />} />
          <Route path="/initialize" element={<ForceChangePasswordPage />} />
          <Route path="/mfa-setup" element={<MfaSetupPage />} />
          <Route path="/account" element={<AccountPage />} />
          <Route path="/admin" element={<AdminPage />} />
          <Route path="/guide" element={<GuidePage />} />
          <Route path="/agent-publish" element={<AgentPublishPage />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}
