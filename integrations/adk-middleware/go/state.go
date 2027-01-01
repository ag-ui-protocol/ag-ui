package aguiadk

import (
	"encoding/json"
	"maps"
	"reflect"
	"slices"
	"strings"

	"google.golang.org/adk/v2/session"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
)

const (
	privatePrefix = "_ag_ui_"
	// messageIDsKey records, in the state delta of an event, the AG-UI messages
	// that the event stores.
	messageIDsKey = privatePrefix + "message_ids"
	// stateKeysKey lists the state keys the client sent last, to notice when
	// the client removes one.
	stateKeysKey = privatePrefix + "state_keys"
)

// isPrivateKey reports whether a session state key must stay on the server:
// the adapter's own keys, and ADK's app, user and temporary scopes, which reach
// beyond the thread.
func isPrivateKey(key string) bool {
	for _, prefix := range []string{
		privatePrefix, session.KeyPrefixApp, session.KeyPrefixUser, session.KeyPrefixTemp,
	} {
		if strings.HasPrefix(key, prefix) {
			return true
		}
	}
	return false
}

// clientState returns the state object the client sent. The result is nil when
// the client sent none.
func clientState(state any) (map[string]any, error) {
	if state == nil {
		return nil, nil
	}
	object, ok := normalize(state).(map[string]any)
	if !ok {
		return nil, errorf(CodeInvalidInput, "state must be a JSON object")
	}
	for key := range object {
		if isPrivateKey(key) {
			return nil, errorf(CodeInvalidInput, "state key %q is reserved", key)
		}
	}
	return object, nil
}

// sessionDelta returns the changes that bring the session in line with the
// client's state. ADK cannot delete a key, so one the client removed is set to
// nil. Keys the client never sent are left alone.
func sessionDelta(state map[string]any, stored session.State) map[string]any {
	delta := map[string]any{}
	if state == nil {
		return delta
	}
	for key, value := range state {
		if current, err := stored.Get(key); err != nil || !reflect.DeepEqual(normalize(current), value) {
			delta[key] = value
		}
	}
	keys := slices.Sorted(maps.Keys(state))
	previous := storedStrings(stored, stateKeysKey)
	for _, key := range previous {
		if _, ok := state[key]; !ok {
			delta[key] = nil
		}
	}
	if !slices.Equal(keys, previous) {
		delta[stateKeysKey] = keys
	}
	return delta
}

func storedStrings(state session.State, key string) []string {
	value, err := state.Get(key)
	if err != nil {
		return nil
	}
	return toStrings(value)
}

// toStrings reads a string list back from a session service, which may have
// stored it as JSON.
func toStrings(value any) []string {
	switch list := value.(type) {
	case []string:
		return list
	case []any:
		out := make([]string, 0, len(list))
		for _, item := range list {
			if s, ok := item.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

// normalize converts value to what decoding its JSON would give, so that values
// from Go code and from the wire compare equal and share no memory. A value
// that has no JSON form becomes nil.
func normalize(value any) any {
	data, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	var out any
	if err := json.Unmarshal(data, &out); err != nil {
		return nil
	}
	return out
}

// applyDelta applies an ADK state delta to the client's view of the state and
// returns the JSON Patch for it.
func applyDelta(state, delta map[string]any) []events.JSONPatchOperation {
	var patch []events.JSONPatchOperation
	for _, key := range slices.Sorted(maps.Keys(delta)) {
		if isPrivateKey(key) {
			continue
		}
		path := "/" + strings.NewReplacer("~", "~0", "/", "~1").Replace(key)
		value := normalize(delta[key])
		_, exists := state[key]
		switch {
		case value == nil && exists:
			delete(state, key)
			patch = append(patch, events.JSONPatchOperation{Op: "remove", Path: path})
		case value == nil:
		case exists:
			state[key] = value
			patch = append(patch, events.JSONPatchOperation{Op: "replace", Path: path, Value: value})
		default:
			state[key] = value
			patch = append(patch, events.JSONPatchOperation{Op: "add", Path: path, Value: value})
		}
	}
	return patch
}
