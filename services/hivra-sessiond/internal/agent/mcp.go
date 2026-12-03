package agent

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
)

type RPCInvoker func(method string, params map[string]any) (any, error)

type MCPRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type MCPResponse struct {
	JSONRPC string    `json:"jsonrpc"`
	ID      any       `json:"id,omitempty"`
	Result  any       `json:"result,omitempty"`
	Error   *MCPError `json:"error,omitempty"`
}

type MCPError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type mcpToolDef struct {
	Name        string         `json:"name"`
	Category    string         `json:"-"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

var mcpTools = []mcpToolDef{
	{
		Name: "hivra_skill_guide", Category: "docs",
		Description: "Return live, version-matched Hivra stack workflow recipes and CLI examples.",
		InputSchema: map[string]any{"type": "object", "properties": map[string]any{"topic": map[string]any{"type": "string"}}},
	},
	{
		Name: "hivra_session_list", Category: "read",
		Description: "List all durable Hivra sessions, windows, blocks, and live OSC 7501 statuses.",
		InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
	},
	{
		Name: "hivra_inbox_list", Category: "read",
		Description: "List every blocked, done, or failed OSC 7501 status item needing human attention.",
		InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
	},
	{
		Name: "hivra_term_run", Category: "block.write",
		Description: "Run a command in a new terminal window or split pane beside the user.",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"session_id": map[string]any{"type": "string"},
				"block_id":   map[string]any{"type": "string"},
				"split":      map[string]any{"type": "string", "enum": []string{"right", "left", "above", "below"}},
				"ratio":      map[string]any{"type": "integer"},
				"label":      map[string]any{"type": "string"},
				"cwd":        map[string]any{"type": "string"},
				"command":    map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
				"focus":      map[string]any{"type": "boolean"},
			},
			"required": []string{"command"},
		},
	},
	{
		Name: "hivra_term_capture", Category: "read",
		Description: "Read a terminal block's screen and scrollback.",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"session_id": map[string]any{"type": "string"},
				"block_id":   map[string]any{"type": "string"},
				"trim":       map[string]any{"type": "boolean"},
				"lines":      map[string]any{"type": "integer"},
			},
		},
	},
	{
		Name: "hivra_term_send", Category: "block.write",
		Description: "Type text into a terminal block.",
		InputSchema: map[string]any{
			"type":       "object",
			"properties": map[string]any{"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}, "data": map[string]any{"type": "string"}},
			"required":   []string{"data"},
		},
	},
	{
		Name: "hivra_term_wait", Category: "read",
		Description: "Wait for a terminal block command to finish and return its exit code.",
		InputSchema: map[string]any{
			"type":       "object",
			"properties": map[string]any{"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}},
		},
	},
	{
		Name: "hivra_forward_open", Category: "forward.open",
		Description: "Open a port forward / Hivra preview link for a running dev server.",
		InputSchema: map[string]any{
			"type":       "object",
			"properties": map[string]any{"port": map[string]any{"type": "integer"}, "shared": map[string]any{"type": "boolean"}},
			"required":   []string{"port"},
		},
	},
	{
		Name: "hivra_ui_prompt", Category: "ui.prompt",
		Description: "Ask the user a non-blocking input, pick, or confirm question in Hivra's command palette.",
		InputSchema: map[string]any{
			"type":       "object",
			"properties": map[string]any{"kind": map[string]any{"type": "string"}, "title": map[string]any{"type": "string"}, "placeholder": map[string]any{"type": "string"}},
			"required":   []string{"kind", "title"},
		},
	},
}

// ServeMCP runs the non-colliding `hivra-stack` stdio JSON-RPC 2.0 MCP server.
func ServeMCP(in io.Reader, out io.Writer, tier PermissionTier, invoke RPCInvoker) error {
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	enc := json.NewEncoder(out)

	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var req MCPRequest
		if err := json.Unmarshal(line, &req); err != nil {
			_ = enc.Encode(MCPResponse{JSONRPC: "2.0", Error: &MCPError{Code: -32700, Message: "parse error"}})
			continue
		}
		if req.ID == nil {
			// Per JSON-RPC 2.0, notifications never receive responses.
			continue
		}

		var resp MCPResponse
		resp.JSONRPC = "2.0"
		resp.ID = req.ID

		switch req.Method {
		case "initialize":
			resp.Result = map[string]any{
				"protocolVersion": "2024-11-05",
				"serverInfo":      map[string]any{"name": "hivra-stack", "version": "1.0.0"},
				"capabilities":    map[string]any{"tools": map[string]any{}},
			}
		case "tools/list":
			visible := []mcpToolDef{}
			for _, td := range mcpTools {
				if TierAllowsCategory(tier, td.Category) {
					visible = append(visible, td)
				}
			}
			resp.Result = map[string]any{"tools": visible}
		case "tools/call":
			var call struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			}
			if err := json.Unmarshal(req.Params, &call); err != nil {
				resp.Error = &MCPError{Code: -32602, Message: "invalid tool call params"}
				break
			}
			var matched *mcpToolDef
			for i := range mcpTools {
				if mcpTools[i].Name == call.Name {
					matched = &mcpTools[i]
					break
				}
			}
			if matched == nil {
				resp.Error = &MCPError{Code: -32601, Message: fmt.Sprintf("unknown tool %q", call.Name)}
				break
			}
			if !TierAllowsCategory(tier, matched.Category) {
				resp.Error = &MCPError{Code: -32003, Message: fmt.Sprintf("permission denied: tier %q does not allow %s", tier, matched.Name)}
				break
			}
			result, err := dispatchMCPTool(matched.Name, call.Arguments, invoke)
			if err != nil {
				resp.Result = map[string]any{
					"isError": true,
					"content": []map[string]any{{"type": "text", "text": err.Error()}},
				}
			} else {
				text, _ := json.MarshalIndent(result, "", "  ")
				resp.Result = map[string]any{
					"content": []map[string]any{{"type": "text", "text": string(text)}},
				}
			}
		default:
			resp.Error = &MCPError{Code: -32601, Message: fmt.Sprintf("method not found: %s", req.Method)}
		}
		if err := enc.Encode(resp); err != nil {
			return err
		}
	}
	return scanner.Err()
}

func dispatchMCPTool(name string, args map[string]any, invoke RPCInvoker) (any, error) {
	if args == nil {
		args = map[string]any{}
	}
	switch name {
	case "hivra_skill_guide":
		topic, _ := args["topic"].(string)
		return map[string]any{"guide": LiveSkillGuide(topic)}, nil
	case "hivra_session_list":
		return invoke("session.list", map[string]any{})
	case "hivra_inbox_list":
		return invoke("inbox.list", map[string]any{})
	case "hivra_term_run":
		return invoke("session.run", args)
	case "hivra_term_capture":
		return invoke("block.capture", args)
	case "hivra_term_send":
		return invoke("block.write", args)
	case "hivra_term_wait":
		return invoke("block.wait", args)
	case "hivra_forward_open":
		return invoke("forward.open", args)
	case "hivra_ui_prompt":
		return invoke("ui.prompt", args)
	default:
		return nil, fmt.Errorf("unhandled tool %s", name)
	}
}
