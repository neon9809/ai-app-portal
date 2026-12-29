/** 门户首页（A1）：置顶/最近使用区（登录态）、应用分组、字母排序、搜索、可见性标记可配。 */
import { Button, Card, Empty, Input, Modal, Spin, Tag, Tooltip, message } from 'antd';
import { HistoryOutlined, LockOutlined, PushpinFilled, PushpinOutlined, SearchOutlined } from '@ant-design/icons';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { withBase } from '../lib/base';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DEFAULT_APP_GROUP_NAME, type AppCard, type AppsListResponse, type PortalBootstrap } from '@aap/shared';
import { api } from '../api/client';
import { useSession } from '../state/session';

const VISIBILITY_LABEL: Record<AppCard['visibility'], string> = {
  public: '公开',
  login: '需登录',
  restricted: '指定可见',
  private: '仅自己',
};

function compareAlpha(a: string, b: string): number {
  return a.localeCompare(b, 'zh-CN', { sensitivity: 'base', numeric: true });
}

function StatusDot({ status }: { status: AppCard['status'] }) {
  const color = status === 'ok' ? '#52c41a' : status === 'down' ? '#ff4d4f' : '#d9d9d9';
  const title = status === 'ok' ? '运行正常' : status === 'down' ? '上游异常' : '状态未知';
  return (
    <Tooltip title={title}>
      <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 4, background: color, flexShrink: 0 }} />
    </Tooltip>
  );
}

function AppTile({
  app,
  loggedIn,
  showVisibilityBadge,
  pinned,
  pinning,
  onTogglePin,
}: {
  app: AppCard;
  loggedIn: boolean;
  showVisibilityBadge: boolean;
  pinned: boolean;
  pinning: boolean;
  onTogglePin: (appId: string, nextPinned: boolean) => void;
}) {
  const inner = (
    <Card
      size="small"
      hoverable={app.accessible}
      style={{
        height: '100%',
        opacity: app.accessible ? 1 : 0.72,
        borderColor: 'var(--aap-border)',
      }}
    >
      <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
        <div
          style={{
            width: 44,
            height: 44,
            borderRadius: 10,
            background: 'var(--aap-bg-layout)',
            display: 'grid',
            placeItems: 'center',
            fontSize: 22,
            flexShrink: 0,
          }}
        >
          {app.icon ?? app.name.slice(0, 1)}
        </div>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingRight: loggedIn ? 28 : 0 }}>
            <span style={{ fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {app.name}
            </span>
            <StatusDot status={app.status} />
            {!app.accessible ? <LockOutlined style={{ color: 'var(--aap-text-secondary)', fontSize: 12 }} /> : null}
          </div>
          <div
            style={{
              color: 'var(--aap-text-secondary)',
              fontSize: 12,
              marginTop: 2,
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
              minHeight: 32,
            }}
          >
            {app.description || '　'}
          </div>
        </div>
      </div>
      <div
        style={{
          marginTop: 8,
          display: 'flex',
          justifyContent: showVisibilityBadge ? 'space-between' : 'flex-end',
          alignItems: 'center',
        }}
      >
        {showVisibilityBadge ? (
          <Tag bordered={false} style={{ fontSize: 11, marginInlineEnd: 0 }}>
            {VISIBILITY_LABEL[app.visibility]}
          </Tag>
        ) : null}
        {app.accessible ? (
          <span style={{ color: 'var(--aap-primary)', fontSize: 12 }}>打开 →</span>
        ) : (
          <span style={{ color: 'var(--aap-text-secondary)', fontSize: 12 }}>
            {loggedIn ? '暂无访问权限' : app.visibility === 'login' || app.visibility === 'restricted' ? '登录后可用' : '暂不可用'}
          </span>
        )}
      </div>
    </Card>
  );

  const isTool = app.kind === 'package' && app.runtimeMode === 'invoked';
  const rawPath = isTool ? `/run/${app.id}` : `/app/${encodeURIComponent(app.id)}/`;
  const target = withBase(rawPath);

  const cardBody = app.accessible ? (
    <a href={target} style={{ textDecoration: 'none', color: 'inherit', display: 'block', height: '100%' }}>
      {inner}
    </a>
  ) : !loggedIn ? (
    <Link
      to={`/login?next=${encodeURIComponent(rawPath)}`}
      style={{ textDecoration: 'none', color: 'inherit', display: 'block', height: '100%' }}
    >
      {inner}
    </Link>
  ) : (
    <div
      role="button"
      tabIndex={0}
      style={{ cursor: 'pointer', height: '100%' }}
      onClick={() => {
        Modal.info({
          title: '暂无访问权限',
          content: `您当前账号未在应用「${app.name}」的授权分组或名单内，请联系管理员开通。`,
          okText: '我知道了',
        });
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          Modal.info({
            title: '暂无访问权限',
            content: `您当前账号未在应用「${app.name}」的授权分组或名单内，请联系管理员开通。`,
            okText: '我知道了',
          });
        }
      }}
    >
      {inner}
    </div>
  );

  return (
    <div style={{ position: 'relative', height: '100%' }}>
      {cardBody}
      {loggedIn ? (
        <Tooltip title={pinned ? '取消置顶' : '置顶到首页顶部'}>
          <Button
            type="text"
            size="small"
            loading={pinning}
            aria-label={pinned ? `取消置顶 ${app.name}` : `置顶 ${app.name}`}
            icon={
              pinned ? (
                <PushpinFilled style={{ color: 'var(--aap-primary)', fontSize: 14 }} />
              ) : (
                <PushpinOutlined style={{ color: 'var(--aap-text-secondary)', fontSize: 14 }} />
              )
            }
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onTogglePin(app.id, !pinned);
            }}
            style={{
              position: 'absolute',
              top: 8,
              right: 8,
              zIndex: 2,
              width: 26,
              height: 26,
              padding: 0,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          />
        </Tooltip>
      ) : null}
    </div>
  );
}

interface GroupSection {
  key: string;
  groupId: number | null;
  title: string;
  sort: number;
  apps: AppCard[];
}

export function HomePage() {
  const { me } = useSession();
  const qc = useQueryClient();
  const [keyword, setKeyword] = useState('');
  const [pinBusyId, setPinBusyId] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ['apps'],
    queryFn: () => api<AppsListResponse>('/api/apps'),
  });
  const boot = useQuery({
    queryKey: ['bootstrap'],
    queryFn: () => api<PortalBootstrap>('/api/portal/bootstrap'),
  });

  const showVisibilityBadge = boot.data?.portal?.showVisibilityBadge ?? true;
  const guestVisibility = boot.data?.portal?.guestAppVisibility ?? 'all';
  const pinnedIds = useMemo(() => data?.pinnedAppIds ?? [], [data?.pinnedAppIds]);
  const recentIds = useMemo(() => data?.recentAppIds ?? [], [data?.recentAppIds]);
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

  async function togglePin(appId: string, nextPinned: boolean): Promise<void> {
    if (!me) return;
    setPinBusyId(appId);
    const prev = qc.getQueryData<AppsListResponse>(['apps']);
    // 乐观更新，点击即反馈
    if (prev) {
      const nextList = nextPinned
        ? prev.pinnedAppIds.includes(appId)
          ? prev.pinnedAppIds
          : [...prev.pinnedAppIds, appId]
        : prev.pinnedAppIds.filter((id) => id !== appId);
      qc.setQueryData<AppsListResponse>(['apps'], { ...prev, pinnedAppIds: nextList });
    }
    try {
      const res = await api<{ ok: boolean; pinnedAppIds: string[] }>(
        `/api/user/pinned-apps/${encodeURIComponent(appId)}`,
        { method: nextPinned ? 'POST' : 'DELETE' },
      );
      qc.setQueryData<AppsListResponse>(['apps'], (cur) => (cur ? { ...cur, pinnedAppIds: res.pinnedAppIds } : cur));
    } catch (err) {
      if (prev) qc.setQueryData(['apps'], prev);
      message.error(err instanceof Error ? err.message : '操作失败');
    } finally {
      setPinBusyId(null);
      void qc.invalidateQueries({ queryKey: ['apps'] });
    }
  }

  const { topSection, groupedSections, totalMatched } = useMemo(() => {
    const allApps = data?.apps ?? [];
    const kw = keyword.trim().toLowerCase();
    const matches = (a: AppCard): boolean =>
      !kw ||
      a.name.toLowerCase().includes(kw) ||
      a.description.toLowerCase().includes(kw) ||
      (a.groupName || a.category).toLowerCase().includes(kw);

    const byId = new Map(allApps.map((a) => [a.id, a]));
    const hit = allApps.filter(matches);

    // 顶部区域（仅登录用户）：已设置置顶 → 显示「置顶应用」；未设置置顶 → 显示「最近使用」
    let top: { mode: 'pinned' | 'recent'; apps: AppCard[] } | null = null;
    if (me) {
      if (pinnedIds.length > 0) {
        const pinnedApps = pinnedIds.map((id) => byId.get(id)).filter((a): a is AppCard => Boolean(a && matches(a)));
        if (pinnedApps.length > 0) top = { mode: 'pinned', apps: pinnedApps };
      } else if (recentIds.length > 0) {
        const recentApps = recentIds.map((id) => byId.get(id)).filter((a): a is AppCard => Boolean(a && matches(a)));
        if (recentApps.length > 0) top = { mode: 'recent', apps: recentApps };
      }
    }

    // 应用分组归类：自定义分组按 sort 升序 + 名称字母序，内置「默认分组」置于末尾；组内均按应用名字母序
    const groupOrder = new Map<number, { name: string; sort: number }>();
    for (const g of data?.groups ?? []) {
      groupOrder.set(g.id, { name: g.name, sort: g.sort });
    }
    const bucket = new Map<string, GroupSection>();
    for (const a of hit) {
      const gid = a.groupId ?? null;
      const key = gid === null ? 'default' : `group:${gid}`;
      let sec = bucket.get(key);
      if (!sec) {
        const meta = gid !== null ? groupOrder.get(gid) : undefined;
        sec = {
          key,
          groupId: gid,
          title: meta?.name ?? a.groupName ?? DEFAULT_APP_GROUP_NAME,
          sort: meta?.sort ?? a.groupSort ?? 0,
          apps: [],
        };
        bucket.set(key, sec);
      }
      sec.apps.push(a);
    }

    const sections = [...bucket.values()].sort((a, b) => {
      if (a.groupId === null && b.groupId === null) return 0;
      if (a.groupId === null) return 1;
      if (b.groupId === null) return -1;
      return a.sort - b.sort || compareAlpha(a.title, b.title) || a.groupId - b.groupId;
    });
    for (const sec of sections) {
      sec.apps.sort((a, b) => compareAlpha(a.name, b.name) || a.id.localeCompare(b.id));
    }

    return { topSection: top, groupedSections: sections, totalMatched: hit.length };
  }, [data, keyword, me, pinnedIds, recentIds]);

  const gridStyle = {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))',
    gap: 12,
  } as const;

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>
            你好{me ? `，${me.user.name}` : ''}，欢迎来到 {boot.data?.branding.siteName ?? 'AI应用门户'}
          </h2>
          <p style={{ margin: '4px 0 0', color: 'var(--aap-text-secondary)', fontSize: 13 }}>
            {boot.data?.needsInit
              ? '⚠ 站点尚未初始化：请首次启动时按容器日志中的初始凭据登录完成引导。'
              : '从下方选择一个应用开始。应用经平台统一代理，支持 WebSocket / SSE。'}
          </p>
        </div>
        <div style={{ flex: 1 }} />
        <Input
          allowClear
          prefix={<SearchOutlined style={{ color: 'var(--aap-text-secondary)' }} />}
          placeholder="搜索应用"
          style={{ width: 240 }}
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
        />
      </div>

      {isLoading ? (
        <div style={{ textAlign: 'center', padding: 64 }}>
          <Spin />
        </div>
      ) : totalMatched === 0 ? (
        !me && !keyword && guestVisibility === 'public_only' ? (
          <Empty description="当前暂无公开应用，请登录后查看更多应用">
            <Link to="/login">
              <Button type="primary">去登录</Button>
            </Link>
          </Empty>
        ) : (
          <Empty description={keyword ? '没有匹配的应用' : '还没有应用，管理员可在后台接入第一个应用'} />
        )
      ) : (
        <>
          {topSection ? (
            <section style={{ marginBottom: 24 }} data-testid={topSection.mode === 'pinned' ? 'pinned-section' : 'recent-section'}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <h3 style={{ fontSize: 14, color: 'var(--aap-text-secondary)', margin: 0, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {topSection.mode === 'pinned' ? (
                    <>
                      <PushpinFilled style={{ color: 'var(--aap-primary)' }} />
                      置顶应用
                    </>
                  ) : (
                    <>
                      <HistoryOutlined />
                      最近使用
                    </>
                  )}
                </h3>
                {topSection.mode === 'recent' ? (
                  <span style={{ fontSize: 12, color: 'var(--aap-text-secondary)', opacity: 0.75 }}>
                    点击卡片右上角图钉可置顶常用应用
                  </span>
                ) : null}
              </div>
              <div style={gridStyle}>
                {topSection.apps.map((a) => (
                  <AppTile
                    key={`top-${a.id}`}
                    app={a}
                    loggedIn={Boolean(me)}
                    showVisibilityBadge={showVisibilityBadge}
                    pinned={pinnedSet.has(a.id)}
                    pinning={pinBusyId === a.id}
                    onTogglePin={(id, next) => void togglePin(id, next)}
                  />
                ))}
              </div>
            </section>
          ) : null}

          {groupedSections.map((section) => (
            <section key={section.key} style={{ marginBottom: 24 }} data-testid={`group-section-${section.key}`}>
              <h3 style={{ fontSize: 14, color: 'var(--aap-text-secondary)', margin: '0 0 8px' }}>{section.title}</h3>
              <div style={gridStyle}>
                {section.apps.map((a) => (
                  <AppTile
                    key={a.id}
                    app={a}
                    loggedIn={Boolean(me)}
                    showVisibilityBadge={showVisibilityBadge}
                    pinned={pinnedSet.has(a.id)}
                    pinning={pinBusyId === a.id}
                    onTogglePin={(id, next) => void togglePin(id, next)}
                  />
                ))}
              </div>
            </section>
          ))}
        </>
      )}
    </div>
  );
}
