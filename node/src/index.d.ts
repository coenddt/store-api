/**
 * store-api-node 类型声明（手写，与 src/index.js 的 module.exports 一一对应）。
 *
 * 口径：动态结构（GQL 条件、schema 定义、Fastify 实例）按运行时契约声明为 any，
 * 不虚构具体形状 —— 与 nodejs-store/index.d.ts 同一策略。
 */

/** 错误响应体（spec/03 JSON 契约）：{ error: { code, message } } */
export interface ApiErrorPayload {
  error: { code: string; message: string | null }
}

/** 构造错误响应体 */
export function errorPayload(code: string, message?: string | null): ApiErrorPayload

/** 查询参数类型错误（code 恒为 INVALID_PARAM） */
export class ParamError extends Error {
  code: string
}

/** 解析 ?p.<name>= 参数（true/false/null、整数/浮点、JSON，其余原样） */
export function parseQueryParams(query?: Record<string, any> | null): Record<string, any>

/** 归档表过滤：剔除「有同名存续表」的 <名>Deleted */
export function filterArchived(names: string[]): string[]

/** storeApiPlugin 选项（store 必填；其余见 spec/04） */
export interface StoreApiPluginOptions {
  store: any
  idField?: string
  contextProvider?: ((req: any) => any) | null
  policyProvider?: ((req: any) => any) | null
  resources?: string[] | null
  errors?: { PermissionError?: Function } | null
  fileField?: string
  fileResolver?: ((req: any, rec: any, id: any) => any) | null
  uploadResolver?: ((req: any, rec: any, id: any) => any) | null
  uploadLimit?: number
}

/** Fastify 插件：按 store schema 自动注册 RESTful 路由 */
export function storeApiPlugin(fastify: any, opts: StoreApiPluginOptions): Promise<void>
