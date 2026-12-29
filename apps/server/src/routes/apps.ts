/** 门户卡片墙数据（A1×B4）：启用应用（按应用分组归类、字母序）+ 置顶与最近使用 */
import { Router } from 'express';
import { DEFAULT_APP_GROUP_NAME, type AppCard, type AppsListResponse } from '@aap/shared';
import { listApps, canAccess, isVisibleInPortal } from '../gateway/registry.js';
import { listAppGroups, listUserPinnedAppIds, listUserRecentAppIds } from '../lib/appGroups.js';

export const appsRouter = Router();

appsRouter.get('/apps', (req, res) => {
  const user = req.user ?? null;
  const fullUser = user && user.authState === 'full' ? user : null;
  const groups = listAppGroups();
  const groupById = new Map(groups.map((g) => [g.id, g]));

  const cards: AppCard[] = listApps()
    .filter((a) => a.enabled)
    .filter((a) => isVisibleInPortal(a, user))
    .map((a) => {
      const grp = a.groupId != null ? groupById.get(a.groupId) : undefined;
      const groupName = grp ? grp.name : DEFAULT_APP_GROUP_NAME;
      return {
        id: a.id,
        name: a.name,
        description: a.description,
        icon: a.icon,
        category: groupName,
        groupId: grp ? grp.id : null,
        groupName,
        groupSort: grp ? grp.sort : null,
        visibility: a.visibility as AppCard['visibility'],
        accessible: canAccess(a, user),
        status: (a.healthState as AppCard['status']) ?? 'unknown',
        sort: a.sort,
        kind: a.kind as AppCard['kind'],
        runtimeMode: (a.runtimeMode as AppCard['runtimeMode']) ?? null,
      };
    })
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'zh-CN', { sensitivity: 'base', numeric: true }) ||
        a.id.localeCompare(b.id),
    );

  const visibleIds = new Set(cards.map((c) => c.id));
  const pinnedAppIds = fullUser
    ? listUserPinnedAppIds(fullUser.id).filter((id) => visibleIds.has(id))
    : [];
  const recentAppIds = fullUser
    ? listUserRecentAppIds(fullUser.id, 8).filter((id) => visibleIds.has(id))
    : [];

  const body: AppsListResponse = {
    apps: cards,
    groups: groups.map((g) => ({ id: g.id, name: g.name, sort: g.sort })),
    pinnedAppIds,
    recentAppIds,
  };
  res.json(body);
});
