'use strict';

/**
 * conformance runner：直接消费 ../../conformance/cases/*.json 执行并断言 HTTP 行为。
 * 与 py / go / rust 端同一份用例（conformance/README.md：语义变更必须先改 spec，
 * 再各端实现，再补这里的用例——四端不一致即为缺陷）。
 *
 * v1：用例 JSON 由 runner 直接加载执行（此前 cases/*.json 仅 go / rust 消费，
 * node / py 靠各自 smoke 手工对齐，语义漂移无法被用例资产本身拦住）。
 * 装配仍是 mock store（与 smoke 同一桩），故 dataKeys 只断言键存在、不比对值。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { MockStore, buildApp } = require('../test-support/helpers');

const CASES_DIR = path.join(__dirname, '..', '..', 'conformance', 'cases');

/**
 * GQL 完整性校验：core 对未闭合的 `(` 抛 `ERR_GQL_PARSE`。
 * mock 只承担这条最小宿主语义——适配层不解析 q（spec/02），故非法 GQL 的 400
 * 只能由 store 侧产生；缺了它，node 端会把 core 的拒绝静默成 200。
 */
function assertGqlBalanced(gql) {
  let depth = 0;
  for (const ch of gql) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth < 0) break;
  }
  if (depth !== 0) throw new Error(`ERR_GQL_PARSE:意外的 token（括号不平衡）: ${gql}`);
}

/** conformance 专用 mock store：在 smoke 桩上补 core 的最小 GQL 完整性语义 */
class ConformanceStore extends MockStore {
  async query(gql, params) {
    assertGqlBalanced(gql);
    return super.query(gql, params);
  }
}

/** 用例级 mock resolver（conformance/README.md 的 opts 契约；未声明档位保持未注入 ⇒ 501） */
function resolversFor(opts = {}) {
  const extra = {};
  if ((opts.fileResolver || opts.fileResolverNotFound) && !opts.noFileResolver) {
    extra.fileResolver = async () => {
      if (opts.fileResolverNotFound) {
        // core 的 resource open 在「零副本」时抛带稳定前缀的错误（spec/03 判定顺序第 4 层）
        throw new Error('ERR_RESOURCE_NOT_FOUND:资源不存在或无可读副本');
      }
      return {
        body: Buffer.from('mock-bytes'),
        contentType: 'text/plain; charset=utf-8',
        fileName: 'mock',
      };
    };
  }
  if (opts.uploadResolver && !opts.noUploadResolver) {
    extra.uploadResolver = async () => ({ ref: 'ref://mock' });
  }
  return extra;
}

/** 步骤体 → fastify inject payload：`raw:<bytes>` 是原始字节体约定；空 `raw:` ⇒ 零长 Buffer（空体档） */
function payloadOf(step) {
  const body = step.body;
  if (body === undefined) return {};
  if (typeof body === 'string' && body.startsWith('raw:')) {
    const raw = body.slice(4);
    return { payload: raw === '' ? Buffer.alloc(0) : raw };
  }
  return { payload: body };
}

/** 响应体 → JSON（仅 content-type 为 JSON 时解析；文件下载等二进制体返回 null） */
function jsonOf(res) {
  const ct = String(res.headers['content-type'] || '');
  if (!ct.includes('json')) return null;
  return res.body === '' ? null : res.json();
}

/** 单步三断言：status → error.code → dataKeys（spec/03 错误形态；顺序与 go runner 一致） */
function assertStep(step, res, index) {
  const exp = step.expect || {};
  const body = jsonOf(res);
  const where = `step ${index} ${step.method} ${step.path}`;
  assert.strictEqual(res.statusCode, exp.status, `${where} status（响应: ${res.body}）`);
  if (exp.errorCode) {
    assert.ok(body && body.error, `${where} 缺 error 对象（响应: ${res.body}）`);
    assert.strictEqual(body.error.code, exp.errorCode, `${where} error.code（响应: ${res.body}）`);
  }
  if (exp.dataKeys && exp.dataKeys.length) {
    assert.ok(body && body.data && typeof body.data === 'object', `${where} 缺 data 对象（响应: ${res.body}）`);
    for (const k of exp.dataKeys) {
      assert.ok(k in body.data, `${where} data 缺键 ${k}（响应: ${res.body}）`);
    }
  }
}

/** 跑一份用例：{id} 以最近创建的 _id 替换（go / rust runner 同语义） */
async function runCase(c) {
  const store = new ConformanceStore();
  const app = await buildApp(store, resolversFor(c.opts));
  let createdId = '';
  try {
    for (let i = 0; i < c.steps.length; i += 1) {
      const step = c.steps[i];
      const url = step.path.replace(/\{id\}/g, createdId);
      const res = await app.inject({
        method: step.method,
        url,
        headers: step.headers,
        ...payloadOf(step),
      });
      assertStep({ ...step, path: url }, res, i);
      const body = jsonOf(res);
      if (body && body.data && typeof body.data._id === 'string' && body.data._id !== '') {
        createdId = body.data._id; // useCreatedId 步骤的占位替换源
      }
    }
  } finally {
    await app.close();
  }
}

const caseFiles = fs.readdirSync(CASES_DIR).filter((f) => f.endsWith('.json')).sort();

assert.ok(caseFiles.length > 0, `conformance 用例目录为空: ${CASES_DIR}`);

for (const file of caseFiles) {
  test(`conformance ${file}`, async () => {
    const c = JSON.parse(fs.readFileSync(path.join(CASES_DIR, file), 'utf8'));
    await runCase(c);
  });
}
