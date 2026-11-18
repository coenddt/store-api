"""conformance runner：直接消费 ../../conformance/cases/*.json 执行并断言 HTTP 行为。

与 node / go / rust 端同一份用例（conformance/README.md：语义变更必须先改 spec，
再各端实现，再补这里的用例——四端不一致即为缺陷）。

v1：用例 JSON 由 runner 直接加载执行（此前 cases/*.json 仅 go / rust 消费，
node / py 靠各自 smoke 手工对齐，语义漂移无法被用例资产本身拦住）。
装配仍是 mock store（与 smoke 同一份 ``support.MockStore``），故 dataKeys 只断言键存在、不比对值。
"""

import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent))
from support import MockStore, build_app  # noqa: E402 —— support 内含路径注入

CASES_DIR = Path(__file__).resolve().parents[2] / "conformance" / "cases"


def _assert_gql_balanced(gql: str) -> None:
    """GQL 完整性校验：core 对未闭合的 ``(`` 抛 ``ERR_GQL_PARSE``。

    mock 只承担这条最小宿主语义——适配层不解析 q（spec/02），故非法 GQL 的 400
    只能由 store 侧产生；缺了它，py 端会把 core 的拒绝静默成 200。
    """
    depth = 0
    for ch in gql:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        if depth < 0:
            break
    if depth != 0:
        raise RuntimeError(f"ERR_GQL_PARSE:意外的 token（括号不平衡）: {gql}")


class ConformanceStore(MockStore):
    """conformance 专用 mock store：在 smoke 桩上补 core 的最小 GQL 完整性语义（同 node runner）。"""

    async def query(self, gql, params=None):
        _assert_gql_balanced(gql)
        return await super().query(gql, params)


def _resolvers(opts: dict) -> dict:
    """用例级 mock resolver（conformance/README.md 的 opts 契约；未声明档位保持未注入 ⇒ 501）。"""
    extra = {}
    if (opts.get("fileResolver") or opts.get("fileResolverNotFound")) and not opts.get(
        "noFileResolver"
    ):
        not_found = bool(opts.get("fileResolverNotFound"))

        async def _file_resolver(request, rec, rid):
            if not_found:
                # core 的 resource open 在「零副本」时抛带稳定前缀的错误（spec/03 判定顺序第 4 层）
                raise FileNotFoundError("ERR_RESOURCE_NOT_FOUND:资源不存在或无可读副本")
            return {
                "body": b"mock-bytes",
                "contentType": "text/plain; charset=utf-8",
                "fileName": "mock",
            }

        extra["file_resolver"] = _file_resolver
    if opts.get("uploadResolver") and not opts.get("noUploadResolver"):

        async def _upload_resolver(request, rec, rid):
            return {"ref": "ref://mock"}

        extra["upload_resolver"] = _upload_resolver
    return extra


def _payload(step: dict) -> dict:
    """步骤体 → TestClient 入参：``raw:<bytes>`` 是原始字节体约定（空 ``raw:`` ⇒ 零长体，空体档）。"""
    body = step.get("body")
    if body is None:
        return {}
    if isinstance(body, str) and body.startswith("raw:"):
        return {"content": body[4:].encode("utf-8")}
    return {"json": body}


def _json_of(res):
    """响应体 → JSON（仅 JSON content-type 解析；文件下载等二进制体返回 None）"""
    if not res.headers.get("content-type", "").startswith("application/json"):
        return None
    return res.json()


def _assert_step(step: dict, path: str, res, index: int) -> None:
    """单步三断言：status → error.code → dataKeys（spec/03 错误形态；顺序与 go runner 一致）。"""
    exp = step.get("expect") or {}
    body = _json_of(res)
    where = f"step {index} {step['method']} {path}"
    assert res.status_code == exp["status"], f"{where} status（响应: {res.text}）"
    if exp.get("errorCode"):
        assert body and body.get("error"), f"{where} 缺 error 对象（响应: {res.text}）"
        assert body["error"]["code"] == exp["errorCode"], (
            f"{where} error.code（响应: {res.text}）"
        )
    keys = exp.get("dataKeys") or []
    if keys:
        assert isinstance(body, dict) and isinstance(body.get("data"), dict), (
            f"{where} 缺 data 对象（响应: {res.text}）"
        )
        for key in keys:
            assert key in body["data"], f"{where} data 缺键 {key}（响应: {res.text}）"


def _run_case(case: dict) -> None:
    """跑一份用例：{id} 以最近创建的 _id 替换（go / rust runner 同语义）"""
    store = ConformanceStore()
    client = TestClient(build_app(store, **_resolvers(case.get("opts") or {})))
    created_id = ""
    for i, step in enumerate(case["steps"]):
        path = step["path"].replace("{id}", created_id)
        res = client.request(
            step["method"], path, headers=step.get("headers"), **_payload(step)
        )
        _assert_step(step, path, res, i)
        data = (_json_of(res) or {}).get("data")
        if isinstance(data, dict) and isinstance(data.get("_id"), str) and data["_id"]:
            created_id = data["_id"]  # useCreatedId 步骤的占位替换源


CASE_FILES = sorted(CASES_DIR.glob("*.json"))
assert CASE_FILES, f"conformance 用例目录为空: {CASES_DIR}"


@pytest.mark.parametrize("case_file", CASE_FILES, ids=[p.name for p in CASE_FILES])
def test_conformance_case(case_file):
    _run_case(json.loads(case_file.read_text(encoding="utf-8")))
