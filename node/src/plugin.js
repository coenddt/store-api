'use strict';

/**
 * store-api-node — Fastify 适配器：为已注册 schema 自动生成 RESTful 路由。
 * 路由/参数/错误/上下文语义全部以 spec/*.md 为唯一依据（双端 parity，改动先改 spec）。
 */

const { parseQueryParams, ParamError } = require('./params');
const {
  mapError, errorPayload, invalidBody, notFound,
  emptyBody, tooLarge, uploadNotConfigured, fileNotConfigured,
} = require('./errors');

const ARCHIVE_SUFFIX = 'Deleted';

// 上传字段白名单：主键与原型污染向量不得作为写入路径（spec/02 `field`）。
const FORBIDDEN_FIELD_SEGMENTS = new Set(['_id', '__proto__', 'constructor', 'prototype']);

/**
 * 归档表过滤（spec/01-routing.md）：`XxxDeleted` 且 `Xxx` 也在列表中 ⇒ 视为归档表。
 * @param {string[]} names
 */
function filterArchived(names) {
  const set = new Set(names);
  return names.filter((n) => !(n.endsWith(ARCHIVE_SUFFIX) && set.has(n.slice(0, -ARCHIVE_SUFFIX.length))));
}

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

// 点路径取字段（决策 C）：'images.full' → rec.images.full；任一段缺失 → undefined
/** 点路径取字段（'images.full' → rec.images.full；任一段缺失 → undefined） */
function pickField(rec, fieldPath, fileField) {
  if (rec == null) return undefined;
  if (!fieldPath) return rec[fileField];
  return fieldPath.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), rec);
}

// 请求级字段路径：?field= 优先，缺省回落插件级 fileField（spec/02-params.md）。
// 上传（写）必须命中 schema 白名单；下载（读）不限制（决策 S3）。
/** 请求级字段路径：?field= 优先、缺省回落插件级 fileField；写路径校验白名单（决策 S3） */
function fieldPathOf(req, allowed, fileField) {
  const f = req.query && req.query.field;
  if (!(typeof f === 'string' && f !== '')) return fileField;
  if (allowed && !allowed.has(f)) {
    /** @type {Error & { code?: string }} */
    const err = new Error(
      `field 不在可写字段白名单: ${f}；允许: ${[...allowed].sort().join(', ') || '(无)'}`,
    );
    err.code = 'INVALID_PARAM';
    throw err;
  }
  return f;
}

// 上传字节体（parser 已缓冲为 Buffer；非 Buffer / 空 → 400 EMPTY_BODY；超限 → 413 UPLOAD_TOO_LARGE）
/** 上传字节体守卫：非 Buffer / 空 → EMPTY_BODY；超限 → UPLOAD_TOO_LARGE */
function requireUploadBody(req, uploadLimit) {
  const bytes = Buffer.isBuffer(req.body) ? req.body : null;
  if (!bytes || bytes.length === 0) throw emptyBody(`上传请求体为空: ${req.method} ${req.url}`);
  if (bytes.length > uploadLimit) throw tooLarge(`上传字节体 ${bytes.length} 字节超过上限 ${uploadLimit}`);
  return bytes;
}

/** JSON 请求体守卫（非对象 / 数组 → INVALID_BODY） */
function requireBody(body) {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalidBody('请求体必须是 JSON 对象');
  }
  return body;
}

/**
 * 从 store 元数据生成显式投影串（` { f1, f2 }`）。
 * store.get(name) 缺失 / fields 为空 → 空串（无投影，data 仅 _id——上游 schema 定义不完整的显式后果）。
 */
function schemaFields(store, name) {
  const meta = typeof store.get === 'function' ? store.get(name) : null;
  return (meta && meta.fields) || {};
}

/** fields 键集合 → 显式投影串「 { f1, f2 }」；空 → 空串（只回 _id） */
function schemaProjectionFrom(fields) {
  const keys = Object.keys(fields);
  return keys.length ? ` { ${keys.join(', ')} }` : '';
}

/** 段名合法性：`$` 前缀与原型污染/主键段一律排除（spec/02 `field`，决策 S3） */
function isWritableSegment(key) {
  return !key.startsWith('$') && !FORBIDDEN_FIELD_SEGMENTS.has(key);
}

/** 叶子可写性：只允许标量 `string` / `file` 字段 */
function isWritableLeaf(defn) {
  const type = typeof defn === 'string' ? defn : defn && defn.type;
  return type === 'string' || type === 'file';
}

/** 下钻子字段树（非对象 / 无 fields / fields 非对象 ⇒ null） */
function nestedFieldsOf(defn) {
  if (!defn || typeof defn !== 'object') return null;
  const nested = defn.fields;
  return nested && typeof nested === 'object' ? nested : null;
}

/**
 * 由 schema 字段树生成可写点路径白名单。`object` 字段下钻为 `a.b`。
 */
function allowedFieldPaths(fields, prefix = '') {
  const out = [];
  for (const [key, defn] of Object.entries(fields || {})) {
    if (!isWritableSegment(key)) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    const nested = nestedFieldsOf(defn);
    if (nested) {
      out.push(...allowedFieldPaths(nested, path));
      continue;
    }
    if (isWritableLeaf(defn)) out.push(path);
  }
  return out;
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

// R2-04 §4.1 请求入口作用域化（可选注入）：policyProvider(ctx) → overrides →
// base.withPolicy(overrides) 派生视图 → withScope({ view }) 执行既有 handler。
// 未注入走原路径（A7 逐字节一致）；provider 抛错原样冒泡至单一错误出口（禁吞）。
/** 请求入口作用域化：policyProvider → withPolicy 派生视图 → withScope 执行 handler */
function makeScoped(runtime) {
  const { store, policyProvider, withScopeFn } = runtime;
  return (handler) => async (req, reply) => {
    /** 单请求执行体：无 policyProvider 走原路径，否则派生视图后进作用域（A7 逐字节一致） */
    const run = () => {
      if (!policyProvider) return handler(req, reply);
      const overrides = policyProvider(req.storeCtx ?? null);
      const view = overrides ? store.baseView().withPolicy(overrides) : null;
      return withScopeFn(view ? { view } : null, () => handler(req, reply));
    };
    // 请求级降级容器：handler 内 query/降级事件写入本容器，退出前快照供 onSend 读取
    const { result, status } = await store.withDegradedScope(run);
    req.storeDegraded = status;
    return result;
  };
}

// 决策 B'：字节体解析归皮。注册 application/octet-stream 缓冲 parser（实例级副作用，spec/00-overview 已注明）。
// 必须**无条件**注册：否则未注入 uploadResolver 时 octet-stream 请求会在 parser 阶段被 Fastify 拒（415），
// 永远到不了 handler，无法按 spec/03 判定顺序第 1 层返回 501 UPLOAD_NOT_CONFIGURED（A5）。
// 同实例重复注册同类型 Fastify 会抛，故用 hasContentTypeParser 兜一层。
/** 注册 octet-stream 缓冲 parser（无条件 + 幂等，保证未注入 uploadResolver 时能到 501 判定层） */
function registerOctetParser(fastify, uploadLimit) {
  if (fastify.hasContentTypeParser('application/octet-stream')) return;
  fastify.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: uploadLimit },
    (req, body, done) => done(null, body),
  );
}

/** onRequest 钩子：解析身份并 setContext（PermissionError → 403，其余 → 401 CONTEXT_ERROR） */
function attachContextHook(fastify, runtime) {
  const { store, contextProvider, PermissionErrorClass } = runtime;
  fastify.addHook('onRequest', async (req) => {
    let ctx;
    try {
      ctx = await contextProvider(req);
    } catch (e) {
      // spec/04-context.md：PermissionError ⇒ 403（RBAC 拒绝）；其余 ⇒ 401 CONTEXT_ERROR，message 原样透传
      if (e instanceof PermissionErrorClass) throw e;
      /** @type {Error & { code?: string }} */
      const err = new Error(e && e.message ? e.message : null);
      err.code = 'CONTEXT_ERROR';
      throw err;
    }
    // spec/04：返回 null/undefined 时同样显式注入空上下文（store.setContext(null) 语义为清除，
    // 有状态持有的运行时禁止残留上一请求上下文，防身份跨请求泄漏）
    await store.setContext(ctx);
    // R2-04 §8.2：复用既有 ctx 构造（禁二次调用 contextProvider），供 policyProvider 读取
    req.storeCtx = ctx ?? null;
  });
}

// B6：`x-cache` 响应头注记位——取值唯一来源为宿主 store.cacheStatus（未实现时恒 BYPASS）。
// 覆盖所有响应（含错误响应）。非法值回落 BYPASS（宿主侧已对非法/异常走反馈通道留痕）。
/** onSend 钩子：写 x-cache 与 x-store-degraded 注记（非法值回落 BYPASS） */
function attachHeaderHook(fastify, store) {
  const CACHE_VALUES = ['HIT', 'MISS', 'BYPASS'];
  fastify.addHook('onSend', async (req, reply, payload) => {
    const v = typeof store.cacheStatus === 'function' ? store.cacheStatus() : 'BYPASS';
    reply.header('x-cache', CACHE_VALUES.includes(v) ? v : 'BYPASS');
    // 请求级降级注记：只读本请求容器快照（无容器 ⇒ false；静态 native 不参与）
    const d = req.storeDegraded;
    reply.header('x-store-degraded', d && d.degraded === true ? 'true' : 'false');
    return payload;
  });
}

/** 实例级装配（顺序同原实现）：parser → 上下文钩子 → 单一错误出口 → onSend 注记 */
function attachRuntime(fastify, runtime) {
  registerOctetParser(fastify, runtime.uploadLimit);
  if (runtime.contextProvider) attachContextHook(fastify, runtime);
  // 单一错误出口：handler / onRequest 钩子抛出的所有错误统一走 mapError 判定
  // （禁 catch 后洗成成功；hook 错误不经过 handler 内 catch，必须由框架错误处理器承接）
  fastify.setErrorHandler((err, req, reply) => {
    const mapped = mapError(err, runtime.PermissionErrorClass);
    reply.code(mapped.statusCode);
    return mapped.body;
  });
  attachHeaderHook(fastify, runtime.store);
}

/** 运行时上下文：optional peer 加载与权限错误类三级链（顺序同原装配） */
function buildRuntime(cfg) {
  const withScopeFn = cfg.policyProvider ? requireWithScope() : null;
  // 权限错误类来源（双端一致）：显式 errors.PermissionError → store 实例属性 → 加载 nodejs-store
  const PermissionErrorClass = (cfg.errors && cfg.errors.PermissionError)
    || cfg.store.PermissionError || requirePermissionError();
  const runtime = { ...cfg, withScopeFn, PermissionErrorClass };
  runtime.scoped = makeScoped(runtime);
  return runtime;
}

/** 文件读/写两条路由（spec/03 判定顺序第 1 层：未注入 resolver 501 先于 queryOne 判定） */
function registerFileRoutes(fastify, runtime, ctx) {
  const { store, idField, fileField, fileResolver, uploadResolver, uploadLimit, scoped } = runtime;
  const { base, name, allowedFields, requireRecord } = ctx;

  fastify.get(`${base}/:id/file`, scoped(async (req, reply) => {
    if (!fileResolver) throw fileNotConfigured(`GET ${base}/:id/file 未注入 fileResolver`);
    const fp = fieldPathOf(req, null, fileField);
    const rec = await requireRecord(req);
    const raw = pickField(rec, fp, fileField);
    if (raw == null) throw notFound(`文件不存在: ${fp}=${req.params.id}`);
    const out = await fileResolver(req, rec, req.params.id);
    reply.header('content-type', out.contentType || 'application/octet-stream');
    // 响应头注入防线：fileName 的 CR/LF 必须清洗（Node 会抛 ERR_INVALID_CHAR 导致 500，
    // 部分代理则可能被拆分为额外响应头）。
    const safeName = String(out.fileName || 'file').replace(/[\r\n]/g, ' ');
    reply.header('content-disposition', `attachment; filename="${safeName}"`);
    return out.body;
  }));

  fastify.post(`${base}/:id/file`, scoped(async (req) => {
    // spec/03 判定顺序第 1 层：未注入 uploadResolver → 501
    if (!uploadResolver) throw uploadNotConfigured(`POST ${base}/:id/file 未注入 uploadResolver`);
    requireUploadBody(req, uploadLimit); // 空体 400 / 超限 413（仅校验，返回值不使用）
    const fp = fieldPathOf(req, allowedFields, fileField);
    const rec = await requireRecord(req);
    // 接缝：resolver 负责字节落库并返回引用（决策 B：与 fileResolver 对称）
    const out = await uploadResolver(req, rec, req.params.id);
    if (out == null || out.ref == null) {
      throw new Error(`uploadResolver 未返回 ref: ${name}(${idField}=${req.params.id})`); // → 500 透传（禁静默）
    }
    // 回写：走 update 语义 → RBAC 写权限自动生效（决策 A）。
    // 键用点路径原样（store 非操作符键自动包 $set，点路径交由后端寻址），不在此拼嵌套对象。
    const data = await store.update(name, { [idField]: req.params.id }, { [fp]: out.ref });
    return { data }; // 200（Fastify 默认）
  }));
}

/** 单资源路由装配（注册顺序即原顺序：list → get → file ×2 → create → patch → delete） */
function registerResourceRoutes(fastify, runtime, name) {
  const { store, idField, scoped } = runtime;
  const base = `/${name}`;
  /** 单条 GQL 条件参数：{ c0: { idField: id } } */
  const oneParams = (id) => ({ c0: { [idField]: id } });
  // 显式投影（spec/01+02）：GQL 省略投影段 = 只返回 _id（三端 core 契约）。
  // 列表路由仅在 q 缺失时用它；q 存在时投影完全由 q 决定，适配层不追加。
  const fields = schemaFields(store, name);
  const proj = schemaProjectionFrom(fields);
  const allowedFields = new Set(allowedFieldPaths(fields));

  fastify.get(base, scoped(async (req) => {
    const params = parseQueryParams(req.query);
    const gql = name + (req.query.q || proj);
    return { data: await store.query(gql, params) };
  }));

  fastify.get(`${base}/:id`, scoped(async (req) => {
    const data = await store.queryOne(`${name}($condition: @c0)${proj}`, oneParams(req.params.id));
    if (data == null) throw notFound(`记录不存在: ${idField}=${req.params.id}`);
    return { data };
  }));

  /** 按 :id 回查记录；查不到抛 404（GET/POST file 路由共用） */
  const requireRecord = async (req) => {
    const rec = await store.queryOne(
      `${name}($condition: @c0)${proj}`,
      { c0: { [idField]: req.params.id } },
    );
    if (rec == null) throw notFound(`记录不存在: ${idField}=${req.params.id}`);
    return rec;
  };

  registerFileRoutes(fastify, runtime, { base, name, allowedFields, requireRecord });

  fastify.post(base, scoped(async (req, reply) => {
    const body = requireBody(req.body);
    reply.code(201);
    return { data: await store.insert(name, body) };
  }));

  fastify.patch(`${base}/:id`, scoped(async (req) => {
    const body = requireBody(req.body);
    return { data: await store.update(name, { [idField]: req.params.id }, body) };
  }));

  fastify.delete(`${base}/:id`, scoped(async (req) => (
    { data: await store.remove(name, { [idField]: req.params.id }) }
  )));
}

/**
 * @param {import('fastify').FastifyInstance} fastify
 * @param {object} opts
 * @param {object} opts.store nodejs-store 的 store 实例（需已 init + register）
 * @param {string} [opts.prefix] 路由前缀（由 fastify register 的 options.prefix 机制应用，插件内不重复拼接）
 * @param {string} [opts.idField='_id'] 单条路由主键字段名（双端一致，spec/01-routing.md）
 * @param {(req) => any} [opts.contextProvider] 每请求上下文钩子（spec/04-context.md）
 * @param {(ctx) => object|null} [opts.policyProvider] 每请求策略覆盖钩子（R2-04 §4.1）：
 *   入参为该请求已解析的上下文（contextProvider 产物，未配置 contextProvider 时为 null），
 *   返回 01 §4.3 JSON 契约形态的 overrides 对象或 null（null = 行为同现状）。注入后每请求经
 *   `store.baseView().withPolicy(overrides)` 派生视图并在作用域内执行 handler；未注入走原路径
 *   （逐字节一致，A7）。provider 抛错 = 请求期显式失败（经单一错误出口，禁吞）。
 * @param {string[]} [opts.resources] 显式资源名；缺省取 store.list() 并过滤归档表
 * @param {{PermissionError?: Function}} [opts.errors] 显式传入 store 错误类（免依赖 nodejs-store）
 * @param {(req, rec, id) => {ref: string}} [opts.uploadResolver] 上传字节接缝；缺省时上传路由 501
 * @param {number} [opts.uploadLimit=33554432] 上传字节体上限（超限 413）
 */
async function storeApiPlugin(fastify, opts) {
  const cfg = resolvePluginOpts(opts);
  assertSecureConfig(cfg.store, cfg.contextProvider);
  assertPolicyConfig(cfg.policyProvider, cfg.store);
  const runtime = buildRuntime(cfg);
  attachRuntime(fastify, runtime);

  const names = runtime.resources || filterArchived(runtime.store.list());
  for (const name of names) registerResourceRoutes(fastify, runtime, name);
}

module.exports = { storeApiPlugin, filterArchived, parseQueryParams, errorPayload, ParamError };
