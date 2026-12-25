/**
 * 用户中心（A4）：个人信息 / 安全（改密、MFA、会话管理）/ 账单（M3 占位）/ 注销。
 * 敏感操作（换绑邮箱、注销、MFA 管理）前置步升认证：重输密码或 TOTP。
 */
import { withBase } from '../lib/base';
import {
  Alert,
  ColorPicker,
  Button,
  Card,
  Descriptions,
  Form,
  Input,
  Modal,
  Popconfirm,
  Space,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { parseUserAgent } from '@aap/shared';
import { api, ApiError } from '../api/client';
import { obtainPowToken } from '../lib/pow';
import { useSession } from '../state/session';
import { useStepUp, withStepUp } from '../components/StepUpModal';
import { registerNewPasskey } from '../lib/mfaClient';
import { BUILTIN_THEMES, useTheme } from '../theme/themes';
import { AppEnvModal } from '../components/AppEnvModal';
import { AppReleasesDrawer } from '../components/AppReleasesDrawer';

// ---------- 主页面 ----------

interface SessionRow {
  id: string;
  current: boolean;
  ip: string | null;
  userAgent: string | null;
  deviceName?: string;
  trusted?: boolean;
  createdAt: number;
  lastSeenAt: number;
  expiresAt?: number;
}

export function AccountPage() {
  const { me, refetch } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const qc = useQueryClient();
  const [stepUpModal, ensureStepUp] = useStepUp();
  const [profileForm] = Form.useForm();
  const [saving, setSaving] = useState(false);
  const [emailModal, setEmailModal] = useState(false);
  const [emailForm] = Form.useForm();
  const [deleteModal, setDeleteModal] = useState(false);
  const [deleteForm] = Form.useForm();
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [sending, setSending] = useState(false);
  const [emailSending, setEmailSending] = useState(false);

  const user = me?.user;

  useEffect(() => {
    if (user) profileForm.setFieldsValue({ name: user.name });
  }, [user, profileForm]);

  async function loadSessions(): Promise<void> {
    try {
      const r = await api<{ sessions: SessionRow[] }>('/api/user/sessions');
      setSessions(r.sessions);
    } catch {
      /* ignore */
    }
  }

  useEffect(() => {
    if (me) void loadSessions();
  }, [me]);

  if (!me || !user) {
    return <Alert type="info" showIcon message="请先登录" description={<a href={withBase('/login')}>去登录</a>} />;
  }

  async function saveProfile(values: { name: string }): Promise<void> {
    setSaving(true);
    try {
      await api('/api/user/profile', { method: 'PATCH', json: values });
      message.success('已保存');
      void refetch();
      void qc.invalidateQueries({ queryKey: ['me'] });
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  async function changePassword(values: { currentPassword: string; newPassword: string }): Promise<void> {
    try {
      await api('/api/auth/change-password', { method: 'POST', json: values });
      message.success('密码已修改，其他设备已退出登录');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '修改失败');
    }
  }

  async function sendEmailCode(newEmail: string): Promise<void> {
    setSending(true);
    try {
      const ok = await ensureStepUp();
      if (!ok) return;
      const powToken = await obtainPowToken();
      const r = await api<{ sentTo: string; viaLogFallback: boolean }>('/api/user/email/change/start', {
        method: 'POST',
        json: { newEmail, powToken },
      });
      message.success(r.viaLogFallback ? '验证码在服务端日志中' : `验证码已发送至 ${r.sentTo}`);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'STEP_UP_REQUIRED') {
        message.info('请先完成身份验证');
      } else {
        message.error(err instanceof Error ? err.message : '发送失败');
      }
    } finally {
      setSending(false);
    }
  }

  async function verifyEmailChange(values: { newEmail: string; code: string }): Promise<void> {
    setEmailSending(true);
    try {
      await api('/api/user/email/change/verify', { method: 'POST', json: values });
      message.success('邮箱已更新');
      setEmailModal(false);
      void refetch();
    } catch (err) {
      message.error(err instanceof Error ? err.message : '验证失败');
    } finally {
      setEmailSending(false);
    }
  }

  async function requestDelete(): Promise<void> {
    const ok = await ensureStepUp();
    if (!ok) return;
    setDeleteModal(true);
  }

  async function confirmDelete(): Promise<void> {
    try {
      await api('/api/user/delete/request', { method: 'POST' });
      message.warning('注销申请已提交，7 天内可撤回');
      setDeleteModal(false);
      void refetch();
    } catch (err) {
      message.error(err instanceof Error ? err.message : '操作失败');
    }
  }

  async function cancelDelete(): Promise<void> {
    await api('/api/user/delete/cancel', { method: 'POST' });
    message.success('已撤回注销申请');
    void refetch();
  }

  async function kickSession(row: SessionRow): Promise<void> {
    await api(`/api/user/sessions/${row.id}`, { method: 'DELETE' });
    message.success('已下线该会话');
    void loadSessions();
  }

  return (
    <div style={{ maxWidth: 860, margin: '0 auto' }}>
      {stepUpModal}
      {me.user.status === 'deletion_pending' ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          message="账号注销中"
          description="账号将在 7 天后删除并匿名化，期间可随时撤回。"
          action={
            <Button size="small" danger onClick={() => void cancelDelete()}>
              撤回注销
            </Button>
          }
        />
      ) : null}

      <Typography.Title level={4}>个人中心</Typography.Title>

      <Tabs
        activeKey={searchParams.get('tab') || 'appearance'}
        onChange={(k) => setSearchParams({ tab: k }, { replace: true })}
        items={[
          {
            key: 'appearance',
            label: '外观',
            children: <AppearanceTab />,
          },
          {
            key: 'profile',
            label: '个人资料',
            children: (
              <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                <Card title="基础资料">
                  <Form form={profileForm} layout="vertical" onFinish={saveProfile} style={{ maxWidth: 420 }}>
                    <Form.Item name="name" label="昵称" rules={[{ required: true, message: '昵称不能为空' }]}>
                      <Input maxLength={64} />
                    </Form.Item>
                    <Descriptions column={1} size="small" style={{ marginBottom: 16 }}>
                      <Descriptions.Item label="用户名">{user.username ?? '—'}</Descriptions.Item>
                      <Descriptions.Item label="邮箱">{user.email ?? '未绑定'}</Descriptions.Item>
                      <Descriptions.Item label="角色">
                        {user.role === 'admin' ? <Tag color="gold">管理员</Tag> : <Tag>用户</Tag>}
                      </Descriptions.Item>
                    </Descriptions>
                    <Button type="primary" htmlType="submit" loading={saving}>
                      保存
                    </Button>
                  </Form>
                </Card>
                <Card title="绑定邮箱">
                  <Typography.Paragraph type="secondary">
                    当前：{user.email ?? '未绑定'}。换绑需先验证身份，再验证新邮箱。
                  </Typography.Paragraph>
                  <Button
                    onClick={() => {
                      emailForm.resetFields();
                      setEmailModal(true);
                    }}
                  >
                    换绑邮箱
                  </Button>
                </Card>
              </Space>
            ),
          },
          {
            key: 'security',
            label: '安全',
            children: (
              <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                <Card title="修改密码">
                  <Form layout="vertical" onFinish={changePassword} style={{ maxWidth: 420 }}>
                    <Form.Item name="currentPassword" label="当前密码" rules={[{ required: true }]}>
                      <Input.Password />
                    </Form.Item>
                    <Form.Item
                      name="newPassword"
                      label="新密码"
                      rules={[{ required: true }, { min: 8, max: 128, message: '8-128 位' }]}
                    >
                      <Input.Password />
                    </Form.Item>
                    <Button htmlType="submit" type="primary">
                      修改密码
                    </Button>
                  </Form>
                </Card>
                <Card title="多因子认证（MFA）" extra={user.mfaEnabled ? <Tag color="green">已启用</Tag> : <Tag color="orange">未启用</Tag>}>
                  <MfaManageBody ensureStepUp={ensureStepUp} />
                </Card>
                <Card
                  title="登录会话"
                  extra={
                    sessions.some((s) => !s.current) ? (
                      <Popconfirm
                        title="退出其他全部设备？"
                        description="其他设备的登录会话与浏览器自动信任将被一并清除。"
                        onConfirm={async () => {
                          try {
                            await api('/api/user/sessions/revoke-others', { method: 'POST' });
                            message.success('已退出其他全部设备');
                            void loadSessions();
                          } catch (err) {
                            message.error(err instanceof Error ? err.message : '操作失败');
                          }
                        }}
                      >
                        <Button size="small" danger>
                          退出其他全部设备
                        </Button>
                      </Popconfirm>
                    ) : null
                  }
                >
                  <Table<SessionRow>
                    size="small"
                    rowKey="id"
                    dataSource={sessions}
                    pagination={false}
                    columns={[
                      {
                        title: '设备 / IP',
                        render: (_, r) => (
                          <div>
                            <Tooltip title={r.userAgent || '无 User-Agent 记录'}>
                              <span style={{ fontSize: 13, fontWeight: 500 }}>
                                {r.deviceName || parseUserAgent(r.userAgent)}
                              </span>
                            </Tooltip>
                            <div style={{ color: 'var(--aap-text-secondary)', fontSize: 12 }}>{r.ip ?? '—'}</div>
                          </div>
                        ),
                      },
                      {
                        title: '最近活跃',
                        width: 155,
                        render: (_, r) => new Date(r.lastSeenAt).toLocaleString(),
                      },
                      {
                        title: '会话到期',
                        width: 155,
                        render: (_, r) => (r.expiresAt ? new Date(r.expiresAt).toLocaleString() : '—'),
                      },
                      {
                        title: '',
                        width: 100,
                        render: (_, r) =>
                          r.current ? (
                            <Tag color="blue">当前设备</Tag>
                          ) : (
                            <Popconfirm title="下线该设备并吊销其自动信任？" onConfirm={() => void kickSession(r)}>
                              <Button size="small" danger>
                                踢下线
                              </Button>
                            </Popconfirm>
                          ),
                      },
                    ]}
                  />
                </Card>
              </Space>
            ),
          },
          {
            key: 'myapps',
            label: '我的应用',
            children: <MyAppsTab />,
          },
          {
            key: 'billing',
            label: '订阅与充值',
            // BillingTab（余额 + 最近调用）曾漏挂载致个人页无余额查询入口（2026-09-22）
            children: (
              <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                <BillingTab />
                <MembershipTopupTab />
              </Space>
            ),
          },
          {
            key: 'danger',
            label: '注销账号',
            children: (
              <Card title="注销账号">
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginBottom: 12 }}
                  message="注销后 7 天冷静期，期间可撤回"
                  description="冷静期结束后，账号数据将被匿名化且不可恢复；审计记录按合规要求脱敏保留。"
                />
                <Button danger onClick={() => void requestDelete()}>
                  申请注销账号
                </Button>
              </Card>
            ),
          },
        ]}
      />

      <Modal title="换绑邮箱" open={emailModal} onCancel={() => setEmailModal(false)} footer={null} destroyOnClose>
        <Form form={emailForm} layout="vertical" onFinish={verifyEmailChange}>
          <Form.Item
            name="newEmail"
            label="新邮箱"
            rules={[{ required: true, message: '请输入新邮箱' }, { type: 'email', message: '邮箱格式不正确' }]}
          >
            <Input
              onBlur={undefined}
              onPressEnter={undefined}
              onChange={(e) => emailForm.setFieldValue('newEmail', e.target.value)}
            />
          </Form.Item>
          <Button
            block
            style={{ marginBottom: 12 }}
            loading={emailSending}
            onClick={async () => {
              const newEmail = String(emailForm.getFieldValue('newEmail') ?? '');
              setSending(true);
              try {
                const ok = await ensureStepUp();
                if (!ok) return;
                const powToken = await obtainPowToken();
                const r = await api<{ sentTo: string; viaLogFallback: boolean }>('/api/user/email/change/start', {
                  method: 'POST',
                  json: { newEmail, powToken },
                });
                message.success(r.viaLogFallback ? '验证码在服务端日志中' : `验证码已发送至 ${r.sentTo}`);
              } catch (err) {
                if (err instanceof ApiError && err.code === 'STEP_UP_REQUIRED') {
                  message.info('请先在弹窗中验证身份');
                } else {
                  message.error(err instanceof Error ? err.message : '发送失败');
                }
              } finally {
                setSending(false);
              }
            }}
          >
            发送验证码（需先验证身份）
          </Button>
          <Form.Item name="code" label="验证码" rules={[{ required: true, message: '请输入验证码' }]}>
            <Input maxLength={6} placeholder="6 位验证码" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={emailSending}>
            确认换绑
          </Button>
        </Form>
      </Modal>

      <Modal
        title="确认注销账号"
        open={deleteModal}
        onCancel={() => setDeleteModal(false)}
        footer={null}
        destroyOnClose
      >
        <Alert type="error" showIcon style={{ marginBottom: 12 }} message="此操作不可逆（冷静期后）" />
        <Form form={deleteForm} onFinish={confirmDelete}>
          <Form.Item
            name="confirm"
            rules={[{ required: true, message: '请输入「注销」确认' }]}
          >
            <Input placeholder='输入「注销」以确认' />
          </Form.Item>
          <Button danger type="primary" htmlType="submit" block>
            提交注销申请
          </Button>
        </Form>
      </Modal>
    </div>
  );
}

// ---------- MFA 管理（A3：已绑因子的查看/解绑/恢复码重置；绑定新因子走 /mfa-setup） ----------

interface PasskeyRow {
  id: string;
  nickname: string;
  createdAt: number;
  lastUsedAt: number | null;
  deviceType: string | null;
  backedUp: boolean;
}

interface MfaStatus {
  totpConfirmed: boolean;
  passkeys: PasskeyRow[];
  recoveryRemaining: number;
}

function MfaManageBody({ ensureStepUp }: { ensureStepUp: () => Promise<boolean> }): ReactNode {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { refetch: refetchMe } = useSession();
  const status = useQuery({ queryKey: ['mfa-status'], queryFn: () => api<MfaStatus>('/api/auth/mfa/status') });
  const [busy, setBusy] = useState(false);
  const [newCodes, setNewCodes] = useState<string[] | null>(null);

  const refresh = (): void => {
    void qc.invalidateQueries({ queryKey: ['mfa-status'] });
    void refetchMe(); // 解绑最后一个因子会翻转 mfaEnabled，卡片角标同步
  };

  /** 统一执行：步升窗口过期自动弹步升窗重验；失败如实透出服务端消息（如 admin 保底约束） */
  async function run(action: string, fn: () => Promise<void>): Promise<void> {
    setBusy(true);
    try {
      await withStepUp(ensureStepUp, fn);
      refresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : `${action}失败`);
    } finally {
      setBusy(false);
    }
  }

  const d = status.data;

  if (!d) {
    return <Typography.Text type="secondary">正在加载 MFA 状态…</Typography.Text>;
  }

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
        推荐 TOTP 验证器 + Passkey 双因子。管理员账号强制启用；绑定新因子可在下方或前往
        <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate('/mfa-setup')}>
          绑定页
        </Button>
        。
      </Typography.Paragraph>

      <div>
        <Space>
          <Typography.Text>TOTP 验证器</Typography.Text>
          {d.totpConfirmed ? <Tag color="green">已绑定</Tag> : <Tag>未绑定</Tag>}
        </Space>
        {d.totpConfirmed ? (
          <Space style={{ marginLeft: 12 }} wrap>
            <Typography.Text type="secondary">恢复码剩余 {d.recoveryRemaining} 枚</Typography.Text>
            <Button
              size="small"
              loading={busy}
              onClick={() =>
                void run('重新生成恢复码', async () => {
                  const r = await api<{ recoveryCodes: string[] }>('/api/auth/mfa/recovery/regenerate', {
                    method: 'POST',
                  });
                  setNewCodes(r.recoveryCodes);
                })
              }
            >
              重新生成恢复码
            </Button>
            <Popconfirm
              title="解绑 TOTP 后需重新扫码绑定，确定？"
              onConfirm={() =>
                void run('解绑 TOTP', async () => {
                  await api('/api/auth/mfa/totp/disable', { method: 'POST' });
                })
              }
            >
              <Button size="small" danger loading={busy}>
                解绑 TOTP
              </Button>
            </Popconfirm>
          </Space>
        ) : (
          <Button size="small" type="primary" style={{ marginLeft: 12 }} onClick={() => navigate('/mfa-setup')}>
            绑定 TOTP
          </Button>
        )}
      </div>

      <Card
        type="inner"
        size="small"
        title={`Passkey（${d.passkeys.length}）`}
        extra={
          <Button
            size="small"
            loading={busy}
            onClick={() =>
              void run('Passkey 绑定', () => registerNewPasskey(`Passkey ${new Date().toLocaleDateString()}`))
            }
          >
            注册本设备 Passkey
          </Button>
        }
      >
        {d.passkeys.length ? (
          <Table<PasskeyRow>
            rowKey="id"
            size="small"
            pagination={false}
            dataSource={d.passkeys}
            columns={[
              { title: '名称', dataIndex: 'nickname', ellipsis: true },
              { title: '绑定时间', width: 170, render: (_, r) => new Date(r.createdAt).toLocaleString() },
              {
                title: '',
                width: 90,
                render: (_, r) => (
                  <Popconfirm
                    title="删除该 Passkey？"
                    onConfirm={() =>
                      void run('删除 Passkey', async () => {
                        await api(`/api/auth/mfa/passkeys/${r.id}`, { method: 'DELETE' });
                      })
                    }
                  >
                    <Button size="small" danger loading={busy}>
                      删除
                    </Button>
                  </Popconfirm>
                ),
              },
            ]}
          />
        ) : (
          <Typography.Text type="secondary">未绑定 Passkey</Typography.Text>
        )}
      </Card>

      <Modal
        title="新的恢复码"
        open={newCodes !== null}
        onCancel={() => setNewCodes(null)}
        footer={
          <Button type="primary" onClick={() => setNewCodes(null)}>
            我已保存
          </Button>
        }
      >
        <Alert
          type="warning"
          showIcon
          message="旧恢复码已全部失效"
          description="每个恢复码只能使用一次，用于验证器丢失时登录。关闭后不会再显示，请妥善保存。"
          style={{ marginBottom: 12 }}
        />
        <Card size="small">
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, fontFamily: 'monospace' }}>
            {(newCodes ?? []).map((c) => (
              <span key={c}>{c}</span>
            ))}
          </div>
        </Card>
      </Modal>
    </Space>
  );
}

// ---------- 外观（R3：个性化主题；默认主题由管理员配置） ----------

function AppearanceTab(): ReactNode {
  const { theme, themeId, accent, setThemeId, setAccent, resetPersonal } = useTheme();
  void theme;
  return (
    <Card title="个性化外观" extra={<Button size="small" onClick={resetPersonal}>恢复站点默认</Button>}>
      <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
        站点默认主题与强调色由管理员统一配置；这里的选择只对你本人当前浏览器生效。
      </Typography.Paragraph>
      <Typography.Title level={5} style={{ fontSize: 13 }}>主题</Typography.Title>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 10 }}>
        {BUILTIN_THEMES.map((t) => (
          <div
            key={t.id}
            onClick={() => setThemeId(t.id)}
            style={{
              border: `2px solid ${t.id === themeId ? 'var(--aap-primary)' : 'var(--aap-border)'}`,
              borderRadius: 10,
              padding: 10,
              cursor: 'pointer',
              background: t.colors.bgLayout,
            }}
          >
            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
              {[t.colors.primary, t.colors.accent, t.colors.bgContainer].map((c, i) => (
                <span key={i} style={{ width: 18, height: 18, borderRadius: 5, background: c, border: '1px solid rgba(0,0,0,0.08)', display: 'inline-block' }} />
              ))}
            </div>
            <div style={{ color: t.colors.text, fontSize: 13, fontWeight: 600 }}>
              {t.name}
              {t.id === themeId ? <span style={{ color: t.colors.primary }}> · 当前</span> : null}
            </div>
          </div>
        ))}
      </div>
      <Typography.Title level={5} style={{ fontSize: 13, marginTop: 16 }}>强调色</Typography.Title>
      <Space>
        <ColorPicker value={accent ?? undefined} onChange={(c: { toHexString: () => string }) => setAccent(c.toHexString())} onClear={() => setAccent(null)} allowClear showText />
        <Typography.Text type="secondary">{accent ?? '跟随主题默认'}</Typography.Text>
      </Space>
    </Card>
  );
}

// ---------- 账务（M2：LLM 额度与用量；M3 上线充值） ----------

interface BillingData {
  plan: string;
  tokenBalance: number | null;
  recentUsage: Array<{
    ts: number;
    model: string | null;
    appId: string | null;
    promptTokens: number | null;
    completionTokens: number | null;
    delta: number;
  }>;
  note: string;
}

function BillingTab(): ReactNode {
  const billing = useQuery({ queryKey: ['billing'], queryFn: () => api<BillingData>('/api/user/billing') });
  const d = billing.data;
  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card size="small" title="Token 额度（LLM 网关）">
        <Descriptions column={1}>
          <Descriptions.Item label="当前计划">
            {d?.plan === 'member' ? <Tag color="gold">已订阅</Tag> : <Tag>免费版</Tag>}
          </Descriptions.Item>
          <Descriptions.Item label="剩余额度">
            <Typography.Text strong>{d?.tokenBalance?.toLocaleString() ?? '—'}</Typography.Text>
          </Descriptions.Item>
        </Descriptions>
        <Typography.Paragraph type="secondary" style={{ marginTop: 10 }}>
          {d?.note ?? ''}
        </Typography.Paragraph>
      </Card>
      <Card size="small" title="最近调用">
        {d?.recentUsage?.length ? (
          <Table
            rowKey={(r, i) => `${r.ts}-${i}`}
            size="small"
            dataSource={d.recentUsage}
            pagination={false}
            columns={[
              { title: '时间', width: 160, render: (_, r) => new Date(r.ts).toLocaleString() },
              { title: '模型', dataIndex: 'model', ellipsis: true },
              { title: '应用', dataIndex: 'appId', width: 110 },
              { title: 'tokens', width: 110, render: (_, r) => `${r.promptTokens ?? 0}+${r.completionTokens ?? 0}` },
              {
                title: '扣减',
                width: 90,
                render: (_, r) => <Typography.Text type="danger">{r.delta}</Typography.Text>,
              },
            ]}
          />
        ) : (
          <Typography.Text type="secondary">暂无调用记录</Typography.Text>
        )}
      </Card>
    </Space>
  );
}

// ---------- 功能订阅与充值（M3：manual 渠道下单，管理员确认到账后生效） ----------

interface PlanUI {
  id: number;
  name: string;
  groupName: string;
  durationDays: number;
  priceFen: number;
  tokenGrant: number;
}
interface OrderUI {
  id: string;
  kind: 'tokens' | 'membership';
  planId: number | null;
  tokens: number | null;
  priceFen: number;
  status: 'pending' | 'paid' | 'cancelled';
  createdAt: number;
}
interface MembershipData {
  membership: { planName: string; expiresAt: number } | null;
  plans: PlanUI[];
  orders: OrderUI[];
}
interface TopupResult {
  orderId: string;
  tokens?: number;
  priceFen: number;
}

function yuan(fen: number): string {
  return `¥${(fen / 100).toFixed(2)}`;
}

function MembershipTopupTab(): ReactNode {
  const qc = useQueryClient();
  const data = useQuery({ queryKey: ['membership'], queryFn: () => api<MembershipData>('/api/user/membership') });
  const billing = useQuery({
    queryKey: ['billing'],
    queryFn: () =>
      api<{ showTopupPanel: boolean; topupQuote?: { tokensPerFen: number; minFen: number } }>('/api/user/billing'),
  });
  const showTopup = billing.data?.showTopupPanel !== false;
  const tokensPerFen = billing.data?.topupQuote?.tokensPerFen ?? 1000;
  const minFen = billing.data?.topupQuote?.minFen ?? 100;
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [redeemCode, setRedeemCode] = useState('');
  const [redeeming, setRedeeming] = useState(false);

  async function subscribe(planId: number): Promise<void> {
    setBusy(true);
    try {
      const r = await api<TopupResult>('/api/user/membership/subscribe', { method: 'POST', json: { planId } });
      message.info(`订单已创建（${yuan(r.priceFen)}），等待管理员确认到账后生效`);
      void qc.invalidateQueries({ queryKey: ['membership'] });
    } catch (err) {
      message.error(err instanceof Error ? err.message : '下单失败');
    } finally {
      setBusy(false);
    }
  }

  async function topup(fen: number, overrideRate?: number): Promise<void> {
    const rate = overrideRate ?? tokensPerFen;
    setBusy(true);
    try {
      const r = await api<TopupResult>('/api/user/topup', {
        method: 'POST',
        json: { priceFen: fen, expectedTokensPerFen: rate },
      });
      message.info(`充值订单已创建（${yuan(fen)} → ${r.tokens?.toLocaleString()} 额度），等待确认到账`);
      void qc.invalidateQueries({ queryKey: ['membership'] });
    } catch (err) {
      const apiErr = err as ApiError | undefined;
      if (apiErr?.code === 'QUOTE_CHANGED') {
        const latestRate = Number((apiErr.details as { tokensPerFen?: number } | undefined)?.tokensPerFen ?? 0);
        void qc.invalidateQueries({ queryKey: ['billing'] });
        if (latestRate > 0) {
          Modal.confirm({
            title: '充值单价已更新',
            content: `当前最新单价为 1 元 = ${(latestRate * 100).toLocaleString()} 额度，${yuan(fen)} 将到账 ${(fen * latestRate).toLocaleString()} 额度。是否按最新报价下单？`,
            okText: '按新报价下单',
            cancelText: '取消',
            onOk: () => topup(fen, latestRate),
          });
          return;
        }
      }
      message.error(err instanceof Error ? err.message : '下单失败');
    } finally {
      setBusy(false);
    }
  }

  const customYuan = Number(amount);
  const customFen = Number.isFinite(customYuan) && customYuan > 0 ? Math.round(customYuan * 100) : 0;

  const d = data.data;
  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card size="small" title="我的功能订阅">
        {d?.membership ? (
          <Alert
            type="success"
            showIcon
            message={`订阅生效中：${d.membership.planName}`}
            description={`到期时间：${new Date(d.membership.expiresAt).toLocaleString()}（到期自动降级，数据保留）`}
          />
        ) : (
          <Typography.Text type="secondary">当前未开通功能订阅。开通后解锁对应分组的应用。</Typography.Text>
        )}
      </Card>

      <Card size="small" title="功能订阅套餐">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 10 }}>
          {(d?.plans ?? []).map((p) => (
            <Card key={p.id} size="small" style={{ borderColor: 'var(--aap-border)' }}>
              <div style={{ fontWeight: 700 }}>{p.name}</div>
              <div style={{ color: 'var(--aap-text-secondary)', fontSize: 12, margin: '4px 0' }}>
                {p.durationDays} 天 · 权益分组：{p.groupName}
                {p.tokenGrant > 0 ? ` · 赠 ${p.tokenGrant.toLocaleString()} 额度` : ''}
              </div>
              <Button type="primary" size="small" block loading={busy} onClick={() => void subscribe(p.id)}>
                {yuan(p.priceFen)} 开通
              </Button>
            </Card>
          ))}
          {(d?.plans.length ?? 0) === 0 ? <Typography.Text type="secondary">暂无在售套餐</Typography.Text> : null}
        </div>
      </Card>

      <Card size="small" title="兑换码（额度/订阅）">
        <Space wrap>
          <Input
            style={{ width: 240 }}
            placeholder="输入兑换码，如 AAP-XXXX-XXXX-XXXX"
            value={redeemCode}
            onChange={(e) => setRedeemCode(e.target.value.toUpperCase())}
          />
          <Button
            type="primary"
            loading={redeeming}
            onClick={async () => {
              if (!redeemCode.trim()) return message.warning('请输入兑换码');
              setRedeeming(true);
              try {
                const r = await api<{ kind: string; tokens?: number; planName?: string }>('/api/user/redeem', {
                  method: 'POST',
                  json: { code: redeemCode },
                });
                if (r.kind === 'tokens') message.success(`兑换成功：到账 ${r.tokens?.toLocaleString()} 额度`);
                else message.success(`兑换成功：功能订阅「${r.planName}」已开通`);
                setRedeemCode('');
                void qc.invalidateQueries({ queryKey: ['membership'] });
                void qc.invalidateQueries({ queryKey: ['billing'] });
              } catch (err) {
                message.error(err instanceof Error ? err.message : '兑换失败');
              } finally {
                setRedeeming(false);
              }
            }}
          >
            立即兑换
          </Button>
        </Space>
      </Card>

      {showTopup ? (
      <Card size="small" title="额度充值">
        <Space wrap>
          {[1000, 5000, 10000].map((fen) => (
            <Button key={fen} onClick={() => void topup(fen)} loading={busy}>
              {yuan(fen)} → {(fen * tokensPerFen).toLocaleString()} 额度
            </Button>
          ))}
          <Input
            style={{ width: 140 }}
            placeholder="自定义金额(元)"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <Button
            loading={busy}
            onClick={() => {
              if (customFen >= minFen) void topup(customFen);
              else message.warning(`最低 ${(minFen / 100).toFixed(2)} 元`);
            }}
          >
            充值
          </Button>
        </Space>
        {customFen >= minFen ? (
          <Typography.Paragraph style={{ marginTop: 8, marginBottom: 0, fontSize: 12 }}>
            预计到账：<strong>{(customFen * tokensPerFen).toLocaleString()}</strong> 额度
          </Typography.Paragraph>
        ) : null}
        <Typography.Paragraph type="secondary" style={{ marginTop: 8, fontSize: 12 }}>
          计费单价：1 元 = {(tokensPerFen * 100).toLocaleString()} 额度（管理员可调）。订单创建后等待确认到账，到账即入账。
        </Typography.Paragraph>
      </Card>
      ) : null}

      <Card size="small" title="我的订单">
        <Table<OrderUI>
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={d?.orders ?? []}
          columns={[
            { title: '订单号', dataIndex: 'id', width: 170 },
            { title: '类型', width: 80, render: (_, r) => (r.kind === 'membership' ? '订阅' : '额度') },
            { title: '金额', width: 90, render: (_, r) => yuan(r.priceFen) },
            { title: '到账', width: 110, render: (_, r) => (r.kind === 'tokens' ? `${r.tokens?.toLocaleString()} 额度` : '订阅权益') },
            {
              title: '状态',
              width: 90,
              render: (_, r) =>
                r.status === 'pending' ? <Tag color="orange">待确认</Tag> : r.status === 'paid' ? <Tag color="green">已到账</Tag> : <Tag>已取消</Tag>,
            },
            {
              title: '',
              width: 90,
              render: (_, r) =>
                r.status === 'pending' ? (
                  <Button
                    size="small"
                    onClick={async () => {
                      await api(`/api/user/orders/${r.id}/cancel`, { method: 'POST' });
                      void qc.invalidateQueries({ queryKey: ['membership'] });
                    }}
                  >
                    取消
                  </Button>
                ) : null,
            },
          ]}
        />
      </Card>
    </Space>
  );
}

// ---------- 我的应用（M4：.neon-aap 上传 / 提交审核 / 状态跟踪） ----------

interface MyAppRow {
  id: string;
  name: string;
  kind?: string;
  runtimeMode: string | null;
  visibility: string;
  reviewStatus: 'none' | 'pending' | 'approved' | 'rejected';
  reviewNote: string | null;
  enabled: boolean;
  updatedAt: number;
}

function MyAppsTab(): ReactNode {
  const qc = useQueryClient();
  const mine = useQuery({ queryKey: ['my-apps'], queryFn: () => api<{ apps: MyAppRow[] }>('/api/apps/mine') });
  const [uploading, setUploading] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [envApp, setEnvApp] = useState<MyAppRow | null>(null);
  const [relApp, setRelApp] = useState<MyAppRow | null>(null);

  async function onFile(e: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const f = e.target.files?.[0];
    if (!f) return;
    setUploading(true);
    setLastError(null);
    try {
      const dataBase64 = String(await f.arrayBuffer().then((b) => btoa(String.fromCharCode(...new Uint8Array(b)))));
      const r = await api<{ id: string; review: string; releaseId?: string }>('/api/apps/submit', { method: 'POST', json: { filename: f.name, dataBase64 } });
      message.success(`包「${r.id}」${r.releaseId ? `（${r.releaseId}）` : ''}上传成功${r.review === 'pending' ? '（进入审核，线上旧版不受影响）' : ''}`);
      void qc.invalidateQueries({ queryKey: ['my-apps'] });
    } catch (err) {
      setLastError(err instanceof Error ? err.message : '上传失败');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  }

  const REVIEW_TAG: Record<string, ReactNode> = {
    none: <Tag>未提交审核</Tag>,
    pending: <Tag color="orange">审核中</Tag>,
    approved: <Tag color="green">已通过</Tag>,
    rejected: <Tag color="red">已驳回</Tag>,
  };

  const navigate = useNavigate();

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card
        size="small"
        title="上传 .neon-aap 包"
        extra={
          <Space size="small">
            <Button size="small" type="link" onClick={() => navigate('/agent-publish')}>
              Agent 一键直推（MCP） →
            </Button>
            <Tag bordered={false} color="blue" style={{ fontSize: 11 }}>
              python 沙箱运行时已上线
            </Tag>
          </Space>
        }
      >
        <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
          上传后默认仅自己可见可用；同名更新自动留痕并保留持久化数据；要开放给同事使用请提交审核。
        </Typography.Paragraph>
        <input type="file" accept=".zip,.neon-aap" onChange={(e) => void onFile(e)} disabled={uploading} />
        {uploading ? <Typography.Text type="secondary">上传校验中…</Typography.Text> : null}
        {lastError ? <Alert type="error" showIcon style={{ marginTop: 10 }} message={lastError} /> : null}
      </Card>

      <Card size="small" title="我的包">
        <Table<MyAppRow>
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={mine.data?.apps ?? []}
          columns={[
            { title: '应用', dataIndex: 'id', width: 160 },
            {
              title: '运行',
              width: 100,
              render: (_, r) => (r.runtimeMode === 'invoked' ? '按调用' : r.runtimeMode === 'persistent' ? '持久服务' : r.kind === 'html' ? 'HTML' : '—'),
            },
            { title: '审核', width: 110, render: (_, r) => REVIEW_TAG[r.reviewStatus] ?? <Tag>{r.reviewStatus}</Tag> },
            {
              title: '驳回理由',
              ellipsis: true,
              render: (_, r) => r.reviewNote ?? '—',
            },
            {
              title: '操作',
              width: 260,
              render: (_, r) => (
                <Space size="small" wrap>
                  <Button size="small" onClick={() => setRelApp(r)}>
                    版本/回滚
                  </Button>
                  <Button size="small" onClick={() => setEnvApp(r)}>
                    环境变量
                  </Button>
                  {r.reviewStatus !== 'pending' ? (
                    <Button
                      size="small"
                      type="primary"
                      onClick={async () => {
                        try {
                          await api(`/api/apps/${r.id}/submit-review`, { method: 'POST' });
                          message.success('已提交审核');
                          void qc.invalidateQueries({ queryKey: ['my-apps'] });
                        } catch (err) {
                          message.error(err instanceof Error ? err.message : '提交失败');
                        }
                      }}
                    >
                      提交审核
                    </Button>
                  ) : null}
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <AppEnvModal appId={envApp?.id ?? ''} appName={envApp?.id ?? ''} open={envApp != null} onClose={() => setEnvApp(null)} />
      <AppReleasesDrawer
        appId={relApp?.id ?? ''}
        appName={relApp?.name ?? relApp?.id ?? ''}
        open={relApp != null}
        onClose={() => setRelApp(null)}
        onRolledBack={() => void qc.invalidateQueries({ queryKey: ['my-apps'] })}
      />
    </Space>
  );
}
