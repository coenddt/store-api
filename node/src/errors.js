'use strict';

/**
 * 错误 → HTTP 状态码映射。
 * 规范依据：spec/03-errors.md（判定顺序双端一致，改动必须先改 spec）。
 * 遵循 no-error-masking：message 原样透传、取不到置 null（禁伪造），成功响应不得带 error 字段。
 */

function errorPayload(code, message) {
  return { error: { code, message: message == null ? null : message } };
}

/**
 * core 稳定前缀 → machine code（与 rust errors.rs::store_code 同口径）：
 * 有 `:seg` 取 seg；无 seg 取 class。
 */
const KNOWN_STORE_PREFIXES = [
  ['ERR_PERMISSION:', 'ERR_PERMISSION'],
  // machine code 统一为 no_context（与 rust map_store_err / py map_error 同口径）
  ['ERR_NO_CONTEXT:', 'no_context'],
  ['ERR_TEXT2QUERY:', 'ERR_TEXT2QUERY'],
  ['ERR_GQL_PARSE:', 'GQL_PARSE'],
  ['ERR_NOT_FOUND:', 'not_found'],
];

/** 解析单段文本的 `ERR_*` 稳定前缀；无匹配返回 null。 */
function prefixStoreCode(text) {
  if (typeof text !== 'string') return null;
  for (const [prefix, cls] of KNOWN_STORE_PREFIXES) {
    // 宿主可能只给去冒号的 machine 前缀（如 err.code = 'ERR_NOT_FOUND'）
    if (text === prefix.slice(0, -1)) return cls;
    if (!text.startsWith(prefix)) continue;
    const rest = text.slice(prefix.length);
    const idx = rest.indexOf(':');
    if (idx >= 0 && rest.slice(0, idx)) return rest.slice(0, idx);
    return cls;
  }
  return null;
}

/**
 * store 错误的分类码：`ERR_*` 稳定前缀（err.code / err.message）优先；
 * 其余保持既有口径（err.code → 类名 → STORE_ERROR），禁吞成通用错误。
 */
/** 兜底分类码：err.code → 类名 → STORE_ERROR（禁吞成通用错误） */
function fallbackStoreCode(code, err) {
  return code || (err && err.name) || 'STORE_ERROR';
}

/** 错误 → 分类码：字符串 / err.code / message 的 ERR_* 稳定前缀 → 兜底（code → 类名 → STORE_ERROR） */
function storeCode(err) {
  const raw = typeof err === 'string' ? err : null;
  const code = raw || (err && err.code);
  const message = raw || (err && err.message);
  return prefixStoreCode(code) || prefixStoreCode(message) || fallbackStoreCode(code, err);
}

/** 构造 INVALID_BODY 错误（请求体非 JSON 对象） */
function invalidBody(message) {
  /** @type {Error & { code?: string }} */
  const err = new Error(message);
  err.code = 'INVALID_BODY';
  return err;
}

/** 构造 NOT_FOUND 错误（记录不存在） */
function notFound(message) {
  /** @type {Error & { code?: string }} */
  const err = new Error(message);
  err.code = 'NOT_FOUND';
  return err;
}

// ── 资源字节上传/下载守卫工厂（spec/03-errors.md） ──
/** 构造 EMPTY_BODY 错误（上传字节体为空） */
function emptyBody(message) {
  /** @type {Error & { code?: string }} */
  const err = new Error(message == null ? '上传请求体为空' : message);
  err.code = 'EMPTY_BODY';
  return err;
}

/** 构造 UPLOAD_TOO_LARGE 错误（字节体超上限） */
function tooLarge(message) {
  /** @type {Error & { code?: string }} */
  const err = new Error(message == null ? '上传字节体超过上限' : message);
  err.code = 'UPLOAD_TOO_LARGE';
  return err;
}

/** 构造 UPLOAD_NOT_CONFIGURED 错误（未注入 uploadResolver） */
function uploadNotConfigured(message) {
  /** @type {Error & { code?: string }} */
  const err = new Error(message == null ? '未注入 uploadResolver' : message);
  err.code = 'UPLOAD_NOT_CONFIGURED';
  return err;
}

/** 构造 FILE_NOT_CONFIGURED 错误（未注入 fileResolver） */
function fileNotConfigured(message) {
  /** @type {Error & { code?: string }} */
  const err = new Error(message == null ? '未注入 fileResolver' : message);
  err.code = 'FILE_NOT_CONFIGURED';
  return err;
}

/**
 * 判定顺序第 1、2 层（spec/03-errors.md）：未注入 resolver(501) 与适配层守卫(400/413)。
 * 旧的 INVALID_PARAM/INVALID_BODY/NOT_FOUND 三连 if 整体并入本表，避免双份判断漂移。
 */
const GUARD_STATUS = {
  INVALID_PARAM: 400,
  INVALID_BODY: 400,
  NOT_FOUND: 404,
  EMPTY_BODY: 400,
  UPLOAD_TOO_LARGE: 413,
  UPLOAD_NOT_CONFIGURED: 501,
  FILE_NOT_CONFIGURED: 501,
};

/**
 * 按 err.code 精确查表的固定档（键与 GUARD_STATUS 互不重叠，故相对原判定顺序可交换）：
 * parser 阶段非法/空 JSON 体与 bodyLimit 抢先拒绝（决策 E1）、CONTEXT_ERROR(401)。
 */
const FIXED_CODE_STATUS = {
  FST_ERR_CTP_INVALID_JSON_BODY: { statusCode: 400, code: 'INVALID_BODY' },
  FST_ERR_CTP_EMPTY_JSON_BODY: { statusCode: 400, code: 'INVALID_BODY' },
  FST_ERR_CTP_BODY_TOO_LARGE: { statusCode: 413, code: 'UPLOAD_TOO_LARGE' },
  CONTEXT_ERROR: { statusCode: 401, code: 'CONTEXT_ERROR' },
};

/**
 * 稳定前缀型（core 类型级契约，非文案脆弱匹配）：前缀 → status + payload code，
 * message 剥前缀取原文（与 go/rust/py 同语义）。
 */
/**
 * 稳定前缀型错误：[前缀, HTTP 状态, 业务码] 三元组
 * @type {[string, number, string][]}
 */
const PREFIX_ERRORS = [
  ['ERR_GQL_PARSE:', 400, 'GQL_PARSE'],
  ['ERR_RESOURCE_NOT_FOUND:', 404, 'NOT_FOUND'],
];

/** 第 1、2 层 + 上下文档：按 err.code 查表（parser 固定档 → 适配层守卫档） */
function tableHitOf(err) {
  if (!err) return null;
  const fixed = FIXED_CODE_STATUS[err.code];
  if (fixed) return { statusCode: fixed.statusCode, body: errorPayload(fixed.code, err.message) };
  const guardStatus = GUARD_STATUS[err.code];
  if (guardStatus !== undefined) return { statusCode: guardStatus, body: errorPayload(err.code, err.message) };
  return null;
}

/** 第 3 层：权限类按类型判定（禁按 message 匹配）→ 403 */
function permissionHitOf(err, PermissionErrorClass) {
  if (!PermissionErrorClass || !(err instanceof PermissionErrorClass)) return null;
  return { statusCode: 403, body: errorPayload(storeCode(err), err.message) };
}

/** 第 3 层同档：NoContext（requireContext 开启且 ctx 缺失）→ 403 */
function noContextHitOf(err) {
  if (!err || err.code !== 'no_context') return null;
  return { statusCode: 403, body: errorPayload(storeCode(err), err.message) };
}

/** 第 4 层：稳定前缀型（GQL 解析失败 / 资源无任何可读副本） */
function prefixHitOf(err) {
  if (!err || typeof err.message !== 'string') return null;
  for (const [prefix, statusCode, code] of PREFIX_ERRORS) {
    if (!err.message.startsWith(prefix)) continue;
    return { statusCode, body: errorPayload(code, err.message.slice(prefix.length)) };
  }
  return null;
}

/** 第 4 层（v2 收口）：写探针未命中（core machine code not_found）→ 404，message 原样 */
function notFoundHitOf(err) {
  if (!err || storeCode(err) !== 'not_found') return null;
  return { statusCode: 404, body: errorPayload('not_found', err.message == null ? null : err.message) };
}

/**
 * 判定顺序（spec/03-errors.md）：
 * 未注入 resolver / 适配层守卫(400/413/501) → CONTEXT_ERROR(401) → 权限类(403)
 * → GQL 解析失败(400) → 其余 500 透传
 * @param {Error} err
 * @param {Function|null} PermissionErrorClass store 的权限错误类（按类型判定，禁按 message 匹配）
 */
function mapError(err, PermissionErrorClass) {
  return tableHitOf(err)
    || permissionHitOf(err, PermissionErrorClass)
    || noContextHitOf(err)
    || prefixHitOf(err)
    || notFoundHitOf(err)
    || { statusCode: 500, body: errorPayload(storeCode(err), err ? err.message : null) };
}

module.exports = {
  errorPayload, storeCode, mapError,
  invalidBody, notFound,
  emptyBody, tooLarge, uploadNotConfigured, fileNotConfigured,
};
