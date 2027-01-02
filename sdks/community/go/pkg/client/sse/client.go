package sse

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	stderrors "errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	"github.com/sirupsen/logrus"
)

// DefaultMaxFrameBytes is the default cap on what a single SSE frame may hold
// while the reader waits for the blank line that dispatches it, and on the
// length of a single line within that frame.
//
// Mirrors the Dart SDK's kSseDefaultMaxDataCodeUnits (8 MiB) so the community
// SDKs bound an unterminated stream at the same point. Dart counts UTF-16 code
// units; this counts bytes, so the two admit slightly different amounts of
// non-ASCII text. Override it per client via Config.MaxFrameBytes when a
// use-case legitimately needs larger payloads.
const DefaultMaxFrameBytes = 8 * 1024 * 1024

type Config struct {
	// Endpoint is the agent URL. Redirects are not followed, so configure the final URL.
	Endpoint       string
	APIKey         string
	AuthHeader     string
	AuthScheme     string
	ConnectTimeout time.Duration
	ReadTimeout    time.Duration
	BufferSize     int
	// MaxFrameBytes caps the bytes a single frame may accumulate, and the
	// length of a single line. Zero selects DefaultMaxFrameBytes.
	MaxFrameBytes int
	Logger        *logrus.Logger
}

type Client struct {
	config     Config
	httpClient *http.Client
	logger     *logrus.Logger
}

type Frame struct {
	Data      []byte
	Timestamp time.Time
}

type StreamOptions struct {
	Context context.Context
	Payload types.RunAgentInput
	Headers map[string]string
}

func NewClient(config Config) *Client {
	if config.Logger == nil {
		config.Logger = logrus.New()
	}

	if config.ConnectTimeout == 0 {
		config.ConnectTimeout = 30 * time.Second
	}

	if config.ReadTimeout == 0 {
		config.ReadTimeout = 5 * time.Minute
	}

	if config.BufferSize == 0 {
		config.BufferSize = 100
	}

	// A negative cap would refuse every frame, so it falls back here too rather
	// than reaching the reader.
	if config.MaxFrameBytes <= 0 {
		config.MaxFrameBytes = DefaultMaxFrameBytes
	}

	transport := &http.Transport{
		DisableCompression:    true,
		ExpectContinueTimeout: 0,
		ResponseHeaderTimeout: config.ConnectTimeout,
		DisableKeepAlives:     false,
		MaxIdleConns:          1,
		MaxIdleConnsPerHost:   1,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
	}

	httpClient := &http.Client{
		Transport: transport,
		Timeout:   0,
		// Never follow a redirect: net/http would re-send the run request,
		// with its body (on 307/308) and its credential headers, to the
		// Location host. stream refuses the 3xx response instead.
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	return &Client{
		config:     config,
		httpClient: httpClient,
		logger:     config.Logger,
	}
}

// Stream creates a basic SSE stream without reconnection
func (c *Client) Stream(opts StreamOptions) (<-chan Frame, <-chan error, error) {
	return c.stream(opts)
}

// stream is the internal implementation of basic streaming
func (c *Client) stream(opts StreamOptions) (<-chan Frame, <-chan error, error) {
	if opts.Context == nil {
		opts.Context = context.Background()
	}

	payloadBytes, err := json.Marshal(opts.Payload)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to marshal payload: %w", err)
	}

	req, err := http.NewRequestWithContext(
		opts.Context,
		http.MethodPost,
		c.config.Endpoint,
		bytes.NewReader(payloadBytes),
	)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to create request: %w", err)
	}

	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")
	req.Header.Set("Connection", "keep-alive")

	if c.config.APIKey != "" {
		authHeader := c.config.AuthHeader
		if authHeader == "" {
			authHeader = "Authorization"
		}

		// Build the header value based on header type
		if authHeader == "Authorization" {
			// Use scheme (Bearer by default) for Authorization header
			scheme := "Bearer"
			if c.config.AuthScheme != "" {
				scheme = c.config.AuthScheme
			}
			req.Header.Set(authHeader, scheme+" "+c.config.APIKey)
		} else {
			// For custom headers like X-API-Key, use the key directly
			req.Header.Set(authHeader, c.config.APIKey)
		}
	}

	for key, value := range opts.Headers {
		req.Header.Set(key, value)
	}

	if c.logger != nil {
		c.logger.WithFields(logrus.Fields{
			"endpoint": c.config.Endpoint,
			"method":   req.Method,
			"headers":  req.Header,
		}).Debug("Initiating SSE connection")
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to execute request: %w", err)
	}

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		// The body is closed unread: it comes from the redirecting server
		// and may never end. The error names the endpoint by its origin
		// only, as the path and query can carry credentials.
		_ = resp.Body.Close()
		return nil, nil, fmt.Errorf(
			"Refused a %d redirect from %s://%s: redirects are not followed; configure the final URL instead",
			resp.StatusCode, req.URL.Scheme, req.URL.Host)
	}

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return nil, nil, fmt.Errorf("unexpected status code %d: %s", resp.StatusCode, string(body))
	}

	contentType := resp.Header.Get("Content-Type")
	if !strings.HasPrefix(contentType, "text/event-stream") {
		_ = resp.Body.Close()
		return nil, nil, fmt.Errorf("unexpected content-type: %s", contentType)
	}

	if c.logger != nil {
		c.logger.WithFields(logrus.Fields{
			"status":       resp.StatusCode,
			"content_type": contentType,
		}).Info("SSE connection established")
	}

	frames := make(chan Frame, c.config.BufferSize)
	errors := make(chan error, 1)

	go c.readStream(opts.Context, resp, frames, errors)

	return frames, errors, nil
}

// errLineTooLong reports that a single line grew past the line budget derived
// from Config.MaxFrameBytes.
var errLineTooLong = stderrors.New("SSE line exceeded the maximum frame size")

// isLineTooLong exists as a function because readStream names its error channel
// "errors", which shadows the package of the same name.
func isLineTooLong(err error) bool {
	return stderrors.Is(err, errLineTooLong)
}

// readLine reads one line, its trailing delimiter included, and refuses to hold
// more than limit bytes.
//
// bufio.Reader.ReadBytes grows a buffer until it finds the delimiter, so a peer
// that never sends one grows it for as long as the connection lasts.
//
// Peek and Discard, rather than ReadSlice, are what let the budget be checked
// against the bytes that have arrived. ReadSlice only returns on a delimiter, an
// I/O error, or a full reader buffer, and a peer that sends one byte past the
// budget and then holds the connection open supplies none of the three: the line
// is already over the limit and nothing says so until more input, EOF or the
// read timeout arrives. Taking at most the remaining budget plus one byte per
// step means the first byte past the limit is the one that reports it.
func readLine(reader *bufio.Reader, limit int) ([]byte, error) {
	var line []byte
	for {
		// Peek blocks until at least one byte is readable, so the loop makes
		// progress on what has arrived rather than on what is still to come.
		if _, err := reader.Peek(1); err != nil {
			return line, err
		}

		n := reader.Buffered()
		if budget := limit - len(line) + 1; n > budget {
			n = budget
		}
		window, err := reader.Peek(n)
		if err != nil {
			return line, err
		}
		if i := bytes.IndexByte(window, '\n'); i >= 0 {
			window = window[:i+1]
		}

		if len(line)+len(window) > limit {
			return nil, errLineTooLong
		}
		// Peek hands back the reader's own buffer, so append's copy is what keeps
		// the bytes valid across iterations.
		line = append(line, window...)
		if _, err := reader.Discard(len(window)); err != nil {
			return line, err
		}

		if line[len(line)-1] == '\n' {
			return line, nil
		}
	}
}

func (c *Client) readStream(ctx context.Context, resp *http.Response, frames chan<- Frame, errors chan<- error) {
	defer func() {
		_ = resp.Body.Close()
		close(frames)
		close(errors)
		if c.logger != nil {
			c.logger.Info("SSE connection closed")
		}
	}()

	reader := bufio.NewReader(resp.Body)
	maxFrameBytes := c.config.MaxFrameBytes
	// The longest line the reader will hold: a "data: " line carrying a whole
	// frame's budget, plus its terminator. The terminator is budgeted at CRLF,
	// the longer of the two SSE allows, so that a frame sitting exactly on the
	// cap is dispatched whichever one the peer uses. Budgeting one byte for it
	// refused the CRLF form of a line the LF form got through.
	//
	// A line longer than this cannot belong to a frame the accumulation cap below
	// would accept, and a line with any other field name — "event:", "id:" — is
	// bounded by the same figure, which is the only thing bounding it since those
	// are not accumulated.
	maxLineBytes := maxFrameBytes + len("data: ") + len("\r\n")
	var buffer bytes.Buffer
	var frameCount int64
	var byteCount int64
	startTime := time.Now()

	// Create a channel for read results
	type readResult struct {
		line []byte
		err  error
	}
	readCh := make(chan readResult)

	for {
		select {
		case <-ctx.Done():
			if c.logger != nil {
				c.logger.WithField("reason", "context cancelled").Debug("Stopping SSE stream")
			}
			return
		default:
		}

		// Start async read
		go func() {
			line, err := readLine(reader, maxLineBytes)
			select {
			case readCh <- readResult{line: line, err: err}:
			case <-ctx.Done():
			}
		}()

		// Wait for read result with timeout
		var result readResult
		if c.config.ReadTimeout > 0 {
			select {
			case result = <-readCh:
				// Got result
			case <-time.After(c.config.ReadTimeout):
				// Timeout occurred
				select {
				case errors <- fmt.Errorf("read timeout after %v", c.config.ReadTimeout):
				case <-ctx.Done():
				}
				return
			case <-ctx.Done():
				return
			}
		} else {
			select {
			case result = <-readCh:
				// Got result
			case <-ctx.Done():
				return
			}
		}

		if result.err != nil {
			if isLineTooLong(result.err) {
				select {
				case errors <- fmt.Errorf("SSE line exceeded %d bytes; ending the stream", maxLineBytes):
				case <-ctx.Done():
				}
				return
			}
			if result.err == io.EOF {
				if c.logger != nil {
					c.logger.WithFields(logrus.Fields{
						"frames":   frameCount,
						"bytes":    byteCount,
						"duration": time.Since(startTime),
					}).Info("SSE stream ended (EOF)")
				}
				return
			}
			select {
			case errors <- fmt.Errorf("read error: %w", result.err):
			case <-ctx.Done():
			}
			return
		}

		line := result.line

		byteCount += int64(len(line))
		line = bytes.TrimSuffix(line, []byte("\n"))
		line = bytes.TrimSuffix(line, []byte("\r"))

		if len(line) == 0 {
			if buffer.Len() > 0 {
				frame := Frame{
					Data:      make([]byte, buffer.Len()),
					Timestamp: time.Now(),
				}
				copy(frame.Data, buffer.Bytes())
				buffer.Reset()

				select {
				case frames <- frame:
					frameCount++
					if frameCount%100 == 0 && c.logger != nil {
						c.logger.WithFields(logrus.Fields{
							"frames": frameCount,
							"bytes":  byteCount,
						}).Debug("SSE stream progress")
					}
				case <-ctx.Done():
					return
				}
			}
			continue
		}

		if bytes.HasPrefix(line, []byte("data: ")) {
			data := bytes.TrimPrefix(line, []byte("data: "))
			separator := 0
			if buffer.Len() > 0 {
				separator = 1
			}
			if buffer.Len()+separator+len(data) > maxFrameBytes {
				/*
				 * Decided before the frame is dispatched, and the stream ends here
				 * rather than resuming.
				 *
				 * Resetting the buffer and carrying on would forget that the reader
				 * is part-way through a frame it refused. The lines that follow are
				 * the tail of that frame, not a new one, so a sender could put
				 * anything it liked past the cap and have it dispatched as an event.
				 * No later offset is known to be a frame boundary, so there is
				 * nothing safe to resume from.
				 */
				select {
				case errors <- fmt.Errorf("SSE frame exceeded %d bytes; ending the stream", maxFrameBytes):
				case <-ctx.Done():
				}
				return
			}
			if separator == 1 {
				buffer.WriteByte('\n')
			}
			buffer.Write(data)
		}
	}
}

func (c *Client) Close() error {
	c.httpClient.CloseIdleConnections()
	return nil
}
