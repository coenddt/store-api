package storeapi

import (
	"context"
	"net/http"

	gostore "github.com/coenddt/go-store"
	"github.com/coenddt/go-store/cachestatus"
)

// headerWriter annotates the first status line. Handler errors before Write
// still pass through this wrapper, and binary downloads are not buffered.
type headerWriter struct {
	http.ResponseWriter
	request     *http.Request
	opts        Options
	cacheStatus cachestatus.Status
	wrote       bool
}

func (w *headerWriter) WriteHeader(status int) {
	if w.wrote {
		w.ResponseWriter.WriteHeader(status)
		return
	}
	w.wrote = true
	w.cacheStatus = resolveCacheStatus(w.request.Context(), w.opts.CacheStatus)
	w.Header().Set("x-cache", string(w.cacheStatus))
	w.Header().Set("x-store-degraded", boolHeader(gostore.Degraded(w.request.Context())))
	w.ResponseWriter.WriteHeader(status)
}

func (w *headerWriter) Write(body []byte) (int, error) {
	if !w.wrote {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(body)
}

func (w *headerWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func resolveCacheStatus(ctx context.Context, provider cachestatus.Provider) cachestatus.Status {
	if provider != nil {
		status, _ := cachestatus.Resolve(ctx, provider)
		return status
	}
	return cachestatus.CacheStatus(ctx)
}

func boolHeader(value bool) string {
	if value {
		return "true"
	}
	return "false"
}

// serveWithHeaders creates one request-local degradation scope and commits
// headers immediately before the handler's first response write.
func serveWithHeaders(w http.ResponseWriter, r *http.Request, opts Options, serve func(http.ResponseWriter, *http.Request)) {
	hw := &headerWriter{ResponseWriter: w, request: r, opts: opts}
	run := func(ctx context.Context) error {
		hw.request = r.WithContext(ctx)
		serve(hw, hw.request)
		return nil
	}
	_, _ = gostore.WithDegradedScope(r.Context(), run)
}
