'use strict';

/**
 * store-api-node 文件上传/下载路由测试（D4-4 零语义拆分）。
 * 自 smoke.test.js 原样迁出文件下载、上传、点路径寻址、非法 JSON、白名单、CRLF 清洗用例，
 * 用例名与断言逐字未改。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const { MockStore, buildApp } = require('../test-support/helpers');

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
