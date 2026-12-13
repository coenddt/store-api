// errors.go —— 错误 → HTTP 状态码映射。
// 规范依据：store-api/spec/03-errors.md（判定顺序多端一致，改动必须先改 spec）。
// 遵循 no-error-masking：message 原样透传、取不到置 null（禁伪造），成功响应不得带 error 字段。

package storeapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"strings"

	gostore "github.com/coenddt/go-store"
)

// adapterError 适配层自身守卫错误（带稳定 code）。
type adapterError struct {
	Code    string
	Message string
	Status  int
}

func (e *adapterError) Error() string { return e.Message }

func invalidBody(msg string) error { return &adapterError{"INVALID_BODY", msg, http.StatusBadRequest} }
func invalidParam(msg string) error {
	return &adapterError{"INVALID_PARAM", msg, http.StatusBadRequest}
}
func notFound(msg string) error { return &adapterError{"NOT_FOUND", msg, http.StatusNotFound} }

// file 子路由错误档（spec/03 状态码映射表）：
// 未注入 resolver ⇒ 501；空体 ⇒ 400 EMPTY_BODY；超限 ⇒ 413 UPLOAD_TOO_LARGE。
func emptyBody(msg string) error { return &adapterError{"EMPTY_BODY", msg, http.StatusBadRequest} }
func tooLarge(msg string) error {
	return &adapterError{"UPLOAD_TOO_LARGE", msg, http.StatusRequestEntityTooLarge}
}
func uploadNotConfigured(msg string) error {
	return &adapterError{"UPLOAD_NOT_CONFIGURED", msg, http.StatusNotImplemented}
}
func fileNotConfigured(msg string) error {
	return &adapterError{"FILE_NOT_CONFIGURED", msg, http.StatusNotImplemented}
}

// mapContextError 分类 provider 错误（spec/04）：
// PermissionError ⇒ 403（RBAC 拒绝，与业务权限拒绝同一语义）；其余 ⇒ 401 CONTEXT_ERROR。
// go-store 的 PermissionError 判定按 core 的稳定前缀 ERR_PERMISSION:（core command/mod.rs：
// 「Host 按前缀识别，不对中文文案做脆弱匹配」——即 Go 侧的错误类型判定依据）。
// assertSecureConfig mirrors Node storeApiPlugin: fail startup when context is
// mandatory but no request identity provider was configured.
func assertSecureConfig(st *gostore.Store, provider any) error {
	if st == nil || !isNilErrorProvider(provider) {
		return nil
	}
	required, err := st.RequireContext()
	if err != nil {
		return fmt.Errorf("storeapi.New 读取 requireContext 失败: %w", err)
	}
	if required {
		return errors.New("ERR_SECURE_CONFIG: 宿主已开启上下文强制（fail-secure）但未配置 ContextProvider；" +
			"请注入从请求解析身份的 ContextProvider（spec/04-context.md），" +
			"无需鉴权的内部服务请显式 SetRequireContext(false) 后再装配")
	}
	return nil
}

func isNilErrorProvider(provider any) bool {
	if provider == nil {
		return true
	}
	value := reflect.ValueOf(provider)
	switch value.Kind() {
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Ptr, reflect.Slice:
		return value.IsNil()
	default:
		return false
	}
}

func mapContextError(err error) error {
	if isPermissionError(err) {
		return &adapterError{permissionResponseCode(err), err.Error(), http.StatusForbidden}
	}
	msg := ""
	if err != nil {
		msg = err.Error()
	}
	return &adapterError{"CONTEXT_ERROR", msg, http.StatusUnauthorized}
}

// isPermissionError 按稳定前缀判定（core ERR_PERM_PREFIX 契约），禁按文案匹配。
func isPermissionError(err error) bool {
	if err == nil {
		return false
	}
	if named, ok := hostErrorName(err); ok && named == "PermissionError" {
		return true
	}
	return strings.HasPrefix(err.Error(), "ERR_PERMISSION:")
}

func hostErrorCode(err error) (string, bool) {
	var coded interface{ ErrorCode() string }
	if errors.As(err, &coded) && coded.ErrorCode() != "" {
		return coded.ErrorCode(), true
	}
	return "", false
}

func hostErrorName(err error) (string, bool) {
	var named interface{ ErrorName() string }
	if errors.As(err, &named) && named.ErrorName() != "" {
		return named.ErrorName(), true
	}
	return "", false
}

func storeErrorCode(err error) string {
	var coded interface{ ErrorCode() string }
	if errors.As(err, &coded) && coded.ErrorCode() != "" {
		return coded.ErrorCode()
	}
	if named, ok := hostErrorName(err); ok {
		return named
	}
	return "ERR_PERMISSION"
}

// isNoContextError 判定 requireContext 开启且 ctx 缺失（core 稳定前缀 ERR_NO_CONTEXT:）。
// 与 isPermissionError 同构（core 类型级契约），同属权限类 ⇒ 403。
func isNoContextError(err error) bool {
	if err == nil {
		return false
	}
	var coded interface{ ErrorCode() string }
	if errors.As(err, &coded) && coded.ErrorCode() == "no_context" {
		return true
	}
	return strings.HasPrefix(err.Error(), "ERR_NO_CONTEXT:")
}

// gqlParsePrefix GQL 解析失败的稳定前缀（core pipeline/parse.rs；spec/03 v1 修订：
// 与 ERR_PERM_PREFIX 同构的类型级契约，四端按前缀判定 → 400 GQL_PARSE）。
const gqlParsePrefix = "ERR_GQL_PARSE:"

func isGqlParseError(err error) bool {
	return err != nil && strings.HasPrefix(err.Error(), gqlParsePrefix)
}

// gqlParseMessage 剥离稳定前缀取 core 原文。
func gqlParseMessage(err error) string {
	return strings.TrimPrefix(err.Error(), gqlParsePrefix)
}

// isNotFoundError 判定写探针未命中（core 稳定前缀 ERR_NOT_FOUND:）。
// 与 isPermissionError 同构（core 类型级契约）；spec/03 v2 收口：资源不存在统一 404。
func isNotFoundError(err error) bool {
	if err == nil {
		return false
	}
	if code, ok := hostErrorCode(err); ok && (code == "not_found" || code == "ERR_NOT_FOUND") {
		return true
	}
	s := err.Error()
	return s == "ERR_NOT_FOUND" || strings.HasPrefix(s, "ERR_NOT_FOUND:")
}

// resourceNotFoundPrefix 下载 resolver 读取时「资源无任何可读副本」的稳定前缀
// （spec/03：core resourceOpen 零副本 ⇒ 404 NOT_FOUND，message 剥前缀取原文）。
const resourceNotFoundPrefix = "ERR_RESOURCE_NOT_FOUND:"

func isResourceNotFoundError(err error) bool {
	return err != nil && strings.HasPrefix(err.Error(), resourceNotFoundPrefix)
}

func permissionResponseCode(err error) string {
	return responseStoreCode(err)
}

func responseStoreCode(err error) string {
	return gostore.StoreErrorCode(err)
}

// errorPayload 统一错误形态（spec/03）：
// {"error":{"code":"<store 错误名或适配层错误名>","message":"<原文，原样透传>"}}
// message 取不到时显式 null（禁伪造）。
func errorPayload(code string, message any) map[string]any {
	return map[string]any{
		"error": map[string]any{"code": code, "message": message},
	}
}

// MapError 按 store-api/spec/03 返回 HTTP 状态、稳定 code 与原始 message。
// 自定义端点与网关复用本函数，避免维护第三份错误码表。message 在无错误时为 null。
func MapError(err error) (status int, code string, message any) {
	var ae *adapterError
	switch {
	case err == nil:
		return http.StatusInternalServerError, "STORE_ERROR", nil
	case asAdapterError(err, &ae):
		status, code, message = ae.Status, ae.Code, ae.Message
	case guardStatus(responseStoreCode(err)) != 0:
		code = responseStoreCode(err)
		status, message = guardStatus(code), err.Error()
	case responseStoreCode(err) == "FST_ERR_CTP_INVALID_JSON_BODY" || responseStoreCode(err) == "FST_ERR_CTP_EMPTY_JSON_BODY":
		status, code, message = http.StatusBadRequest, "INVALID_BODY", err.Error()
	case responseStoreCode(err) == "FST_ERR_CTP_BODY_TOO_LARGE":
		status, code, message = http.StatusRequestEntityTooLarge, "UPLOAD_TOO_LARGE", err.Error()
	case responseStoreCode(err) == "CONTEXT_ERROR" || strings.HasPrefix(err.Error(), "CONTEXT_ERROR:"):
		status, code, message = http.StatusUnauthorized, "CONTEXT_ERROR", strings.TrimPrefix(err.Error(), "CONTEXT_ERROR:")
	case isPermissionError(err):
		status, code, message = http.StatusForbidden, permissionResponseCode(err), err.Error()
	case isNoContextError(err):
		// spec/03 判定顺序第 3 层：权限类同档 —— NoContext（core 稳定前缀
		// ERR_NO_CONTEXT:，machine code `no_context`）⇒ 403，与 PermissionError 同档。
		status, code, message = http.StatusForbidden, permissionResponseCode(err), err.Error()
	case isGqlParseError(err):
		// spec/03 判定顺序第 3 层：GQL 解析失败 → 400 GQL_PARSE（message 剥前缀取原文）
		status, code, message = http.StatusBadRequest, "GQL_PARSE", gqlParseMessage(err)
	case isNotFoundError(err):
		// spec/03 判定顺序第 4 层（v2 收口）：写探针未命中（ERR_NOT_FOUND:）⇒
		// 「资源不存在统一 404」；code 保留 core machine code `not_found`，message 原样透传。
		status, code, message = http.StatusNotFound, "not_found", err.Error()
	case isResourceNotFoundError(err):
		// spec/03 判定顺序第 4 层：resolver 读取时资源无任何可读副本
		// （ERR_RESOURCE_NOT_FOUND:）⇒ 404 NOT_FOUND，message 剥前缀取原文。
		status, code, message = http.StatusNotFound, "NOT_FOUND",
			strings.TrimPrefix(err.Error(), resourceNotFoundPrefix)
	default:
		// Node fallback: err.code → err.name → stable prefix → STORE_ERROR.
		status = http.StatusInternalServerError
		code, message = responseStoreCode(err), err.Error()
	}

	return status, code, message
}

func guardStatus(code string) int {
	switch code {
	case "INVALID_PARAM", "INVALID_BODY", "EMPTY_BODY":
		return http.StatusBadRequest
	case "NOT_FOUND":
		return http.StatusNotFound
	case "UPLOAD_TOO_LARGE":
		return http.StatusRequestEntityTooLarge
	case "UPLOAD_NOT_CONFIGURED", "FILE_NOT_CONFIGURED":
		return http.StatusNotImplemented
	default:
		return 0
	}
}

// WriteError exposes the single REST error envelope to endpoint/gateway hosts.
func WriteError(w http.ResponseWriter, err error) { writeError(w, err) }

// writeError 单一错误出口（spec/03）。
func writeError(w http.ResponseWriter, err error) {
	status, code, message := MapError(err)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(errorPayload(code, message))
}

// splitStoreCode 把 go-store 错误串拆成 code 与 message：
// 形如 "ERR_PERMISSION:无写入权限" 的带码错误拆分；其余 code=STORE_ERROR、message 原文。
func splitStoreCode(s string) (string, any) {
	for _, prefix := range []string{"ERR_PERMISSION:", "ERR_NO_CONTEXT:", "ERR_TEXT2QUERY:"} {
		if strings.HasPrefix(s, prefix) {
			rest := strings.TrimPrefix(s, prefix)
			code, _ := gostore.StableStoreCode(s)
			if i := strings.IndexByte(rest, ':'); i >= 0 && rest[:i] != "" {
				rest = rest[i+1:]
			}
			return code, rest
		}
	}
	return "STORE_ERROR", s
}

func asAdapterError(err error, target **adapterError) bool {
	if e, ok := err.(*adapterError); ok {
		*target = e
		return true
	}
	return false
}

// 确保 gostore 依赖（前缀契约文档引用）不被误删
var _ = gostore.Context{}
