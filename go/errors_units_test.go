// errors_units_test.go —— 错误映射拆分单元测试（splitStoreCode 纯函数，
// 不依赖 FFI；覆盖 spec/03 500 档的 code/message 拆分契约）。
package storeapi

import (
	"errors"
	"net/http"
	"strings"
	"testing"

	gostore "github.com/coenddt/go-store"
)

func TestSplitStoreCode(t *testing.T) {
	for _, c := range []struct {
		name     string
		in       string
		wantCode string
		wantMsg  string
	}{
		{"权限码", "ERR_PERMISSION:无写入权限", "ERR_PERMISSION", "无写入权限"},
		{"嵌套 machine code 取内层", "ERR_PERMISSION:permission_denied:需要 admin 角色",
			"permission_denied", "需要 admin 角色"},
		{"上下文缺失码", "ERR_NO_CONTEXT:require_context 已开启，调用必须携带用户上下文",
			"no_context", "require_context 已开启，调用必须携带用户上下文"},
		{"text2query 码", "ERR_TEXT2QUERY:自然语言查询不可用", "ERR_TEXT2QUERY", "自然语言查询不可用"},
		{"无前缀原文透传", "dial tcp: connection refused", "STORE_ERROR", "dial tcp: connection refused"},
		{"前缀命中但消息为空", "ERR_PERMISSION:", "ERR_PERMISSION", ""},
		{"前缀相似但不匹配", "ERR_PERMISSIONX:abc", "STORE_ERROR", "ERR_PERMISSIONX:abc"},
	} {
		code, msg := splitStoreCode(c.in)
		if code != c.wantCode || msg != c.wantMsg {
			t.Fatalf("%s: got (%q, %v), want (%q, %v)", c.name, code, msg, c.wantCode, c.wantMsg)
		}
	}
}

type apiHostError struct{ name, code string }

func (e *apiHostError) Error() string     { return "host denied" }
func (e *apiHostError) ErrorName() string { return e.name }
func (e *apiHostError) ErrorCode() string { return e.code }

type outerAPIError struct{ cause error }

func (e *outerAPIError) Error() string     { return "outer failure" }
func (e *outerAPIError) Unwrap() error     { return e.cause }
func (e *outerAPIError) ErrorCode() string { return "OUTER_CODE" }

func TestPermissionAndNoContextClassification(t *testing.T) {
	tests := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
		context    bool
	}{
		{"typed permission", &apiHostError{name: "PermissionError", code: "denied_by_owner"}, 403, "denied_by_owner", true},
		{"permission prefix", errors.New("ERR_PERMISSION:no write"), 403, "ERR_PERMISSION", true},
		{"permission semantic code", errors.New("ERR_PERMISSION:denied_by_owner:no write"), 403, "denied_by_owner", true},
		{"provider no-context remains construction failure", &apiHostError{name: "NoContextError", code: "no_context"}, 401, "CONTEXT_ERROR", true},
		{"business no-context code", &apiHostError{code: "no_context"}, 403, "no_context", false},
		{"business no-context prefix", errors.New("ERR_NO_CONTEXT:missing"), 403, "no_context", false},
		{"typed not found code", &apiHostError{code: "not_found"}, 404, "not_found", false},
		{"connection timeout code", &apiHostError{code: "CONN_TIMEOUT"}, 500, "CONN_TIMEOUT", false},
		{"named database error", &apiHostError{name: "DatabaseError"}, 500, "DatabaseError", false},
		{"outer code wins over inner code", &outerAPIError{cause: &apiHostError{code: "ERR_PERMISSION:denied_by_owner:no write"}}, 500, "OUTER_CODE", false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var status int
			var code string
			if tc.context {
				mapped := mapContextError(tc.err)
				var ae *adapterError
				if !errors.As(mapped, &ae) {
					t.Fatalf("mapped=%T", mapped)
				}
				status, code = ae.Status, ae.Code
			} else {
				status, code, _ = MapError(tc.err)
			}
			if status != tc.wantStatus || code != tc.wantCode {
				t.Fatalf("status=%d code=%q want %d %q", status, code, tc.wantStatus, tc.wantCode)
			}
			if tc.wantStatus == 403 && status == http.StatusForbidden && code == "" {
				t.Fatal("empty permission code")
			}
		})
	}
}

func TestAssertSecureConfig(t *testing.T) {
	st, err := gostore.Open("sqlite::memory:")
	if err != nil {
		t.Skipf("[环境依赖] go-store FFI/SQLite 不可用: %v", err)
	}
	defer st.Close()
	if err := st.SetRequireContext(true); err != nil {
		t.Fatal(err)
	}
	err = assertSecureConfig(st, nil)
	if err == nil || !strings.HasPrefix(err.Error(), "ERR_SECURE_CONFIG:") {
		t.Fatalf("missing provider err=%v", err)
	}
	var nilProvider func(*http.Request) (*gostore.Context, error)
	if err := assertSecureConfig(st, nilProvider); err == nil {
		t.Fatal("typed nil provider must be rejected")
	}
	if err := assertSecureConfig(st, func(*http.Request) (*gostore.Context, error) { return nil, nil }); err != nil {
		t.Fatalf("provider configured: %v", err)
	}
	if err := st.SetRequireContext(false); err != nil {
		t.Fatal(err)
	}
	if err := assertSecureConfig(st, nil); err != nil {
		t.Fatalf("requireContext disabled: %v", err)
	}
}

func BenchmarkSplitStoreCode(b *testing.B) {
	for i := 0; i < b.N; i++ {
		_, _ = splitStoreCode("ERR_PERMISSION:无写入权限")
		_, _ = splitStoreCode("dial tcp: connection refused")
	}
}

// TestAdapterErrorString adapterError.Error() 透传 Message（复检覆盖率补齐：
// writeError 链路断言走状态码/code，未触达 Error() 字符串化路径）。
func TestAdapterErrorString(t *testing.T) {
	e := &adapterError{"NOT_FOUND", "记录不存在", 404}
	if got := e.Error(); got != "记录不存在" {
		t.Fatalf("Error() 应透传 Message: %q", got)
	}
}
