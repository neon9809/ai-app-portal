import { Alert, Space, Button, Spin, theme as antdTheme } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate } from 'react-router-dom';
import { UserOutlined, LogoutOutlined } from '@ant-design/icons';
import type { PortalBootstrap } from '@aap/shared';
import { api } from '../api/client';
import { BeianFooter } from '../components/BeianFooter';
import { useAuthBroadcastSync, useLoggingOut, useLogout, useSession } from '../state/session';

/**
 * 门户 shell：品牌头（logo/站名/标语）+ 会话区（登录按钮 / 个人中心+退出登录）+ 断网提示 + 退出遮罩 + 备案页脚。
 */
export function PortalLayout() {
  useAuthBroadcastSync();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data } = useQuery({
    queryKey: ['bootstrap'],
    queryFn: () => api<PortalBootstrap>('/api/portal/bootstrap'),
  });
  const { me, status, refetch } = useSession();
  const logout = useLogout();
  const loggingOut = useLoggingOut();
  const { token } = antdTheme.useToken();

  const branding = data?.branding;

  return (
    <div className="aap-shell">
      {loggingOut ? (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            background: 'rgba(255, 255, 255, 0.96)',
            display: 'grid',
            placeItems: 'center',
          }}
        >
          <Spin size="large" tip="正在安全退出登录…" />
        </div>
      ) : null}
      <header className="aap-header">
        <Link to="/" style={{ textDecoration: 'none' }}>
          <div className="aap-brand">
            {branding?.logo ? (
              <img src={branding.logo} alt={branding.siteName} />
            ) : (
              <span
                style={{
                  display: 'inline-flex',
                  width: 30,
                  height: 30,
                  borderRadius: 8,
                  background: token.colorPrimary,
                  color: '#fff',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontWeight: 700,
                }}
              >
                {branding?.siteName?.[0] ?? 'A'}
              </span>
            )}
            <span className="aap-site-name">{branding?.siteName ?? 'AI应用门户'}</span>
          </div>
        </Link>
        {branding?.tagline ? <span className="aap-tagline">{branding.tagline}</span> : null}
        <div style={{ flex: 1 }} />
        <Space size="small" wrap={false}>
          <Link to="/guide" style={{ fontSize: 13 }}>
            开发指南
          </Link>
          {me ? (
            <Link to="/agent-publish" style={{ fontSize: 13 }}>
              Agent 直推
            </Link>
          ) : null}
          {me ? (
            <>
              {me.user.role === 'admin' ? (
                <Button
                  size="small"
                  onClick={() => {
                    void qc.invalidateQueries();
                    navigate('/admin');
                  }}
                >
                  管理
                </Button>
              ) : null}
              <Button
                size="small"
                icon={<UserOutlined />}
                onClick={() => {
                  void qc.invalidateQueries();
                  navigate('/account');
                }}
              >
                {me.user.name}
              </Button>
              <Button size="small" icon={<LogoutOutlined />} onClick={() => void logout()} aria-label="退出登录" title="退出登录" />
            </>
          ) : (
            <Button size="small" type="primary" icon={<UserOutlined />}>
              <Link to="/login" style={{ color: 'inherit' }}>
                登录
              </Link>
            </Button>
          )}
        </Space>
      </header>
      {status === 'network_error' ? (
        <Alert
          type="warning"
          banner
          showIcon
          message="网络连接异常，暂时无法确认服务器会话状态"
          action={
            <Button size="small" onClick={() => void refetch()}>
              点击重试
            </Button>
          }
        />
      ) : null}
      <main className="aap-main">
        <Outlet />
      </main>
      {branding ? <BeianFooter branding={branding} /> : null}
    </div>
  );
}
