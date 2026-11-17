'use strict';

/**
 * store-api-node policyProvider 请求入口作用域化测试（D4-4 零语义拆分）。
 * 自 smoke.test.js 原样迁出 R2-04 两用例与 buildPolicyHarness 桩，用例名与断言逐字未改。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const { MockStore, buildApp } = require('../test-support/helpers');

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
