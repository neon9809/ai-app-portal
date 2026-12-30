/**
 * 管理后台（E1/E2，P0 硬指标）——目录与功能域一一对应：
 *   总览（仪表卡 + 快捷入口 + 最近动态）
 *   站点设置（品牌/默认主题/备案）
 *   应用管理（应用列表 + 网关限流）
 *   用户与注册（用户列表 + 注册策略 + 邀请码）
 *   安全（防爆破/PoW/会话/签名密钥/Turnstile + 审计日志）
 *   通知通道（邮件 [SMTP/Resend] / 未来短信 + 发信测试）
 *   证书（状态/ACME/PEM/HTTPS 跳转）
 * E2 七条：①同源主题 ②首配向导（左侧竖向） ③一句话说明+默认值标注+高级折叠
 * ④危险操作防呆 ⑤状态仪表卡 ⑥移动端可看状态 ⑦保存即生效+测试按钮
 */
import type { ReactNode } from 'react';
import { withBase } from '../lib/base';
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  ColorPicker,
  Descriptions,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Row,
  Col,
  Select,
  Space,
  Steps,
  Switch,
  Table,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd';
import { useEffect, useState } from 'react';
import { CopyOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useSession } from '../state/session';
import { AppEnvModal } from '../components/AppEnvModal';
import { AppReleasesDrawer } from '../components/AppReleasesDrawer';
import { DEFAULT_APP_GROUP_NAME, type PublicUser } from '@aap/shared';

// ---------- 类型 ----------

interface DirectNetStatus {
  configured: string;
  requireSig: boolean;
  effective: string | null;
  blockedReason: string | null;
  verifiedKeyId: string | null;
}
interface AdminApp {
  id: string;
  name: string;
  description: string;
  category: string;
  groupId: number | null;
  groupName: string;
  visibility: 'public' | 'login' | 'restricted' | 'private';
  passUser: boolean;
  upstream: string;
  kind: 'upstream' | 'html' | 'package';
  runtimeMode?: string | null;
  ownerUserId: number | null;
  signatureStatus?: string | null;
  signatureKeyId?: string | null;
  sandboxDirectNet?: string;
  sandboxDirectNetRequireSig?: boolean;
  directNetStatus?: DirectNetStatus | null;
  hasUrlSecret: boolean;
  enabled: boolean;
  sort: number;
  healthState: 'ok' | 'down' | 'unknown';
  lastProbeAt: number | null;
  allowGroupIds: number[];
  allowUserIds: number[];
}
interface SigningKeyRow {
  id: number;
  keyId: string;
  name: string;
  publicKey: string;
  builtin: boolean;
  allowDirectNet: boolean;
  createdAt: number;
}
interface AppGroupRow {
  id: number;
  name: string;
  sort: number;
  appCount: number;
}
interface GroupRow {
  id: number;
  name: string;
  note: string;
  memberCount: number;
}
interface SettingRow {
  key: string;
  value: string;
  label: string;
  type: 'string' | 'int' | 'bool';
  group: string;
  options?: string[];
  choiceLabels?: Record<string, string>;
  exclusiveOf?: string;
  desc: string;
  secret: boolean;
  advanced: boolean;
  defaultsWork: boolean;
}
interface SandboxIsolationInfo {
  mode: string;
  level: 'strong' | 'uid_only' | 'none';
  bwrap: boolean;
  bwrapPath: string | null;
  bwrapUnshareUser: boolean;
  prlimit: boolean;
  uidIsolated: boolean;
  active: boolean;
  userPythonUploadSetting: boolean;
  userPythonAllowed: boolean;
  reason: string;
}
interface Overview {
  checklist: {
    adminPasswordChanged: boolean;
    adminMfaEnabled: boolean;
    tls: 'off' | 'manual' | 'acme';
    httpsEnabled: boolean;
    certDaysRemaining: number | null;
    registrationMode: string;
    appCount: number;
  };
  liveSessions: number;
  releaseVersion?: string;
  uptimeSec?: number;
  sandboxIsolation?: SandboxIsolationInfo;
}
interface AuditRow {
  id: number;
  ts: number;
  actor: string;
  ip: string | null;
  action: string;
  detail: unknown;
}
interface Invite {
  code: string;
  usedBy: number | null;
  createdAt: number;
}

function dot(state: string): ReactNode {
  const color = state === 'ok' || state === 'green' ? '#52c41a' : state === 'down' ? '#ff4d4f' : '#faad14';
  const label = state === 'ok' || state === 'green' ? '正常' : state === 'down' ? '异常' : '未知';
  return <Badge color={color} text={label} />;
}

// ---------- 通用：分组配置表单（③一句话说明 + 默认值标注；⑦保存即生效） ----------

/** 配置项响应式栅格：手机单列、平板两列、宽屏三列，避免一项一行把页面拉得过长 */
const SETTING_COL = { xs: 24, md: 12, xl: 8 } as const;
const SETTING_GUTTER: [number, number] = [24, 0];

function SettingsForm({
  groups,
  excludeKeys = [],
  banners,
}: {
  groups: string[];
  excludeKeys?: string[];
  /** 按组名渲染在配置项上方的提示块（如 OIDC 回调地址） */
  banners?: Record<string, ReactNode>;
}): ReactNode {
  const qc = useQueryClient();
  const settingsQ = useQuery({
    queryKey: ['admin-settings'],
    queryFn: () => api<{ settings: SettingRow[] }>('/api/admin/settings'),
  });
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (settingsQ.data) {
      const values: Record<string, string | boolean> = {};
      for (const s of settingsQ.data.settings) {
        // bool 项规范为真布尔（Switch 需要布尔；字符串真值判断不可靠）
        values[s.key] = s.type === 'bool' ? s.value === 'true' : s.value;
      }
      form.setFieldsValue(values);
    }
  }, [settingsQ.data, form]);

  // 互斥（如 MAIL_PROVIDER=smtp|resend）：只显示选中方式的配置
  const provider = Form.useWatch('MAIL_PROVIDER', form) ?? (settingsQ.data?.settings.find((s) => s.key === 'MAIL_PROVIDER')?.value ?? 'smtp');
  const all = (settingsQ.data?.settings ?? []).filter((s) => {
    if (excludeKeys.includes(s.key)) return false;
    if (s.exclusiveOf === 'MAIL_PROVIDER') {
      return s.key.toUpperCase().startsWith(provider.toUpperCase());
    }
    return true;
  });

  const ordered: Array<[string, SettingRow[]]> = groups.map((g) => [
    g,
    all.filter((s) => s.group === g),
  ]);

  async function commitSave(payload: Record<string, string>): Promise<void> {
    setSaving(true);
    try {
      await api('/api/admin/settings', { method: 'PUT', json: payload });
      message.success('已保存并即时生效');
      void qc.invalidateQueries({ queryKey: ['admin-settings'] });
      void qc.invalidateQueries({ queryKey: ['bootstrap'] });
      void qc.invalidateQueries({ queryKey: ['apps'] });
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  async function save(): Promise<void> {
    const values = form.getFieldsValue() as Record<string, string | boolean>;
    const payload: Record<string, string> = {};
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined || v === null) continue;
      payload[k] = typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v);
    }
    const prevAutoTrust = settingsQ.data?.settings.find((s) => s.key === 'AUTO_TRUST_ENABLED')?.value === 'true';
    if (!prevAutoTrust && payload.AUTO_TRUST_ENABLED === 'true') {
      const adminDays = payload.AUTO_TRUST_ADMIN_MAX_DAYS || settingsQ.data?.settings.find((s) => s.key === 'AUTO_TRUST_ADMIN_MAX_DAYS')?.value || '1';
      Modal.confirm({
        title: '确认开启「无感渐进式浏览器自动信任」？',
        okText: '确认开启并保存',
        cancelText: '取消',
        content: (
          <Space direction="vertical" size="small" style={{ marginTop: 8 }}>
            <div>开启后，常用浏览器在会话到期后可免密、免 MFA 自动恢复登录态（普通用户最高 30 天，管理员封顶 {adminDays} 天）。</div>
            <div>高危操作（改密、MFA 变更、签发 Agent 发布令牌）仍强制现场步升验证；点击「退出登录」将立即连根吊销信任记录。</div>
            <div>请确认单位内网办公设备安全边界符合要求后再开启。</div>
          </Space>
        ),
        onOk: () => commitSave(payload),
      });
      return;
    }
    await commitSave(payload);
  }

  function renderItem(s: SettingRow): ReactNode {
    return (
      <Col key={s.key} {...SETTING_COL}>
        <Form.Item
          name={s.key}
          label={s.label}
          tooltip={s.desc}
          valuePropName={s.type === 'bool' ? 'checked' : 'value'}
          style={{ marginBottom: 14 }}
        >
          {renderControl(s, form)}
        </Form.Item>
      </Col>
    );
  }

  return (
    <Form form={form} layout="vertical">
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        {ordered.map(([g, items]) =>
          items.length > 0 ? (
            <Card key={g} size="small" title={g} extra={<Tag bordered={false} style={{ fontSize: 11 }}>{items.length} 项</Tag>}>
              {banners?.[g]}
              <Row gutter={SETTING_GUTTER}>{items.map(renderItem)}</Row>
            </Card>
          ) : null,
        )}
        <Button type="primary" loading={saving} onClick={() => void save()}>
          保存（即时生效）
        </Button>
      </Space>
    </Form>
  );
}

// ---------- 配置控件渲染（下拉/开关/取色/数字/密码+查看） ----------

const KEY_WIDGET: Record<string, string> = {
  THEME_ID: 'theme',
  ACCENT_COLOR: 'color',
  AAP_SIGN_SECRET: 'password',
  TURNSTILE_SECRET_KEY: 'password',
  SMTP_PASS: 'password',
  RESEND_API_KEY: 'password',
};

function renderControl(s: SettingRow, form?: { setFieldsValue: (v: Record<string, unknown>) => void }, secretReveal = false): ReactNode {
  if (s.key === 'THEME_ID' && s.choiceLabels) {
    return <Select options={Object.entries(s.choiceLabels).map(([value, label]) => ({ value, label }))} />;
  }
  if (s.key === 'ACCENT_COLOR') {
    return (
      <Space.Compact style={{ width: '100%' }}>
        <ColorPicker
          value={s.value || undefined}
          onChange={(c) => form?.setFieldsValue({ ACCENT_COLOR: c.toHexString() })}
          showText
          disabledAlpha
        />
        <Input placeholder="留空用主题默认" style={{ flex: 1 }} disabled />
      </Space.Compact>
    );
  }
  if (s.type === 'bool') return <Switch />;
  if (s.choiceLabels) {
    return <Select options={Object.entries(s.choiceLabels).map(([value, label]) => ({ value, label }))} />;
  }
  if (s.secret || KEY_WIDGET[s.key] === 'password') {
    const reveal = secretReveal ? (
      <Button
        onClick={() =>
          Modal.confirm({
            title: `查看密钥：${s.key}`,
            content: '查看操作会记入审计日志。确认继续？',
            okText: '查看',
            onOk: async () => {
              try {
                const r = await api<{ value: string }>(`/api/admin/secrets/${s.key}`);
                form?.setFieldsValue({ [s.key]: r.value });
                message.success('已填入表单（可复制）');
              } catch (err) {
                message.error(err instanceof Error ? err.message : '获取失败');
              }
            },
          })
        }
      >
        查看
      </Button>
    ) : null;
    return (
      <Space.Compact style={{ width: '100%' }}>
        <Input.Password placeholder="留空保持不变" autoComplete="new-password" />
        {reveal}
      </Space.Compact>
    );
  }
  if (s.type === 'int') return <InputNumber style={{ width: '100%' }} />;
  return <Input placeholder={s.defaultsWork ? '（默认值即可）' : ''} />;
}

// ---------- 主页面 ----------

export function AdminPage() {
  const { me } = useSession();
  const [activeTab, setActiveTab] = useState('overview');
  const [railCollapsed, setRailCollapsed] = useState(() => localStorage.getItem('aap.admin.railCollapsed') === '1');

  const overview = useQuery({
    queryKey: ['admin-overview'],
    queryFn: () => api<Overview>('/api/admin/overview'),
    refetchInterval: 30_000,
  });
  const c = overview.data?.checklist;

  // 首配向导（左侧竖向）：跳过/完成状态持久化
  const [skipCert, setSkipCert] = useState(() => localStorage.getItem('aap.wizard.skipCert') === '1');
  const [skipReg, setSkipReg] = useState(() => localStorage.getItem('aap.wizard.skipReg') === '1');
  const markSkip = (k: 'cert' | 'reg'): void => {
    localStorage.setItem(`aap.wizard.skip${k === 'cert' ? 'Cert' : 'Reg'}`, '1');
    if (k === 'cert') setSkipCert(true);
    else setSkipReg(true);
  };
  const wizardDone = Boolean(
    c &&
      c.adminPasswordChanged &&
      c.adminMfaEnabled &&
      (c.httpsEnabled || skipCert) &&
      c.appCount > 0 &&
      (c.registrationMode !== 'closed' || skipReg),
  );
  const showRail = !railCollapsed && !wizardDone;

  if (!me || me.user.role !== 'admin') {
    return <Alert type="warning" showIcon message="需要管理员权限" description={<a href={withBase('/login')}>使用管理员账号登录</a>} />;
  }

  const go = (tab: string) => () => setActiveTab(tab);

  return (
    <div style={{ maxWidth: 1160, margin: '0 auto' }}>
      <Typography.Title level={4}>管理后台</Typography.Title>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-start' }}>
        {/* ② 首配向导：左侧竖向，占位小；完成后自动隐藏 */}
        {showRail && c ? (
          <Card
            size="small"
            style={{ width: 250, flexShrink: 0, position: 'sticky', top: 76 }}
            title="首次配置"
            extra={
              <Button
                type="text"
                size="small"
                onClick={() => {
                  localStorage.setItem('aap.admin.railCollapsed', '1');
                  setRailCollapsed(true);
                }}
              >
                收起
              </Button>
            }
          >
            <Steps
              direction="vertical"
              size="small"
              current={-1}
              items={[
                {
                  title: '管理员密码',
                  status: c.adminPasswordChanged ? 'finish' : 'process',
                  description: <a href={withBase('/account')}>去修改</a>,
                },
                {
                  title: '绑定 MFA',
                  status: c.adminMfaEnabled ? 'finish' : 'process',
                  description: <a href={withBase('/mfa-setup')}>去绑定</a>,
                },
                {
                  title: '域名证书',
                  status: c.httpsEnabled ? 'finish' : skipCert ? 'finish' : 'wait',
                  description: (
                    <>
                      <a onClick={go('tls')}>去配置</a>
                      {!c.httpsEnabled ? <> · <a onClick={() => markSkip('cert')}>跳过（内网）</a></> : null}
                    </>
                  ),
                },
                {
                  title: '注册策略',
                  status: c.registrationMode !== 'closed' ? 'finish' : skipReg ? 'finish' : 'wait',
                  description: (
                    <>
                      <a onClick={go('users')}>去设置</a>
                      {c.registrationMode === 'closed' ? <> · <a onClick={() => markSkip('reg')}>保持关闭</a></> : null}
                    </>
                  ),
                },
                {
                  title: '接第一个应用',
                  status: c.appCount > 0 ? 'finish' : 'process',
                  description: <a onClick={go('apps')}>去接入</a>,
                },
              ]}
            />
          </Card>
        ) : null}

        <div style={{ flex: 1, minWidth: 300 }}>
          <Tabs
            activeKey={activeTab}
            onChange={setActiveTab}
            items={[
              { key: 'overview', label: '总览', children: <OverviewTab onShowRail={() => { localStorage.removeItem('aap.admin.railCollapsed'); setRailCollapsed(false); }} onGoTab={(t) => setActiveTab(t)} /> },
              { key: 'site', label: '站点设置', children: <SettingsForm groups={['站点与品牌']} /> },
              { key: 'apps', label: '应用管理', children: <AppsTab /> },
              { key: 'users', label: '用户与注册', children: <UsersRegTab /> },
              { key: 'security', label: '安全', children: <SecurityTab /> },
              { key: 'mail', label: '通知通道', children: <MailTab /> },
              { key: 'tls', label: '证书', children: <TlsTab /> },
              { key: 'llm', label: 'LLM 网关', children: <LlmTab /> },
              { key: 'ops', label: '运营', children: <OpsTab /> },
              { key: 'backups', label: '数据备份', children: <BackupsTab /> },
            ]}
          />
        </div>
      </div>
    </div>
  );
}

// ---------- 总览（仪表卡 + 快捷入口 + 最近动态） ----------

function OverviewTab({ onShowRail, onGoTab }: { onShowRail: () => void; onGoTab: (tab: string) => void }): ReactNode {
  const qc = useQueryClient();
  const overview = useQuery({ queryKey: ['admin-overview'], queryFn: () => api<Overview>('/api/admin/overview'), refetchInterval: 30_000 });
  const appsQ = useQuery({ queryKey: ['admin-apps'], queryFn: () => api<{ apps: AdminApp[] }>('/api/admin/apps') });
  const auditQ = useQuery({ queryKey: ['admin-audit-recent'], queryFn: () => api<{ logs: AuditRow[] }>('/api/admin/audit?limit=6') });

  const c = overview.data?.checklist;
  const apps = appsQ.data?.apps ?? [];
  const okApps = apps.filter((a) => a.healthState === 'ok').length;
  const downApps = apps.filter((a) => a.healthState === 'down').length;

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      {/* ⑤ 状态仪表卡 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
        <Card size="small">
          <Descriptions column={1} size="small" title="HTTPS 证书">
            <Descriptions.Item label="状态">{dot(c?.httpsEnabled ? 'ok' : 'unknown')}</Descriptions.Item>
            <Descriptions.Item label="模式">{c?.tls === 'acme' ? '自动签发' : c?.tls === 'manual' ? '手动上传' : '未启用'}</Descriptions.Item>
            {c?.certDaysRemaining != null ? <Descriptions.Item label="剩余">{c.certDaysRemaining} 天</Descriptions.Item> : null}
          </Descriptions>
        </Card>
        <Card size="small">
          <Descriptions column={1} size="small" title="应用网关">
            <Descriptions.Item label="已接入">{apps.length} 个</Descriptions.Item>
            <Descriptions.Item label="健康">{okApps} 正常{downApps > 0 ? ` / ${downApps} 异常` : ''}</Descriptions.Item>
          </Descriptions>
        </Card>
        <Card size="small">
          <Descriptions column={1} size="small" title="会话与账号">
            <Descriptions.Item label="在线会话">{overview.data?.liveSessions ?? 0}</Descriptions.Item>
            <Descriptions.Item label="管理员 MFA">{dot(c?.adminMfaEnabled ? 'ok' : 'unknown')}</Descriptions.Item>
          </Descriptions>
        </Card>
        <Card size="small">
          <Descriptions column={1} size="small" title="服务">
            <Descriptions.Item label="版本">{overview.data?.releaseVersion ?? '—'}</Descriptions.Item>
            <Descriptions.Item label="运行时长">
              {overview.data?.uptimeSec != null ? `${Math.floor(overview.data.uptimeSec / 3600)}h ${Math.floor((overview.data.uptimeSec % 3600) / 60)}m` : '—'}
            </Descriptions.Item>
          </Descriptions>
        </Card>
        <Card size="small">
          <Descriptions column={1} size="small" title="Python 沙箱隔离">
            <Descriptions.Item label="隔离等级">
              {overview.data?.sandboxIsolation?.active ? (
                <Tag color="green" bordered={false}>bwrap 强隔离</Tag>
              ) : overview.data?.sandboxIsolation?.level === 'uid_only' ? (
                <Tag color="orange" bordered={false}>仅 UID 降权</Tag>
              ) : (
                <Tag color="red" bordered={false}>未隔离</Tag>
              )}
            </Descriptions.Item>
            <Descriptions.Item label="普通用户自传">
              {overview.data?.sandboxIsolation?.userPythonAllowed ? (
                <Tag color="blue" bordered={false}>已开启</Tag>
              ) : overview.data?.sandboxIsolation?.active ? (
                <Tag bordered={false}>已关闭（默认）</Tag>
              ) : (
                <Tag color="red" bordered={false}>已锁定禁止</Tag>
              )}
            </Descriptions.Item>
          </Descriptions>
        </Card>
      </div>
      {overview.data?.sandboxIsolation && !overview.data.sandboxIsolation.active ? (
        <Alert
          type="warning"
          showIcon
          message="当前环境未启用 Linux bubblewrap 强隔离，已自动锁定禁止普通用户上传/运行 Python 应用"
          description={overview.data.sandboxIsolation.reason}
        />
      ) : null}

      {/* 快捷入口 */}
      <Card size="small" title="快捷操作">
        <Space wrap>
          <Button onClick={() => onGoTab('apps')}>接第一个应用</Button>
          <Button onClick={() => onGoTab('tls')}>配置证书</Button>
          <Button onClick={() => onGoTab('users')}>注册策略</Button>
          <Button type="text" onClick={onShowRail}>显示首配向导</Button>
        </Space>
      </Card>

      {/* 最近动态 */}
      <Card size="small" title="最近动态">
        {auditQ.data?.logs.length ? (
          auditQ.data.logs.map((r) => (
            <div key={r.id} style={{ display: 'flex', gap: 10, fontSize: 12.5, padding: '3px 0' }}>
              <span style={{ color: 'var(--aap-text-secondary)', minWidth: 130 }}>{new Date(r.ts).toLocaleString()}</span>
              <Typography.Text code style={{ fontSize: 12 }}>{r.action}</Typography.Text>
              <span style={{ color: 'var(--aap-text-secondary)' }}>{r.actor}</span>
            </div>
          ))
        ) : (
          <Typography.Text type="secondary">暂无事件</Typography.Text>
        )}
        <div style={{ marginTop: 8 }}>
          <Button size="small" type="text" onClick={() => void qc.invalidateQueries({ queryKey: ['admin-audit-recent'] })}>
            刷新
          </Button>
        </div>
      </Card>
    </Space>
  );
}

// ---------- 应用管理（应用列表 + 网关限流配置） ----------

interface PkgPreview {
  id: string;
  displayName: string;
  version: string;
  type: string;
  runtime: string | null;
  capabilities: string[];
  network: string[];
  requirements?: string[];
  signature: string;
  exists: boolean;
  existingKind: string | null;
  env?: Array<{ name: string; required: boolean; secret: boolean; description: string }>;
}

function AppsTab(): ReactNode {
  const qc = useQueryClient();
  const [form] = Form.useForm();
  const [editing, setEditing] = useState<AdminApp | null>(null);
  const [creating, setCreating] = useState<null | 'upstream' | 'html' | 'package'>(null);
  const [testResult, setTestResult] = useState<Record<string, string>>({});
  const [visMode, setVisMode] = useState<string>('login');
  const [pkgFile, setPkgFile] = useState<{ name: string; dataBase64: string } | null>(null);
  const [pkgPreview, setPkgPreview] = useState<PkgPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [envApp, setEnvApp] = useState<AdminApp | null>(null);
  const [relApp, setRelApp] = useState<AdminApp | null>(null);

  const groupsQ = useQuery({ queryKey: ['admin-groups'], queryFn: () => api<{ groups: GroupRow[] }>('/api/admin/groups') });
  const appGroupsQ = useQuery({
    queryKey: ['admin-app-groups'],
    queryFn: () =>
      api<{ defaultGroupName: string; defaultGroupAppCount: number; groups: AppGroupRow[] }>('/api/admin/app-groups'),
  });
  const usersQ = useQuery({ queryKey: ['admin-users'], queryFn: () => api<{ users: PublicUser[] }>('/api/admin/users') });
  const appsQ = useQuery({ queryKey: ['admin-apps'], queryFn: () => api<{ apps: AdminApp[]; signSecret?: string }>('/api/admin/apps') });
  // passUser 开关实时跟随表单；勾选时展示身份签名密钥供上游应用复制
  const passUserOn = Form.useWatch('passUser', form);
  const signSecret = appsQ.data?.signSecret ?? '';

  const groupOptions = (groupsQ.data?.groups ?? []).map((g) => ({ value: g.id, label: g.name }));
  const appGroupOptions = (appGroupsQ.data?.groups ?? []).map((g) => ({ value: g.id, label: g.name }));
  const userOptions = (usersQ.data?.users ?? []).map((u) => ({ value: u.id, label: `${u.name}（${u.username ?? u.id}）` }));

  const VIS_OPTIONS = [
    { value: 'public', label: '公开（免登录）' },
    { value: 'login', label: '需登录（全部用户）' },
    { value: 'restricted', label: '指定分组与账号' },
    { value: 'private', label: '仅自己（私有）' },
  ];

  function visExtra(): ReactNode {
    if (visMode !== 'restricted') return null;
    return (
      <>
        <Form.Item name="allowedGroupIds" label="可见分组" extra="命中任一分组的用户可见（指定可见模式下分组与账号至少配置一项）">
          <Select mode="multiple" placeholder="选择分组（与下方账号至少选一项）" options={groupOptions} />
        </Form.Item>
        <Form.Item name="allowedUserIds" label="可见账号" extra="与分组任一命中即可见">
          <Select mode="multiple" placeholder="选择账号（与上方分组至少选一项）" options={userOptions} />
        </Form.Item>
      </>
    );
  }

  async function saveApp(values: Record<string, unknown>): Promise<void> {
    try {
      const payload = { ...values, groupId: values.groupId ?? null };
      if (creating === 'html') {
        await api('/api/admin/apps/html', { method: 'POST', json: payload });
        message.success('HTML 应用已接入并生效');
      } else {
        await api('/api/admin/apps', { method: 'POST', json: payload });
        message.success('应用已接入并生效');
      }
      setCreating(null);
      form.resetFields();
      void qc.invalidateQueries({ queryKey: ['admin-apps'] });
      void qc.invalidateQueries({ queryKey: ['admin-app-groups'] });
      void qc.invalidateQueries({ queryKey: ['apps'] });
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存失败');
    }
  }

  async function uploadPackage(): Promise<void> {
    if (!pkgFile) {
      message.warning('请先选择 .neon-aap 包文件');
      return;
    }
    try {
      const acl = form.getFieldsValue() as {
        groupId?: number | null;
        allowedGroupIds?: number[];
        allowedUserIds?: number[];
        passUser?: boolean;
        urlSecret?: string;
        visibility?: string;
      };
      const r = await api<{ app: Record<string, unknown>; llmProvisioned: boolean }>('/api/admin/apps/package', {
        method: 'POST',
        json: {
          filename: pkgFile.name,
          dataBase64: pkgFile.dataBase64,
          groupId: acl.groupId ?? null,
          visibility: acl.visibility ?? 'private',
          allowedGroupIds: acl.allowedGroupIds ?? [],
          allowedUserIds: acl.allowedUserIds ?? [],
          passUser: acl.passUser ?? false,
          urlSecret: acl.urlSecret || undefined,
        },
      });
      setPkgPreview(null);
      setCreating(null);
      form.resetFields();
      message.success(
        `已接入：${String(r.app.displayName)} v${String(r.app.version)}（${String(r.app.type)}）` +
          (r.llmProvisioned ? '；已自动签发 LLM 网关凭据' : ''),
        6,
      );
      void qc.invalidateQueries({ queryKey: ['admin-apps'] });
      void qc.invalidateQueries({ queryKey: ['admin-app-groups'] });
      void qc.invalidateQueries({ queryKey: ['apps'] });
      void qc.invalidateQueries({ queryKey: ['llm-tokens'] });
    } catch (err) {
      message.error(err instanceof Error ? err.message : '包校验失败');
    }
  }

  async function testApp(app: AdminApp): Promise<void> {
    setTestResult((r) => ({ ...r, [app.id]: '测试中…' }));
    try {
      const r = await api<{ ok: boolean; status?: number; latencyMs?: number; error?: string }>(
        `/api/admin/apps/${app.id}/test`,
        { method: 'POST' },
      );
      setTestResult((prev) => ({
        ...prev,
        [app.id]: r.ok ? `✓ ${app.id} 可达（${r.status}，${r.latencyMs}ms）` : `✗ ${app.id}：${r.error ?? r.status}`,
      }));
      void qc.invalidateQueries({ queryKey: ['admin-apps'] });
    } catch (err) {
      setTestResult((prev) => ({ ...prev, [app.id]: err instanceof Error ? err.message : '测试失败' }));
    }
  }

  async function saveEdit(values: Record<string, unknown>): Promise<void> {
    if (!editing) return;
    try {
      await api(`/api/admin/apps/${editing.id}`, {
        method: 'PUT',
        json: {
          name: values.name,
          description: values.description,
          groupId: values.groupId ?? null,
          visibility: values.visibility,
          allowedGroupIds: values.allowedGroupIds ?? [],
          allowedUserIds: values.allowedUserIds ?? [],
          passUser: values.passUser,
          ...(values.urlSecret ? { urlSecret: values.urlSecret } : {}),
          ...(editing.kind === 'upstream' ? { upstream: values.upstream } : {}),
          ...(editing.kind === 'html' && values.html !== undefined ? { html: String(values.html) } : {}),
          ...(editing.kind === 'package'
            ? {
                sandboxDirectNet: String(values.sandboxDirectNet ?? ''),
                sandboxDirectNetRequireSig: values.sandboxDirectNetRequireSig !== false,
              }
            : {}),
        },
      });
      message.success('已保存并生效');
      setEditing(null);
      void qc.invalidateQueries({ queryKey: ['admin-apps'] });
      void qc.invalidateQueries({ queryKey: ['admin-app-groups'] });
      void qc.invalidateQueries({ queryKey: ['apps'] });
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存失败');
    }
  }

  const KIND_LABEL: Record<string, string> = { upstream: '反代', html: 'HTML', package: '包' };
  const emptyRestrictedApps = (appsQ.data?.apps ?? []).filter(
    (a) => a.visibility === 'restricted' && a.allowGroupIds.length === 0 && a.allowUserIds.length === 0,
  );

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      {emptyRestrictedApps.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          message={`有 ${emptyRestrictedApps.length} 个「指定可见」应用未配置任何授权分组或账号`}
          description={`涉及应用：${emptyRestrictedApps.map((a) => `${a.name}（${a.id}）`).join('、')}。当前版本已启用严格访问拦截（fail-closed），除归属者与管理员外普通用户将无法访问；请编辑这些应用补充授权范围或改为「需登录（全部用户）」。`}
        />
      ) : null}
      <Card
        title="应用列表"
        extra={
          <Space size="small">
            <Button type="primary" onClick={() => { form.resetFields(); setVisMode('login'); setPkgFile(null); setPkgPreview(null); setEditing(null); setCreating('upstream'); }}>接入上游应用</Button>
            <Button onClick={() => { form.resetFields(); setVisMode('login'); setEditing(null); setCreating('html'); }}>接入 HTML 页</Button>
            <Button onClick={() => { form.resetFields(); setVisMode('private'); setPkgFile(null); setPkgPreview(null); setEditing(null); setCreating('package'); }}>上传 .neon-aap</Button>
          </Space>
        }
      >
        <Table<AdminApp>
          rowKey="id"
          dataSource={appsQ.data?.apps ?? []}
          pagination={false}
          size="small"
          columns={[
            { title: 'ID', dataIndex: 'id', width: 115 },
            { title: '名称', dataIndex: 'name', width: 125 },
            {
              title: '分组',
              width: 110,
              render: (_, r) => <Tag color={r.groupId ? 'blue' : undefined}>{r.groupName || DEFAULT_APP_GROUP_NAME}</Tag>,
            },
            { title: '形态', width: 70, render: (_, r) => <Tag>{KIND_LABEL[r.kind] ?? r.kind}</Tag> },
            { title: '上游', dataIndex: 'upstream', ellipsis: true, render: (v: string) => v || '—' },
            {
              title: '可见性',
              width: 150,
              render: (_, r) => {
                const emptyAcl =
                  r.visibility === 'restricted' && r.allowGroupIds.length === 0 && r.allowUserIds.length === 0;
                return (
                  <Space size={4} wrap>
                    <Tag>{r.visibility === 'public' ? '公开' : r.visibility === 'restricted' ? '指定可见' : r.visibility === 'private' ? '仅自己' : '登录'}</Tag>
                    {emptyAcl ? <Tag color="orange">受众为空</Tag> : null}
                  </Space>
                );
              },
            },
            { title: '健康', width: 85, render: (_, r) => dot(r.healthState) },
            {
              title: '操作',
              width: 220,
              render: (_, r) => (
                <Space size="small" wrap>
                  {r.kind === 'upstream' ? <Button size="small" onClick={() => void testApp(r)}>测试</Button> : null}
                  {r.kind !== 'upstream' ? (
                    <Button size="small" onClick={() => setRelApp(r)}>
                      版本/回滚
                    </Button>
                  ) : null}
                  {r.kind === 'package' ? (
                    <Button size="small" onClick={() => setEnvApp(r)}>
                      环境变量
                    </Button>
                  ) : null}
                  <Button
                    size="small"
                    onClick={() => {
                      setEditing(r);
                      setVisMode(r.visibility);
                      form.setFieldsValue({
                        ...r,
                        groupId: r.groupId ?? undefined,
                        allowedGroupIds: r.allowGroupIds,
                        allowedUserIds: r.allowUserIds,
                        sandboxDirectNet: r.sandboxDirectNet ?? '',
                        sandboxDirectNetRequireSig: r.sandboxDirectNetRequireSig !== false,
                        urlSecret: undefined,
                        html: undefined,
                      });
                      // HTML 托管应用：拉取当前页面代码预填（编辑内容保存即生效）
                      if (r.kind === 'html') {
                        void api<{ html: string }>(`/api/admin/apps/${r.id}/html`)
                          .then((res) => form.setFieldsValue({ html: res.html }))
                          .catch(() => undefined);
                      }
                    }}
                  >
                    编辑
                  </Button>
                  <Popconfirm
                    title={`删除应用「${r.name}」？`}
                    description="门户将立即无法访问该应用。"
                    onConfirm={async () => {
                      await api(`/api/admin/apps/${r.id}`, { method: 'DELETE' });
                      message.success('已删除');
                      void qc.invalidateQueries({ queryKey: ['admin-apps'] });
                      void qc.invalidateQueries({ queryKey: ['admin-app-groups'] });
                      void qc.invalidateQueries({ queryKey: ['apps'] });
                    }}
                  >
                    <Button size="small" danger>删除</Button>
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
        {Object.entries(testResult).filter(([, v]) => v).map(([k, v]) => (
          <div key={k} style={{ color: 'var(--aap-text-secondary)', fontSize: 12, marginTop: 4 }}>{v}</div>
        ))}
      </Card>

      <AppGroupsCard apps={appsQ.data?.apps ?? []} />

      <SettingsForm groups={['首页展示与可见性']} />

      <AppEnvModal appId={envApp?.id ?? ''} appName={envApp?.name ?? ''} open={envApp != null} onClose={() => setEnvApp(null)} />

      <ReviewCard />

      <Card size="small" title="网关限流与超时" extra={<Tag bordered={false} color="green" style={{ fontSize: 11 }}>默认值即可跑</Tag>}>
        <SettingsForm groups={['应用网关']} />
      </Card>

      {/* 接入 / 编辑 弹窗 */}
      <Modal
        title={editing ? `编辑应用：${editing.name}` : creating === 'html' ? '接入 HTML 页' : creating === 'package' ? '上传 .neon-aap 包' : '接入上游应用'}
        open={Boolean(creating) || Boolean(editing)}
        onCancel={() => { setCreating(null); setEditing(null); }}
        footer={null}
        width={580}
        destroyOnClose
      >
        <Form form={form} layout="vertical" onFinish={creating === 'package' ? uploadPackage : editing ? saveEdit : saveApp}>
          {!editing && creating !== 'package' ? (
            <Form.Item
              name="id"
              label="应用 ID（URL 前缀）"
              rules={[{ required: true, message: '必填' }, { pattern: /^[a-z0-9][a-z0-9-]*$/, message: '小写字母/数字/连字符' }]}
              extra="访问地址为 https://你的域名/app/<ID>/"
            >
              <Input disabled={Boolean(editing)} placeholder="my-app" />
            </Form.Item>
          ) : null}
          {creating !== 'package' ? (
            <Form.Item name="name" label="应用名称" rules={[{ required: true, message: '必填' }]}>
              <Input placeholder="应用名" />
            </Form.Item>
          ) : null}
          <Form.Item name="description" label="描述" extra="显示在门户卡片上">
            <Input placeholder="一句话介绍" />
          </Form.Item>

          {creating === 'package' ? (
            <Form.Item label="包文件（.zip / .neon-aap）" required extra="自动校验完整性与 manifest；python 包需等待 M4 运行时">
              <input
                type="file"
                accept=".zip,.neon-aap"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (!f) return;
                  const reader = new FileReader();
                  reader.onload = () => {
                    const dataBase64 = String(reader.result).split(',')[1] ?? '';
                    setPkgFile({ name: f.name, dataBase64 });
                    setPkgPreview(null);
                    setPreviewing(true);
                    void api<PkgPreview>('/api/admin/apps/package/preview', { method: 'POST', json: { filename: f.name, dataBase64 } })
                      .then((res) => setPkgPreview(res))
                      .catch((err) => {
                        setPkgFile(null);
                        message.error(err instanceof Error ? err.message : '包预解析失败');
                      })
                      .finally(() => setPreviewing(false));
                  };
                  reader.readAsDataURL(f);
                }}
              />
              {pkgFile ? (
                <div style={{ fontSize: 12, color: 'var(--aap-text-secondary)' }}>
                  已选择：{pkgFile.name}
                  {previewing ? ' · 解析中…' : ''}
                </div>
              ) : null}
              {pkgPreview ? (
                <Alert
                  type={pkgPreview.signature === 'invalid' ? 'error' : 'info'}
                  showIcon
                  style={{ marginTop: 8 }}
                  message={`解析成功：${pkgPreview.displayName}（ID: ${pkgPreview.id}）v${pkgPreview.version} · ${pkgPreview.type === 'html' ? 'HTML 包' : `Python ${pkgPreview.runtime === 'persistent' ? '持久服务' : '按调用'}`}`}
                  description={
                    <div style={{ fontSize: 12 }}>
                      <div>能力：{pkgPreview.capabilities.length ? pkgPreview.capabilities.join('、') : '无'}；出网白名单：{pkgPreview.network.length ? pkgPreview.network.join('、') : '无'}</div>
                      {pkgPreview.requirements?.length ? (
                        <div>pip 依赖（接入时自动安装到应用目录）：{pkgPreview.requirements.join('、')}</div>
                      ) : null}
                      {pkgPreview.env?.length ? (
                        <div>
                          环境变量：{pkgPreview.env.map((v) => `${v.name}${v.secret ? '（密钥）' : ''}${v.required ? '' : '（可选）'}`).join('、')}——接入后在应用列表「环境变量」中配置
                        </div>
                      ) : null}
                      <div>
                        签名：
                        {({ verified: '可信签名（免审接入）', untrusted: '未信任签名（走审核）', unsigned: '未签名（走审核）', invalid: '签名无效（接入将被拒）' } as Record<string, string>)[pkgPreview.signature] ?? pkgPreview.signature}
                      </div>
                      {pkgPreview.exists ? <div>同名应用已存在：接入将作为版本更新（仅归属者/管理员可提交）。</div> : null}
                    </div>
                  }
                />
              ) : null}
            </Form.Item>
          ) : null}

          {creating === 'upstream' || editing?.kind === 'upstream' ? (
            <Form.Item
              name="upstream"
              label="上游地址"
              rules={[{ required: true, message: '必填' }]}
              extra="仅允许本机/内网地址，如 http://127.0.0.1:8001"
            >
              <Input placeholder="http://127.0.0.1:8001" />
            </Form.Item>
          ) : null}

          {creating === 'html' || editing?.kind === 'html' ? (
            <Form.Item
              name="html"
              label={editing ? '页面 HTML（保存即生效）' : '页面 HTML'}
              rules={[{ required: true, message: '请填写页面内容' }]}
              extra="门户直接托管在 /app/<ID>/ 下；整页粘贴即可"
            >
              <Input.TextArea rows={12} placeholder="<!doctype html>…" style={{ fontFamily: 'monospace', fontSize: 12 }} />
            </Form.Item>
          ) : null}

          {creating !== 'package' || pkgFile ? (
            <>
              <Form.Item name="groupId" label="应用分组" extra="用于门户首页分类展示；留空则归入「默认分组」">
                <Select allowClear placeholder={DEFAULT_APP_GROUP_NAME} options={appGroupOptions} />
              </Form.Item>
              <Form.Item name="visibility" label="可见性" initialValue={visMode} extra="指定分组与账号：命中任一即可见；分组可当订阅等级用">
                <Select options={VIS_OPTIONS} onChange={(v) => setVisMode(String(v))} />
              </Form.Item>
              {visExtra()}
              <Form.Item name="passUser" label="注入用户身份" valuePropName="checked" extra="向应用转发 X-AAP-Identity 签名头（自研应用识别登录用户）">
                <Switch />
              </Form.Item>
              {passUserOn ? (
                <Form.Item
                  label="身份签名密钥"
                  extra=".aap 包沙箱已自动注入 AAP_SIGN_SECRET，无需配置；接入上游应用时复制此值到其环境变量 AAP_SIGN_SECRET。后台轮换后需重启应用生效。"
                >
                  <Space.Compact style={{ width: '100%' }}>
                    <Input readOnly value={signSecret} style={{ fontFamily: 'monospace', fontSize: 12 }} />
                    <Button
                      onClick={() => {
                        void navigator.clipboard?.writeText(signSecret);
                        message.success('已复制');
                      }}
                    >
                      复制
                    </Button>
                  </Space.Compact>
                </Form.Item>
              ) : null}
              <Form.Item
                name="urlSecret"
                label="上游凭据（可选）"
                extra='如 "token=xxx" 或 "__path__=/chat/xxx"，加密存储不下发'
              >
                <Input placeholder="token=xxx" />
              </Form.Item>
              {editing?.kind === 'package' ? (
                <Card
                  size="small"
                  title="沙箱直连网络授权（仅管理员可配）"
                  style={{ marginBottom: 16 }}
                  extra={
                    editing.signatureStatus === 'verified' ? (
                      <Tag color="green" bordered={false}>已验签</Tag>
                    ) : editing.signatureStatus === 'untrusted' ? (
                      <Tag color="orange" bordered={false}>未受信任签名</Tag>
                    ) : (
                      <Tag bordered={false}>未签名</Tag>
                    )
                  }
                >
                  {editing.signatureKeyId ? (
                    <div style={{ fontSize: 12, marginBottom: 8, color: 'var(--aap-text-secondary)' }}>
                      签名公钥：<Typography.Text code style={{ fontSize: 11 }}>{editing.signatureKeyId}</Typography.Text>
                    </div>
                  ) : null}
                  {editing.directNetStatus?.blockedReason ? (
                    <Alert
                      type="warning"
                      showIcon
                      style={{ marginBottom: 10 }}
                      message="直连白名单当前未生效"
                      description={editing.directNetStatus.blockedReason}
                    />
                  ) : editing.directNetStatus?.effective ? (
                    <Alert
                      type="success"
                      showIcon
                      style={{ marginBottom: 10 }}
                      message={`已生效直连目标：${editing.directNetStatus.effective}`}
                      description="应用仍运行在 bwrap 文件系统与 PID 硬隔离中，仅放行上述 TCP/WS 直连目标。"
                    />
                  ) : null}
                  <Form.Item
                    name="sandboxDirectNet"
                    label="直连网络白名单（TCP/WS）"
                    extra="逗号或换行分隔 host:port、host:* 或 *（如 127.0.0.1:8501、192.168.1.10:8501）；留空严禁直连（普通出站请走 aap.http.fetch）。保存后自动重启长驻进程。"
                  >
                    <Input.TextArea rows={2} placeholder="127.0.0.1:8501" style={{ fontFamily: 'monospace', fontSize: 12 }} />
                  </Form.Item>
                  <Form.Item
                    name="sandboxDirectNetRequireSig"
                    label="强制可信签名校验（双锁）"
                    valuePropName="checked"
                    style={{ marginBottom: 0 }}
                    extra="推荐开启：仅当包代码目录实时通过 Ed25519 验签且签名公钥在「安全 → 信任签名公钥」中开启了直连资格时才放行；取消勾选将允许未签名包使用上述直连白名单。"
                  >
                    <Switch />
                  </Form.Item>
                </Card>
              ) : null}
            </>
          ) : null}

          {creating === 'package' ? (
            <Button type="primary" htmlType="submit" block disabled={!pkgFile || previewing || pkgPreview?.signature === 'invalid'}>
              校验并接入
            </Button>
          ) : (
            <Button type="primary" htmlType="submit" block>{editing ? '保存（即时生效）' : '接入'}</Button>
          )}
        </Form>
      </Modal>
      <AppReleasesDrawer
        appId={relApp?.id ?? ''}
        appName={relApp?.name ?? relApp?.id ?? ''}
        open={relApp != null}
        onClose={() => setRelApp(null)}
        onRolledBack={() => {
          void qc.invalidateQueries({ queryKey: ['admin-apps'] });
          void qc.invalidateQueries({ queryKey: ['apps'] });
        }}
      />
    </Space>
  );
}

// ---------- 应用分组管理（首页分类展示） ----------

interface AppGroupTableRow {
  key: string;
  id: number | null;
  name: string;
  sort: number | null;
  appCount: number;
  isDefault?: boolean;
}

function AppGroupsCard({ apps }: { apps: AdminApp[] }): ReactNode {
  const qc = useQueryClient();
  const appGroupsQ = useQuery({
    queryKey: ['admin-app-groups'],
    queryFn: () =>
      api<{ defaultGroupName: string; defaultGroupAppCount: number; groups: AppGroupRow[] }>('/api/admin/app-groups'),
  });
  const [groupForm] = Form.useForm();
  const [modalOpen, setModalOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<AppGroupRow | null>(null);
  const [savingGroup, setSavingGroup] = useState(false);

  const [assignGroup, setAssignGroup] = useState<AppGroupRow | null>(null);
  const [assignAppIds, setAssignAppIds] = useState<string[]>([]);
  const [savingAssign, setSavingAssign] = useState(false);

  function invalidateAll(): void {
    void qc.invalidateQueries({ queryKey: ['admin-app-groups'] });
    void qc.invalidateQueries({ queryKey: ['admin-apps'] });
    void qc.invalidateQueries({ queryKey: ['apps'] });
  }

  const rows: AppGroupTableRow[] = [
    ...(appGroupsQ.data?.groups ?? []).map((g) => ({
      key: `grp-${g.id}`,
      id: g.id,
      name: g.name,
      sort: g.sort,
      appCount: g.appCount,
      isDefault: false,
    })),
    {
      key: 'default',
      id: null,
      name: appGroupsQ.data?.defaultGroupName ?? DEFAULT_APP_GROUP_NAME,
      sort: null,
      appCount: appGroupsQ.data?.defaultGroupAppCount ?? 0,
      isDefault: true,
    },
  ];

  const appOptions = [...apps]
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { sensitivity: 'base', numeric: true }))
    .map((a) => ({
      value: a.id,
      label:
        a.groupId && a.groupId !== assignGroup?.id
          ? `${a.name}（${a.id} · 当前：${a.groupName}）`
          : `${a.name}（${a.id}）`,
    }));

  async function saveGroup(values: { name: string; sort?: number }): Promise<void> {
    setSavingGroup(true);
    try {
      if (editingGroup) {
        await api(`/api/admin/app-groups/${editingGroup.id}`, {
          method: 'PUT',
          json: { name: values.name, sort: values.sort ?? 0 },
        });
        message.success('分组已更新');
      } else {
        await api('/api/admin/app-groups', {
          method: 'POST',
          json: { name: values.name, sort: values.sort ?? 0 },
        });
        message.success('分组已创建');
      }
      setModalOpen(false);
      setEditingGroup(null);
      groupForm.resetFields();
      invalidateAll();
    } catch (err) {
      message.error(err instanceof Error ? err.message : '操作失败');
    } finally {
      setSavingGroup(false);
    }
  }

  return (
    <Card
      size="small"
      title="应用分组管理"
      extra={
        <Button
          size="small"
          type="primary"
          onClick={() => {
            setEditingGroup(null);
            groupForm.resetFields();
            groupForm.setFieldsValue({ name: '', sort: 0 });
            setModalOpen(true);
          }}
        >
          新建分组
        </Button>
      }
    >
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 0, marginBottom: 10 }}>
        门户首页将按此处配置的应用分组分类展示（排序值小的分组靠前，同组内应用按字母序排列）；未归入自定义分组的应用统一归属「{DEFAULT_APP_GROUP_NAME}」。
      </Typography.Paragraph>
      <Table<AppGroupTableRow>
        rowKey="key"
        size="small"
        pagination={false}
        loading={appGroupsQ.isLoading}
        dataSource={rows}
        columns={[
          {
            title: '分组名称',
            dataIndex: 'name',
            render: (v: string, r) => (
              <Space size={6}>
                <span>{v}</span>
                {r.isDefault ? <Tag bordered={false} style={{ fontSize: 11 }}>内置默认</Tag> : null}
              </Space>
            ),
          },
          {
            title: '排序权重',
            width: 110,
            render: (_, r) => (r.isDefault ? <Typography.Text type="secondary">末尾</Typography.Text> : r.sort ?? 0),
          },
          { title: '应用数', dataIndex: 'appCount', width: 90 },
          {
            title: '操作',
            width: 210,
            render: (_, r) =>
              r.isDefault || r.id === null ? (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>未分组应用自动归属</Typography.Text>
              ) : (
                <Space size="small">
                  <Button
                    size="small"
                    onClick={async () => {
                      try {
                        const res = await api<{ appIds: string[] }>(`/api/admin/app-groups/${r.id}/apps`);
                        setAssignAppIds(res.appIds);
                        setAssignGroup({ id: r.id!, name: r.name, sort: r.sort ?? 0, appCount: r.appCount });
                      } catch (err) {
                        message.error(err instanceof Error ? err.message : '加载失败');
                      }
                    }}
                  >
                    分配应用
                  </Button>
                  <Button
                    size="small"
                    onClick={() => {
                      const g = { id: r.id!, name: r.name, sort: r.sort ?? 0, appCount: r.appCount };
                      setEditingGroup(g);
                      groupForm.setFieldsValue({ name: g.name, sort: g.sort });
                      setModalOpen(true);
                    }}
                  >
                    编辑
                  </Button>
                  <Popconfirm
                    title={`删除分组「${r.name}」？`}
                    description={`该分组内的应用将自动回到「${DEFAULT_APP_GROUP_NAME}」。`}
                    onConfirm={async () => {
                      try {
                        await api(`/api/admin/app-groups/${r.id}`, { method: 'DELETE' });
                        message.success('分组已删除');
                        invalidateAll();
                      } catch (err) {
                        message.error(err instanceof Error ? err.message : '删除失败');
                      }
                    }}
                  >
                    <Button size="small" danger>删除</Button>
                  </Popconfirm>
                </Space>
              ),
          },
        ]}
      />

      <Modal
        title={editingGroup ? `编辑应用分组：${editingGroup.name}` : '新建应用分组'}
        open={modalOpen}
        onCancel={() => {
          setModalOpen(false);
          setEditingGroup(null);
        }}
        footer={null}
        destroyOnClose
      >
        <Form form={groupForm} layout="vertical" onFinish={(v) => void saveGroup(v as { name: string; sort?: number })}>
          <Form.Item
            name="name"
            label="分组名称"
            rules={[{ required: true, message: '请输入分组名称' }]}
            extra="显示在门户首页作为分类标题"
          >
            <Input maxLength={64} placeholder="如：AI 助手、研发工具、办公效率" />
          </Form.Item>
          <Form.Item name="sort" label="排序权重" initialValue={0} extra="数值越小在首页越靠前，同权重按名称字母序">
            <InputNumber style={{ width: '100%' }} min={-9999} max={9999} />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={savingGroup}>
            {editingGroup ? '保存' : '创建'}
          </Button>
        </Form>
      </Modal>

      <Modal
        title={`分配应用：${assignGroup?.name ?? ''}`}
        open={Boolean(assignGroup)}
        onCancel={() => setAssignGroup(null)}
        confirmLoading={savingAssign}
        okText="保存分配"
        onOk={async () => {
          if (!assignGroup) return;
          setSavingAssign(true);
          try {
            await api(`/api/admin/app-groups/${assignGroup.id}`, {
              method: 'PUT',
              json: { appIds: assignAppIds },
            });
            message.success('分组应用已更新');
            setAssignGroup(null);
            invalidateAll();
          } catch (err) {
            message.error(err instanceof Error ? err.message : '保存失败');
          } finally {
            setSavingAssign(false);
          }
        }}
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 0 }}>
          选择归属该分组的应用；若应用当前位于其他分组，保存后将迁移至本组；取消勾选的应用将退回「{DEFAULT_APP_GROUP_NAME}」。
        </Typography.Paragraph>
        <Select
          mode="multiple"
          style={{ width: '100%' }}
          showSearch
          optionFilterProp="label"
          placeholder="搜索并选择应用"
          value={assignAppIds}
          onChange={(v) => setAssignAppIds(v as string[])}
          options={appOptions}
        />
      </Modal>
    </Card>
  );
}

interface AdminUserSessionRow {
  id: string;
  ip: string | null;
  userAgent: string | null;
  deviceName?: string;
  authState: string;
  trusted?: boolean;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

function AdminUserSessionsModal({ user, onClose }: { user: PublicUser | null; onClose: () => void }): ReactNode {
  const [loading, setLoading] = useState(false);
  const [kicking, setKicking] = useState(false);
  const [rows, setRows] = useState<AdminUserSessionRow[]>([]);
  const [trustCount, setTrustCount] = useState(0);

  async function load(uid: number): Promise<void> {
    setLoading(true);
    try {
      const r = await api<{ sessions: AdminUserSessionRow[]; trustCount: number }>(`/api/admin/users/${uid}/sessions`);
      setRows(r.sessions);
      setTrustCount(r.trustCount);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '加载会话失败');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (user) void load(user.id);
    else {
      setRows([]);
      setTrustCount(0);
    }
  }, [user]);

  return (
    <Modal
      open={Boolean(user)}
      title={user ? `会话管理：${user.name || user.username} (#${user.id})` : '会话管理'}
      onCancel={onClose}
      width={680}
      footer={
        <Space>
          <Button onClick={onClose}>关闭</Button>
          {user ? (
            <Popconfirm
              title="强制下线该用户全部会话与浏览器信任？"
              onConfirm={async () => {
                setKicking(true);
                try {
                  await api(`/api/admin/users/${user.id}/sessions`, { method: 'DELETE' });
                  message.success('已强制下线该用户全部会话与浏览器信任');
                  await load(user.id);
                } catch (err) {
                  message.error(err instanceof Error ? err.message : '操作失败');
                } finally {
                  setKicking(false);
                }
              }}
            >
              <Button danger loading={kicking}>
                强制下线全部会话
              </Button>
            </Popconfirm>
          ) : null}
        </Space>
      }
    >
      <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
        当前活跃会话：{rows.length} 条；关联浏览器自动信任：{trustCount} 条。
      </Typography.Paragraph>
      <Table<AdminUserSessionRow>
        rowKey="id"
        size="small"
        loading={loading}
        pagination={false}
        dataSource={rows}
        columns={[
          {
            title: '设备 / IP',
            render: (_, r) => (
              <div>
                <div style={{ fontWeight: 500, fontSize: 13 }}>{r.deviceName || r.userAgent || '未知设备'}</div>
                <div style={{ fontSize: 12, color: 'var(--aap-text-secondary)' }}>{r.ip ?? '—'}</div>
              </div>
            ),
          },
          { title: '最近活跃', width: 155, render: (_, r) => new Date(r.lastSeenAt).toLocaleString() },
          { title: '到期时间', width: 155, render: (_, r) => new Date(r.expiresAt).toLocaleString() },
        ]}
      />
    </Modal>
  );
}

function UsersRegTab(): ReactNode {
  const qc = useQueryClient();
  const { me } = useSession();
  const usersQ = useQuery({ queryKey: ['admin-users'], queryFn: () => api<{ users: PublicUser[] }>('/api/admin/users') });
  const invitesQ = useQuery({ queryKey: ['admin-invites'], queryFn: () => api<{ invites: Invite[] }>('/api/admin/invites') });
  const [creating, setCreating] = useState(false);
  const [form] = Form.useForm();
  const [created, setCreated] = useState<{ username: string; password: string } | null>(null);
  const [sessionUser, setSessionUser] = useState<PublicUser | null>(null);

  async function reload(): Promise<void> {
    void qc.invalidateQueries({ queryKey: ['admin-users'] });
  }

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card
        title="用户列表"
        extra={<Button type="primary" onClick={() => { form.resetFields(); setCreating(true); }}>创建用户</Button>}
      >
        <Table<PublicUser>
          rowKey="id"
          dataSource={usersQ.data?.users ?? []}
          pagination={false}
          size="small"
          columns={[
            { title: '用户名', dataIndex: 'username' },
            { title: '昵称', dataIndex: 'name' },
            { title: '邮箱', dataIndex: 'email', ellipsis: true },
            {
              title: '角色',
              width: 90,
              render: (_, r) => (r.role === 'admin' ? <Tag color="gold">管理员</Tag> : <Tag>用户</Tag>),
            },
            {
              title: '状态',
              width: 90,
              render: (_, r) =>
                r.status === 'active' ? (
                  <Tag color="green">正常</Tag>
                ) : r.status === 'disabled' ? (
                  <Tag color="red">已禁用</Tag>
                ) : r.status === 'pending_approval' ? (
                  <Tag color="orange">待批准</Tag>
                ) : (
                  <Tag>注销中</Tag>
                ),
            },
            {
              title: '操作',
              width: 400,
              render: (_, r) => (
                <Space size={4} wrap>
                  {r.status === 'pending_approval' ? (
                    <Popconfirm
                      title={`批准「${r.name}」？`}
                      description="批准后该 OIDC 账号即可登录。"
                      onConfirm={async () => {
                        await api(`/api/admin/users/${r.id}`, { method: 'PUT', json: { status: 'active' } });
                        message.success('已批准');
                        void reload();
                      }}
                    >
                      <Button size="small" type="primary">批准</Button>
                    </Popconfirm>
                  ) : r.status !== 'disabled' ? (
                    <Popconfirm
                      title={`禁用「${r.username ?? r.name}」？`}
                      description="该用户所有会话将被踢下线。"
                      onConfirm={async () => {
                        await api(`/api/admin/users/${r.id}`, { method: 'PUT', json: { status: 'disabled' } });
                        message.success('已禁用');
                        void reload();
                      }}
                    >
                      <Button size="small" danger>禁用</Button>
                    </Popconfirm>
                  ) : (
                    <Button
                      size="small"
                      onClick={async () => {
                        await api(`/api/admin/users/${r.id}`, { method: 'PUT', json: { status: 'active' } });
                        message.success('已启用');
                        void reload();
                      }}
                    >
                      启用
                    </Button>
                  )}
                  {me?.user.id !== r.id ? (
                    r.role === 'admin' ? (
                      <Popconfirm
                        title={`取消「${r.name}」的管理员？`}
                        description="取消后该用户失去全部后台权限。"
                        onConfirm={async () => {
                          try {
                            await api(`/api/admin/users/${r.id}`, { method: 'PUT', json: { role: 'user' } });
                            message.success('已取消管理员');
                            void reload();
                          } catch (err) {
                            message.error(err instanceof Error ? err.message : '操作失败');
                          }
                        }}
                      >
                        <Button size="small">取消管理员</Button>
                      </Popconfirm>
                    ) : (
                      <Popconfirm
                        title={`将「${r.name}」设为管理员？`}
                        description="管理员拥有全部后台权限。"
                        onConfirm={async () => {
                          try {
                            await api(`/api/admin/users/${r.id}`, { method: 'PUT', json: { role: 'admin' } });
                            message.success('已设为管理员');
                            void reload();
                          } catch (err) {
                            message.error(err instanceof Error ? err.message : '操作失败');
                          }
                        }}
                      >
                        <Button size="small">设为管理员</Button>
                      </Popconfirm>
                    )
                  ) : null}
                  <Button
                    size="small"
                    onClick={() => {
                      setSessionUser(r);
                    }}
                  >
                    会话
                  </Button>
                  <Button
                    size="small"
                    onClick={async () => {
                      const r2 = await api<{ password: string | null }>(`/api/admin/users/${r.id}/reset-password`, { method: 'POST', json: {} });
                      setCreated({ username: r.username ?? r.name, password: r2.password ?? '' });
                    }}
                  >
                    重置密码
                  </Button>
                  <Popconfirm
                    title={`删除「${r.username}」？`}
                    description="永久删除该用户及其全部数据，不可恢复。"
                    onConfirm={async () => {
                      await api(`/api/admin/users/${r.id}`, { method: 'DELETE' });
                      message.success('已删除');
                      void reload();
                    }}
                  >
                    <Button size="small" danger type="text">删除</Button>
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
      </Card>
      <AdminUserSessionsModal user={sessionUser} onClose={() => setSessionUser(null)} />

      <Card size="small" title="注册策略">
        <SettingsForm groups={['注册与账号']} />
      </Card>

      <GroupsCard />

      <Card
        size="small"
        title="邀请码（注册开关 = 邀请制时使用）"
        extra={
          <Button
            onClick={async () => {
              await api('/api/admin/invites', { method: 'POST', json: { count: 5 } });
              message.success('已生成 5 枚');
              void qc.invalidateQueries({ queryKey: ['admin-invites'] });
            }}
          >
            生成 5 枚
          </Button>
        }
      >
        <Table<Invite>
          rowKey="code"
          size="small"
          dataSource={invitesQ.data?.invites ?? []}
          pagination={false}
          columns={[
            { title: '邀请码', dataIndex: 'code', render: (v: string) => <Typography.Text copyable code>{v}</Typography.Text> },
            { title: '状态', width: 120, render: (_, r) => (r.usedBy ? <Tag>已使用</Tag> : <Tag color="green">可用</Tag>) },
            { title: '创建时间', width: 180, render: (_, r) => new Date(r.createdAt).toLocaleString() },
          ]}
        />
      </Card>

      <Modal title="创建用户" open={creating} onCancel={() => setCreating(false)} footer={null} destroyOnClose>
        <Form form={form} layout="vertical" onFinish={async (v) => {
          try {
            const r = await api<{ id: number; initialPassword: string | null }>('/api/admin/users', { method: 'POST', json: v });
            setCreating(false);
            setCreated({ username: v.username, password: r.initialPassword ?? '' });
            void reload();
          } catch (err) {
            message.error(err instanceof Error ? err.message : '创建失败');
          }
        }}>
          <Form.Item
            name="username"
            label="用户名"
            rules={[{ required: true }, { pattern: /^[a-z0-9][a-z0-9_.-]{2,63}$/, message: '3-64 位小写字母/数字/_.-' }]}
          >
            <Input />
          </Form.Item>
          <Form.Item name="name" label="昵称">
            <Input />
          </Form.Item>
          <Form.Item name="role" label="角色" initialValue="user" extra="管理员拥有全部后台权限（创建后也可在列表中调整）">
            <Select
              options={[
                { value: 'user', label: '用户' },
                { value: 'admin', label: '管理员' },
              ]}
            />
          </Form.Item>
          <Form.Item name="password" label="初始密码" extra="留空自动生成；用户首次登录会强制改密">
            <Input.Password />
          </Form.Item>
          <Button type="primary" htmlType="submit" block>创建</Button>
        </Form>
      </Modal>

      <Modal
        title="初始密码（仅显示一次）"
        open={Boolean(created)}
        onCancel={() => setCreated(null)}
        footer={<Button type="primary" onClick={() => setCreated(null)}>我已保存</Button>}
      >
        <Descriptions column={1}>
          <Descriptions.Item label="用户名">{created?.username}</Descriptions.Item>
          <Descriptions.Item label="密码">
            <Input readOnly value={created?.password} style={{ fontFamily: 'monospace' }} />
          </Descriptions.Item>
        </Descriptions>
      </Modal>
    </Space>
  );
}

// ---------- 安全（防爆破/PoW/会话/密钥/Turnstile + OIDC + 审计日志） ----------

/** OIDC 回调地址：以当前访问地址自动生成（与 oidc.ts redirectUri 同语义） */
function oidcCallbackUrl(): string {
  return `${window.location.origin}/api/auth/oidc/callback`;
}

function SigningKeysCard(): ReactNode {
  const qc = useQueryClient();
  const [form] = Form.useForm<{ name: string; publicKey: string; allowDirectNet?: boolean }>();
  const [adding, setAdding] = useState(false);
  const keysQ = useQuery({
    queryKey: ['admin-signing-keys'],
    queryFn: () => api<{ keys: SigningKeyRow[] }>('/api/admin/signing-keys'),
  });

  async function addKey(values: { name: string; publicKey: string; allowDirectNet?: boolean }): Promise<void> {
    setAdding(true);
    try {
      const r = await api<{ keyId: string }>('/api/admin/signing-keys', {
        method: 'POST',
        json: {
          name: values.name,
          publicKey: values.publicKey.trim(),
          allowDirectNet: values.allowDirectNet === true,
        },
      });
      message.success(`已添加信任公钥：${r.keyId}`);
      form.resetFields();
      void qc.invalidateQueries({ queryKey: ['admin-signing-keys'] });
      void qc.invalidateQueries({ queryKey: ['admin-apps'] });
    } catch (err) {
      message.error(err instanceof Error ? err.message : '添加失败');
    } finally {
      setAdding(false);
    }
  }

  async function toggleDirectNet(row: SigningKeyRow, allowDirectNet: boolean): Promise<void> {
    try {
      await api(`/api/admin/signing-keys/${row.id}`, { method: 'PUT', json: { allowDirectNet } });
      message.success(allowDirectNet ? '已授予该公钥直连网络特权资格' : '已撤销该公钥直连网络特权资格并回收长驻进程');
      void qc.invalidateQueries({ queryKey: ['admin-signing-keys'] });
      void qc.invalidateQueries({ queryKey: ['admin-apps'] });
    } catch (err) {
      message.error(err instanceof Error ? err.message : '更新失败');
    }
  }

  return (
    <Card
      size="small"
      title="信任签名公钥（Ed25519 信任链）"
      extra={<Button size="small" onClick={() => void qc.invalidateQueries({ queryKey: ['admin-signing-keys'] })}>刷新</Button>}
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Alert
          type="info"
          showIcon
          message="受信任公钥签名的 .neon-aap 包免人工审核；开启「允许直连网络资格」后，配合应用级白名单可为指定可信包放行 TCP/WS 直连。"
        />
        <Table<SigningKeyRow>
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={keysQ.data?.keys ?? []}
          columns={[
            {
              title: '署名',
              render: (_, r) => (
                <Space size={6}>
                  <span>{r.name || '未命名'}</span>
                  {r.builtin ? <Tag color="blue" bordered={false}>内置官方</Tag> : null}
                </Space>
              ),
            },
            {
              title: 'Key ID',
              render: (_, r) => <Typography.Text code style={{ fontSize: 11 }}>{r.keyId}</Typography.Text>,
            },
            {
              title: '直连网络资格',
              width: 140,
              render: (_, r) => (
                <Switch
                  size="small"
                  checked={r.allowDirectNet}
                  onChange={(checked) => void toggleDirectNet(r, checked)}
                />
              ),
            },
            {
              title: '操作',
              width: 90,
              render: (_, r) =>
                r.builtin ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>内置保护</Typography.Text>
                ) : (
                  <Popconfirm
                    title={`吊销信任公钥「${r.name || r.keyId}」？`}
                    description="吊销后该公钥签名的包将失去免审与直连网络权限，并立即重启相关长驻进程。"
                    onConfirm={async () => {
                      await api(`/api/admin/signing-keys/${r.id}`, { method: 'DELETE' });
                      message.success('已吊销公钥');
                      void qc.invalidateQueries({ queryKey: ['admin-signing-keys'] });
                      void qc.invalidateQueries({ queryKey: ['admin-apps'] });
                    }}
                  >
                    <Button size="small" danger>吊销</Button>
                  </Popconfirm>
                ),
            },
          ]}
        />
        <Form form={form} layout="inline" onFinish={(v) => void addKey(v)} style={{ rowGap: 8 }}>
          <Form.Item name="name" rules={[{ required: true, message: '填写署名' }]}>
            <Input placeholder="发布者署名（如 internal-ops）" style={{ width: 190 }} />
          </Form.Item>
          <Form.Item name="publicKey" rules={[{ required: true, message: '填写 32B base64 公钥' }]}>
            <Input placeholder="Ed25519 公钥（base64，32 字节）" style={{ width: 290, fontFamily: 'monospace', fontSize: 12 }} />
          </Form.Item>
          <Form.Item name="allowDirectNet" valuePropName="checked" initialValue={false}>
            <Checkbox>允许授予直连网络权限</Checkbox>
          </Form.Item>
          <Form.Item>
            <Button type="primary" htmlType="submit" loading={adding}>添加公钥</Button>
          </Form.Item>
        </Form>
      </Space>
    </Card>
  );
}

function SecurityTab(): ReactNode {
  const qc = useQueryClient();
  const auditQ = useQuery({ queryKey: ['admin-audit'], queryFn: () => api<{ logs: AuditRow[] }>('/api/admin/audit?limit=200') });
  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card size="small" title="安全策略">
        <SettingsForm groups={['安全与限流', '人机验证']} />
      </Card>
      <SigningKeysCard />
      <Card size="small" title="OIDC 单点登录">
        <SettingsForm
          groups={['OIDC 单点登录']}
          banners={{
            'OIDC 单点登录': (
              <Alert
                type="info"
                showIcon
                message="在 IdP 登记的重定向 URI（回调地址）——一键复制"
                description={
                  <Space direction="vertical" size={4}>
                    <Typography.Text copyable={{ text: oidcCallbackUrl(), tooltips: ['复制回调地址', '已复制'] }} code>
                      {oidcCallbackUrl()}
                    </Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      地址按当前访问的站点自动生成；与 Client ID/Secret 同时配置即启用单点登录，修改后需重启服务生效。
                    </Typography.Text>
                  </Space>
                }
              />
            ),
          }}
        />
      </Card>
      <Card
        size="small"
        title="审计日志（最近 200 条）"
        extra={<Button size="small" onClick={() => void qc.invalidateQueries({ queryKey: ['admin-audit'] })}>刷新</Button>}
      >
        <Table<AuditRow>
          rowKey="id"
          size="small"
          dataSource={auditQ.data?.logs ?? []}
          pagination={{ pageSize: 50 }}
          columns={[
            { title: '时间', width: 160, render: (_, r) => new Date(r.ts).toLocaleString() },
            { title: '操作者', dataIndex: 'actor', width: 140, ellipsis: true },
            { title: '事件', dataIndex: 'action', width: 180 },
            { title: 'IP', dataIndex: 'ip', width: 130 },
            {
              title: '明细',
              ellipsis: true,
              render: (_, r) => (
                <Typography.Text code style={{ fontSize: 11 }}>
                  {r.detail ? JSON.stringify(r.detail) : '—'}
                </Typography.Text>
              ),
            },
          ]}
        />
      </Card>
    </Space>
  );
}

// ---------- 通知通道（邮件 [SMTP/Resend] / 未来短信 + 发信测试） ----------

function MailTab(): ReactNode {
  const qc = useQueryClient();
  const settingsQ = useQuery({
    queryKey: ['admin-settings'],
    queryFn: () => api<{ settings: SettingRow[] }>('/api/admin/settings'),
  });
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  const [testTo, setTestTo] = useState('');
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const provider = (Form.useWatch('MAIL_PROVIDER', form) ??
    settingsQ.data?.settings.find((s) => s.key === 'MAIL_PROVIDER')?.value ??
    'smtp') as string;

  const defs = settingsQ.data?.settings ?? [];
  const visibleKeys =
    provider === 'resend'
      ? ['MAIL_PROVIDER', 'RESEND_API_KEY', 'RESEND_FROM']
      : ['MAIL_PROVIDER', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'];
  const visible = defs.filter((s) => visibleKeys.includes(s.key));

  useEffect(() => {
    if (settingsQ.data) {
      const values: Record<string, string> = {};
      for (const s of defs) values[s.key] = s.value;
      form.setFieldsValue(values);
    }
  }, [settingsQ.data, form, defs]);

  async function save(): Promise<void> {
    setSaving(true);
    try {
      const payload: Record<string, string> = {};
      for (const key of visibleKeys) {
        const v = form.getFieldValue(key);
        if (v !== undefined && v !== null) payload[key] = String(v);
      }
      await api('/api/admin/settings', { method: 'PUT', json: payload });
      message.success('已保存并即时生效');
      void qc.invalidateQueries({ queryKey: ['admin-settings'] });
      void qc.invalidateQueries({ queryKey: ['bootstrap'] });
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  async function sendTest(): Promise<void> {
    setTesting(true);
    setResult(null);
    try {
      const r = await api<{ to: string }>('/api/admin/mail/test', { method: 'POST', json: { to: testTo || undefined } });
      setResult(`✓ 测试邮件已发送至 ${r.to}，请查收`);
    } catch (err) {
      setResult(`✗ ${err instanceof Error ? err.message : '发送失败'}`);
    } finally {
      setTesting(false);
    }
  }

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card size="small" title="发信通道（验证码用）" extra={<Tag bordered={false} color="blue" style={{ fontSize: 11 }}>Resend 仅需 API Key</Tag>}>
        <Form form={form} layout="vertical">
          <Row gutter={SETTING_GUTTER}>
            <Col {...SETTING_COL}>
              <Form.Item
                name="MAIL_PROVIDER"
                label="发信方式"
                tooltip="Resend API：仅需 API Key 即可发信；SMTP 与 Resend 互斥（配置键 MAIL_PROVIDER）"
                style={{ marginBottom: 14 }}
              >
                <Select
                  options={[
                    { value: 'smtp', label: 'SMTP 服务器' },
                    { value: 'resend', label: 'Resend API' },
                  ]}
                />
              </Form.Item>
            </Col>

            {visible
              .filter((s) => s.key !== 'MAIL_PROVIDER')
              .map((s) => (
                <Col key={s.key} {...SETTING_COL}>
                  <Form.Item name={s.key} label={s.label} tooltip={s.desc} style={{ marginBottom: 14 }}>
                    {renderControl(s, form, true)}
                  </Form.Item>
                </Col>
              ))}
          </Row>

          <Button type="primary" loading={saving} onClick={() => void save()}>
            保存（即时生效）
          </Button>
        </Form>
      </Card>

      <Card size="small" title="发信测试">
        <Space wrap>
          <Input
            style={{ width: 260 }}
            placeholder="收件邮箱（留空用管理员邮箱）"
            value={testTo}
            onChange={(e) => setTestTo(e.target.value)}
          />
          <Button type="primary" loading={testing} onClick={() => void sendTest()}>
            发送测试邮件
          </Button>
        </Space>
        {result ? (
          <div style={{ marginTop: 8, fontSize: 12.5 }}>{result}</div>
        ) : (
          <div style={{ marginTop: 8, color: 'var(--aap-text-secondary)', fontSize: 12 }}>
            未配置通道时验证码走服务端日志兜底（内网可离线）。
          </div>
        )}
      </Card>
    </Space>
  );
}

// ---------- 证书 ----------

function TlsTab(): ReactNode {
  const qc = useQueryClient();
  const tlsQ = useQuery({
    queryKey: ['admin-tls'],
    queryFn: () =>
      api<{
        installed: boolean;
        httpsEnabled: boolean;
        mode: string;
        domain: string | null;
        httpsPort: number;
        cert: { subject: string; daysRemaining: number } | null;
      }>('/api/admin/tls'),
  });
  const [pemForm] = Form.useForm();
  const [acmeForm] = Form.useForm();

  const st = tlsQ.data;

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card size="small" title="证书状态" extra={st?.mode === 'acme' ? <Tag bordered={false} color="green" style={{ fontSize: 11 }}>自动续期已启用</Tag> : null}>
        <Descriptions column={1} size="small">
          <Descriptions.Item label="模式">{st?.mode === 'acme' ? '自动签发' : st?.mode === 'manual' ? '手动上传' : '未启用（纯门户模式）'}</Descriptions.Item>
          <Descriptions.Item label="HTTPS">{st?.httpsEnabled ? <Tag color="green">已启用（端口 {st.httpsPort}）</Tag> : <Tag>未启用</Tag>}</Descriptions.Item>
          {st?.cert ? <Descriptions.Item label="证书">{st.cert.subject}（剩余 {st.cert.daysRemaining} 天）</Descriptions.Item> : null}
          {st?.domain ? <Descriptions.Item label="ACME 域名">{st.domain}</Descriptions.Item> : null}
        </Descriptions>
        {st?.mode === 'acme' ? (
          <Typography.Paragraph type="secondary" style={{ margin: '8px 0 0', fontSize: 12 }}>
            到期前 30 天自动重签并热替换，无需人工操作。
          </Typography.Paragraph>
        ) : null}
      </Card>

      <Card size="small" title="自动签发（ACME / Let's Encrypt）" extra={<Tag bordered={false} color="blue" style={{ fontSize: 11 }}>推荐</Tag>}>
        <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
          要求：域名已解析到本机，且 80 端口可达（HTTP-01 验证）。内网 NAS 无公网 80 时请使用下方手动上传 PEM。
        </Typography.Paragraph>
        <Form form={acmeForm} layout="vertical" onFinish={async (v) => {
          try {
            await api('/api/admin/tls/acme', { method: 'POST', json: v });
            message.info('签发已启动，通常需要 10-60 秒，请稍后刷新状态');
            setTimeout(() => void qc.invalidateQueries({ queryKey: ['admin-tls'] }), 15_000);
          } catch (err) {
            message.error(err instanceof Error ? err.message : '启动失败');
          }
        }}>
          <Form.Item name="domain" label="域名" rules={[{ required: true, message: '请输入域名' }]}>
            <Input placeholder="nas.example.com" />
          </Form.Item>
          <Form.Item name="email" label="邮箱" rules={[{ required: true, message: '请输入邮箱' }, { type: 'email' }]}>
            <Input placeholder="you@example.com" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block>开始签发</Button>
        </Form>
      </Card>

      <Card size="small" title="手动上传证书（PEM）">
        <Form form={pemForm} layout="vertical" onFinish={async (v) => {
          try {
            await api('/api/admin/tls', { method: 'PUT', json: v });
            message.success('证书已安装并热生效');
            pemForm.resetFields();
            void qc.invalidateQueries({ queryKey: ['admin-tls'] });
          } catch (err) {
            message.error(err instanceof Error ? err.message : '安装失败');
          }
        }}>
          <Form.Item name="cert" label="证书 PEM" rules={[{ required: true, message: '请粘贴证书' }]}>
            <Input.TextArea rows={4} placeholder="-----BEGIN CERTIFICATE-----" style={{ fontFamily: 'monospace' }} />
          </Form.Item>
          <Form.Item name="key" label="私钥 PEM" rules={[{ required: true, message: '请粘贴私钥' }]}>
            <Input.TextArea rows={4} placeholder="-----BEGIN PRIVATE KEY-----" style={{ fontFamily: 'monospace' }} />
          </Form.Item>
          <Space>
            <Button type="primary" htmlType="submit">安装并生效</Button>
            <Popconfirm
              title="移除证书？"
              description="HTTPS 将立即停用，回到纯门户模式。"
              onConfirm={async () => {
                await api('/api/admin/tls', { method: 'DELETE' });
                message.success('已移除');
                void qc.invalidateQueries({ queryKey: ['admin-tls'] });
              }}
            >
              <Button danger>移除证书</Button>
            </Popconfirm>
          </Space>
        </Form>
      </Card>

      <Card size="small" title="HTTPS 跳转">
        <SettingsForm groups={['证书与 HTTPS']} excludeKeys={['ACME_DOMAIN', 'ACME_EMAIL', 'ACME_STAGING']} />
      </Card>
    </Space>
  );
}

// ---------- LLM 网关（M2：上游 / 模型路由 / 网关凭据 / 调额 / 用量） ----------

interface LlmUpstream {
  id: number;
  name: string;
  baseUrl: string;
  enabled: boolean;
  hasKey: boolean;
}
interface LlmRoute {
  id: number;
  model: string;
  upstreamId: number;
  upstreamName: string;
  upstreamModel: string;
  multiplier: number;
  priority: number;
  weight: number;
  enabled: boolean;
}
interface LlmToken {
  id: number;
  appId: string;
  name: string;
  enabled: boolean;
  auto: boolean;
  perMinuteLimit: number | null;
  createdAt: string;
  lastUsedAt: string | null;
}
interface LedgerRow {
  id: number;
  ts: number;
  kind: string;
  userId: number | null;
  appId: string | null;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  delta: number;
  latencyMs: number | null;
  status: string;
}

function LlmTab(): ReactNode {
  const qc = useQueryClient();
  const upstreamsQ = useQuery({ queryKey: ['llm-upstreams'], queryFn: () => api<{ upstreams: LlmUpstream[] }>('/api/admin/llm/upstreams') });
  const routesQ = useQuery({ queryKey: ['llm-routes'], queryFn: () => api<{ routes: LlmRoute[] }>('/api/admin/llm/routes') });
  const tokensQ = useQuery({ queryKey: ['llm-tokens'], queryFn: () => api<{ tokens: LlmToken[] }>('/api/admin/llm/tokens') });
  const usersQ = useQuery({ queryKey: ['admin-users'], queryFn: () => api<{ users: PublicUser[] }>('/api/admin/users') });
  const usageQ = useQuery({ queryKey: ['llm-usage'], queryFn: () => api<{ rows: LedgerRow[] }>('/api/admin/llm/usage?limit=50') });

  const [upForm] = Form.useForm();
  const [routeForm] = Form.useForm();
  const [upTest, setUpTest] = useState<Record<number, { loading?: boolean; ok?: boolean; text?: string }>>({});

  async function testUpstream(id: number): Promise<void> {
    setUpTest((p) => ({ ...p, [id]: { loading: true } }));
    try {
      const r = await api<{ ok: boolean; status: number; latencyMs: number; model: string | null; detail: string }>(
        `/api/admin/llm/upstreams/${id}/test`,
        { method: 'POST' },
      );
      setUpTest((p) => ({
        ...p,
        [id]: r.ok
          ? { ok: true, text: `✓ 连通正常（${r.model ?? ''}，${r.latencyMs}ms）` }
          : { ok: false, text: `✗ ${r.status || '网络'}：${r.detail}` },
      }));
    } catch (err) {
      setUpTest((p) => ({ ...p, [id]: { ok: false, text: `✗ ${err instanceof Error ? err.message : '测试失败'}` } }));
    }
  }

  function invalidate(): void {
    for (const k of ['llm-upstreams', 'llm-routes', 'llm-tokens', 'llm-usage']) void qc.invalidateQueries({ queryKey: [k] });
  }

  const upstreamOptions = (upstreamsQ.data?.upstreams ?? []).map((u) => ({ value: u.id, label: `${u.name}（${u.baseUrl}）` }));

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card
        size="small"
        title="上游（OpenAI 兼容）"
        extra={
          <Button
            size="small"
            type="primary"
            onClick={async () => {
              const v = await upForm.validateFields();
              try {
                await api('/api/admin/llm/upstreams', { method: 'POST', json: v });
                message.success('上游已添加');
                upForm.resetFields();
                invalidate();
              } catch (err) {
                message.error(err instanceof Error ? err.message : '添加失败');
              }
            }}
          >
            添加上游
          </Button>
        }
      >
        <Table<LlmUpstream>
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={upstreamsQ.data?.upstreams ?? []}
          columns={[
            { title: '名称', dataIndex: 'name', width: 140 },
            { title: 'Base URL', dataIndex: 'baseUrl', ellipsis: true },
            { title: 'Key', width: 80, render: (_, r) => (r.hasKey ? <Tag color="green">已配置</Tag> : <Tag>无</Tag>) },
            {
              title: '操作',
              width: 150,
              render: (_, r) => (
                <Space size="small">
                  <Button size="small" onClick={() => void testUpstream(r.id)} loading={upTest[r.id]?.loading}>
                    测试
                  </Button>
                  <Button
                    size="small"
                    onClick={async () => {
                      await api(`/api/admin/llm/upstreams/${r.id}`, { method: 'PUT', json: { enabled: !r.enabled } });
                      invalidate();
                    }}
                  >
                    {r.enabled ? '停用' : '启用'}
                  </Button>
                  <Popconfirm title="删除该上游？其模型路由将一并删除。" onConfirm={async () => {
                    await api(`/api/admin/llm/upstreams/${r.id}`, { method: 'DELETE' });
                    invalidate();
                  }}>
                    <Button size="small" danger>删除</Button>
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
        {upstreamsQ.data?.upstreams?.filter((u) => upTest[u.id]?.text).map((u) => (
          <div key={u.id} style={{ fontSize: 12, marginTop: 2, color: upTest[u.id]?.ok ? 'var(--ins, #16a34a)' : 'var(--del, #dc2626)' }}>
            {u.name}：{upTest[u.id]?.text}
          </div>
        ))}
        <Form form={upForm} layout="inline" style={{ marginTop: 10, rowGap: 8 }}>
          <Form.Item name="name" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="名称（如 智谱）" style={{ width: 140 }} />
          </Form.Item>
          <Form.Item name="baseUrl" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="https://.../compatible-mode/v1" style={{ width: 300 }} />
          </Form.Item>
          <Form.Item name="apiKey" rules={[{ required: true, message: '必填' }]}>
            <Input.Password placeholder="API Key" style={{ width: 220 }} autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Card>

      <Card size="small" title="模型路由（公开模型名 → 上游模型；同名多条 = failover 候选）">
        <Table<LlmRoute>
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={routesQ.data?.routes ?? []}
          columns={[
            { title: '模型名', dataIndex: 'model', width: 150 },
            { title: '上游', dataIndex: 'upstreamName', width: 140 },
            { title: '上游模型', dataIndex: 'upstreamModel', width: 160, ellipsis: true },
            { title: '倍率‰', dataIndex: 'multiplier', width: 80 },
            { title: '优先级', dataIndex: 'priority', width: 80 },
            { title: '权重', dataIndex: 'weight', width: 70 },
            {
              title: '',
              width: 80,
              render: (_, r) => (
                <Popconfirm title="删除该路由？" onConfirm={async () => {
                  await api(`/api/admin/llm/routes/${r.id}`, { method: 'DELETE' });
                  invalidate();
                }}>
                  <Button size="small" danger>删除</Button>
                </Popconfirm>
              ),
            },
          ]}
        />
        <Form form={routeForm} layout="inline" style={{ marginTop: 10, rowGap: 8 }} onFinish={async (v) => {
          try {
            await api('/api/admin/llm/routes', { method: 'POST', json: { ...v, upstreamId: Number(v.upstreamId), multiplier: Number(v.multiplier ?? 100), priority: Number(v.priority ?? 100), weight: Number(v.weight ?? 100) } });
            message.success('路由已添加');
            routeForm.resetFields();
            invalidate();
          } catch (err) {
            message.error(err instanceof Error ? err.message : '添加失败');
          }
        }}>
          <Form.Item name="model" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="公开模型名" style={{ width: 150 }} />
          </Form.Item>
          <Form.Item name="upstreamId" rules={[{ required: true, message: '必选' }]}>
            <Select placeholder="上游" style={{ width: 180 }} options={upstreamOptions} />
          </Form.Item>
          <Form.Item name="upstreamModel" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="上游侧模型名" style={{ width: 170 }} />
          </Form.Item>
          <Form.Item name="multiplier" initialValue={100}>
            <Input placeholder="倍率‰=100" style={{ width: 110 }} />
          </Form.Item>
          <Form.Item name="priority" initialValue={100}>
            <Input placeholder="优先级=100" style={{ width: 110 }} />
          </Form.Item>
          <Form.Item name="weight" initialValue={100}>
            <Input placeholder="权重=100" style={{ width: 100 }} />
          </Form.Item>
          <Button htmlType="submit" type="primary">添加路由</Button>
        </Form>
      </Card>

      <Card
        size="small"
        title="运行时凭据（manifest 声明 llm 的包上传时自动签发，加密保管，运行时注入）"
        extra={<Tag bordered={false} color="blue" style={{ fontSize: 11 }}>自动签发</Tag>}
      >
        <Table<LlmToken>
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={tokensQ.data?.tokens ?? []}
          columns={[
            { title: '应用', dataIndex: 'appId', width: 140 },
            { title: '名称', dataIndex: 'name', width: 140, render: (_, r) => (r.auto ? <Space size={4}><Tag color="blue" style={{ fontSize: 11 }}>自动签发</Tag>{r.name}</Space> : r.name) },
            { title: '限流/分', dataIndex: 'perMinuteLimit', width: 90, render: (v: number | null) => v ?? '默认' },
            { title: '状态', width: 90, render: (_, r) => (r.enabled ? <Tag color="green">启用</Tag> : <Tag color="red">已吊销</Tag>) },
            { title: '最近使用', width: 170, render: (_, r) => (r.lastUsedAt ? new Date(r.lastUsedAt).toLocaleString() : '—') },
            {
              title: '',
              width: 90,
              render: (_, r) => (
                <Popconfirm title="吊销该凭据？使用它的应用将立即 401。" onConfirm={async () => {
                  await api(`/api/admin/llm/tokens/${r.id}`, { method: 'DELETE' });
                  invalidate();
                }}>
                  <Button size="small" danger>吊销</Button>
                </Popconfirm>
              ),
            },
          ]}
        />
      </Card>

      <Card size="small" title="调用账本（最近 50 条）">
        <Table<LedgerRow>
          rowKey="id"
          size="small"
          dataSource={usageQ.data?.rows ?? []}
          pagination={false}
          columns={[
            { title: '时间', width: 160, render: (_, r) => new Date(r.ts).toLocaleString() },
            { title: '类型', dataIndex: 'kind', width: 80 },
            { title: '用户', dataIndex: 'userId', width: 70 },
            { title: '应用', dataIndex: 'appId', width: 110 },
            { title: '模型', dataIndex: 'model', width: 140, ellipsis: true },
            { title: 'tokens', width: 110, render: (_, r) => (r.kind === 'usage' ? `${r.promptTokens ?? 0}+${r.completionTokens ?? 0}` : '—') },
            { title: '变动', dataIndex: 'delta', width: 90, render: (v: number) => <Typography.Text type={v < 0 ? 'danger' : undefined}>{v > 0 ? `+${v}` : v}</Typography.Text> },
            { title: '耗时', dataIndex: 'latencyMs', width: 90, render: (v: number | null) => (v != null ? `${v}ms` : '—') },
          ]}
        />
      </Card>

    </Space>
  );
}

// ---------- 用户分组管理（订阅等级 / 自定义组） ----------

function GroupsCard(): ReactNode {
  const qc = useQueryClient();
  const groupsQ = useQuery({ queryKey: ['admin-groups'], queryFn: () => api<{ groups: GroupRow[] }>('/api/admin/groups') });
  const usersQ = useQuery({ queryKey: ['admin-users'], queryFn: () => api<{ users: PublicUser[] }>('/api/admin/users') });
  const [form] = Form.useForm();
  const [editing, setEditing] = useState<GroupRow | null>(null);
  const [editMemberIds, setEditMemberIds] = useState<number[]>([]);

  const userOptions = (usersQ.data?.users ?? []).map((u) => ({ value: u.id, label: `${u.name}（${u.username ?? u.id}）` }));

  async function reload(): Promise<void> {
    void qc.invalidateQueries({ queryKey: ['admin-groups'] });
  }

  return (
    <Card
      size="small"
      title="用户分组（订阅等级 / 自定义组；应用可见性与额度按分组配置）"
      extra={
        <Button
          size="small"
          type="primary"
          onClick={async () => {
            const name = window.prompt('新分组名称（如：订阅-高级）');
            if (!name) return;
            try {
              await api('/api/admin/groups', { method: 'POST', json: { name } });
              void reload();
            } catch (err) {
              message.error(err instanceof Error ? err.message : '创建失败');
            }
          }}
        >
          新建分组
        </Button>
      }
    >
      <Table<GroupRow>
        rowKey="id"
        size="small"
        pagination={false}
        dataSource={groupsQ.data?.groups ?? []}
        columns={[
          { title: '分组', dataIndex: 'name', width: 180 },
          { title: '备注', dataIndex: 'note', ellipsis: true },
          { title: '成员数', dataIndex: 'memberCount', width: 90 },
          {
            title: '操作',
            width: 160,
            render: (_, r) => (
              <Space size="small">
                <Button
                  size="small"
                  onClick={async () => {
                    const res = await api<{ memberIds: number[] }>(`/api/admin/groups/${r.id}/members`);
                    setEditMemberIds(res.memberIds);
                    setEditing(r);
                  }}
                >
                  成员
                </Button>
                <Popconfirm title="删除分组？应用可见性配置将失去该组。" onConfirm={async () => {
                  await api(`/api/admin/groups/${r.id}`, { method: 'DELETE' });
                  void reload();
                }}>
                  <Button size="small" danger>删除</Button>
                </Popconfirm>
              </Space>
            ),
          },
        ]}
      />

      <Modal
        title={`分组成员：${editing?.name ?? ''}`}
        open={Boolean(editing)}
        onCancel={() => setEditing(null)}
        onOk={async () => {
          if (!editing) return;
          await api(`/api/admin/groups/${editing.id}`, { method: 'PUT', json: { memberIds: editMemberIds } });
          message.success('成员已更新');
          setEditing(null);
          void reload();
        }}
        okText="保存成员"
      >
        <Select
          mode="multiple"
          style={{ width: '100%' }}
          placeholder="选择该分组的成员"
          value={editMemberIds}
          onChange={(v) => setEditMemberIds(v as number[])}
          options={userOptions}
        />
      </Modal>
      <Form form={form} layout="inline" style={{ display: 'none' }}>
        <Form.Item name="noop">{null}</Form.Item>
      </Form>
    </Card>
  );
}

// ---------- 运营面板（M3，D4）：套餐 / 订单 / 排行 / 成本毛利 ----------

interface PlanRowUI {
  id: number;
  name: string;
  groupId: number;
  groupName: string;
  durationDays: number;
  priceFen: number;
  tokenGrant: number;
  enabled: boolean;
}
interface OrderRowUI {
  id: string;
  userId: number;
  kind: 'tokens' | 'membership';
  planId: number | null;
  tokens: number | null;
  priceFen: number;
  channel: string;
  status: 'pending' | 'paid' | 'cancelled';
  note: string | null;
  createdAt: number;
  paidAt: number | null;
}
interface OpsStatsUI {
  balanceTop: Array<{ userId: number; balance: number }>;
  spentTop: Array<{ userId: number; spent: number }>;
  appHot: Array<{ appId: string; calls: number; tokens: number }>;
  revenue30d: number;
  cost30d: number;
}

function fen2yuan(fen: number): string {
  return (fen / 100).toFixed(2);
}

function OpsTab(): ReactNode {
  const qc = useQueryClient();
  const usersQ = useQuery({ queryKey: ['admin-users'], queryFn: () => api<{ users: PublicUser[] }>('/api/admin/users') });
  const [adjustForm] = Form.useForm();
  const plansQ = useQuery({ queryKey: ['billing-plans'], queryFn: () => api<{ plans: PlanRowUI[] }>('/api/admin/billing/plans') });
  const ordersQ = useQuery({ queryKey: ['billing-orders'], queryFn: () => api<{ orders: OrderRowUI[] }>('/api/admin/billing/orders?status=pending') });
  const opsQ = useQuery({ queryKey: ['billing-ops'], queryFn: () => api<OpsStatsUI>('/api/admin/billing/ops') });
  const groupsQ = useQuery({ queryKey: ['admin-groups'], queryFn: () => api<{ groups: GroupRow[] }>('/api/admin/groups') });
  const [planForm] = Form.useForm();

  const ops = opsQ.data;
  const grossMargin = ops ? ops.revenue30d - ops.cost30d : 0;

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
        <Card size="small" title="30 天收入（额度）">
          <Typography.Text strong style={{ fontSize: 22 }}>{ops?.revenue30d.toLocaleString() ?? '—'}</Typography.Text>
        </Card>
        <Card size="small" title="30 天上游成本">
          <Typography.Text strong style={{ fontSize: 22 }}>{ops?.cost30d.toLocaleString() ?? '—'}</Typography.Text>
        </Card>
        <Card size="small" title="毛利（额度）">
          <Typography.Text strong style={{ fontSize: 22, color: grossMargin >= 0 ? '#2E7D32' : '#ff4d4f' }}>
            {grossMargin.toLocaleString()}
          </Typography.Text>
        </Card>
        <Card size="small" title="待处理订单">
          <Typography.Text strong style={{ fontSize: 22 }}>{ordersQ.data?.orders.length ?? 0}</Typography.Text>
        </Card>
      </div>

      <Card size="small" title="功能订阅套餐">
        <Table<PlanRowUI>
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={plansQ.data?.plans ?? []}
          columns={[
            { title: '名称', dataIndex: 'name', width: 140 },
            { title: '分组', dataIndex: 'groupName', width: 140 },
            { title: '时长', dataIndex: 'durationDays', width: 90, render: (v: number) => `${v} 天` },
            { title: '价格', dataIndex: 'priceFen', width: 90, render: (v: number) => `¥${fen2yuan(v)}` },
            { title: '赠额度', dataIndex: 'tokenGrant', width: 100 },
            { title: '状态', width: 80, render: (_, r) => (r.enabled ? <Tag color="green">在售</Tag> : <Tag>停售</Tag>) },
            {
              title: '操作',
              width: 160,
              render: (_, r) => (
                <Space size="small">
                  <Button size="small" onClick={async () => {
                    await api(`/api/admin/billing/plans/${r.id}`, { method: 'PUT', json: { enabled: !r.enabled } });
                    void qc.invalidateQueries({ queryKey: ['billing-plans'] });
                  }}>{r.enabled ? '停售' : '在售'}</Button>
                  <Popconfirm title="删除套餐？" onConfirm={async () => {
                    try {
                      await api(`/api/admin/billing/plans/${r.id}`, { method: 'DELETE' });
                      void qc.invalidateQueries({ queryKey: ['billing-plans'] });
                    } catch (err) {
                      message.error(err instanceof Error ? err.message : '删除失败');
                    }
                  }}>
                    <Button size="small" danger>删除</Button>
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
        <Form form={planForm} layout="inline" style={{ marginTop: 10, rowGap: 8 }} onFinish={async (v) => {
          try {
            await api('/api/admin/billing/plans', {
              method: 'POST',
              json: { ...v, groupId: Number(v.groupId), durationDays: Number(v.durationDays), priceFen: Math.round(Number(v.priceFen ?? 0) * 100), tokenGrant: Number(v.tokenGrant ?? 0) },
            });
            message.success('套餐已创建');
            planForm.resetFields();
            void qc.invalidateQueries({ queryKey: ['billing-plans'] });
          } catch (err) {
            message.error(err instanceof Error ? err.message : '创建失败');
          }
        }}>
          <Form.Item name="name" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="套餐名（订阅-高级）" style={{ width: 160 }} />
          </Form.Item>
          <Form.Item name="groupId" rules={[{ required: true, message: '必选' }]}>
            <Select placeholder="对应分组" style={{ width: 150 }} options={groupsQ.data?.groups.map((g) => ({ value: g.id, label: g.name }))} />
          </Form.Item>
          <Form.Item name="durationDays" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="时长(天)=30" style={{ width: 110 }} />
          </Form.Item>
          <Form.Item name="priceFen" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="价格(元)=30" style={{ width: 110 }} />
          </Form.Item>
          <Form.Item name="tokenGrant">
            <Input placeholder="赠额度=0" style={{ width: 100 }} />
          </Form.Item>
          <Button htmlType="submit" type="primary">创建套餐</Button>
        </Form>
      </Card>

      <Card size="small" title="待确认订单（人工确认到账；确认后权益/额度自动生效）">
        <Table<OrderRowUI>
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={ordersQ.data?.orders ?? []}
          columns={[
            { title: '订单号', dataIndex: 'id', width: 170 },
            { title: '用户', dataIndex: 'userId', width: 70 },
            { title: '类型', width: 90, render: (_, r) => (r.kind === 'membership' ? '订阅' : '额度') },
            { title: '金额', width: 90, render: (_, r) => `¥${fen2yuan(r.priceFen)}` },
            { title: '到账', width: 110, render: (_, r) => (r.kind === 'tokens' ? `${r.tokens?.toLocaleString()} 额度` : '订阅权益') },
            { title: '创建时间', width: 160, render: (_, r) => new Date(r.createdAt).toLocaleString() },
            {
              title: '操作',
              width: 160,
              render: (_, r) => (
                <Space size="small">
                  <Popconfirm title={`确认已收到 ¥${fen2yuan(r.priceFen)}？确认后立即生效。`} onConfirm={async () => {
                    await api(`/api/admin/billing/orders/${r.id}/confirm`, { method: 'POST' });
                    message.success('已确认到账');
                    void qc.invalidateQueries({ queryKey: ['billing-orders'] });
                    void qc.invalidateQueries({ queryKey: ['billing-ops'] });
                  }}>
                    <Button size="small" type="primary">确认到账</Button>
                  </Popconfirm>
                  <Button size="small" onClick={async () => {
                    await api(`/api/admin/billing/orders/${r.id}/cancel`, { method: 'POST' });
                    void qc.invalidateQueries({ queryKey: ['billing-orders'] });
                  }}>取消</Button>
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <RedeemCard />

      <Card size="small" title="用户额度发放 / 调减">
        <Form layout="inline" form={adjustForm} onFinish={async (v) => {
          try {
            const r = await api<{ balance: number }>('/api/admin/llm/adjust', {
              method: 'POST',
              json: { userId: Number(v.userId), delta: Number(v.delta), note: v.note },
            });
            message.success(`已调整，当前余额 ${r.balance}`);
            adjustForm.resetFields();
            void qc.invalidateQueries({ queryKey: ['billing-ops'] });
            void qc.invalidateQueries({ queryKey: ['llm-usage'] });
          } catch (err) {
            message.error(err instanceof Error ? err.message : '调整失败');
          }
        }}>
          <Form.Item name="userId" rules={[{ required: true, message: '必选' }]}>
            <Select
              placeholder="选择用户"
              style={{ width: 180 }}
              showSearch
              optionFilterProp="label"
              options={(usersQ.data?.users ?? []).map((u) => ({ value: u.id, label: `${u.name}（${u.username ?? u.id}）` }))}
            />
          </Form.Item>
          <Form.Item name="delta" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="变动量（±token）" style={{ width: 160 }} />
          </Form.Item>
          <Form.Item name="note">
            <Input placeholder="备注" style={{ width: 180 }} />
          </Form.Item>
          <Button htmlType="submit" type="primary">确认调整</Button>
        </Form>
      </Card>


      <Card size="small" title="计费设置">
        <SettingsForm groups={['计费']} />
      </Card>


      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 12 }}>
        <Card size="small" title="余额排行">
          {(ops?.balanceTop ?? []).map((r, i) => (
            <div key={r.userId} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, padding: '2px 0' }}>
              <span>#{i + 1} 用户 {r.userId}</span>
              <Typography.Text strong>{r.balance.toLocaleString()}</Typography.Text>
            </div>
          ))}
        </Card>
        <Card size="small" title="消耗排行（30 天）">
          {(ops?.spentTop ?? []).map((r, i) => (
            <div key={r.userId} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, padding: '2px 0' }}>
              <span>#{i + 1} 用户 {r.userId}</span>
              <Typography.Text type="danger">-{r.spent.toLocaleString()}</Typography.Text>
            </div>
          ))}
        </Card>
        <Card size="small" title="应用热度（30 天）">
          {(ops?.appHot ?? []).map((r) => (
            <div key={r.appId} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, padding: '2px 0' }}>
              <span>{r.appId}</span>
              <span style={{ color: 'var(--aap-text-secondary)' }}>{r.calls} 次 / {r.tokens.toLocaleString()} tokens</span>
            </div>
          ))}
        </Card>
      </div>
    </Space>
  );
}

// ---------- 卡券码（充值码/订阅码批量生成与兑换管理） ----------

interface RedeemBatch {
  batchId: string;
  kind: 'tokens' | 'membership';
  total: number;
  used: number;
  tokens: number | null;
  planId: number | null;
  note: string | null;
  expiresAt: number | null;
  createdAt: number;
}
interface RedeemCodeRowUI {
  code: string;
  kind: string;
  tokens: number | null;
  status: 'unused' | 'used' | 'disabled';
  usedBy: number | null;
  expiresAt: number | null;
}

function RedeemCard(): ReactNode {
  const qc = useQueryClient();
  const batchesQ = useQuery({ queryKey: ['redeem-batches'], queryFn: () => api<{ batches: RedeemBatch[] }>('/api/admin/redeem/batches') });
  const plansQ = useQuery({ queryKey: ['billing-plans'], queryFn: () => api<{ plans: PlanRowUI[] }>('/api/admin/billing/plans') });
  const [form] = Form.useForm();
  const [kind, setKind] = useState<'tokens' | 'membership'>('tokens');
  const [generated, setGenerated] = useState<string[] | null>(null);
  const [viewBatch, setViewBatch] = useState<string>('');

  const codesQ = useQuery({
    queryKey: ['redeem-codes', viewBatch],
    queryFn: () => api<{ codes: RedeemCodeRowUI[] }>(`/api/admin/redeem/codes?limit=200${viewBatch ? `&batchId=${viewBatch}` : ''}`),
  });

  function invalidate(): void {
    void qc.invalidateQueries({ queryKey: ['redeem-batches'] });
    void qc.invalidateQueries({ queryKey: ['redeem-codes'] });
  }

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card size="small" title="生成卡券码（额度码 / 订阅码）">
        <Form form={form} layout="inline" style={{ rowGap: 8 }} onFinish={async (v) => {
          try {
            const r = await api<{ batchId: string; codes: string[] }>('/api/admin/redeem/batches', {
              method: 'POST',
              json: {
                kind,
                count: Number(v.count),
                tokens: kind === 'tokens' ? Number(v.tokens) : undefined,
                planId: kind === 'membership' ? Number(v.planId) : undefined,
                expiresInDays: v.expiresInDays ? Number(v.expiresInDays) : null,
                note: v.note || undefined,
              },
            });
            setGenerated(r.codes);
            invalidate();
          } catch (err) {
            message.error(err instanceof Error ? err.message : '生成失败');
          }
        }}>
          <Form.Item name="kind" initialValue="tokens" rules={[{ required: true }]}>
            <Select
              style={{ width: 120 }}
              onChange={(v) => setKind(v as 'tokens' | 'membership')}
              options={[
                { value: 'tokens', label: '额度码' },
                { value: 'membership', label: '订阅码' },
              ]}
            />
          </Form.Item>
          {kind === 'tokens' ? (
            <Form.Item name="tokens" rules={[{ required: true, message: '必填' }]}>
              <Input placeholder="每张面额(token)" style={{ width: 150 }} />
            </Form.Item>
          ) : (
            <Form.Item name="planId" rules={[{ required: true, message: '必选' }]}>
              <Select
                placeholder="绑定套餐"
                style={{ width: 170 }}
                options={(plansQ.data?.plans ?? []).map((p) => ({ value: p.id, label: `${p.name}（${p.durationDays}天）` }))}
              />
            </Form.Item>
          )}
          <Form.Item name="count" rules={[{ required: true, message: '必填' }]}>
            <Input placeholder="数量=10" style={{ width: 100 }} />
          </Form.Item>
          <Form.Item name="expiresInDays">
            <Input placeholder="有效天数(可选)" style={{ width: 120 }} />
          </Form.Item>
          <Form.Item name="note">
            <Input placeholder="备注" style={{ width: 140 }} />
          </Form.Item>
          <Button htmlType="submit" type="primary">生成</Button>
        </Form>

        {generated ? (
          <div style={{ marginTop: 10 }}>
            <Space style={{ marginBottom: 6 }}>
              <Button
                size="small"
                type="primary"
                icon={<CopyOutlined />}
                onClick={async () => {
                  await navigator.clipboard.writeText(generated.join('\n'));
                  message.success(`已复制 ${generated.length} 个码`);
                }}
              >
                复制全部（{generated.length} 个）
              </Button>
              <Typography.Text type="secondary">每行一个码，仅本次展示（可随时按批次查询）</Typography.Text>
            </Space>
            <Input.TextArea rows={Math.min(8, generated.length)} readOnly value={generated.join('\n')} style={{ fontFamily: 'monospace', fontSize: 12 }} />
          </div>
        ) : null}
      </Card>

      <Card
        size="small"
        title="批次与码查询"
        extra={
          <Button size="small" onClick={() => { invalidate(); }}>刷新</Button>
        }
      >
        <Table<RedeemBatch>
          rowKey="batchId"
          size="small"
          pagination={false}
          dataSource={batchesQ.data?.batches ?? []}
          columns={[
            { title: '批次', dataIndex: 'batchId', width: 110 },
            { title: '类型', width: 90, render: (_, r) => (r.kind === 'tokens' ? '额度码' : '订阅码') },
            { title: '面额/套餐', width: 130, render: (_, r) => (r.kind === 'tokens' ? `${r.tokens?.toLocaleString()} 额度` : `套餐 #${r.planId}`) },
            { title: '用量', width: 110, render: (_, r) => `${r.used}/${r.total}` },
            { title: '备注', dataIndex: 'note', ellipsis: true },
            {
              title: '',
              width: 110,
              render: (_, r) => (
                <Button size="small" onClick={() => setViewBatch(r.batchId)}>查看码</Button>
              ),
            },
          ]}
        />
        {viewBatch ? (
          <div style={{ marginTop: 10 }}>
            <Typography.Text type="secondary">批次 {viewBatch}：</Typography.Text>
            <Table<RedeemCodeRowUI>
              rowKey="code"
              size="small"
              pagination={false}
              dataSource={(codesQ.data?.codes ?? []).filter((c) => c.status !== 'disabled')}
              columns={[
                { title: '码', dataIndex: 'code', render: (v: string) => <Typography.Text copyable code>{v}</Typography.Text> },
                { title: '状态', width: 100, render: (_, r) => (r.status === 'unused' ? <Tag color="green">未用</Tag> : r.status === 'used' ? <Tag>已用</Tag> : <Tag color="red">作废</Tag>) },
                { title: '使用者', dataIndex: 'usedBy', width: 90 },
                {
                  title: '',
                  width: 90,
                  render: (_, r) =>
                    r.status === 'unused' ? (
                      <Popconfirm title="作废该码？" onConfirm={async () => {
                        await api('/api/admin/redeem/disable', { method: 'POST', json: { code: r.code } });
                        invalidate();
                      }}>
                        <Button size="small" danger>作废</Button>
                      </Popconfirm>
                    ) : null,
                },
              ]}
            />
          </div>
        ) : null}
      </Card>
    </Space>
  );
}

// ---------- 审核卡（G3：包审核——看声明/通过/驳回） ----------

interface PendingApp {
  id: string;
  name: string;
  description: string;
  ownerUserId: number | null;
  visibility: string;
  allowGroupIds?: number[];
  allowUserIds?: number[];
  manifest: Record<string, unknown> | null;
  submittedAt: number;
}

interface ReviewDecision {
  visibility: string;
  allowGroupIds: number[];
  allowUserIds: number[];
}

const VIS_LABEL: Record<string, string> = {
  private: '仅归属者（私有）',
  login: '全部登录同事',
  restricted: '指定分组或账号',
  public: '完全公开',
};

function ReviewCard(): ReactNode {
  const qc = useQueryClient();
  const pendingQ = useQuery({ queryKey: ['review-pending'], queryFn: () => api<{ pending: PendingApp[] }>('/api/admin/review/pending') });
  const groupsQ = useQuery({ queryKey: ['admin-groups'], queryFn: () => api<{ groups: GroupRow[] }>('/api/admin/groups') });
  const usersQ = useQuery({ queryKey: ['admin-users'], queryFn: () => api<{ users: PublicUser[] }>('/api/admin/users') });
  const [rejectId, setRejectId] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [decisions, setDecisions] = useState<Record<string, ReviewDecision>>({});

  function invalidate(): void {
    void qc.invalidateQueries({ queryKey: ['review-pending'] });
    void qc.invalidateQueries({ queryKey: ['admin-apps'] });
    void qc.invalidateQueries({ queryKey: ['admin-app-groups'] });
    void qc.invalidateQueries({ queryKey: ['apps'] });
  }

  function getDecision(p: PendingApp): ReviewDecision {
    return (
      decisions[p.id] ?? {
        visibility: p.visibility === 'private' ? 'login' : p.visibility,
        allowGroupIds: p.allowGroupIds ?? [],
        allowUserIds: p.allowUserIds ?? [],
      }
    );
  }

  function patchDecision(p: PendingApp, patch: Partial<ReviewDecision>): void {
    setDecisions((prev) => ({
      ...prev,
      [p.id]: { ...getDecision(p), ...patch },
    }));
  }

  const list = pendingQ.data?.pending ?? [];

  return (
    <Card size="small" title={`应用审核（${list.length} 个待审）`}>
      {list.length === 0 ? (
        <Typography.Text type="secondary">暂无待审核应用</Typography.Text>
      ) : (
        list.map((p) => {
          const dec = getDecision(p);
          return (
            <Card key={p.id} size="small" style={{ marginBottom: 10 }} title={`${p.name}（${p.id}）`}>
              <Descriptions column={1} size="small">
                <Descriptions.Item label="归属者">用户 {p.ownerUserId}</Descriptions.Item>
                <Descriptions.Item label="当前可见性">{VIS_LABEL[p.visibility] ?? p.visibility}</Descriptions.Item>
                <Descriptions.Item label="提交时间">{new Date(p.submittedAt).toLocaleString()}</Descriptions.Item>
                <Descriptions.Item label="类型">{String(p.manifest?.type ?? '—')} / {String(p.manifest?.runtime ?? '—')}</Descriptions.Item>
                <Descriptions.Item label="能力声明">
                  {(Array.isArray(p.manifest?.capabilities) ? (p.manifest!.capabilities as string[]) : []).map((c) => (
                    <Tag key={c} color="blue" style={{ fontSize: 11 }}>{c}</Tag>
                  ))}
                </Descriptions.Item>
                <Descriptions.Item label="出站白名单">
                  {(Array.isArray(p.manifest?.network) ? (p.manifest!.network as string[]) : []).join('、') || '（无出站）'}
                </Descriptions.Item>
              </Descriptions>
              <Space direction="vertical" size="small" style={{ width: '100%', marginTop: 8 }}>
                <Space wrap>
                  <Select
                    style={{ width: 200 }}
                    value={dec.visibility}
                    onChange={(v) => patchDecision(p, { visibility: v })}
                    options={[
                      { value: 'private', label: '仅归属者（私有）' },
                      { value: 'login', label: '全部登录同事' },
                      { value: 'restricted', label: '指定分组或账号' },
                      { value: 'public', label: '完全公开' },
                    ]}
                  />
                  <Button
                    type="primary"
                    onClick={async () => {
                      if (
                        dec.visibility === 'restricted' &&
                        dec.allowGroupIds.length === 0 &&
                        dec.allowUserIds.length === 0
                      ) {
                        message.warning('指定分组或账号模式下，请至少选择一个授权分组或账号');
                        return;
                      }
                      try {
                        await api(`/api/admin/review/${p.id}/approve`, {
                          method: 'POST',
                          json: {
                            visibility: dec.visibility,
                            allowGroupIds: dec.allowGroupIds,
                            allowUserIds: dec.allowUserIds,
                          },
                        });
                        message.success(`已通过（可见性：${VIS_LABEL[dec.visibility] ?? dec.visibility}）`);
                        invalidate();
                      } catch (err) {
                        message.error(err instanceof Error ? err.message : '审核通过失败');
                      }
                    }}
                  >
                    通过
                  </Button>
                  <Button danger onClick={() => setRejectId(p.id)}>
                    驳回
                  </Button>
                </Space>
                {dec.visibility === 'restricted' ? (
                  <Space wrap style={{ width: '100%' }}>
                    <Select
                      mode="multiple"
                      style={{ minWidth: 220 }}
                      placeholder="选择授权分组"
                      value={dec.allowGroupIds}
                      onChange={(v) => patchDecision(p, { allowGroupIds: v })}
                      options={(groupsQ.data?.groups ?? []).map((g) => ({ value: g.id, label: g.name }))}
                    />
                    <Select
                      mode="multiple"
                      style={{ minWidth: 240 }}
                      placeholder="选择授权账号"
                      value={dec.allowUserIds}
                      onChange={(v) => patchDecision(p, { allowUserIds: v })}
                      options={(usersQ.data?.users ?? []).map((u) => ({
                        value: u.id,
                        label: `${u.name || u.username || u.email || u.id} (#${u.id})`,
                      }))}
                    />
                  </Space>
                ) : null}
              </Space>
            </Card>
          );
        })
      )}
      <Modal
        title="驳回（附理由）"
        open={Boolean(rejectId)}
        onCancel={() => setRejectId(null)}
        onOk={async () => {
          if (!rejectId) return;
          await api(`/api/admin/review/${rejectId}/reject`, { method: 'POST', json: { note } });
          message.success('已驳回');
          setRejectId(null);
          setNote('');
          invalidate();
        }}
      >
        <Input.TextArea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="驳回理由将展示给作者" />
      </Modal>
    </Card>
  );
}

// ---------- 数据备份（Batch 3：SQLite VACUUM INTO 在线一致性热备） ----------

interface BackupRow {
  filename: string;
  sizeBytes: number;
  createdAt: number;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function BackupsTab(): ReactNode {
  const qc = useQueryClient();
  const backupsQ = useQuery({
    queryKey: ['admin-backups'],
    queryFn: () => api<{ backups: BackupRow[] }>('/api/admin/backups'),
  });
  const [creating, setCreating] = useState(false);
  const [includeMasterKey, setIncludeMasterKey] = useState(false);

  async function createNow(): Promise<void> {
    setCreating(true);
    try {
      const r = await api<{ backup: { filename: string; appsBackedUp: string[] } }>('/api/admin/backups', {
        method: 'POST',
        json: { includeMasterKey },
      });
      message.success(`热备快照已创建：${r.backup.filename}（含 ${r.backup.appsBackedUp.length} 个应用数据区）`);
      void qc.invalidateQueries({ queryKey: ['admin-backups'] });
    } catch (err) {
      message.error(err instanceof Error ? err.message : '创建热备失败');
    } finally {
      setCreating(false);
    }
  }

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Alert
        type="warning"
        showIcon
        message="请独立离线保管加密主密钥（data/master.key）"
        description="默认热备包采用 SQLite VACUUM INTO 在线一致性快照，包含主库 app.db、全部子应用 app.sqlite 与 storage/ 目录，但不包含 data/master.key。请将 master.key 独立离线备份，否则整机迁移恢复后无法解密 TOTP、上游 API Key 与应用机密变量。"
      />

      <Card
        size="small"
        title="SQLite 在线一致性热备（VACUUM INTO）"
        extra={
          <Space wrap>
            <Checkbox checked={includeMasterKey} onChange={(e) => setIncludeMasterKey(e.target.checked)}>
              包含加密主密钥（整机灾难恢复）
            </Checkbox>
            <Button type="primary" loading={creating} onClick={() => void createNow()}>
              立即创建热备快照
            </Button>
          </Space>
        }
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 0 }}>
          定时热备可配合宿主机 cron 执行 <Typography.Text code>pnpm --filter @aap/server backup --out /path/to/nas</Typography.Text>；自动保留份数可在「应用管理 → 应用网关设置 → 热备保留份数」调整。
        </Typography.Paragraph>
        <Table<BackupRow>
          rowKey="filename"
          size="small"
          pagination={false}
          loading={backupsQ.isLoading}
          dataSource={backupsQ.data?.backups ?? []}
          columns={[
            { title: '备份文件名', dataIndex: 'filename', render: (v: string) => <Typography.Text code>{v}</Typography.Text> },
            { title: '大小', width: 110, render: (_, r) => formatBytes(r.sizeBytes) },
            { title: '创建时间', width: 170, render: (_, r) => new Date(r.createdAt).toLocaleString() },
            {
              title: '操作',
              width: 150,
              render: (_, r) => (
                <Space size="small">
                  <Button size="small" href={withBase(`/api/admin/backups/${encodeURIComponent(r.filename)}`)}>
                    下载
                  </Button>
                  <Popconfirm
                    title={`删除备份「${r.filename}」？`}
                    onConfirm={async () => {
                      await api(`/api/admin/backups/${encodeURIComponent(r.filename)}`, { method: 'DELETE' });
                      message.success('已删除');
                      void qc.invalidateQueries({ queryKey: ['admin-backups'] });
                    }}
                  >
                    <Button size="small" danger>
                      删除
                    </Button>
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
      </Card>
    </Space>
  );
}

