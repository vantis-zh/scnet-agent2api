// test-llmapi-preflight.mjs — 离线验证 LLMAPI 通用资源包预检、模型专属额度优先与上游 434 归类（不依赖真实管理面会话）
// 用法：node test-llmapi-preflight.mjs [partial|zero|quota434|dedicated_zero] [wasm 路径]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MODE = process.argv[2] || 'partial';
const ZERO = MODE === 'zero';
const QUOTA434 = MODE === 'quota434';
const DED_ZERO = MODE === 'dedicated_zero';
const wasmPath = process.argv[3] || path.join('dist', 'scnet.wasm');
const wasmBytes = fs.readFileSync(wasmPath);
const now = Date.now();
const DAY = 24 * 3600_000;
const list = [
  { resourceId: 'GLM-5.3-Flash', purchaseCount: 100_000_000, balance: 100_000_000, status: 'enable', expireTime: now + 30 * DAY },
  { resourceId: 'SCNet-Max', purchaseCount: 30_000_000, balance: DED_ZERO ? 0 : 30_000_000, status: 'enable', expireTime: now + 30 * DAY },
  { resourceId: 'LLMAPI', purchaseCount: 10_000_000, balance: (QUOTA434 || DED_ZERO) ? 10_000_000 : (ZERO ? 0 : 10_000_000), status: 'enable', expireTime: now + 30 * DAY },
];
const account = {
  id: 'acc-test', provider: 'scnet', identity: 'scnet-test', name: '测试账号',
  public: { name: '测试账号' },
  secret: { access_token: 'test-token', account_id: 'acc-1', api_key: 'sk-test', login_kind: 'password', refreshedAt: now, cookies: {} },
};
const stateStore = new Map();
const streams = new Map();
let httpSeq = 0;
let chatCalls = 0;

function hostDispatch(method, params) {
  switch (method) {
    case 'clock.now': return Date.now();
    case 'account.get': return account;
    case 'account.update': account.secret = params.secret; account.public = params.public; return { updated: true };
    case 'catalog.get': return {};
    case 'lock.acquire': return 'lock-1';
    case 'lock.release': return {};
    case 'random.bytes': return crypto.randomBytes(params.length).toString('base64');
    case 'state.get': {
      const e = stateStore.get(`${params.scope}:${params.key}`);
      return { revision: e?.revision || 0, schema: params.schema || 1, value: e?.value ?? null, compatible: true };
    }
    case 'state.compare_exchange': {
      const k = `${params.scope}:${params.key}`;
      const rev = stateStore.get(k)?.revision || 0;
      if (rev !== params.revision) return { updated: false };
      stateStore.set(k, { revision: rev + 1, value: params.value });
      return { updated: true };
    }
    case 'http.open': {
      const url = String(params.url || '');
      let status = 200;
      let body;
      if (url.includes('/resource/list/statistics')) {
        body = Buffer.from(JSON.stringify({ code: 0, data: { records: list, total: list.length, pages: 1, totalBalance: '0', totalPurchaseCount: '0', totalUsed: '0' } }), 'utf8');
      } else if (url.endsWith('/chat/completions')) {
        chatCalls++;
        if (QUOTA434) {
          status = 434;
          body = Buffer.from(JSON.stringify({ error: { message: 'The free quota for this model has been exhausted or expired, and calls have been stopped. (request_id: mock-434)', code: '434' } }), 'utf8');
        } else {
          status = 404;
          body = Buffer.from(JSON.stringify({ error: { message: 'mock upstream 404' } }), 'utf8');
        }
      } else {
        status = 404;
        body = Buffer.from('{}', 'utf8');
      }
      const id = 'h' + (++httpSeq);
      streams.set(id, { body, offset: 0 });
      return { status, headers: { 'content-type': 'application/json' }, id };
    }
    case 'http.read': {
      const s = streams.get(params.id);
      if (!s || s.offset >= s.body.length) return { done: true };
      const chunk = s.body.subarray(s.offset, s.offset + 65536);
      s.offset += chunk.length;
      return { done: false, data: chunk.toString('base64') };
    }
    case 'http.close': streams.delete(params.id); return {};
    default: return {};
  }
}

let instance, pending = null;
const imports = {
  agent2api: {
    call(ptr, len) {
      const req = JSON.parse(Buffer.from(instance.exports.memory.buffer, ptr, len).toString('utf8'));
      let reply;
      try { reply = { result: hostDispatch(req.method, req.params) }; }
      catch (e) { reply = { error: typeof e === 'object' && e.message ? e : { message: String(e) } }; }
      pending = Buffer.from(JSON.stringify(reply));
      return pending.length;
    },
    read(ptr, cap) {
      new Uint8Array(instance.exports.memory.buffer, ptr, cap).set(pending.subarray(0, cap));
      return pending.length;
    },
  },
};
const mod = await WebAssembly.instantiate(wasmBytes, imports);
instance = mod.instance;

function callPlugin(method, params) {
  const bytes = Buffer.from(JSON.stringify({ method, params }));
  const ptr = instance.exports.a2a_alloc(bytes.length);
  new Uint8Array(instance.exports.memory.buffer, ptr, bytes.length).set(bytes);
  const ret = instance.exports.a2a_call(ptr, bytes.length);
  const len = Number(ret >> 32n), outPtr = Number(ret & 0xffffffffn);
  const reply = JSON.parse(Buffer.from(instance.exports.memory.buffer, outPtr, len).toString('utf8'));
  if (reply.error) throw new Error(`[${method}] ${reply.error.message} (${reply.error.code || '-'})`);
  return reply.result;
}

const usage = callPlugin('usage.query', {});
const llmapi = (usage.windows || []).find((w) => w.key === 'LLMAPI');
if (!llmapi) throw new Error('usage.windows 缺少 LLMAPI 通用资源包窗口');
if (!/通用资源包/.test(llmapi.label || '')) throw new Error('LLMAPI 窗口文案未标注通用资源包: ' + llmapi.label);
console.log('[usage] LLMAPI 窗口:', llmapi.label, '| remaining:', llmapi.remaining);

let error = null;
const callModel = (QUOTA434 || DED_ZERO) ? 'SCNet-Max' : 'DeepSeek-V4.1-Flash-261214';
try {
  callPlugin('conversation', { body: { model: callModel, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 } });
} catch (e) { error = e.message; }

if (DED_ZERO) {
  if (chatCalls !== 0) throw new Error('SCNet-Max 专属免费额度为 0 时仍下发了上游请求');
  if (!/quota_exhausted/.test(error || '')) throw new Error('应命中 quota_exhausted 预检，实际: ' + error);
  if (!/专属免费额度已用尽/.test(error || '')) throw new Error('预检错误应指明专属免费额度已用尽: ' + error);
  if (!/通用资源包/.test(error || '')) throw new Error('预检错误应说明通用资源包不覆盖专属免费额度: ' + error);
  console.log('[PASS] SCNet-Max 专属免费额度为 0 时即使 LLMAPI 有余额也本地拦截，不下发上游');
} else if (QUOTA434) {
  if (chatCalls !== 1) throw new Error('SCNet-Max 额度用尽时应下发上游一次并收到 434: ' + error);
  if (!/quota_exhausted/.test(error || '')) throw new Error('HTTP 434 应归类为 quota_exhausted，实际: ' + error);
  if (/upstream_error/.test(error || '')) throw new Error('HTTP 434 不应再归类为 upstream_error: ' + error);
  if (!/免费额度已用尽/.test(error || '')) throw new Error('434 错误应附带中文额度提示: ' + error);
  if (!/超额后付费/.test(error || '')) throw new Error('434 错误应提示可开启超额后付费: ' + error);
  console.log('[PASS] 上游 HTTP 434 归类为 quota_exhausted（402），不再当 502 upstream_error 重试');
} else if (ZERO) {
  if (chatCalls !== 0) throw new Error('LLMAPI 余额为 0 时仍下发了上游请求');
  if (!/quota_exhausted/.test(error || '')) throw new Error('应命中 quota_exhausted 预检，实际: ' + error);
  if (!/通用资源包/.test(error || '')) throw new Error('预检错误未提及通用资源包: ' + error);
  console.log('[PASS] LLMAPI=0 时 DeepSeek-V4.1-Flash-261214 被预检拦截，错误提及通用资源包已用尽');
} else {
  if (chatCalls !== 1) throw new Error('LLMAPI 有余额时 DeepSeek-V4.1-Flash-261214 被预检阻断: ' + error);
  if (/quota_exhausted/.test(error || '')) throw new Error('不应返回 quota_exhausted: ' + error);
  console.log('[PASS] LLMAPI>0 时 DeepSeek-V4.1-Flash-261214 已通过预检并下发上游（mock 404 为预期上游响应）');
}

const controls = hostDispatch('http.open', { url: 'https://example.invalid/never' });
if (controls.status !== 404) throw new Error('mock 异常');
