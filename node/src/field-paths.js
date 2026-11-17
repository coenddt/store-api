'use strict';

/**
 * 字段路径与投影（D4-4 零语义拆分自 plugin.js）。
 *
 * 点路径取值 / 请求级 `?field=` 解析与写白名单 / schema 元数据 → 显式 GQL 投影 /
 * 可写点路径白名单（object 字段下钻）。纯函数，无 IO、无实例状态。
 * 语义依据 spec/02-params.md（决策 C / S3）。
 */

const ARCHIVE_SUFFIX = 'Deleted';

// 上传字段白名单：主键与原型污染向量不得作为写入路径（spec/02 `field`）。
const FORBIDDEN_FIELD_SEGMENTS = new Set(['_id', '__proto__', 'constructor', 'prototype']);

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

module.exports = {
  ARCHIVE_SUFFIX,
  FORBIDDEN_FIELD_SEGMENTS,
  pickField,
  fieldPathOf,
  schemaFields,
  schemaProjectionFrom,
  isWritableSegment,
  isWritableLeaf,
  nestedFieldsOf,
  allowedFieldPaths,
};
