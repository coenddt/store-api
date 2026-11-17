'use strict';

/**
 * store-api-node 测试共用桩（D4-4 零语义拆分）。
 * 自 smoke.test.js 原样迁出 applySet / MockStore / buildApp，桩体逐字未改。
 */

const Fastify = require('fastify');
const { storeApiPlugin } = require('../src/plugin');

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

module.exports = { MockStore, buildApp };
