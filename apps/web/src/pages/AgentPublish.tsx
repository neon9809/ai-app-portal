/**
 * Agent 一键直推发布专门页（/agent-publish，Batch 4，#35）：
 *  - 经身份步升验证（StepUpModal）签发个人访问令牌（aap_pat_*，作用域 mcp:publish）
 *  - 动态生成「MCP 服务器一键注册配置（JSON / CLI）」与「开箱即用 Agent Prompt」双模板
 *  - 管理本人已签发的令牌并支持随时一键吊销
 */
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Button,
  Card,
  Form,
  Input,
  Popconfirm,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd';
import { CopyOutlined, KeyOutlined, RocketOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { api } from '../api/client';
import { withBase } from '../lib/base';
import { useSession } from '../state/session';
import { useStepUp, withStepUp } from '../components/StepUpModal';

interface PatRow {
  id: number;
  name: string;
  tokenPrefix: string;
  scopes: string;
  lastUsedAt: number | null;
  lastIp: string | null;
  expiresAt: number;
  revokedAt: number | null;
  createdAt: number;
  active: boolean;
}

interface CreatedPatResponse {
  ok: boolean;
  pat: {
    id: number;
    name: string;
    tokenPrefix: string;
    token: string;
    scopes: string;
    expiresAt: number;
    createdAt: number;
  };
}

async function copyText(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    message.success(`已复制${label}到剪贴板`);
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      message.success(`已复制${label}到剪贴板`);
    } catch {
      message.error('复制失败，请手动选中复制');
    }
  }
}

function CodeBlock({ code, copyLabel }: { code: string; copyLabel: string }): ReactNode {
  return (
    <div style={{ position: 'relative' }}>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
        <Button size="small" type="primary" icon={<CopyOutlined />} onClick={() => void copyText(code, copyLabel)}>
          一键复制{copyLabel}
        </Button>
      </div>
      <pre
        style={{
          margin: 0,
          padding: 14,
          background: 'var(--aap-bg-layout)',
          border: '1px solid var(--aap-border)',
          borderRadius: 8,
          fontSize: 12.5,
          lineHeight: 1.6,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
          overflow: 'auto',
        }}
      >
        {code}
      </pre>
    </div>
  );
}

export function AgentPublishPage() {
  const { me } = useSession();
  const qc = useQueryClient();
  const [stepUpModal, ensureStepUp] = useStepUp();
  const [form] = Form.useForm<{ name: string; ttlDays: number }>();
  const [creating, setCreating] = useState(false);
  const [newToken, setNewToken] = useState<CreatedPatResponse['pat'] | null>(null);

  const patsQuery = useQuery({
    queryKey: ['user-pats'],
    queryFn: () => api<{ pats: PatRow[] }>('/api/user/pats'),
    enabled: Boolean(me),
  });

  if (!me) {
    return (
      <div style={{ maxWidth: 960, margin: '0 auto' }}>
        <Typography.Title level={4}>Agent 一键直推发布</Typography.Title>
        <Alert
          type="info"
          showIcon
          message="请先登录门户账号"
          description={
            <span>
              签发个人发布令牌（PAT）与接入 MCP 服务器需要先登录。{' '}
              <Link to="/login?next=%2Fagent-publish">前往登录</Link>
            </span>
          }
        />
      </div>
    );
  }

  const portalRoot = `${window.location.origin}${withBase('')}`.replace(/\/$/, '');
  const mcpUrl = `${window.location.origin}${withBase('/api/mcp')}`;
  const tokenPlaceholder = newToken?.token ?? '<你的发布令牌 aap_pat_xxx>';

  const mcpJsonConfig = JSON.stringify(
    {
      mcpServers: {
        'ai-app-portal': {
          type: 'http',
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${tokenPlaceholder}`,
          },
        },
      },
    },
    null,
    2,
  );

  const claudeCliCmd = `claude mcp add --transport http ai-app-portal ${mcpUrl} --header "Authorization: Bearer ${tokenPlaceholder}"`;

  const readyPrompt = `请帮我为单位的 AI 应用门户开发并直推发布一个应用。你可以通过已注册的 ai-app-portal MCP 服务器（或访问 ${mcpUrl}，携带 Bearer Token ${tokenPlaceholder}）先调用 get_portal_spec 拉取门户最新的应用开发规范与可用大模型列表，完成开发和自检（validate_app_package）后调用 publish_app 直接回传发布（发布后仅我本人私有可见），并把预览链接发给我。我的应用需求是：【在这里写你的需求】`;

  async function onCreate(values: { name: string; ttlDays: number }): Promise<void> {
    setCreating(true);
    try {
      const ok = await ensureStepUp();
      if (!ok) return;
      const res = await withStepUp(ensureStepUp, () =>
        api<CreatedPatResponse>('/api/user/pats', {
          method: 'POST',
          json: { name: values.name, ttlDays: values.ttlDays },
        }),
      );
      setNewToken(res.pat);
      form.resetFields(['name']);
      message.success('发布令牌已生成，请及时复制（关闭页面后不再展示明文）');
      void qc.invalidateQueries({ queryKey: ['user-pats'] });
    } catch (err) {
      message.error(err instanceof Error ? err.message : '生成令牌失败');
    } finally {
      setCreating(false);
    }
  }

  async function onRevoke(id: number): Promise<void> {
    try {
      await api(`/api/user/pats/${id}`, { method: 'DELETE' });
      message.success('令牌已吊销，Agent 将立即无法再使用该令牌');
      if (newToken?.id === id) setNewToken(null);
      void qc.invalidateQueries({ queryKey: ['user-pats'] });
    } catch (err) {
      message.error(err instanceof Error ? err.message : '吊销失败');
    }
  }

  return (
    <div style={{ maxWidth: 960, margin: '0 auto' }}>
      {stepUpModal}
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <div>
            <Typography.Title level={4} style={{ margin: 0 }}>
              <RocketOutlined style={{ marginRight: 8 }} />
              Agent 一键直推发布（MCP）
            </Typography.Title>
            <Typography.Text type="secondary">
              将门户注册为 Claude Code / ZCode / Cursor / Trae 的 MCP 服务器，让编码 Agent 拉取规范与可用模型并直接回传发布应用。
            </Typography.Text>
          </div>
          <Space>
            <Link to="/guide">
              <Button size="small">查看开发规范 v0.3</Button>
            </Link>
            <Link to="/account?tab=myapps">
              <Button size="small" type="default">
                我的应用与提审
              </Button>
            </Link>
          </Space>
        </div>

        <Alert
          type="info"
          showIcon
          icon={<SafetyCertificateOutlined />}
          message="安全与发布流转说明"
          description={
            <span>
              Agent 传回的新应用<strong>默认仅您自己可见（严格私有）</strong>，不会对同事曝光；您点开预览链接测试满意后，可在{' '}
              <Link to="/account?tab=myapps">「个人中心 → 我的应用」</Link>
              点击提交审核，管理员审核并指定可见范围后即可开放给部门同事使用。令牌作用域仅限本人应用发布（
              <code>mcp:publish</code>），无法访问管理后台或修改他人应用。
            </span>
          }
        />

        <Card
          size="small"
          title={
            <Space>
              <KeyOutlined />
              <span>第一步：验证身份并签发个人发布令牌（PAT）</span>
            </Space>
          }
        >
          <Form
            form={form}
            layout="inline"
            initialValues={{ ttlDays: 30 }}
            onFinish={(v) => void onCreate(v)}
            style={{ rowGap: 12 }}
          >
            <Form.Item
              name="name"
              label="令牌备注"
              rules={[{ required: true, message: '请填写备注（如设备或 Agent 名称）' }]}
            >
              <Input placeholder="如：我的 ZCode 办公电脑" style={{ width: 260 }} maxLength={64} />
            </Form.Item>
            <Form.Item name="ttlDays" label="有效期">
              <Select
                style={{ width: 120 }}
                options={[
                  { value: 7, label: '7 天' },
                  { value: 30, label: '30 天' },
                  { value: 90, label: '90 天' },
                ]}
              />
            </Form.Item>
            <Form.Item>
              <Button type="primary" htmlType="submit" loading={creating}>
                验证身份并生成发布令牌
              </Button>
            </Form.Item>
          </Form>

          {newToken ? (
            <Alert
              type="success"
              showIcon
              style={{ marginTop: 16 }}
              message={`令牌「${newToken.name}」已生成（明文仅展示这一次，已自动填入下方模板）`}
              description={
                <Space direction="vertical" size="small" style={{ width: '100%' }}>
                  <Space wrap>
                    <Typography.Text code copyable={{ text: newToken.token }}>
                      {newToken.token}
                    </Typography.Text>
                    <Button size="small" icon={<CopyOutlined />} onClick={() => void copyText(newToken.token, '令牌明文')}>
                      复制令牌
                    </Button>
                  </Space>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    有效期至 {new Date(newToken.expiresAt).toLocaleString()} · 刷新或离开本页后将无法再查看明文，如遗忘请吊销重签。
                  </Typography.Text>
                </Space>
              }
            />
          ) : null}
        </Card>

        <Card
          size="small"
          title="第二步：一键复制给编码 Agent（已自动填好当前门户地址）"
          extra={
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              MCP 端点：<code>{mcpUrl}</code>
            </Typography.Text>
          }
        >
          {!newToken ? (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message="尚未在本次会话中生成新令牌：下方模板使用占位符，点击上方按钮生成后会自动替换为真实令牌。"
            />
          ) : null}
          <Tabs
            items={[
              {
                key: 'prompt',
                label: '模板二：开箱即用 Agent Prompt（最省心）',
                children: (
                  <Space direction="vertical" size="small" style={{ width: '100%' }}>
                    <Typography.Text type="secondary">
                      复制下方整段提示词发给您的编码 Agent，把末尾括号里替换成您的业务需求即可直接开发并发布回{' '}
                      <code>{portalRoot}</code>：
                    </Typography.Text>
                    <CodeBlock code={readyPrompt} copyLabel="Agent 提示词" />
                  </Space>
                ),
              },
              {
                key: 'mcp-config',
                label: '模板一：MCP 服务器一键注册配置（JSON / CLI）',
                children: (
                  <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                    <div>
                      <Typography.Text strong>通用 MCP JSON 配置（ZCode / Cursor / Trae / Claude .mcp.json）</Typography.Text>
                      <div style={{ marginTop: 6 }}>
                        <CodeBlock code={mcpJsonConfig} copyLabel="MCP JSON 配置" />
                      </div>
                    </div>
                    <div>
                      <Typography.Text strong>Claude Code 命令行一键注册</Typography.Text>
                      <div style={{ marginTop: 6 }}>
                        <CodeBlock code={claudeCliCmd} copyLabel="CLI 命令" />
                      </div>
                    </div>
                  </Space>
                ),
              },
            ]}
          />
        </Card>

        <Card size="small" title="已签发的发布令牌">
          <Table<PatRow>
            rowKey="id"
            size="small"
            pagination={false}
            loading={patsQuery.isLoading}
            dataSource={patsQuery.data?.pats ?? []}
            locale={{ emptyText: '暂未签发发布令牌' }}
            columns={[
              { title: '备注', dataIndex: 'name', ellipsis: true },
              {
                title: '令牌前缀',
                dataIndex: 'tokenPrefix',
                width: 150,
                render: (v: string) => <Typography.Text code>{v}…</Typography.Text>,
              },
              {
                title: '状态',
                width: 90,
                render: (_, r) =>
                  r.revokedAt ? (
                    <Tag color="default">已吊销</Tag>
                  ) : r.expiresAt <= Date.now() ? (
                    <Tag color="orange">已过期</Tag>
                  ) : (
                    <Tag color="green">有效</Tag>
                  ),
              },
              {
                title: '最近使用',
                width: 210,
                render: (_, r) =>
                  r.lastUsedAt ? (
                    <span>
                      {new Date(r.lastUsedAt).toLocaleString()}
                      {r.lastIp ? <Typography.Text type="secondary"> ({r.lastIp})</Typography.Text> : null}
                    </span>
                  ) : (
                    <Typography.Text type="secondary">尚未使用</Typography.Text>
                  ),
              },
              {
                title: '到期时间',
                width: 170,
                render: (_, r) => new Date(r.expiresAt).toLocaleString(),
              },
              {
                title: '操作',
                width: 90,
                render: (_, r) =>
                  r.active ? (
                    <Popconfirm title="立即吊销该令牌？使用此令牌的 Agent 将立刻失效。" onConfirm={() => void onRevoke(r.id)}>
                      <Button size="small" danger>
                        吊销
                      </Button>
                    </Popconfirm>
                  ) : (
                    <Typography.Text type="secondary">—</Typography.Text>
                  ),
              },
            ]}
          />
        </Card>
      </Space>
    </div>
  );
}
