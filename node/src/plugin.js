'use strict';

/**
 * store-api-node — Fastify 适配器：为已注册 schema 自动生成 RESTful 路由。
 * 路由/参数/错误/上下文语义全部以 spec/*.md 为唯一依据（双端 parity，改动先改 spec）。
 *
 * D4-4 零语义拆分：字段路径/投影族下沉 ./field-paths.js，选项解析与装配守卫下沉
 * ./options.js；本文件保留 Fastify 装配与路由注册，导出面键名 / 键序逐字不变。
 */

const { parseQueryParams, ParamError } = require('./params');
const {
  mapError, errorPayload, invalidBody, notFound,
  emptyBody, tooLarge, uploadNotConfigured, fileNotConfigured,
} = require('./errors');
const {
  ARCHIVE_SUFFIX,
  pickField,
  fieldPathOf,
  schemaFields,
  schemaProjectionFrom,
  allowedFieldPaths,
} = require('./field-paths');
const {
  requirePermissionError,
  requireWithScope,
  resolvePluginOpts,
  assertSecureConfig,
  assertPolicyConfig,
} = require('./options');

/**
 * 归档表过滤（spec/01-routing.md）：`XxxDeleted` 且 `Xxx` 也在列表中 ⇒ 视为归档表。
 * @param {string[]} names
 */
function filterArchived(names) {
  const set = new Set(names);
  return names.filter((n) => !(n.endsWith(ARCHIVE_SUFFIX) && set.has(n.slice(0, -ARCHIVE_SUFFIX.length))));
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
