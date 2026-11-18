"""py 侧测试共用桩（与 node 的 ``test-support/helpers.js`` 对称）。

``test_smoke.py`` 与 ``test_conformance.py`` 共享同一份 mock store / ``build_app``，
避免两处桩各自漂移。桩体自 ``test_smoke.py`` 逐字迁出（D4-4 零语义拆分）。

本模块负责 sys.path 注入：store-api-py 源码 + py-store（optional peer，跨仓源码直连；
node 侧对应 junction link）。导入本模块即完成路径准备。
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "py-store" / "src"))

from store_api_py import create_app  # noqa: E402 —— 须在 sys.path 注入之后导入


class MockPermissionError(Exception):
    pass


def _apply_set(row: dict, path: str, value):
    """模拟 store $set 的点路径写入语义：'images.full' → row['images']['full']（Mongo $set {'a.b': v} 即嵌套写）。"""
    if path.startswith("$"):
        return  # 原生操作符（$inc/$unset 等）本 mock 不模拟
    segs = path.split(".")
    cur = row
    for s in segs[:-1]:
        if not isinstance(cur.get(s), dict):
            cur[s] = {}
        cur = cur[s]
    cur[segs[-1]] = value


class MockStore:
    """mock store：只实现适配器调用面（query/query_one/insert/update/remove/list/set_context）。"""

    PermissionError = MockPermissionError

    def __init__(self):
        self.rows: dict[str, dict] = {}
        self.last_query: tuple | None = None
        self.last_context = None

    def list(self):
        return ["user", "userDeleted"]

    def get(self, name):
        if name == "user":
            return {
                "name": "user",
                "fields": {
                    "name": {"type": "string"},
                    "age": {"type": "number"},
                    "images": {
                        "type": "object",
                        "fields": {"full": {"type": "string"}},
                    },
                },
            }
        raise KeyError(name)

    def set_context(self, ctx):
        self.last_context = ctx

    async def query(self, gql, params=None):
        self.last_query = (gql, params)
        return list(self.rows.values())

    async def query_one(self, gql, params=None):
        self.last_query = (gql, params)
        rid = (params or {}).get("c0", {}).get("_id")
        return self.rows.get(rid)

    async def insert(self, name, data):
        rid = data.get("_id") or f"u{len(self.rows) + 1}"
        row = {"_id": rid, **data}
        self.rows[rid] = row
        return row

    async def update(self, name, cond, data):
        row = self.rows.get(cond.get("_id"))
        if row:
            # 模拟 store 的 $set 语义：非 `$` 前缀键自动包 $set（py-store/src/py_store/crud/write.py），
            # 键内点路径由后端寻址（Mongo $set {'a.b': v} 即嵌套写入）。
            for k, v in data.items():
                _apply_set(row, k, v)
        return row

    async def remove(self, name, cond):
        return self.rows.pop(cond.get("_id"), None)


def build_app(store, **extra):
    return create_app(store, prefix="/api", **extra)
