/**
 * @fileoverview Node 20/22 零依赖 HTTP(S)_PROXY / NO_PROXY 全局 fetch 回退垫片。
 *
 * Node 24+ 提供原生 http.setGlobalProxyFromEnv()；在 Node 20 / 早期 Node 22 中，
 * globalThis.fetch 默认忽略 HTTP_PROXY / HTTPS_PROXY。本模块仅在原生 API 缺失且配置了
 * 环境变量代理时接管非 NO_PROXY 目标请求，确保国内/校园网代理环境下 Node 20 LTS 正常可用。
 */
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

export function shouldBypassProxy(targetUrl, env = process.env) {
  const host = String(targetUrl.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === '127.0.0.1' || host === 'localhost' || host === '::1') return true;
  const rawNoProxy = String(env.NO_PROXY || env.no_proxy || '').trim();
  if (!rawNoProxy) return false;
  const port = String(targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80'));
  for (const part of rawNoProxy.split(',')) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (token === '*') return true;
    let ruleHost = token;
    let rulePort = '';
    const colonIdx = token.lastIndexOf(':');
    if (colonIdx > 0 && !token.includes(']')) {
      ruleHost = token.slice(0, colonIdx);
      rulePort = token.slice(colonIdx + 1);
    }
    ruleHost = ruleHost.replace(/^\[|\]$/g, '').replace(/^\./, '');
    if (rulePort && rulePort !== port) continue;
    if (host === ruleHost || host.endsWith(`.${ruleHost}`)) return true;
  }
  return false;
}

export function resolveEnvProxyUrl(targetUrl, env = process.env) {
  if (shouldBypassProxy(targetUrl, env)) return null;
  const raw = targetUrl.protocol === 'https:'
    ? (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '')
    : (env.HTTP_PROXY || env.http_proxy || '');
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

function normalizeHeaders(inputHeaders) {
  const out = {};
  if (!inputHeaders) return out;
  const entries = typeof inputHeaders.entries === 'function'
    ? inputHeaders.entries()
    : Array.isArray(inputHeaders)
      ? inputHeaders
      : Object.entries(inputHeaders);
  for (const [k, v] of entries) {
    if (v === undefined || v === null) continue;
    const lower = String(k).toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'proxy-connection') continue;
    out[lower] = String(v);
  }
  return out;
}

async function toBodyBuffer(body, requestObj) {
  if (body !== undefined && body !== null) {
    if (Buffer.isBuffer(body)) return body;
    if (typeof body === 'string') return Buffer.from(body, 'utf8');
    if (body instanceof ArrayBuffer) return Buffer.from(body);
    if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (typeof body.arrayBuffer === 'function') return Buffer.from(await body.arrayBuffer());
  }
  if (requestObj && typeof requestObj.arrayBuffer === 'function' && requestObj.body !== null) {
    const ab = await requestObj.arrayBuffer();
    return ab.byteLength ? Buffer.from(ab) : null;
  }
  return null;
}

function decodeBody(buf, encoding) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (!buf.length || !enc || enc === 'identity') return { bytes: buf, decoded: false };
  if (enc === 'gzip' || enc === 'x-gzip') return { bytes: gunzipSync(buf), decoded: true };
  if (enc === 'br') return { bytes: brotliDecompressSync(buf), decoded: true };
  if (enc === 'deflate') {
    try { return { bytes: inflateSync(buf), decoded: true }; }
    catch { return { bytes: inflateRawSync(buf), decoded: true }; }
  }
  return { bytes: buf, decoded: false };
}

function singleHopViaProxy({ targetUrl, proxyUrl, method, headers, bodyBuf, signal }) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(makeAbortError(signal));
      return;
    }
    let settled = false;
    const cleanupFns = [];
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      for (const fn of cleanupFns) { try { fn(); } catch {} }
      if (err) rejectPromise(err);
      else resolvePromise(val);
    };
    if (signal) {
      const onAbort = () => finish(makeAbortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      cleanupFns.push(() => signal.removeEventListener('abort', onAbort));
    }

    const proxyTransport = proxyUrl.protocol === 'https:' ? https : http;
    const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
    const proxyAuth = (proxyUrl.username || proxyUrl.password)
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}`
      : '';
    const reqHeaders = { ...headers };
    if (!reqHeaders['accept-encoding']) reqHeaders['accept-encoding'] = 'gzip, deflate, br';
    if (bodyBuf && !reqHeaders['content-length']) reqHeaders['content-length'] = String(bodyBuf.length);

    const handleIncoming = res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', err => finish(new TypeError(`fetch failed: ${err.message}`, { cause: err })));
      res.on('end', () => {
        try {
          const rawBuf = Buffer.concat(chunks);
          const { bytes, decoded } = decodeBody(rawBuf, res.headers['content-encoding']);
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            const lk = k.toLowerCase();
            if (decoded && (lk === 'content-encoding' || lk === 'content-length' || lk === 'transfer-encoding')) continue;
            if (Array.isArray(v)) {
              for (const item of v) respHeaders.append(k, item);
            } else {
              respHeaders.set(k, String(v));
            }
          }
          const status = res.statusCode || 502;
          const nullBody = status === 204 || status === 205 || status === 304 || method === 'HEAD';
          finish(null, new Response(nullBody ? null : bytes, {
            status,
            statusText: res.statusMessage || '',
            headers: respHeaders,
          }));
        } catch (err) {
          finish(new TypeError(`fetch failed: ${err.message}`, { cause: err }));
        }
      });
    };

    if (targetUrl.protocol === 'http:') {
      const req = proxyTransport.request({
        host: proxyUrl.hostname,
        port: proxyPort,
        method,
        path: targetUrl.href,
        headers: {
          ...reqHeaders,
          host: targetUrl.host,
          ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
        },
      }, handleIncoming);
      cleanupFns.push(() => { if (!req.destroyed) req.destroy(); });
      req.on('error', err => finish(new TypeError(`fetch failed: ${err.message}`, { cause: err })));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
      return;
    }

    const targetPort = Number(targetUrl.port) || 443;
    const authority = `${targetUrl.hostname}:${targetPort}`;
    const connectReq = proxyTransport.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: {
        host: authority,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      },
    });
    cleanupFns.push(() => { if (!connectReq.destroyed) connectReq.destroy(); });
    connectReq.on('error', err => finish(new TypeError(`fetch failed: ${err.message}`, { cause: err })));
    connectReq.on('connect', (connectRes, socket, head) => {
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        finish(new TypeError(`fetch failed: proxy CONNECT status ${connectRes.statusCode}`));
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
      const tlsSocket = tls.connect({
        socket,
        servername: targetUrl.hostname,
      });
      cleanupFns.push(() => { if (!tlsSocket.destroyed) tlsSocket.destroy(); });
      tlsSocket.on('error', err => finish(new TypeError(`fetch failed: ${err.message}`, { cause: err })));
      const innerReq = https.request({
        hostname: targetUrl.hostname,
        port: targetPort,
        method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: { ...reqHeaders, host: targetUrl.host },
        agent: false,
        createConnection: () => tlsSocket,
      }, handleIncoming);
      cleanupFns.push(() => { if (!innerReq.destroyed) innerReq.destroy(); });
      innerReq.on('error', err => finish(new TypeError(`fetch failed: ${err.message}`, { cause: err })));
      if (bodyBuf) innerReq.write(bodyBuf);
      innerReq.end();
    });
    connectReq.end();
  });
}

export function createEnvProxyFetch({ baseFetch = globalThis.fetch, env = process.env } = {}) {
  return async function envProxyFetch(input, init = undefined) {
    const isReq = typeof Request !== 'undefined' && input instanceof Request;
    const rawUrl = isReq ? input.url : (input instanceof URL ? input.href : String(input));
    let currentUrl;
    try {
      currentUrl = new URL(rawUrl);
    } catch {
      return baseFetch(input, init);
    }
    if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
      return baseFetch(input, init);
    }
    const firstProxy = resolveEnvProxyUrl(currentUrl, env);
    if (!firstProxy) return baseFetch(input, init);

    let method = String(init?.method || (isReq ? input.method : 'GET')).toUpperCase();
    let headers = {
      ...(isReq ? normalizeHeaders(input.headers) : {}),
      ...normalizeHeaders(init?.headers),
    };
    let bodyBuf = await toBodyBuffer(init?.body, isReq ? input : null);
    const signal = init?.signal || (isReq ? input.signal : undefined);
    const redirectMode = init?.redirect || (isReq ? input.redirect : 'follow') || 'follow';

    for (let hop = 0; hop <= 5; hop += 1) {
      const proxyUrl = resolveEnvProxyUrl(currentUrl, env);
      if (!proxyUrl) {
        return baseFetch(currentUrl.href, {
          method,
          headers,
          ...(bodyBuf && method !== 'GET' && method !== 'HEAD' ? { body: bodyBuf } : {}),
          ...(signal ? { signal } : {}),
          redirect: redirectMode,
        });
      }
      const res = await singleHopViaProxy({ targetUrl: currentUrl, proxyUrl, method, headers, bodyBuf, signal });
      const loc = res.headers.get('location');
      if (!loc || ![301, 302, 303, 307, 308].includes(res.status) || redirectMode === 'manual') {
        return res;
      }
      if (redirectMode === 'error') {
        throw new TypeError(`fetch failed: unexpected redirect (${res.status})`);
      }
      const nextUrl = new URL(loc, currentUrl);
      if (nextUrl.origin !== currentUrl.origin) {
        delete headers.authorization;
        delete headers.cookie;
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        bodyBuf = null;
        delete headers['content-length'];
        delete headers['content-type'];
      }
      currentUrl = nextUrl;
    }
    throw new TypeError('fetch failed: maximum redirect count exceeded');
  };
}

export function installEnvProxyFetchFallback(env = process.env) {
  if (typeof http.setGlobalProxyFromEnv === 'function') {
    http.setGlobalProxyFromEnv();
    return 'native';
  }
  if (env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy) {
    globalThis.fetch = createEnvProxyFetch({ baseFetch: globalThis.fetch.bind(globalThis), env });
    return 'fallback_fetch';
  }
  return 'none';
}
