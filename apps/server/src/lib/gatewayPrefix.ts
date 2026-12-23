/**
 * FPK 统一网关前缀剥离与双入口运行时适配（飞牛 fnOS gatewayPrefix / gatewaySocket）。
 *
 * 网关把 http(s)://<nas>/app/<appname>/... 转发到本服务的 Unix Socket（app.sock），
 * 路径带着 /app/<appname> 前缀；同时本服务也支持直接监听 TCP 端口提供根路径 `/` 访问。
 *
 * 本模块负责：
 *  1. 在 HTTP 与 WS upgrade 的「最外层」精确识别并剥离前缀（matchGatewayPrefix / stripGatewayPrefix）；
 *  2. 为每次请求计算生效基路径 requestBase(req)：命中前缀返回 /app/<appname>，直连端口返回 ''；
 *  3. 为统一网关命中的 SPA index.html 动态注入 window.__AAP_BASE__ 并改写根相对静态资源路径，
 *     使同一份前端构建产物同时兼容飞牛统一网关子路径与直连端口根路径。
 */
import type { Request } from 'express';
import { config } from '../config/index.js';

export interface GatewayPrefixMatch {
  stripped: string | undefined;
  matched: boolean;
  /** 裸入口 /app/<appname>（或带 ?query 但无尾斜杠）：需 302 补尾斜杠以保证相对路径解析 */
  needsTrailingSlash: boolean;
  redirectLocation?: string;
}

/**
 * 匹配并剥离统一网关前缀（完整段匹配，不误吞 /prefix-evil）。
 */
export function matchGatewayPrefix(
  rawUrl: string | undefined,
  prefix: string | null | undefined,
): GatewayPrefixMatch {
  if (!prefix || !rawUrl) {
    return { stripped: rawUrl, matched: false, needsTrailingSlash: false };
  }
  if (rawUrl === prefix) {
    return {
      stripped: '/',
      matched: true,
      needsTrailingSlash: true,
      redirectLocation: `${prefix}/`,
    };
  }
  if (!rawUrl.startsWith(prefix)) {
    return { stripped: rawUrl, matched: false, needsTrailingSlash: false };
  }
  const next = rawUrl[prefix.length];
  if (next === '?') {
    const query = rawUrl.slice(prefix.length);
    return {
      stripped: `/${query}`,
      matched: true,
      needsTrailingSlash: true,
      redirectLocation: `${prefix}/${query}`,
    };
  }
  if (next === '/') {
    return {
      stripped: rawUrl.slice(prefix.length),
      matched: true,
      needsTrailingSlash: false,
    };
  }
  return { stripped: rawUrl, matched: false, needsTrailingSlash: false };
}

/**
 * 返回剥离网关前缀后的 url。
 * 只做「完整段」匹配：/pre、/pre/、/pre/xxx、/pre?x=1 都命中；
 * /prefix-evil 这类恰好同前缀的其他路径不吞。
 */
export function stripGatewayPrefix(
  rawUrl: string | undefined,
  prefix: string | null | undefined,
): string | undefined {
  return matchGatewayPrefix(rawUrl, prefix).stripped;
}

/**
 * 返回本次请求的对外门户基路径（不带尾斜杠；根部署或直连端口返回空串 ''）。
 * 若入口层已标记 req.gatewayBase 则以单次请求为准（支持 Unix Socket + TCP 端口双入口并存）；
 * 未经入口层包装时（如单测直接调 createApp）回落到 config.gatewayPrefix。
 */
export function requestBase(req?: Pick<Request, 'gatewayBase'> | null): string {
  if (req && req.gatewayBase !== undefined) return req.gatewayBase;
  return config.gatewayPrefix ?? '';
}

/**
 * 为带网关前缀的 SPA index.html 动态注入运行时基路径 window.__AAP_BASE__，
 * 并将根绝对资源引用（src="/..."、href="/..."，不含协议相对 //）前缀化，
 * 让单一默认构建（VITE_BASE=/）同时在根路径与 /app/<appname>/ 下正常加载。
 */
export function rewriteSpaIndexHtml(html: string, base: string): string {
  const clean = base.replace(/\/+$/, '');
  if (!clean) return html;
  const rewritten = html.replace(
    /\b(src|href)=(["'])\/(?!\/)/gi,
    (_m, attr: string, quote: string) => `${attr}=${quote}${clean}/`,
  );
  const inject = `<script>window.__AAP_BASE__=${JSON.stringify(clean)};</script>`;
  if (/<head[^>]*>/i.test(rewritten)) {
    return rewritten.replace(/<head([^>]*)>/i, `<head$1>${inject}`);
  }
  return inject + rewritten;
}
