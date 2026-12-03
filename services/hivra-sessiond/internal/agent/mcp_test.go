package agent

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestMCPServeEnforcesTierAndServesLiveDocs(t *testing.T) {
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"hivra_term_run","arguments":{"command":["echo","hi"]}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"hivra_skill_guide","arguments":{"topic":"terminal"}}}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	err := ServeMCP(strings.NewReader(input), &out, TierObserve, func(method string, params map[string]any) (any, error) {
		return map[string]any{"called": method}, nil
	})
	if err != nil {
		t.Fatalf("ServeMCP error: %v", err)
	}

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 4 {
		t.Fatalf("expected 4 JSON-RPC responses, got %d: %s", len(lines), out.String())
	}

	if strings.Contains(lines[1], "hivra_term_run") {
		t.Fatalf("observe tier leaked write tool in tools/list: %s", lines[1])
	}

	var r3 MCPResponse
	_ = json.Unmarshal([]byte(lines[2]), &r3)
	if r3.Error == nil || !strings.Contains(r3.Error.Message, "permission denied") {
		t.Fatalf("expected permission denied on write tool in observe tier, got %+v", r3)
	}

	if !strings.Contains(lines[3], "hivra term run") {
		t.Fatalf("expected live skill guide in response 4, got %s", lines[3])
	}
}
