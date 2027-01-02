package event

import (
	"context"
	"fmt"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/encoding"
	jsoncodec "github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/encoding/json"
)

func Parse(data []byte) (events.Event, error) {
	decoder := jsoncodec.NewJSONDecoder(&encoding.DecodingOptions{})
	event, err := decoder.Decode(context.Background(), data)
	if err != nil {
		return nil, fmt.Errorf("failed to decode SSE event: %w", err)
	}

	return event, nil
}
