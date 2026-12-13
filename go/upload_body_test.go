package storeapi

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestUploadResolverReceivesValidatedBody(t *testing.T) {
	var received []byte
	srv := freshFileServer(t, Options{
		Prefix:      "/api",
		UploadLimit: 64,
		UploadResolver: func(r *http.Request, _ map[string]any, _ string) (*UploadOut, error) {
			body, err := io.ReadAll(r.Body)
			if err != nil {
				return nil, err
			}
			received = body
			return &UploadOut{Ref: "ref://body"}, nil
		},
	})
	id := ladderProbeRecord(t, srv, `{"title":"body"}`)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/asset/"+id+"/file", nil)
	req.Body = io.NopCloser(strings.NewReader("abc"))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(received) != "abc" {
		t.Fatalf("status=%d received=%q", resp.StatusCode, received)
	}
}
