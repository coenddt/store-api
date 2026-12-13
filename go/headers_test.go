package storeapi

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	gostore "github.com/coenddt/go-store"
	"github.com/coenddt/go-store/cachestatus"
)

func TestResponseHeadersSuccessErrorAndRequestDegradation(t *testing.T) {
	cachestatus.SetCacheStatus(nil)
	t.Cleanup(func() { cachestatus.SetCacheStatus(nil) })

	srv, st := freshServer(t, Options{Prefix: "/api"})
	defer srv.Close()

	status, body := doJSON(t, http.MethodGet, srv.URL+"/api/order", "")
	if status != http.StatusOK {
		t.Fatalf("list status=%d body=%+v", status, body)
	}
	resp, err := http.Get(srv.URL + "/api/order")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.Header.Get("x-cache") != "BYPASS" || resp.Header.Get("x-store-degraded") != "false" {
		t.Fatalf("success headers cache=%q degraded=%q", resp.Header.Get("x-cache"), resp.Header.Get("x-store-degraded"))
	}

	missing, err := http.Get(srv.URL + "/api/order/missing")
	if err != nil {
		t.Fatal(err)
	}
	_ = missing.Body.Close()
	if missing.StatusCode != http.StatusNotFound {
		t.Fatalf("missing status=%d", missing.StatusCode)
	}
	if missing.Header.Get("x-cache") != "BYPASS" || missing.Header.Get("x-store-degraded") != "false" {
		t.Fatalf("error headers cache=%q degraded=%q", missing.Header.Get("x-cache"), missing.Header.Get("x-store-degraded"))
	}

	// Exercise the same request context path used by query/vector fallback.
	req := httptest.NewRequest(http.MethodGet, "/api/order", nil)
	rec := httptest.NewRecorder()
	mux := http.NewServeMux()
	if err := New(mux, st, Options{
		Prefix: "/api",
		CacheStatus: func(context.Context) (cachestatus.Status, error) {
			return cachestatus.HIT, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	// Mark through the owning Store from inside the request handler chain.
	// Query execution uses the same context and marks real fallbacks.
	provider := func(ctx context.Context) (cachestatus.Status, error) {
		gostore.RecordDegraded(ctx, map[string]any{"code": "testFallback", "message": "fallback"})
		return cachestatus.MISS, nil
	}
	mux2 := http.NewServeMux()
	if err := New(mux2, st, Options{Prefix: "/api", CacheStatus: provider}); err != nil {
		t.Fatal(err)
	}
	mux2.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Header().Get("x-cache") != "MISS" || rec.Header().Get("x-store-degraded") != "true" {
		t.Fatalf("degraded response code=%d cache=%q degraded=%q body=%s", rec.Code, rec.Header().Get("x-cache"), rec.Header().Get("x-store-degraded"), rec.Body.String())
	}
}

func TestCacheProviderFailureAndInvalidValueBecomeBypass(t *testing.T) {
	for _, tc := range []struct {
		name     string
		provider cachestatus.Provider
		code     string
	}{
		{name: "error", provider: func(context.Context) (cachestatus.Status, error) { return cachestatus.HIT, errors.New("boom") }, code: "cacheStatusFailed"},
		{name: "invalid", provider: func(context.Context) (cachestatus.Status, error) { return "MAYBE", nil }, code: "cacheStatusInvalid"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var events []cachestatus.Event
			old := cachestatus.Feedback
			cachestatus.SetFeedback(func(event cachestatus.Event) { events = append(events, event) })
			defer cachestatus.SetFeedback(old)
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/api/order", nil)
			hw := &headerWriter{ResponseWriter: rec, request: req, opts: Options{CacheStatus: tc.provider}}
			hw.WriteHeader(http.StatusOK)
			if rec.Header().Get("x-cache") != "BYPASS" {
				t.Fatalf("cache=%q", rec.Header().Get("x-cache"))
			}
			if len(events) != 1 || events[0].Code != tc.code {
				t.Fatalf("events=%+v want=%s", events, tc.code)
			}
		})
	}
}
