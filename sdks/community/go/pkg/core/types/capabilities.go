package types

import (
	"encoding/json"
	"fmt"
	"math/big"
	"strconv"
	"strings"
)

// Capability declarations describe an agent's advertised behavior. They do
// not themselves implement transports, persistence, execution, or delegation.

// SubagentInfo describes a sub-agent that a parent agent can invoke.
type SubagentInfo struct {
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
}

// IdentityCapabilities contains agent metadata used for discovery and display.
type IdentityCapabilities struct {
	Name             *string         `json:"name,omitempty"`
	Type             *string         `json:"type,omitempty"`
	Description      *string         `json:"description,omitempty"`
	Version          *string         `json:"version,omitempty"`
	Provider         *string         `json:"provider,omitempty"`
	DocumentationURL *string         `json:"documentationUrl,omitempty"`
	Metadata         *map[string]any `json:"metadata,omitempty"`
}

// TransportCapabilities describes supported connection mechanisms.
type TransportCapabilities struct {
	Streaming         *bool `json:"streaming,omitempty"`
	Websocket         *bool `json:"websocket,omitempty"`
	HTTPBinary        *bool `json:"httpBinary,omitempty"`
	PushNotifications *bool `json:"pushNotifications,omitempty"`
	Resumable         *bool `json:"resumable,omitempty"`
}

// ToolsCapabilities describes tool calling and agent-provided tools.
type ToolsCapabilities struct {
	Supported      *bool   `json:"supported,omitempty"`
	Items          *[]Tool `json:"items,omitempty"`
	ParallelCalls  *bool   `json:"parallelCalls,omitempty"`
	ClientProvided *bool   `json:"clientProvided,omitempty"`
}

// OutputCapabilities describes supported output formats.
type OutputCapabilities struct {
	StructuredOutput   *bool     `json:"structuredOutput,omitempty"`
	SupportedMimeTypes *[]string `json:"supportedMimeTypes,omitempty"`
}

// StateCapabilities describes state and memory support.
type StateCapabilities struct {
	Snapshots       *bool `json:"snapshots,omitempty"`
	Deltas          *bool `json:"deltas,omitempty"`
	Memory          *bool `json:"memory,omitempty"`
	PersistentState *bool `json:"persistentState,omitempty"`
}

// MultiAgentCapabilities describes coordination with other agents.
type MultiAgentCapabilities struct {
	Supported  *bool           `json:"supported,omitempty"`
	Delegation *bool           `json:"delegation,omitempty"`
	Handoffs   *bool           `json:"handoffs,omitempty"`
	Subagents  *[]SubagentInfo `json:"subagents,omitempty"`
}

// ReasoningCapabilities describes visible reasoning support.
type ReasoningCapabilities struct {
	Supported *bool `json:"supported,omitempty"`
	Streaming *bool `json:"streaming,omitempty"`
	Encrypted *bool `json:"encrypted,omitempty"`
}

// MultimodalInputCapabilities describes accepted input modalities.
type MultimodalInputCapabilities struct {
	Image *bool `json:"image,omitempty"`
	Audio *bool `json:"audio,omitempty"`
	Video *bool `json:"video,omitempty"`
	PDF   *bool `json:"pdf,omitempty"`
	File  *bool `json:"file,omitempty"`
}

// MultimodalOutputCapabilities describes produced output modalities.
type MultimodalOutputCapabilities struct {
	Image *bool `json:"image,omitempty"`
	Audio *bool `json:"audio,omitempty"`
}

// MultimodalCapabilities groups input and output modality declarations.
type MultimodalCapabilities struct {
	Input  *MultimodalInputCapabilities  `json:"input,omitempty"`
	Output *MultimodalOutputCapabilities `json:"output,omitempty"`
}

// ExecutionCapabilities describes execution support and integral limits.
//
// Limits are nonnegative integers no greater than 2^53-1, as required by the
// protocol schema. Pointers distinguish omitted limits from explicit zero.
type ExecutionCapabilities struct {
	CodeExecution    *bool  `json:"codeExecution,omitempty"`
	Sandboxed        *bool  `json:"sandboxed,omitempty"`
	MaxIterations    *int64 `json:"maxIterations,omitempty"`
	MaxExecutionTime *int64 `json:"maxExecutionTime,omitempty"`
}

const maxCapabilityLimit int64 = 1<<53 - 1

// MarshalJSON rejects limits outside the protocol's shared integer range.
func (c ExecutionCapabilities) MarshalJSON() ([]byte, error) {
	for _, field := range []struct {
		name  string
		value *int64
	}{{"maxIterations", c.MaxIterations}, {"maxExecutionTime", c.MaxExecutionTime}} {
		if field.value != nil && (*field.value < 0 || *field.value > maxCapabilityLimit) {
			return nil, fmt.Errorf("%s: must be an integer between 0 and %d", field.name, maxCapabilityLimit)
		}
	}
	type alias ExecutionCapabilities
	return json.Marshal(alias(c))
}

// UnmarshalJSON accepts in-range integral JSON spellings for execution limits,
// including decimal and exponent notation. Unknown fields retain the
// package's normal permissive encoding/json behavior. Optional null limits
// normalize to absence and are omitted when encoded.
func (c *ExecutionCapabilities) UnmarshalJSON(data []byte) error {
	type executionCapabilitiesAlias ExecutionCapabilities
	var wire struct {
		executionCapabilitiesAlias
		MaxIterations    json.RawMessage `json:"maxIterations"`
		MaxExecutionTime json.RawMessage `json:"maxExecutionTime"`
	}
	wire.executionCapabilitiesAlias = executionCapabilitiesAlias(*c)
	if c.CodeExecution != nil {
		value := *c.CodeExecution
		wire.CodeExecution = &value
	}
	if c.Sandboxed != nil {
		value := *c.Sandboxed
		wire.Sandboxed = &value
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	decoded := ExecutionCapabilities(wire.executionCapabilitiesAlias)

	var err error
	if len(wire.MaxIterations) != 0 {
		decoded.MaxIterations, err = decodeIntegralLimit(wire.MaxIterations)
		if err != nil {
			return fmt.Errorf("maxIterations: %w", err)
		}
	}
	if len(wire.MaxExecutionTime) != 0 {
		decoded.MaxExecutionTime, err = decodeIntegralLimit(wire.MaxExecutionTime)
		if err != nil {
			return fmt.Errorf("maxExecutionTime: %w", err)
		}
	}
	*c = decoded
	return nil
}

func decodeIntegralLimit(raw json.RawMessage) (*int64, error) {
	s := string(raw)
	if s == "null" {
		return nil, nil
	}
	// Syntax has already been checked by the enclosing JSON decoder. Bound
	// the exponent before exact arithmetic so its magnitude cannot cause an
	// allocation larger than the input warrants, even for 1e-999999999.
	mantissa, exponent := s, "0"
	if i := strings.IndexAny(s, "eE"); i >= 0 {
		mantissa, exponent = s[:i], s[i+1:]
	}
	if strings.Trim(mantissa, "-0.") == "" {
		zero := int64(0)
		return &zero, nil
	}
	power, err := strconv.ParseInt(exponent, 10, 64)
	bound := int64(len(mantissa)) + 20
	if err != nil || power < -bound || power > bound {
		return nil, fmt.Errorf("must be an integer between 0 and %d", maxCapabilityLimit)
	}
	// Exact arithmetic accepts decimal/exponent spellings without rounding
	// fractions or values adjacent to the int64 limits through float64.
	exact, ok := new(big.Rat).SetString(s)
	if !ok || !exact.IsInt() || !exact.Num().IsInt64() {
		return nil, fmt.Errorf("must be an integer between 0 and %d", maxCapabilityLimit)
	}
	value := exact.Num().Int64()
	if value < 0 || value > maxCapabilityLimit {
		return nil, fmt.Errorf("must be an integer between 0 and %d", maxCapabilityLimit)
	}
	return &value, nil
}

// HumanInTheLoopCapabilities describes supported human interactions.
type HumanInTheLoopCapabilities struct {
	Supported        *bool `json:"supported,omitempty"`
	Approvals        *bool `json:"approvals,omitempty"`
	Interventions    *bool `json:"interventions,omitempty"`
	Feedback         *bool `json:"feedback,omitempty"`
	Interrupts       *bool `json:"interrupts,omitempty"`
	ApproveWithEdits *bool `json:"approveWithEdits,omitempty"`
}

// AgentCapabilities is a categorized, descriptive snapshot of an agent's
// capabilities. An omitted field means unknown, rather than false.
type AgentCapabilities struct {
	Identity       *IdentityCapabilities       `json:"identity,omitempty"`
	Transport      *TransportCapabilities      `json:"transport,omitempty"`
	Tools          *ToolsCapabilities          `json:"tools,omitempty"`
	Output         *OutputCapabilities         `json:"output,omitempty"`
	State          *StateCapabilities          `json:"state,omitempty"`
	MultiAgent     *MultiAgentCapabilities     `json:"multiAgent,omitempty"`
	Reasoning      *ReasoningCapabilities      `json:"reasoning,omitempty"`
	Multimodal     *MultimodalCapabilities     `json:"multimodal,omitempty"`
	Execution      *ExecutionCapabilities      `json:"execution,omitempty"`
	HumanInTheLoop *HumanInTheLoopCapabilities `json:"humanInTheLoop,omitempty"`
	Custom         *map[string]any             `json:"custom,omitempty"`
}

// MarshalJSON omits a nil Metadata container while preserving an allocated empty one.
func (c IdentityCapabilities) MarshalJSON() ([]byte, error) {
	if c.Metadata != nil && *c.Metadata == nil {
		c.Metadata = nil
	}
	type alias IdentityCapabilities
	return json.Marshal(alias(c))
}

// MarshalJSON omits a nil Items container while preserving an allocated empty one.
func (c ToolsCapabilities) MarshalJSON() ([]byte, error) {
	if c.Items != nil && *c.Items == nil {
		c.Items = nil
	}
	type alias ToolsCapabilities
	return json.Marshal(alias(c))
}

// MarshalJSON omits a nil SupportedMimeTypes container while preserving an allocated empty one.
func (c OutputCapabilities) MarshalJSON() ([]byte, error) {
	if c.SupportedMimeTypes != nil && *c.SupportedMimeTypes == nil {
		c.SupportedMimeTypes = nil
	}
	type alias OutputCapabilities
	return json.Marshal(alias(c))
}

// MarshalJSON omits a nil Subagents container while preserving an allocated empty one.
func (c MultiAgentCapabilities) MarshalJSON() ([]byte, error) {
	if c.Subagents != nil && *c.Subagents == nil {
		c.Subagents = nil
	}
	type alias MultiAgentCapabilities
	return json.Marshal(alias(c))
}

// MarshalJSON omits a nil Custom container while preserving an allocated empty one.
func (c AgentCapabilities) MarshalJSON() ([]byte, error) {
	if c.Custom != nil && *c.Custom == nil {
		c.Custom = nil
	}
	type alias AgentCapabilities
	return json.Marshal(alias(c))
}
