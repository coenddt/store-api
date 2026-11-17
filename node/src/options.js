'use strict';

/**
 * 插件选项解析与装配守卫（D4-4 零语义拆分自 plugin.js）。
 *
 * optional peer 加载（nodejs-store 的 PermissionError / withScope）、选项解构与默认值、
 * fail-secure 与 policyProvider 两个装配期守卫。全部纯装配期逻辑，无请求期副作用。
 */

/** nodejs-store 是 optional peer：仅在未显式传入 errors.PermissionError 时才加载 */
function requirePermissionError() {
  try {
    return require('nodejs-store').PermissionError;
  } catch {
    /** @type {Error & { code?: string }} */
    const err = new Error(
      'store-api-node 需要 PermissionError 类：安装 nodejs-store，或在插件选项传 errors.PermissionError'
    );
    err.code = 'DEPENDENCY_MISSING';
    throw err;
  }
}

/** withScope 作用域原语来源（nodejs-store optional peer；仅注入 policyProvider 时才加载） */
function requireWithScope() {
  try {
    return require('nodejs-store').withScope;
  } catch {
    /** @type {Error & { code?: string }} */
    const err = new Error('注入 policyProvider 需要 nodejs-store 的 withScope 作用域原语（optional peer）');
    err.code = 'DEPENDENCY_MISSING';
    throw err;
  }
}

/** 核心选项（store 必填；默认值与解构默认同语义） */
function resolveCoreOpts(opts) {
  const {
    store,
    idField = '_id',
    contextProvider = null,
    policyProvider = null,
    resources = null,
    errors = null,
  } = opts;
  if (!store) throw new Error('storeApiPlugin 需要 opts.store（nodejs-store 的 store 实例）');
  return { store, idField, contextProvider, policyProvider, resources, errors };
}

/** 文件/上传选项（默认值与解构默认同语义） */
function resolveFileOpts(opts) {
  const {
    fileField = 'file',
    fileResolver = null,
    uploadResolver = null,
    uploadLimit = 32 * 1024 * 1024,
  } = opts;
  return { fileField, fileResolver, uploadResolver, uploadLimit };
}

/** 插件选项解构 + 必填守卫（顺序同原装配：store → fail-secure → policy） */
function resolvePluginOpts(opts) {
  return { ...resolveCoreOpts(opts), ...resolveFileOpts(opts) };
}

// fail-secure 装配守卫：宿主已开启上下文强制却未配 contextProvider 时，装配期即拒绝
// （fail-fast）。否则服务能启动、每个请求却在运行期以 ERR_NO_CONTEXT 失败——
// 配置错误被推迟成运行时事故（no-error-masking：不允许静默带错运行）。
/** fail-secure 装配守卫：已开 requireContext 却无 contextProvider ⇒ 装配期 ERR_SECURE_CONFIG */
function assertSecureConfig(store, contextProvider) {
  if (typeof store.requireContext !== 'function' || !store.requireContext() || contextProvider) return;
  throw new Error(
    'ERR_SECURE_CONFIG: 宿主已开启上下文强制（fail-secure）但未配置 contextProvider；'
    + '请注入从请求解析身份的 contextProvider（spec/04-context.md），'
    + '无需鉴权的内部服务请显式 store.setRequireContext(false) 后再装配',
  );
}

// R2-04 §7：policyProvider 注入时宿主必须经门面导出 base 引用（store.baseView()）；
// 皮侧禁自持 Registry（A-2 否决路线），缺能力即装配期显式失败（fail-fast，禁静默降级）。
/** policyProvider 装配守卫：宿主须提供 store.baseView()，缺失即 fail-fast（R2-04 §7） */
function assertPolicyConfig(policyProvider, store) {
  if (!policyProvider || typeof store.baseView === 'function') return;
  throw new Error(
    'ERR_POLICY_PROVIDER_CONFIG: 注入 policyProvider 需要宿主 store.baseView()（nodejs-store 提供）；'
    + '皮侧禁自持 Registry 派生视图（R2-04 §7）',
  );
}

module.exports = {
  requirePermissionError,
  requireWithScope,
  resolveCoreOpts,
  resolveFileOpts,
  resolvePluginOpts,
  assertSecureConfig,
  assertPolicyConfig,
};
