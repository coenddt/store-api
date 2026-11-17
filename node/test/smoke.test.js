'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const Fastify = require('fastify');

const { storeApiPlugin, filterArchived, parseQueryParams } = require('../src/plugin');

/** 模拟 store 的 $set 点路径写入语义：'images.full' → row.images.full（Mongo $set {'a.b': v} 即嵌套写） */
function applySet(row, path, value) {
  if (path.startsWith('$')) return; // 原生操作符（$inc/$unset 等）本 mock 不模拟
  const keys = path.split('.');
  let cur = row;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (cur[keys[i]] == null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
}

/** mock store：只实现适配器调用面（query/queryOne/insert/update/remove/list/setContext） */
class MockStore {
  constructor() {
    this.rows = new Map();
    this.lastQuery = null;
    this.lastContext = undefined;
    const PermissionError = class PermissionError extends Error { };
    this.PermissionError = PermissionError;
  }

  list() { return ['user', 'userDeleted']; }

  get(name) {
    return name === 'user' ? { name: 'user', fields: { name: { type: 'string' }, age: { type: 'number' }, images: { type: 'object', fields: { full: { type: 'string' } } } } } : null;
  }

  async query(gql, params) {
    this.lastQuery = { gql, params };
    return [...this.rows.values()];
  }

  async queryOne(gql, params) {
    this.lastQuery = { gql, params };
    const id = params && params.c0 && params.c0._id;
    return this.rows.get(id) || null;
  }

  async insert(name, data) {
    const id = data._id || `u${this.rows.size + 1}`;
    const row = { _id: id, ...data };
    this.rows.set(id, row);
    return row;
  }

  async update(name, cond, data) {
    const row = this.rows.get(cond._id);
    if (row) {
      // 模拟 store 的 $set 语义：非操作符键自动包 $set（nodejs-store/src/crud/write.js），
      // 键内点路径由后端寻址（Mongo $set {'a.b': v} 即嵌套写入）。
      for (const [k, v] of Object.entries(data)) applySet(row, k, v);
    }
    return row || null;
  }

  async remove(name, cond) {
    const row = this.rows.get(cond._id) || null;
    this.rows.delete(cond._id);
    return row;
  }

  async setContext(ctx) { this.lastContext = ctx; }

  /** 宿主门面：请求级降级容器（scoped 依赖；mock 不模拟降级事件） */
  async withDegradedScope(fn) {
    return { result: await fn(), status: { degraded: false, events: [] } };
  }
}

async function buildApp(store, extraOpts = {}) {
  const app = Fastify();
  await app.register(storeApiPlugin, { store, prefix: '/api', ...extraOpts });
  await app.ready();
  return app;
}

test('fail-secure 装配守卫：requireContext=true 且无 contextProvider ⇒ 装配期 ERR_SECURE_CONFIG', async () => {
  const store = new MockStore();
  store.requireContext = () => true;
  // 无 contextProvider：装配期拒绝（fail-fast，错误不推迟到运行期）
  await assert.rejects(() => buildApp(store), /ERR_SECURE_CONFIG/);
  // 补配 contextProvider：正常装配
  const app = await buildApp(store, { contextProvider: () => ({ uid: 'u1' }) });
  assert.ok(app);
  // requireContext=false（默认姿态）时无守卫，照常装配
  const open = new MockStore();
  open.requireContext = () => false;
  assert.ok(await buildApp(open));
});

test('归档表过滤：XxxDeleted 且 Xxx 存在时被排除', () => {
  assert.deepEqual(filterArchived(['user', 'userDeleted', 'post', 'logDeleted']), ['user', 'post', 'logDeleted']);
});

test('params 转换矩阵（spec/02-params.md）', () => {
  assert.deepEqual(
    parseQueryParams({ 'p.a': 'true', 'p.b': 'false', 'p.c': 'null', 'p.d': '42', 'p.e': '-1.5', 'p.f': 'abc' }),
    { a: true, b: false, c: null, d: 42, e: -1.5, f: 'abc' }
  );
  assert.deepEqual(parseQueryParams({ 'p.o': '{"age":{"$gte":18}}' }), { o: { age: { $gte: 18 } } });
  // 同名重复出现 → 数组（每元素各自转换）
  assert.deepEqual(parseQueryParams({ 'p.tag': ['a', 'b'] }), { tag: ['a', 'b'] });
});

test('params JSON 非法 → ParamError', () => {
  const { ParamError } = require('../src/params');
  assert.throws(() => parseQueryParams({ 'p.o': '{"age":' }), ParamError);
});

test('CRUD 全链路 + GQL 透传', async () => {
  const store = new MockStore();
  const app = await buildApp(store);

  const created = await app.inject({ method: 'POST', url: '/api/user', payload: { name: 'a', age: 1 } });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().data.name, 'a');
  assert.ok(created.json().data._id);

  const listed = await app.inject({ method: 'GET', url: '/api/user?q=($condition: @c0)&p.c0={"age":{"$gte":18}}' });
  assert.equal(listed.statusCode, 200);
  assert.ok(Array.isArray(listed.json().data));
  // 拼接结果 = 资源名 + q 原样（spec/02-params.md）；带 q 时投影完全由 q 决定
  assert.equal(store.lastQuery.gql, 'user($condition: @c0)');
  assert.deepEqual(store.lastQuery.params, { c0: { age: { $gte: 18 } } });

  const id = created.json().data._id;
  const listedNoQ = await app.inject({ method: 'GET', url: '/api/user' });
  assert.equal(listedNoQ.statusCode, 200);
  assert.equal(store.lastQuery.gql, 'user { name, age, images }'); // 无 q → 适配器生成全字段投影（spec/02）

  const got = await app.inject({ method: 'GET', url: `/api/user/${id}` });
  assert.equal(got.statusCode, 200);
  assert.equal(store.lastQuery.gql, 'user($condition: @c0) { name, age, images }');
  assert.deepEqual(store.lastQuery.params, { c0: { _id: id } });

  const patched = await app.inject({ method: 'PATCH', url: `/api/user/${id}`, payload: { age: 2 } });
  assert.equal(patched.statusCode, 200);
  assert.equal(patched.json().data.age, 2);

  const removed = await app.inject({ method: 'DELETE', url: `/api/user/${id}` });
  assert.equal(removed.statusCode, 200);

  const gone = await app.inject({ method: 'GET', url: `/api/user/${id}` });
  assert.equal(gone.statusCode, 404);
  assert.equal(gone.json().error.code, 'NOT_FOUND');
});

test('错误映射：400/403/401（spec/03-errors.md）', async () => {
  const store = new MockStore();
  const app = await buildApp(store, {
    contextProvider: (req) => {
      if (req.headers['x-user'] === 'denied') {
        const e = new store.PermissionError('权限不足');
        e.code = 'PERMISSION_DENIED';
        throw e;
      }
      if (req.headers['x-user'] === 'broken') throw new Error('token 解析失败');
      return { uid: req.headers['x-user'] || null };
    },
  });

  assert.equal(store.lastContext, undefined);

  const badBody = await app.inject({ method: 'POST', url: '/api/user', payload: [1, 2] });
  assert.equal(badBody.statusCode, 400);
  assert.equal(badBody.json().error.code, 'INVALID_BODY');

  const badParam = await app.inject({ method: 'GET', url: '/api/user?p.c0={"age":' });
  assert.equal(badParam.statusCode, 400);
  assert.equal(badParam.json().error.code, 'INVALID_PARAM');
  assert.ok(badParam.json().error.message.includes('JSON'));

  const denied = await app.inject({ method: 'GET', url: '/api/user', headers: { 'x-user': 'denied' } });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().error.code, 'PERMISSION_DENIED');
  assert.equal(denied.json().error.message, '权限不足');

  const broken = await app.inject({ method: 'GET', url: '/api/user', headers: { 'x-user': 'broken' } });
  assert.equal(broken.statusCode, 401);
  assert.equal(broken.json().error.code, 'CONTEXT_ERROR');
  assert.equal(broken.json().error.message, 'token 解析失败');

  const ok = await app.inject({ method: 'GET', url: '/api/user', headers: { 'x-user': 'u1' } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().error, undefined); // 成功响应不得带 error 字段
  assert.deepEqual(store.lastContext, { uid: 'u1' });
});

test('store 异常透传为 500 且保留 code/message', async () => {
  const store = new MockStore();
  store.query = async () => {
    const e = new Error('连接超时');
    e.code = 'CONN_TIMEOUT';
    throw e;
  };
  const app = await buildApp(store);
  const res = await app.inject({ method: 'GET', url: '/api/user' });
  assert.equal(res.statusCode, 500);
  assert.equal(res.json().error.code, 'CONN_TIMEOUT');
  assert.equal(res.json().error.message, '连接超时');
});

test('x-cache 注记位（B6）：无 provider 恒 BYPASS（含错误响应）；provider=HIT 透传', async () => {
  const store = new MockStore();
  const app = await buildApp(store);

  const ok = await app.inject({ method: 'GET', url: '/api/user' });
  assert.equal(ok.headers['x-cache'], 'BYPASS');

  const missing = await app.inject({ method: 'GET', url: '/api/user/nope' });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.headers['x-cache'], 'BYPASS'); // 错误响应同样带注记

  store.cacheStatus = () => 'HIT';
  const hit = await app.inject({ method: 'GET', url: '/api/user' });
  assert.equal(hit.headers['x-cache'], 'HIT');
});

test('文件下载路由：注入 resolver → 200 + 头；未注入 → 501；记录/字段缺失 → 404', async () => {
  const store = new MockStore();

  // 未注入 fileResolver → 501 FILE_NOT_CONFIGURED（决策 D，原 text/plain 兜底已废止）
  const bare = await buildApp(store);
  const rec = await bare.inject({ method: 'POST', url: '/api/user', payload: { name: 'a', age: 1 } });
  const id = rec.json().data._id;
  store.rows.get(id).file = 'hello';
  const notConfigured = await bare.inject({ method: 'GET', url: `/api/user/${id}/file` });
  assert.equal(notConfigured.statusCode, 501);
  assert.equal(notConfigured.json().error.code, 'FILE_NOT_CONFIGURED');

  // 注入 resolver → 200
  const app = await buildApp(store, {
    fileResolver: async () => ({ body: Buffer.from('hello'), contentType: 'text/plain; charset=utf-8', fileName: `user-${id}` }),
  });
  const file = await app.inject({ method: 'GET', url: `/api/user/${id}/file` });
  assert.equal(file.statusCode, 200);
  assert.equal(file.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(file.headers['content-disposition'], `attachment; filename="user-${id}"`);
  assert.equal(file.body, 'hello');

  const missing = await app.inject({ method: 'GET', url: '/api/user/nope/file' });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'NOT_FOUND');
});

/** 文件下载两失败用例共用前奏：注入 fileResolver 建 app、造一行并填 file（非空才会走到 resolver） */
async function buildFileCase(store, fileResolver) {
  const app = await buildApp(store, { fileResolver });
  const rec = await app.inject({ method: 'POST', url: '/api/user', payload: { name: 'a', age: 1 } });
  const id = rec.json().data._id;
  store.rows.get(id).file = 'sha1x'; // 字段非空才会走到 resolver（字段空是适配层判定的另一条 404）
  return { app, id };
}

test('文件下载路由：资源无任何可读副本 → 404 NOT_FOUND（core 前缀 ERR_RESOURCE_NOT_FOUND:）', async () => {
  const store = new MockStore();
  // core 的 resource open 在「零副本行」时抛带稳定前缀的错误（spec/03 判定顺序第 4 层）
  const { app, id } = await buildFileCase(store, async () => {
    throw new Error('ERR_RESOURCE_NOT_FOUND:资源不存在或无可读副本: sha1x');
  });

  const res = await app.inject({ method: 'GET', url: `/api/user/${id}/file` });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().error.code, 'NOT_FOUND');
  assert.equal(res.json().error.message, '资源不存在或无可读副本: sha1x'); // 前缀已被剥离
});

test('文件下载路由：provider 读取失败（非前缀错误）→ 500 透传，不得伪装成 404', async () => {
  const store = new MockStore();
  const { app, id } = await buildFileCase(store, async () => { throw new Error('io down'); });

  const res = await app.inject({ method: 'GET', url: `/api/user/${id}/file` });
  assert.equal(res.statusCode, 500);
  assert.equal(res.json().error.message, 'io down');
});

test('文件上传路由：注入 uploadResolver → 200 + 回写；未注入 → 501；空体 → 400（spec/01+02+03）', async () => {
  const store = new MockStore();

  // 未注入 uploadResolver → 501 UPLOAD_NOT_CONFIGURED
  const bare = await buildApp(store);
  const created = await bare.inject({ method: 'POST', url: '/api/user', payload: { name: 'a', age: 1 } });
  const id = created.json().data._id;
  const notConfigured = await bare.inject({
    method: 'POST', url: `/api/user/${id}/file`,
    headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('bytes'),
  });
  assert.equal(notConfigured.statusCode, 501);
  assert.equal(notConfigured.json().error.code, 'UPLOAD_NOT_CONFIGURED');

  // 注入 uploadResolver → 200 且字段回写
  const app = await buildApp(store, { uploadResolver: async () => ({ ref: 'sha1abc' }) });
  const ok = await app.inject({
    method: 'POST', url: `/api/user/${id}/file`,
    headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('bytes'),
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().data.file, 'sha1abc');
  assert.equal(store.rows.get(id).file, 'sha1abc');

  // 空体 → 400 EMPTY_BODY
  const empty = await app.inject({
    method: 'POST', url: `/api/user/${id}/file`,
    headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(0),
  });
  assert.equal(empty.statusCode, 400);
  assert.equal(empty.json().error.code, 'EMPTY_BODY');

  // 超限 → 413 UPLOAD_TOO_LARGE（A4；用小 uploadLimit 触发，避免构造 32MB 大包）
  const small = await buildApp(store, { uploadResolver: async () => ({ ref: 'x' }), uploadLimit: 4 });
  const tooLarge = await small.inject({
    method: 'POST', url: `/api/user/${id}/file`,
    headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('bytes'),
  });
  assert.equal(tooLarge.statusCode, 413);
  assert.equal(tooLarge.json().error.code, 'UPLOAD_TOO_LARGE');

  // 记录不存在 → 404
  const missing = await app.inject({
    method: 'POST', url: '/api/user/nope/file',
    headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('bytes'),
  });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'NOT_FOUND');
});

test('上传/下载 field 点路径寻址（spec/02）', async () => {
  const store = new MockStore();
  const created = await buildApp(store).then((a) => a.inject({ method: 'POST', url: '/api/user', payload: { name: 'a', age: 1 } }));
  const id = created.json().data._id;
  store.rows.get(id).images = { full: 'old-ref' };
  const app = await buildApp(store, { uploadResolver: async () => ({ ref: 'new-ref' }) });
  const ok = await app.inject({
    method: 'POST', url: `/api/user/${id}/file?field=images.full`,
    headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('bytes'),
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().data.images.full, 'new-ref');
});

test('非法 JSON / 空 JSON 请求体 → 400 INVALID_BODY（parser 错误映射，spec/03 第 2 层）', async () => {
  const app = await buildApp(new MockStore());

  const invalid = await app.inject({
    method: 'POST', url: '/api/user',
    headers: { 'content-type': 'application/json' }, payload: '{"name":',
  });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().error.code, 'INVALID_BODY');
  assert.ok(invalid.json().error.message); // 原始 parser 文案透传，禁空

  const empty = await app.inject({
    method: 'POST', url: '/api/user',
    headers: { 'content-type': 'application/json' }, payload: '',
  });
  assert.equal(empty.statusCode, 400);
  assert.equal(empty.json().error.code, 'INVALID_BODY');
  assert.ok(empty.json().error.message);
});

test('上传 ?field= 白名单：schema 未声明 / 主键 / 非 string|file ⇒ 400 INVALID_PARAM（决策 S3）', async () => {
  const store = new MockStore();
  const created = await buildApp(store).then((a) => a.inject({ method: 'POST', url: '/api/user', payload: { name: 'a', age: 1 } }));
  const id = created.json().data._id;
  const app = await buildApp(store, { uploadResolver: async () => ({ ref: 'r' }) });

  for (const field of ['ownerId', 'password', '_id', 'age', '__proto__', 'images.nope']) {
    const res = await app.inject({
      method: 'POST', url: `/api/user/${id}/file?field=${encodeURIComponent(field)}`,
      headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('bytes'),
    });
    assert.equal(res.statusCode, 400, field);
    assert.equal(res.json().error.code, 'INVALID_PARAM', field);
    assert.ok(res.json().error.message.includes('白名单'), field); // 明确 message
  }

  // 白名单内（含 object 下钻）仍可写
  const ok = await app.inject({
    method: 'POST', url: `/api/user/${id}/file?field=images.full`,
    headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('bytes'),
  });
  assert.equal(ok.statusCode, 200);
});

test('下载 fileName 含 CR/LF ⇒ 清洗，200 且不拆分响应头', async () => {
  const store = new MockStore();
  store.rows.set('u1', { _id: 'u1', name: 'a', file: 'ref' });
  const app = await buildApp(store, {
    fileResolver: async () => ({ fileName: 'a\r\nX-Injected: 1', body: Buffer.from('x'), contentType: 'text/plain' }),
  });
  const r = await app.inject({ method: 'GET', url: '/api/user/u1/file' });
  assert.equal(r.statusCode, 200); // 改前：500 ERR_INVALID_CHAR
  assert.equal(r.headers['x-injected'], undefined);
  assert.ok(!/[\r\n]/.test(r.headers['content-disposition']));
  assert.ok(r.headers['content-disposition'].includes('X-Injected: 1'));
});

// ── R2-04：policyProvider 请求入口作用域化（与 py tests/test_smoke.py 同构，双端 parity）──

const PEER_SKIP_MSG = '[环境依赖] nodejs-store(optional peer) 不可解析：CI 无宿主包，policyProvider 流程本地验证';

/**
 * policyProvider 流程两用例共用的视图桩装配：探测 optional peer 的 currentView
 * （宿主不可解析返回 null，调用方据此 t.skip）；store 带 baseView 视图，
 * query 桩按 viewHandler(view, store) 判定——返回非 undefined 即短路，否则回退全表。
 */
async function buildPolicyHarness(viewHandler) {
  let currentView;
  try {
    currentView = require('nodejs-store').currentView;
  } catch {
    return null;
  }
  const store = new MockStore();
  store.baseView = () => ({ withPolicy: (o) => ({ overrides: o }) });
  store.query = async () => {
    const view = currentView();
    const handled = viewHandler(view, store);
    if (handled !== undefined) return handled;
    return [...store.rows.values()];
  };
  return store;
}

test('policyProvider 装配守卫 + requireContext 覆盖：无 ctx 请求 → no_context(403)；返回 null → 行为同现状', async (t) => {
  // policyProvider 流程依赖宿主 nodejs-store 的 withScope 作用域原语（optional peer，CI 不安装）；
  // 宿主不可解析 ⇒ 显式 skip（与 e2e.real.test.js 同惯例，本地 workspace 仍全量验证）
  const store = await buildPolicyHarness((view, st) => {
    // 作用域感知的 query（模拟宿主 fail-secure：视图要求 ctx 且当前 ctx 缺失 ⇒ NoContext）
    if (view && view.overrides && view.overrides.requireContext && st.lastContext == null) {
      const e = new Error('ERR_NO_CONTEXT:上下文缺失');
      e.code = 'no_context';
      throw e;
    }
  });
  if (!store) return t.skip(PEER_SKIP_MSG);

  // 装配守卫：宿主未导出 baseView() 时注入 policyProvider ⇒ 装配期显式失败（fail-fast，禁静默降级）
  const legacy = new MockStore();
  await assert.rejects(
    () => buildApp(legacy, { policyProvider: () => null }),
    /ERR_POLICY_PROVIDER_CONFIG/,
  );

  // ① 注入 requireContext 覆盖：未配 contextProvider（policyProvider 收到 null）→ 403 no_context
  let seenCtx = 'unset';
  const app = await buildApp(store, {
    policyProvider: (ctx) => { seenCtx = ctx; return { requireContext: true }; },
  });
  const denied = await app.inject({ method: 'GET', url: '/api/user' });
  assert.equal(seenCtx, null); // policyProvider 入参 = 已解析 ctx（无 contextProvider ⇒ null）
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().error.code, 'no_context');

  // ② 注入返回 null ⇒ 无视图作用域（currentView() 回退 base）→ 行为同现状
  const lax = await buildApp(store, { policyProvider: () => null });
  const ok = await lax.inject({ method: 'GET', url: '/api/user' });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().error, undefined);
});

test('policyProvider：profile 覆盖经视图生效（查询面可观察）；ctx 复用自 contextProvider（禁二次调用）', async (t) => {
  const store = await buildPolicyHarness((view) => {
    // 档位判决可观察面：text2query 档视图下输出收缩（模拟 core 判决差异经宿主查询面可见）
    if (view && view.overrides && view.overrides.profile === 'text2query') {
      return [{ _id: 'r1', name: 'redacted' }];
    }
  });
  if (!store) return t.skip(PEER_SKIP_MSG);
  let ctxCalls = 0;
  const app = await buildApp(store, {
    contextProvider: () => { ctxCalls += 1; return { uid: 'u9' }; },
    policyProvider: (ctx) => (ctx && ctx.uid === 'u9' ? { profile: 'text2query' } : null),
  });
  await app.inject({ method: 'POST', url: '/api/user', payload: { name: 'a', age: 1 } });
  const res = await app.inject({ method: 'GET', url: '/api/user' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().data, [{ _id: 'r1', name: 'redacted' }]);
  // 两个请求各解析一次 contextProvider（onRequest 已解析值存 req 复用，禁二次调用）
  assert.equal(ctxCalls, 2);
});
