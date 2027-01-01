package aguiadk

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"iter"
	"log/slog"
	"net/http"
	"sync"

	"google.golang.org/genai"

	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/runner"
	"google.golang.org/adk/v2/session"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
)

// Config configures an [Agent].
type Config struct {
	// Runner is the ADK runner to serve. An AG-UI thread is an ADK session with
	// the same ID, created on first use.
	Runner runner.Config

	// UserID returns the ADK user that a request acts for. Sessions belong to a
	// user, so it must come from the server's own authentication and never from
	// the request body. An error answers the request with 401 Unauthorized.
	UserID func(*http.Request) (string, error)

	// RunConfig is passed to every run. StreamingMode defaults to SSE.
	RunConfig agent.RunConfig

	// Logger receives the causes of failed runs. It defaults to slog.Default().
	Logger *slog.Logger
}

// Agent runs an ADK agent for AG-UI clients. It is safe for concurrent use.
type Agent struct {
	config Config
	runner *runner.Runner
	active sync.Map // threadKey of the runs in progress
}

type threadKey struct{ userID, threadID string }

// New returns an Agent for the given configuration.
func New(config Config) (*Agent, error) {
	if config.UserID == nil {
		return nil, errors.New("aguiadk: Config.UserID is required")
	}
	adkRunner, err := runner.New(config.Runner)
	if err != nil {
		return nil, fmt.Errorf("aguiadk: %w", err)
	}
	config.RunConfig.StreamingMode = cmp.Or(config.RunConfig.StreamingMode, agent.StreamingModeSSE)
	config.Logger = cmp.Or(config.Logger, slog.Default())
	return &Agent{config: config, runner: adkRunner}, nil
}

// Run runs the agent for a user and returns the AG-UI events. The sequence
// starts with RUN_STARTED and ends with RUN_FINISHED or RUN_ERROR, unless the
// caller stops it earlier. Cancelling ctx ends the run with the cancelled
// outcome.
func (a *Agent) Run(ctx context.Context, userID string, input types.RunAgentInput) iter.Seq[events.Event] {
	return func(yield func(events.Event) bool) {
		// Stopping the iteration must also stop ADK.
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()

		stopped := false
		emit := func(batch ...events.Event) bool {
			for _, event := range batch {
				if !stopped && !yield(event) {
					stopped = true
				}
			}
			return !stopped
		}
		if !emit(events.NewRunStartedEvent(input.ThreadID, input.RunID)) {
			return
		}

		t := newTranslator(nil)
		outcome, err := a.run(ctx, userID, &input, &t, emit)
		if stopped {
			return
		}
		emit(t.closeAll()...)
		switch {
		case err == nil:
			if t.state != nil {
				emit(t.snapshot())
			}
		case ctx.Err() != nil:
			outcome = events.RunFinishedOutcome{Type: "cancelled"}
		default:
			emit(a.errorEvent(ctx, &input, err, t.usage))
			return
		}
		emit(events.NewRunFinishedEventWithOptions(input.ThreadID, input.RunID,
			events.WithOutcome(outcome), events.WithUsage(t.usage)))
	}
}

func (a *Agent) errorEvent(ctx context.Context, input *types.RunAgentInput, err error, usage []events.TokenUsage) events.Event {
	code, message := CodeAgentError, "the agent run failed"
	if known, ok := errors.AsType[*runError](err); ok {
		code, message = known.code, known.message
	}
	a.config.Logger.ErrorContext(ctx, "ag-ui: run failed",
		"thread", input.ThreadID, "run", input.RunID, "error", err)
	return events.NewRunErrorEvent(message,
		events.WithErrorCode(code), events.WithRunID(input.RunID), events.WithErrorUsage(usage))
}

// run does the work between RUN_STARTED and the final event. It replaces *t
// with a translator that knows the client's state.
func (a *Agent) run(
	ctx context.Context, userID string, input *types.RunAgentInput, t **translator, emit func(...events.Event) bool,
) (events.RunFinishedOutcome, error) {
	none := events.RunFinishedOutcome{}
	if userID == "" {
		return none, errorf(CodeInvalidInput, "the user ID is empty")
	}
	if err := validateClientTools(input.Tools); err != nil {
		return none, err
	}
	state, err := clientState(input.State)
	if err != nil {
		return none, err
	}

	key := threadKey{userID, input.ThreadID}
	if _, busy := a.active.LoadOrStore(key, true); busy {
		return none, errorf(CodeThreadBusy, "another run is in progress on this thread")
	}
	defer a.active.Delete(key)

	stored, err := a.session(ctx, key)
	if err != nil {
		return none, err
	}
	root := a.config.Runner.Agent
	p := planner{ctx: ctx, input: input, root: root, idx: indexSession(stored), logger: a.config.Logger}
	todo, err := p.plan()
	if err != nil {
		return none, err
	}
	*t = newTranslator(state)

	for _, event := range todo.store {
		if err := a.config.Runner.SessionService.AppendEvent(ctx, stored, event); err != nil {
			return none, fmt.Errorf("store message: %w", err)
		}
	}
	if todo.content == nil {
		return outcomeFor(todo.pendingConfirmations, todo.pendingCalls), nil
	}

	delta := sessionDelta(state, stored.State())
	if len(todo.messageIDs) > 0 {
		delta[messageIDsKey] = todo.messageIDs
	}
	rc := &runContext{input: input}
	runCtx := context.WithValue(ctx, runContextKey{}, rc)
	for event, err := range a.runner.Run(runCtx, userID, input.ThreadID, todo.content,
		a.config.RunConfig, runner.WithStateDelta(delta)) {
		if err != nil {
			return none, err
		}
		translated, err := (*t).translate(event)
		if !emit(translated...) {
			return none, nil
		}
		if err != nil {
			return none, err
		}
	}
	// ADK can end quietly when the context is cancelled.
	if err := ctx.Err(); err != nil {
		return none, err
	}
	if len(input.Tools) > 0 && !rc.toolsRead.Load() {
		a.config.Logger.WarnContext(ctx, "ag-ui: the client sent tools, but no agent that ran has a ClientToolset",
			"thread", input.ThreadID, "agent", root.Name())
	}
	return outcomeFor((*t).confirmations, (*t).clientCalls), nil
}

func (a *Agent) session(ctx context.Context, key threadKey) (session.Session, error) {
	service, appName := a.config.Runner.SessionService, a.config.Runner.AppName
	got, err := service.Get(ctx, &session.GetRequest{AppName: appName, UserID: key.userID, SessionID: key.threadID})
	if err == nil {
		return got.Session, nil
	}
	if !errors.Is(err, session.ErrNotFound) {
		return nil, fmt.Errorf("get session: %w", err)
	}
	created, err := service.Create(ctx, &session.CreateRequest{AppName: appName, UserID: key.userID, SessionID: key.threadID})
	if err != nil {
		return nil, fmt.Errorf("create session: %w", err)
	}
	return created.Session, nil
}

// outcomeFor describes how a run without an error ended: waiting for approvals,
// waiting for the results of client tools, or done.
func outcomeFor(confirmations []*genai.FunctionCall, clientCalls []string) events.RunFinishedOutcome {
	if len(confirmations) == 0 {
		return events.RunFinishedOutcome{
			Type: events.RunFinishedOutcomeTypeSuccess, PendingToolCallIDs: clientCalls,
		}
	}
	interrupts := make([]types.Interrupt, 0, len(confirmations))
	for _, call := range confirmations {
		interrupts = append(interrupts, toInterrupt(call))
	}
	return events.RunFinishedOutcome{Type: events.RunFinishedOutcomeTypeInterrupt, Interrupts: interrupts}
}
