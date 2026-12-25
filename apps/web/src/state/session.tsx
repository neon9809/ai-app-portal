/**
 * 会话上下文（Batch 2）：
 *  - 四态模型：authenticated / unauthenticated / mfa_pending / network_error（外加首次 loading）
 *  - 401 时静默尝试一次 POST /api/auth/recover（渐进式自动信任无感续期）
 *  - 真实退出确认：全屏遮罩 + 等待 POST /api/auth/logout 成功才清缓存跳转；断网报错不假退出
 *  - BroadcastChannel('aap-auth') 多标签页同步清缓存
 *  - usePostAuthRedirect：支持 ?next= 站内安全回跳（/app/* 整页直达，其余 SPA 路由）
 */
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal, message } from 'antd';
import { sanitizeNextPath, type SessionInfo } from '@aap/shared';
import { api, ApiError } from '../api/client';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { withBase } from '../lib/base';

export type SessionStatus = 'loading' | 'authenticated' | 'unauthenticated' | 'mfa_pending' | 'network_error';

export interface SessionResult {
  status: Exclude<SessionStatus, 'loading'>;
  me: SessionInfo | null;
}

let inFlightRecover: Promise<SessionInfo | null> | null = null;
async function trySilentRecover(): Promise<SessionInfo | null> {
  if (!inFlightRecover) {
    inFlightRecover = api<SessionInfo>('/api/auth/recover', { method: 'POST' })
      .catch(() => null)
      .finally(() => {
        inFlightRecover = null;
      });
  }
  return inFlightRecover;
}

// 轻量全局退出中遮罩状态（供 PortalLayout 渲染全屏遮罩，防退出瞬间暴露敏感内容）
let loggingOutFlag = false;
const logoutListeners = new Set<(v: boolean) => void>();
function setLoggingOut(v: boolean): void {
  loggingOutFlag = v;
  for (const fn of logoutListeners) fn(v);
}
export function useLoggingOut(): boolean {
  const [v, setV] = useState(loggingOutFlag);
  useEffect(() => {
    logoutListeners.add(setV);
    return () => {
      logoutListeners.delete(setV);
    };
  }, []);
  return v;
}

/** 本标签页唯一标识（模块级单例：即使克隆标签页也互不冲突，防止 BroadcastChannel 同页自收） */
const TAB_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export function broadcastAuthEvent(type: 'logout' | 'user-changed'): void {
  try {
    const ch = new BroadcastChannel('aap-auth');
    ch.postMessage({ type, sender: TAB_ID });
    ch.close();
  } catch {
    /* 浏览器不支持 BroadcastChannel 时静默降级 */
  }
}

/** 挂载在 PortalLayout：监听同浏览器其他标签页的 logout / user-changed 广播 */
export function useAuthBroadcastSync(): void {
  const qc = useQueryClient();
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    let ch: BroadcastChannel | null = null;
    try {
      ch = new BroadcastChannel('aap-auth');
      ch.onmessage = (ev: MessageEvent<{ type?: string; sender?: string }>) => {
        // 忽略本标签页自己发出的广播（BroadcastChannel 规范会向同页其他实例投递）
        if (ev.data?.sender === TAB_ID) return;
        const type = ev.data?.type;
        if (type === 'logout') {
          void qc.cancelQueries();
          qc.removeQueries({ type: 'inactive' });
          qc.setQueryData<SessionResult>(['me'], { status: 'unauthenticated', me: null });
          void qc.resetQueries({ predicate: (q) => q.queryKey[0] !== 'me' && q.queryKey[0] !== 'bootstrap' });
        } else if (type === 'user-changed') {
          qc.removeQueries({ type: 'inactive' });
          void qc.resetQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' });
        }
      };
    } catch {
      /* ignore */
    }
    return () => {
      try {
        ch?.close();
      } catch {
        /* ignore */
      }
    };
  }, [qc]);
}

export function useSession() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['me'],
    queryFn: async (): Promise<SessionResult> => {
      try {
        const me = await api<SessionInfo>('/api/auth/me');
        return { status: 'authenticated', me };
      } catch (err) {
        if (err instanceof ApiError) {
          if (err.status === 403 && err.code === 'MFA_REQUIRED') {
            return { status: 'mfa_pending', me: null };
          }
          if (err.status === 401) {
            const recovered = await trySilentRecover();
            if (recovered) return { status: 'authenticated', me: recovered };
            return { status: 'unauthenticated', me: null };
          }
          if (err.status === 0 || err.status >= 500) {
            // 临时断网 / 服务端抖动：保留已有会话快照，不误踢成未登录
            const prev = qc.getQueryData<SessionResult>(['me']);
            return { status: 'network_error', me: prev?.me ?? null };
          }
        }
        return { status: 'unauthenticated', me: null };
      }
    },
    staleTime: 10_000,
    retry: false,
  });

  const status: SessionStatus = q.isLoading ? 'loading' : (q.data?.status ?? 'unauthenticated');
  const me = q.data?.me ?? null;
  return {
    me,
    status,
    loading: q.isLoading,
    refetch: q.refetch,
  };
}

/** 登录成功后的统一跳转：强制改密 → 强制绑 MFA → 站内安全 ?next= → 门户首页 */
export function usePostAuthRedirect(): (
  r: { mustChangePassword?: boolean; mustEnrollMfa?: boolean },
  overrideNext?: string | null,
) => void {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const qc = useQueryClient();
  return (r, overrideNext) => {
    const rawNext = overrideNext !== undefined ? overrideNext : searchParams.get('next');
    const safeNext = sanitizeNextPath(rawNext);
    const nextSuffix = safeNext ? `?next=${encodeURIComponent(safeNext)}` : '';

    qc.removeQueries({ type: 'inactive' });
    void qc.invalidateQueries({ queryKey: ['me'] });
    void qc.invalidateQueries({ queryKey: ['apps'] });
    broadcastAuthEvent('user-changed');

    if (r.mustChangePassword) {
      navigate(`/initialize${nextSuffix}`, { replace: true });
    } else if (r.mustEnrollMfa) {
      navigate(`/mfa-setup${nextSuffix}`, { replace: true });
    } else if (safeNext) {
      if (safeNext.startsWith('/app/')) {
        window.location.replace(withBase(safeNext));
      } else {
        navigate(safeNext, { replace: true });
      }
    } else {
      navigate('/', { replace: true });
    }
  };
}

export function useLogout(): () => Promise<void> {
  const qc = useQueryClient();
  const navigate = useNavigate();
  return async () => {
    setLoggingOut(true);
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch {
      setLoggingOut(false);
      Modal.error({
        title: '退出尚未被服务器确认',
        content: '网络连接异常，当前会话可能尚未在服务器端注销，请检查网络后重试。',
        okText: '我知道了',
      });
      return;
    }
    broadcastAuthEvent('logout');
    await qc.cancelQueries();
    qc.removeQueries({ type: 'inactive' });
    qc.setQueryData<SessionResult>(['me'], { status: 'unauthenticated', me: null });
    void qc.resetQueries({ predicate: (q) => q.queryKey[0] !== 'me' && q.queryKey[0] !== 'bootstrap' });
    setLoggingOut(false);
    message.success('已退出登录');
    navigate('/', { replace: true });
  };
}
