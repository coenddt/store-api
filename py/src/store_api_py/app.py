"""store-api-py — FastAPI 适配器：为已注册 schema 自动生成 RESTful 路由。

路由/参数/错误/上下文语义全部以 spec/*.md 为唯一依据（双端 parity，改动先改 spec）。
"""

from __future__ import annotations

import functools
import inspect
import json
import re
from typing import Any, Callable

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response

from .errors import (
    StoreApiError,
    context_error,
    empty_body,
    error_payload,
    file_not_configured,
    invalid_body,
    map_error,
    not_found,
    too_large,
    upload_not_configured,
)
from .params import parse_query_params

ARCHIVE_SUFFIX = "Deleted"

ContextProvider = Callable[[Request], Any]


def filter_archived(names: list[str]) -> list[str]:
    """归档表过滤（spec/01-routing.md）：`XxxDeleted` 且 `Xxx` 也在列表中 ⇒ 视为归档表。"""
    s = set(names)
    return [
        n
        for n in names
        if not (n.endswith(ARCHIVE_SUFFIX) and n[: -len(ARCHIVE_SUFFIX)] in s)
    ]


async def _resolve_ctx(provider: ContextProvider, request: Request) -> Any:
    """解析请求上下文：调用 provider，结果为 awaitable 时等待其完成。"""
    ctx = provider(request)
    if inspect.isawaitable(ctx):
        ctx = await ctx
    return ctx


def create_app(
    store: Any,
    *,
    prefix: str = "",
    id_field: str = "_id",
    context_provider: ContextProvider | None = None,
    resources: list[str] | None = None,
    permission_error: type[BaseException] | None = None,
    file_field: str = "file",
    file_resolver: Callable[[Request, dict, str], Any] | None = None,
    upload_resolver: Callable[[Request, dict, str], Any] | None = None,
    upload_limit: int = 32 * 1024 * 1024,
    policy_provider: Callable[[Any], Any | None] | None = None,
) -> FastAPI:
    """为 store（py-store 的 store 实例，需已 init + register）生成 RESTful FastAPI 应用。

    - prefix: 路由前缀，如 '/api'
    - id_field: 单条路由主键字段名（双端一致，spec/01-routing.md，默认 '_id'）
    - context_provider: 每请求上下文钩子（spec/04-context.md）；非权限类抛错 ⇒ 401 CONTEXT_ERROR
    - policy_provider: 每请求策略覆盖钩子 (ctx) => overrides | None（R2-04 §4.1）；
      overrides 非 None 时经 store.base_view().with_policy(overrides) 派生视图，
      并以 with_scope 作用域包裹全部 handler；None（缺省）= 不启用，行为同现状。
      需宿主提供 base_view；provider 异常同走 map_error 单一出口（禁吞）
    - resources: 显式资源名；缺省取 store.list() 并过滤归档表
    - permission_error: store 权限错误类；缺省取 store.PermissionError
    - file_resolver: 下载字节接缝 (request, rec, rid) => {body, contentType, fileName}；缺省时下载 501
    - upload_resolver: 上传字节接缝 (request, rec, rid) => {ref}；缺省时上传 501
    - upload_limit: 上传字节体上限（超限 413），默认 32MB
    """
    app = FastAPI(title="store-api")
    if permission_error is None:
        permission_error = getattr(store, "PermissionError", None)

    # fail-secure 装配守卫：宿主已开启上下文强制却未配 context_provider 时，装配期即
    # 拒绝（fail-fast）。否则服务能启动、每个请求却在运行期以 ERR_NO_CONTEXT 失败——
    # 配置错误被推迟成运行时事故（no-error-masking：不允许静默带错运行）。
    require_context = getattr(store, "require_context", None)
    if callable(require_context) and require_context() and context_provider is None:
        raise RuntimeError(
            "ERR_SECURE_CONFIG: 宿主已开启上下文强制（fail-secure）但未配置 context_provider；"
            "请注入从请求解析身份的 context_provider（spec/04-context.md），"
            "无需鉴权的内部服务请显式 store.set_require_context(False) 后再装配"
        )

    # R2-04 装配守卫：注入 policy_provider 需宿主提供 base_view（py-store 提供）——
    # 皮侧禁自持 Registry 派生视图（R2-04 §7），宿主不支持时装配期显式失败（fail-fast）。
    if policy_provider is not None and not callable(getattr(store, "base_view", None)):
        raise RuntimeError(
            "ERR_POLICY_PROVIDER_CONFIG: 注入 policy_provider 需要宿主 store.base_view()"
            "（py-store 提供）；皮侧禁自持 Registry 派生视图（R2-04 §7）"
        )
    if policy_provider is not None:
        try:
            # optional peer，惰性加载。不预声明 ``_with_scope = None``：该名字只在下方
            # 同一 ``policy_provider is not None`` 分支内使用，预声明会让静态检查把它读成
            # 「重复定义 + None 不可调用」两处假阳性（运行时行为与预声明完全一致）。
            from py_store import with_scope as _with_scope
        except Exception as e:
            raise RuntimeError(
                f"ERR_DEPENDENCY_MISSING: 注入 policy_provider 需要安装 py-store（with_scope）: {e}"
            ) from e

    def _respond(mapped: StoreApiError) -> JSONResponse:
        """把已映射错误转成统一 error 载荷的 JSONResponse。"""
        return JSONResponse(
            status_code=mapped.status_code,
            content=error_payload(mapped.code, mapped.message),
        )

    # 注册顺序说明：Starlette 中间件后注册者在外层。执行序（外→内）=
    # _annotate_degraded → _annotate_cache → _inject_context → _scoped_dispatch → 路由。
    # _scoped_dispatch 需读 _inject_context 写入的 request.state.store_ctx，故先注册（更内层）。
    if policy_provider is not None:

        @app.middleware("http")
        async def _scoped_dispatch(request: Request, call_next):
            """策略中间件：按已解析 ctx 调 policy_provider 派生视图，并在 with_scope 内放行请求；provider 异常走 map_error 单一出口。"""
            # R2-04 §4.1：ctx 复用自 context_provider 已解析值（request.state.store_ctx，
            # 禁二次调用 provider）；无 context_provider 时为 None。
            # provider 异常同走 map_error 单一出口（禁吞、禁静默降级）。
            try:
                overrides = policy_provider(getattr(request.state, "store_ctx", None))
            except Exception as e:
                mapped = map_error(e, permission_error)
                return JSONResponse(
                    status_code=mapped.status_code,
                    content=error_payload(mapped.code, mapped.message),
                )
            view = (
                store.base_view().with_policy(overrides)
                if overrides is not None
                else None
            )
            with _with_scope(view):
                return await call_next(request)

    if context_provider is not None:

        @app.middleware("http")
        async def _inject_context(request: Request, call_next):
            """上下文中间件：解析 ctx 注入 store 并缓存到 request.state；provider 抛权限类/前缀错误 → 403，其余 → 401 CONTEXT_ERROR。"""
            try:
                ctx = await _resolve_ctx(context_provider, request)
            except Exception as e:
                if permission_error is not None and isinstance(e, permission_error):
                    return _respond(map_error(e, permission_error))
                return _respond(context_error(str(e) or None))
            # spec/04：返回 None 时同样显式注入空上下文（store.set_context(None) 语义为清除，
            # 有状态持有的运行时禁止残留上一请求上下文，防身份跨请求泄漏）
            store.set_context(ctx)
            # R2-04：已解析 ctx 存 request.state 供 _scoped_dispatch 复用（禁二次调用 provider）
            request.state.store_ctx = ctx
            return await call_next(request)

    # B6：`x-cache` 响应头注记位——取值唯一来源为宿主 store.cache_status（未实现时恒 BYPASS）；
    # 覆盖所有响应（含错误响应）。非法值回落 BYPASS（宿主侧已对非法/异常走反馈通道留痕）。
    _CACHE_VALUES = ("HIT", "MISS", "BYPASS")

    @app.middleware("http")
    async def _annotate_cache(request: Request, call_next):
        """缓存注记中间件：依据 store.cache_status 给所有响应（含错误）写 x-cache 头，非法值回落 BYPASS。"""
        response = await call_next(request)
        fn = getattr(store, "cache_status", None)
        v = fn() if callable(fn) else "BYPASS"
        response.headers["x-cache"] = v if v in _CACHE_VALUES else "BYPASS"
        return response

    # 请求级降级注记：容器建在父 task，call_next 子 task 持有同一引用 → handler 内事件对父 task 可见。
    # 状态必须在容器仍有效时快照（end() 会复位 ContextVar，之后再读恒为 false）。
    @app.middleware("http")
    async def _annotate_degraded(request: Request, call_next):
        """降级注记中间件：请求期间开启 store 降级标记，结束后按 degraded_status 快照写 x-store-degraded 响应头。"""
        degraded_mod = getattr(store, "degraded", None)
        begin = getattr(degraded_mod, "begin", None)
        token = begin() if callable(begin) else None
        try:
            response = await call_next(request)
            st = (
                store.degraded_status()
                if callable(getattr(store, "degraded_status", None))
                else {"degraded": False}
            )
        finally:
            # token 非 None 当且仅当 begin 可调用，此时 degraded_mod 必非 None；判空只为
            # 让静态检查完成收窄（不改语义，也不会掩盖「begin 有而 end 缺失」的真实错误）
            if token is not None and degraded_mod is not None:
                degraded_mod.end(token)
        response.headers["x-store-degraded"] = (
            "true" if st.get("degraded") is True else "false"
        )
        return response

    names = resources if resources is not None else filter_archived(store.list())
    for name in names:
        # 显式投影（spec/01+02）：GQL 省略投影段 = 只返回 _id（三端 core 契约）。
        # 列表路由仅在 q 缺失时用它；q 存在时投影完全由 q 决定，适配层不追加。
        fields = _schema_fields(store, name)
        proj = _schema_projection_from(fields)
        _register_resource(
            app,
            store,
            name,
            prefix,
            id_field,
            permission_error,
            proj,
            fields,
            file_field,
            file_resolver,
            upload_resolver,
            upload_limit,
        )

    return app


def _schema_fields(store: Any, name: str) -> dict:
    """取资源字段定义（投影与上传白名单共用同一份元数据，禁两处漂移）。
    取值顺序：store.get(name)（nodejs 形态）→ py_store.schema 模块（py-store 未在 Store 类暴露 get）。
    两者皆不可得 / fields 为空 → 空 dict（上游 schema 定义不完整的显式后果）。"""
    fields: dict | None = None
    get = getattr(store, "get", None)
    if callable(get):
        try:
            meta = get(name)
        except KeyError:
            meta = None
        if isinstance(meta, dict):
            fields = meta.get("fields")
        else:
            fields = getattr(meta, "fields", None)
    if fields is None:
        try:
            from py_store import schema as py_schema

            fields = (py_schema.get(name) or {}).get("fields")
        except Exception:
            fields = None
    return fields or {}


def _schema_projection_from(fields: dict) -> str:
    """由字段名生成 GQL 显式投影串' { f1, f2 }'；无字段 → 空串。"""
    keys = list(fields.keys())
    return f" {{ {', '.join(keys)} }}" if keys else ""


def _schema_projection(store: Any, name: str) -> str:
    """从 store 元数据生成显式投影串（' { f1, f2 }'）；无字段 → 空串。"""
    return _schema_projection_from(_schema_fields(store, name))


# 上传字段白名单的硬禁止段：主键与原型污染向量不得作为写入路径（spec/02 `field`）。
_FORBIDDEN_FIELD_SEGMENTS = frozenset({"_id", "__proto__", "constructor", "prototype"})


def _allowed_field_paths(fields: dict, prefix: str = "") -> set[str]:
    """由 schema 字段树生成可写点路径白名单（spec/02 `field`）。

    只允许标量 `string` / `file` 字段；`object` 字段下钻为 `a.b` 形式；
    `_id`、`$` 前缀与原型污染段一律排除。白名单把上传写入面从「任意点路径」
    收窄到 schema 已声明字段（决策 S3）。
    """
    out: set[str] = set()
    for key, defn in (fields or {}).items():
        if key.startswith("$") or key in _FORBIDDEN_FIELD_SEGMENTS:
            continue
        path = f"{prefix}.{key}" if prefix else key
        nested = defn.get("fields") if isinstance(defn, dict) else None
        if isinstance(nested, dict) and nested:
            out |= _allowed_field_paths(nested, path)
            continue
        typ = defn if isinstance(defn, str) else (defn or {}).get("type")
        if typ in ("string", "file"):
            out.add(path)
    return out


def _guard(permission_error: type[BaseException] | None) -> Callable:
    """单一错误出口：handler 抛出的所有错误统一走 map_error 判定（禁 catch 后洗成成功）。"""

    def deco(fn: Callable) -> Callable:
        """装饰器工厂：给 handler 套上统一异常出口包装。"""

        @functools.wraps(
            fn
        )  # 保留原签名，FastAPI 靠 inspect.signature 注入 Request/路径参数
        async def wrapper(*args, **kwargs):
            """统一错误出口：handler 抛出的异常经 map_error 映射为对应状态码与 error 载荷响应。"""
            try:
                return await fn(*args, **kwargs)
            except Exception as e:
                mapped = map_error(e, permission_error)
                return JSONResponse(
                    status_code=mapped.status_code,
                    content=error_payload(mapped.code, mapped.message),
                )

        return wrapper

    return deco


def _pick_field(rec: dict | None, field_path: str) -> Any:
    """点路径取字段（决策 C）：'images.full' → rec['images']['full']；任一段缺失 → None。"""
    if rec is None:
        return None
    cur: Any = rec
    for seg in field_path.split("."):
        if not isinstance(cur, dict):
            return None
        cur = cur.get(seg)
        if cur is None:
            return None
    return cur


async def _read_upload_body(request: Request, upload_limit: int) -> bytes:
    """上传字节体（决策 B'）：空体 → 400 EMPTY_BODY；超限 → 413 UPLOAD_TOO_LARGE。

    FastAPI/starlette 无 Fastify 式 parser/bodyLimit，故 upload_limit 是 py 端唯一防线。
    必须**边读边限流**：`request.stream()` 分块累计，一超限立即中断并释放已缓冲字节，
    绝不先 `await request.body()` 把超大请求整读入内存（决策 S1）。
    """
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > upload_limit:
            chunks.clear()  # 超限即断：不再接收后续分块，已缓冲字节立刻释放
            raise too_large(f"上传字节体超过上限 {upload_limit} 字节")
        chunks.append(chunk)
    if total == 0:
        raise empty_body(f"上传请求体为空: {request.method} {request.url.path}")
    return b"".join(chunks)


def _set_by_path(field_path: str, value: Any) -> dict:
    """上传回写的 set 体：字面键，交由 store 寻址。

    store 对非 `$` 前缀键自动包 `$set`（py-store/src/py_store/crud/write.py），
    点路径键 `$set {'a.b': v}` 即嵌套写入 —— 与 node 端同策略（parity）。
    """
    return {field_path: value}


def _register_resource(
    app: FastAPI,
    store: Any,
    name: str,
    prefix: str,
    id_field: str,
    permission_error: type[BaseException] | None,
    proj: str,
    fields: dict,
    file_field: str,
    file_resolver: Callable[[Request, dict, str], Any] | None,
    upload_resolver: Callable[[Request, dict, str], Any] | None,
    upload_limit: int,
) -> None:
    """为单个资源注册 7 条 RESTful 路由（列表/单条/文件下载/上传/创建/更新/删除）。"""
    # 工厂函数隔离闭包：handler 签名只含 Request 与路径参数，
    # 否则 FastAPI 会把捕获变量解析成查询参数（缺参即 422）
    base = f"{prefix}/{name}"
    allowed_fields = _allowed_field_paths(fields)

    def _field_path(request: Request, allowed: set[str] | None = None) -> str:
        """取请求级字段路径：?field= 优先，缺省回落 file_field；上传（allowed 非 None）未命中白名单 → 400 INVALID_PARAM。"""
        # 请求级字段路径：?field= 优先，缺省回落插件级 file_field（spec/02-params.md）。
        # 上传（写）必须命中 schema 白名单；下载（读）不限制。
        f = request.query_params.get("field")
        if not f:
            return file_field
        if allowed is not None and f not in allowed:
            raise StoreApiError(
                400,
                "INVALID_PARAM",
                f"field 不在可写字段白名单: {f}；允许: {', '.join(sorted(allowed)) or '(无)'}",
            )
        return f

    @app.get(base)
    @_guard(permission_error)
    async def list_resource(request: Request):
        """GET {base}：列表查询；q 缺失时用 schema 投影，q 存在时投影完全由 q 决定。"""
        params = parse_query_params(request.query_params)
        # q 缺失 → 全字段投影（spec/02）；q 存在 → 投影完全由 q 决定
        gql = name + (request.query_params.get("q") or proj)
        return {"data": await store.query(gql, params)}

    @app.get(base + "/{rid}")
    @_guard(permission_error)
    async def get_one(rid: str):
        """GET {base}/{rid}：按主键查单条；无记录 → 404 NOT_FOUND。"""
        data = await store.query_one(
            f"{name}($condition: @c0){proj}", {"c0": {id_field: rid}}
        )
        if data is None:
            raise not_found(f"记录不存在: {id_field}={rid}")
        return {"data": data}

    @app.get(base + "/{rid}/file")
    @_guard(permission_error)
    async def get_file(rid: str, request: Request):
        """GET {base}/{rid}/file：下载文件字节；未注入 file_resolver → 501，记录/文件不存在 → 404，fileName 清洗 CR/LF 防响应头注入。"""
        # spec/03 判定顺序第 1 层：未注入 file_resolver → 501（先于 query_one 判定）
        if file_resolver is None:
            raise file_not_configured(f"GET {base}/{{rid}}/file 未注入 file_resolver")
        fp = _field_path(request)
        rec = await store.query_one(
            f"{name}($condition: @c0){proj}", {"c0": {id_field: rid}}
        )
        if rec is None:
            raise not_found(f"记录不存在: {id_field}={rid}")
        raw = _pick_field(rec, fp)
        if raw is None:
            raise not_found(f"文件不存在: {fp}={rid}")
        out = file_resolver(request, rec, rid)
        if inspect.isawaitable(out):
            out = await out
        # 响应头注入防线（待核实项实测结论）：fileName 的 CR/LF 必须清洗，否则
        # Content-Disposition 可被拆分为额外响应头（py 侧实测可注入 X-Injected）。
        safe_name = re.sub(r"[\r\n]", " ", str(out.get("fileName") or "file"))
        return Response(
            content=out["body"],
            media_type=out.get("contentType", "application/octet-stream"),
            headers={"content-disposition": f'attachment; filename="{safe_name}"'},
        )

    @app.post(base + "/{rid}/file")
    @_guard(permission_error)
    async def upload_file(rid: str, request: Request):
        """POST {base}/{rid}/file：上传文件并回写引用；未注入 upload_resolver → 501、空体 → 400、超限 → 413、字段不在白名单 → 400、记录不存在 → 404、resolver 未返回 ref → 500。"""
        # spec/03 判定顺序第 1 层：未注入 upload_resolver → 501
        if upload_resolver is None:
            raise upload_not_configured(
                f"POST {base}/{{rid}}/file 未注入 upload_resolver"
            )
        await _read_upload_body(request, upload_limit)  # 空体 400 / 超限 413
        fp = _field_path(request, allowed_fields)
        rec = await store.query_one(
            f"{name}($condition: @c0){proj}", {"c0": {id_field: rid}}
        )
        if rec is None:
            raise not_found(f"记录不存在: {id_field}={rid}")
        # 接缝：resolver 负责字节落库并返回引用（决策 B：与 file_resolver 对称）
        out = upload_resolver(request, rec, rid)
        if inspect.isawaitable(out):
            out = await out
        ref = out.get("ref") if isinstance(out, dict) else None
        if ref is None:
            raise RuntimeError(  # → map_error 末层 500 原样透传（禁静默）
                f"upload_resolver 未返回 ref: {name}({id_field}={rid})"
            )
        # 回写：走 update 语义 → RBAC 写权限自动生效（决策 A）
        data = await store.update(name, {id_field: rid}, _set_by_path(fp, ref))
        return {"data": data}

    @app.post(base, status_code=201)
    @_guard(permission_error)
    async def create_resource(request: Request):
        """POST {base}：插入记录（请求体必须为 JSON 对象），返回 store.insert 结果。"""
        return {"data": await store.insert(name, await _read_json_body(request))}

    @app.patch(base + "/{rid}")
    @_guard(permission_error)
    async def update_one(rid: str, request: Request):
        """PATCH {base}/{rid}：按主键部分更新（set 体必须为 JSON 对象），返回 store.update 结果。"""
        return {
            "data": await store.update(
                name, {id_field: rid}, await _read_json_body(request)
            )
        }

    @app.delete(base + "/{rid}")
    @_guard(permission_error)
    async def delete_one(rid: str):
        """DELETE {base}/{rid}：按主键删除并返回 store.remove 结果。"""
        return {"data": await store.remove(name, {id_field: rid})}


async def _read_json_body(request: Request) -> dict:
    """读请求 JSON 体：非法 JSON 或非对象 → 400 INVALID_BODY。"""
    try:
        body = await request.json()
    except json.JSONDecodeError as e:
        raise invalid_body(f"请求体不是合法 JSON: {e}") from e
    if not isinstance(body, dict):
        raise invalid_body("请求体必须是 JSON 对象")
    return body
