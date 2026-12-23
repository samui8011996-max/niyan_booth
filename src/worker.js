// 入口:/pos 走結帳 API(src/pos.js),其他網址回 public/ 裡的網頁
import { onRequestPost, onRequestOptions } from './pos.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/pos') {
      if (request.method === 'POST') return onRequestPost({ request, env });
      if (request.method === 'OPTIONS') return onRequestOptions();
      return new Response('Method Not Allowed', { status: 405 });
    }
    return env.ASSETS.fetch(request);
  },
};
