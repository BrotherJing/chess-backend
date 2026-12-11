import { ApiError, requireThat } from './input';

export interface WeChatIdentity {
  identify(code: string): Promise<string>;
  checkText(openid: string, text: string, scene: 1 | 3): Promise<void>;
}

export function wechatIdentity(appId: string, secret: string, request: typeof fetch = fetch): WeChatIdentity {
  const endpoint = 'https://api.weixin.qq.com';
  let cached: { token: string; expires: number } | undefined;
  let refreshing: Promise<string> | undefined;
  async function json(url: URL, init?: RequestInit): Promise<Record<string, unknown>> {
    try {
      const response = await request(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(7000) });
      if (!response.ok) throw new Error('upstream HTTP error');
      const body: unknown = await response.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('upstream response format');
      return body as Record<string, unknown>;
    } catch {
      throw new ApiError(502, 'WECHAT_UNAVAILABLE', '微信服务暂时不可用，请稍后再试');
    }
  }
  function withCredentials(path: string, params: Record<string, string>): URL {
    const url = new URL(path, endpoint);
    url.search = new URLSearchParams({ appid: appId, secret, ...params }).toString();
    return url;
  }
  async function token(): Promise<string> {
    if (cached && Date.now() < cached.expires) return cached.token;
    refreshing ??= (async () => {
      const body = await json(withCredentials('/cgi-bin/token', { grant_type: 'client_credential' }));
      requireThat(typeof body.access_token === 'string' && typeof body.expires_in === 'number' && body.expires_in > 60,
        502, 'WECHAT_UNAVAILABLE', '内容审核暂时不可用');
      cached = { token: body.access_token, expires: Date.now() + (body.expires_in - 60) * 1000 };
      return cached.token;
    })().finally(() => { refreshing = undefined; });
    return refreshing;
  }
  return {
    async identify(code) {
      const body = await json(withCredentials('/sns/jscode2session', { js_code: code, grant_type: 'authorization_code' }));
      requireThat(!body.errcode && typeof body.openid === 'string' && body.openid.length > 0 && body.openid.length < 128,
        body.errcode === 40029 || body.errcode === 40163 ? 401 : 502, 'WECHAT_LOGIN_FAILED', '微信身份识别失败，请重新进入');
      return body.openid;
    },
    async checkText(openid, content, scene) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const access = await token();
        const url = new URL('/wxa/msg_sec_check', endpoint);
        url.searchParams.set('access_token', access);
        const body = await json(url, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ openid, content, scene, version: 2 }),
        });
        if (body.errcode === 40001 || body.errcode === 42001) {
          if (cached?.token === access) cached = undefined;
          continue;
        }
        const suggestion = (body.result as { suggest?: unknown } | undefined)?.suggest;
        requireThat(body.errcode === 0 && typeof suggestion === 'string', 502, 'WECHAT_UNAVAILABLE', '内容审核暂时不可用');
        requireThat(suggestion === 'pass', 422, 'TEXT_REJECTED', '内容未通过审核，请修改后再提交');
        return;
      }
      throw new ApiError(502, 'WECHAT_UNAVAILABLE', '内容审核暂时不可用');
    },
  };
}
