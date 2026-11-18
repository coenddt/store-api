# conformance — 四端一致性用例

同一份场景 JSON（`cases/*.json`），node / py / go / rust 四端各自的 runner 加载执行，断言 HTTP 行为逐项一致。语义变更必须先改 `spec/`，再各端实现，再补这里的用例——三者不一致即为缺陷。

## 用例文件格式

```json
{
  "name": "users-crud",
  "resource": "user",
  "steps": [
    { "method": "POST", "path": "/api/user", "body": {"name": "a", "age": 1}, "expect": {"status": 201, "dataKeys": ["name", "age"]} }
  ]
}
```

`expect` 支持键：`status`（状态码）、`errorCode`（错误码）、`dataKeys`（data 中必须出现的键，用于规避 mock/真实 store 的字段差异）。

`opts` 为用例级适配器选项提示（runner 据此装配 resolver；node / py 装配 mock 桩，go / rust 装配真实 store + 注入 resolver）：

- `fileResolver: true` / `uploadResolver: true`：注入最小 mock resolver（下载回固定字节、上传回固定 `ref`）；
- `fileResolverNotFound: true`：注入的 mock 下载 resolver 读取时抛 `ERR_RESOURCE_NOT_FOUND:` 前缀错误，用于验证 404 `NOT_FOUND`；
- `noFileResolver: true` / `noUploadResolver: true`：显式不注入，用于验证 501。

> 超限（413 `UPLOAD_TOO_LARGE`）不落在 JSON 用例：32MB 字节体塞进 JSON 不现实，该场景由各端 smoke 测试通过临时调小 `uploadLimit`（如 `uploadLimit: 16`）覆盖。

## 现状

- **v1 已落地**：四端 runner 均直接消费 `cases/*.json` 执行并断言——
  `node/test/conformance.test.js`、`py/tests/test_conformance.py`、
  `go/conformance_test.go`、`rust/tests/conformance.rs`。
  - node / py：装配 mock store（`test-support/helpers.js` / `tests/support.py`，与各自 smoke 共用同一份桩），故 `dataKeys` **只断言键存在、不比对值**。
  - go / rust：装配真实 SQLite 全链路，`dataKeys` 可按真实字段比对。
- **mock 承担的宿主语义**：适配层不解析 `q`（spec/02），故非法 GQL 的 400 只可能由 store 侧产生。node / py 的 conformance store 在 `query` 上补**一条**最小语义——括号平衡校验，抛 `ERR_GQL_PARSE:` 前缀错误；不含词法 / 语义分析，其余 GQL 用例两端仍按透传处理。
- **未覆盖项**（用例资产当前不含，避免四端不同源）：401 / 403 / 500 错误档、413 超限档（后者由各端 smoke 覆盖，见上方注记）。
- **运行方式**：node `npm test`（即 `node --test`，自动发现 `test/`；`node --test test/` 在 Node 24 会报 MODULE_NOT_FOUND）；py `python -m pytest tests -q`（`PYTHONPATH=src`）。

## 用例清单

- `users-crud.json`（9 步）：CRUD 全链路（201 建 / 200 读改删）+ GQL 查询透传 + 错误矩阵（`NOT_FOUND` 404、`INVALID_BODY` 400、`INVALID_PARAM` 400、`GQL_PARSE` 400）
- `users-file.json`：下载路由（注入 `fileResolver`：200；记录缺失 404）
- `users-file-upload.json`（8 步）：上传路由（注入 `uploadResolver`：200 回写 / `EMPTY_BODY` 400 空体 / 记录缺失 404 / `field` 点路径 4 档——`images.full` 正档 200，`age` / `nope` / `_id` 三反档均 `INVALID_PARAM` 400）
- `users-file-unconfigured.json`：未注入 resolver（下载 501 `FILE_NOT_CONFIGURED` / 上传 501 `UPLOAD_NOT_CONFIGURED`）
- `users-file-resource-missing.json`：下载路由资源无任何可读副本（404 `NOT_FOUND`）
