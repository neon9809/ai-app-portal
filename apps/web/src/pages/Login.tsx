/**
 * 登录页（A2/A3/Batch 2）：密码登录 → PoW 条件网关 → MFA 挑战（刷新不丢状态）
 * → 可选 Passkey 首屏一键登录（仅后台开启 + 安全上下文 + 浏览器支持时显示）
 * → OIDC 单点登录（透传 ?next=）→ 强制流程跳转（改密 / 绑 MFA / 安全回跳）。
 */
import { Alert, Button, Card, Form, Input, Tabs, Typography, message } from 'antd';
import { KeyOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { withBase } from '../lib/base';
import { useQuery } from '@tanstack/react-query';
import { sanitizeNextPath, type PortalBootstrap, type SessionInfo } from '@aap/shared';
import { startAuthentication } from '@simplewebauthn/browser';
import { api, ApiError } from '../api/client';
import { solvePow, type PowChallenge } from '../lib/pow';
import { usePostAuthRedirect, useSession } from '../state/session';

type LoginResult = SessionInfo & { mfaRequired: boolean };

export function LoginPage() {
  const [searchParams] = useSearchParams();
  const safeNext = sanitizeNextPath(searchParams.get('next'));
  // OIDC 回跳错误提示（auth.ts callback redirect 到 /login?error=<code>）
  const oidcError = searchParams.get('error');
  const oidcErrorMessages: Record<string, string> = {
    oidc_pending: 'OIDC 账号已创建，等待管理员批准后方可登录。',
    oidc_failed: 'OIDC 登录失败，请重试；多次失败请联系管理员查看服务端日志。',
    account_disabled: '账号已被禁用，无法登录。',
  };
  const oidcErrorMsg = oidcError ? (oidcErrorMessages[oidcError] ?? `登录失败（${oidcError}）`) : null;
  const { data: boot } = useQuery({
    queryKey: ['bootstrap'],
    queryFn: () => api<PortalBootstrap>('/api/portal/bootstrap'),
  });
  const { status } = useSession();
  const redirect = usePostAuthRedirect();
  const [loading, setLoading] = useState(false);
  const [mfaRequired, setMfaRequired] = useState(false);
  const [mfaLoading, setMfaLoading] = useState(false);
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [powHint, setPowHint] = useState<string | null>(null);

  // MFA 验证途中刷新页面：服务端仍为 password_ok（403 MFA_REQUIRED）→ 自动停留在 MFA 验证步
  useEffect(() => {
    if (status === 'mfa_pending') {
      setMfaRequired(true);
    }
  }, [status]);

  const showPasswordlessPasskey =
    boot?.auth?.passkeyLoginEnabled === true &&
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    Boolean(window.PublicKeyCredential);

  async function proceed(r: { mustChangePassword?: boolean; mustEnrollMfa?: boolean }): Promise<void> {
    message.success('登录成功');
    redirect(r, safeNext);
  }

  async function onFinish(values: { username: string; password: string }): Promise<void> {
    setLoading(true);
    try {
      const r = await api<LoginResult>('/api/auth/login', {
        method: 'POST',
        json: { username: values.username, password: values.password },
      });
      if (r.mfaRequired) {
        setMfaRequired(true);
        return;
      }
      await proceed(r);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'POW_REQUIRED') {
        // 条件 PoW：解挑战后自动重试一次
        setPowHint('检测到异常尝试，正在进行工作量证明（PoW）…');
        try {
          const ch = err.errorBody?.challenge as PowChallenge | undefined;
          if (!ch) throw new Error('no challenge');
          const nonce = await solvePow(ch);
          const { token } = await api<{ token: string }>('/api/auth/pow/verify', {
            method: 'POST',
            json: { challengeId: ch.challengeId, nonce },
          });
          const r = await api<LoginResult>('/api/auth/login', {
            method: 'POST',
            json: { username: values.username, password: values.password, powToken: token },
          });
          if (r.mfaRequired) {
            setMfaRequired(true);
            return;
          }
          await proceed(r);
          return;
        } catch (retryErr) {
          message.error(retryErr instanceof Error ? retryErr.message : '登录失败');
        }
      } else if (err instanceof ApiError && err.code === 'IP_BANNED') {
        const until = err.errorBody?.bannedUntil as number | undefined;
        message.error(`该地址已被封禁${until ? `，至 ${new Date(until).toLocaleTimeString()}` : ''}`);
      } else {
        message.error(err instanceof Error ? err.message : '登录失败');
      }
    } finally {
      setLoading(false);
    }
  }

  async function onMfaSubmit(values: { token: string }): Promise<void> {
    setMfaLoading(true);
    try {
      const r = await api<SessionInfo>('/api/auth/mfa/login/totp', {
        method: 'POST',
        json: { token: values.token },
      });
      await proceed(r);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '验证失败');
    } finally {
      setMfaLoading(false);
    }
  }

  async function onMfaPasskey(): Promise<void> {
    setMfaLoading(true);
    try {
      const { requestId, options } = await api<{ requestId: string; options: unknown }>(
        '/api/auth/mfa/login/passkey/options',
        { method: 'POST' },
      );
      const response = await startAuthentication({ optionsJSON: options as never });
      const r = await api<SessionInfo>('/api/auth/mfa/login/passkey/verify', {
        method: 'POST',
        json: { requestId, response },
      });
      await proceed(r);
    } catch (err) {
      message.error(err instanceof Error ? err.message : 'Passkey 验证失败');
    } finally {
      setMfaLoading(false);
    }
  }

  async function onPasswordlessPasskey(): Promise<void> {
    setPasskeyLoading(true);
    try {
      const { requestId, options } = await api<{ requestId: string; options: unknown }>(
        '/api/auth/login/passkey/options',
        { method: 'POST' },
      );
      const response = await startAuthentication({ optionsJSON: options as never });
      const r = await api<SessionInfo>('/api/auth/login/passkey/verify', {
        method: 'POST',
        json: { requestId, response },
      });
      await proceed(r);
    } catch (err) {
      message.error(err instanceof Error ? err.message : 'Passkey 登录失败');
    } finally {
      setPasskeyLoading(false);
    }
  }

  const oidcHref = withBase(
    safeNext ? `/api/auth/oidc/start?next=${encodeURIComponent(safeNext)}` : '/api/auth/oidc/start',
  );

  return (
    <Card style={{ maxWidth: 420, margin: '48px auto' }}>
      <Typography.Title level={4} style={{ marginTop: 0 }}>
        登录
      </Typography.Title>

      {oidcErrorMsg ? (
        <Alert
          type={oidcError === 'oidc_pending' ? 'warning' : 'error'}
          showIcon
          message={oidcErrorMsg}
          style={{ marginBottom: 16 }}
        />
      ) : null}

      {mfaRequired ? (
        <>
          <Alert type="info" showIcon message="已验证密码，请完成多因子认证" style={{ marginBottom: 16 }} />
          <Tabs
            items={[
              {
                key: 'totp',
                label: (
                  <span>
                    <SafetyCertificateOutlined /> 验证器 / 恢复码
                  </span>
                ),
                children: (
                  <Form onFinish={onMfaSubmit}>
                    <Form.Item name="token" rules={[{ required: true, message: '请输入 6 位验证码或恢复码' }]}>
                      <Input placeholder="6 位验证码或恢复码 xxxx-xxxx" size="large" autoFocus />
                    </Form.Item>
                    <Button type="primary" htmlType="submit" loading={mfaLoading} block>
                      验证
                    </Button>
                  </Form>
                ),
              },
              {
                key: 'passkey',
                label: (
                  <span>
                    <KeyOutlined /> Passkey
                  </span>
                ),
                children: (
                  <Button onClick={onMfaPasskey} loading={mfaLoading} block>
                    使用 Passkey 验证
                  </Button>
                ),
              },
            ]}
          />
          <Button type="link" onClick={() => setMfaRequired(false)} style={{ paddingLeft: 0 }}>
            返回重新登录
          </Button>
        </>
      ) : (
        <>
          <Form onFinish={onFinish} layout="vertical">
            <Form.Item name="username" rules={[{ required: true, message: '请输入用户名' }]}>
              <Input placeholder="用户名" size="large" autoFocus />
            </Form.Item>
            <Form.Item name="password" rules={[{ required: true, message: '请输入密码' }]}>
              <Input.Password placeholder="密码" size="large" />
            </Form.Item>
            <Button type="primary" htmlType="submit" loading={loading} block size="large">
              登录
            </Button>
          </Form>
          {showPasswordlessPasskey ? (
            <Button
              block
              icon={<KeyOutlined />}
              loading={passkeyLoading}
              onClick={() => void onPasswordlessPasskey()}
              style={{ marginTop: 10 }}
            >
              使用 Passkey 一键登录
            </Button>
          ) : null}
          {powHint ? (
            <Alert type="warning" showIcon message={powHint} style={{ marginTop: 12 }} />
          ) : null}
          {boot?.oidc.enabled ? (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '12px 0' }}>
                <div style={{ flex: 1, height: 1, background: 'var(--aap-border)' }} />
                <span style={{ color: 'var(--aap-text-secondary)', fontSize: 12 }}>或</span>
                <div style={{ flex: 1, height: 1, background: 'var(--aap-border)' }} />
              </div>
              <Button block href={oidcHref}>
                使用 OIDC 单点登录
              </Button>
            </>
          ) : null}
          <div style={{ marginTop: 16, display: 'flex', justifyContent: 'space-between' }}>
            <Link to="/register">注册账号</Link>
            <Link to="/forgot">忘记密码</Link>
          </div>
        </>
      )}
    </Card>
  );
}
