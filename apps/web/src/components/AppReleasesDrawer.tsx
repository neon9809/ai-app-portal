/**
 * 应用版本历史与一键回滚抽屉（Batch 3）：
 * 供个人中心「我的应用」与管理后台「应用管理」共用。
 */
import { Alert, Button, Drawer, Popconfirm, Space, Table, Tag, Typography, message } from 'antd';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../api/client';

interface ReleaseRow {
  id: number;
  releaseId: string;
  declaredVersion: string;
  signatureStatus: string | null;
  createdBy: number | null;
  isCurrent: boolean;
  pendingActivation: boolean;
  existsOnDisk: boolean;
  createdAt: number;
}

export function AppReleasesDrawer({
  appId,
  appName,
  open,
  onClose,
  onRolledBack,
}: {
  appId: string;
  appName: string;
  open: boolean;
  onClose: () => void;
  onRolledBack?: () => void;
}): ReactNode {
  const [loading, setLoading] = useState(false);
  const [rolling, setRolling] = useState<string | null>(null);
  const [rows, setRows] = useState<ReleaseRow[]>([]);

  async function load(): Promise<void> {
    if (!appId) return;
    setLoading(true);
    try {
      const r = await api<{ releases: ReleaseRow[] }>(`/api/apps/${encodeURIComponent(appId)}/releases`);
      setRows(r.releases);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '加载版本历史失败');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (open && appId) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, appId]);

  async function rollback(releaseId: string): Promise<void> {
    setRolling(releaseId);
    try {
      await api(`/api/apps/${encodeURIComponent(appId)}/rollback`, {
        method: 'POST',
        json: { releaseId },
      });
      message.success(`已切换回版本 ${releaseId}，持久化数据完整保留`);
      await load();
      onRolledBack?.();
    } catch (err) {
      message.error(err instanceof Error ? err.message : '回滚失败');
    } finally {
      setRolling(null);
    }
  }

  return (
    <Drawer
      title={`版本历史 / 回滚：${appName || appId}`}
      open={open}
      onClose={onClose}
      width={680}
      destroyOnClose
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Alert
          type="info"
          showIcon
          message="数据物理隔离保护"
          description="版本切换与回滚仅替换只读代码目录与该版本的独立依赖，应用的持久化数据库（app.sqlite）与文件存储（storage/）均完整保留不受影响。"
        />
        <Table<ReleaseRow>
          rowKey="releaseId"
          size="small"
          loading={loading}
          pagination={false}
          dataSource={rows}
          columns={[
            {
              title: '版本快照',
              render: (_, r) => (
                <div>
                  <Typography.Text code>{r.releaseId}</Typography.Text>
                  <div style={{ fontSize: 12, color: 'var(--aap-text-secondary)' }}>
                    声明版本：{r.declaredVersion}
                  </div>
                </div>
              ),
            },
            {
              title: '状态',
              width: 110,
              render: (_, r) => (
                <Space size={4} wrap>
                  {r.isCurrent ? <Tag color="green">当前生效</Tag> : null}
                  {r.pendingActivation ? <Tag color="orange">待审新版</Tag> : null}
                  {!r.existsOnDisk ? <Tag color="red">目录缺失</Tag> : null}
                </Space>
              ),
            },
            {
              title: '发布时间',
              width: 160,
              render: (_, r) => new Date(r.createdAt).toLocaleString(),
            },
            {
              title: '操作',
              width: 110,
              render: (_, r) =>
                r.isCurrent ? (
                  <Typography.Text type="secondary">运行中</Typography.Text>
                ) : (
                  <Popconfirm
                    title={`切换回版本 ${r.releaseId}？`}
                    description="长驻沙箱将自动重启加载该版本代码，持久化数据不受影响。"
                    onConfirm={() => void rollback(r.releaseId)}
                    disabled={!r.existsOnDisk}
                  >
                    <Button size="small" loading={rolling === r.releaseId} disabled={!r.existsOnDisk}>
                      切回此版
                    </Button>
                  </Popconfirm>
                ),
            },
          ]}
        />
      </Space>
    </Drawer>
  );
}
