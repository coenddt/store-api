// errors_units_test.go —— 错误映射拆分单元测试（splitStoreCode 纯函数，
// 不依赖 FFI；覆盖 spec/03 500 档的 code/message 拆分契约）。
package storeapi

import "testing"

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
			"ERR_NO_CONTEXT", "require_context 已开启，调用必须携带用户上下文"},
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
