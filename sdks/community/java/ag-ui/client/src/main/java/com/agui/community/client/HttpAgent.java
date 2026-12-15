package com.agui.community.client;

import com.agui.community.core.agent.Agent;
import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.Event;
import com.agui.community.core.serialization.Serializer;
import com.agui.community.core.serialization.WireChecks;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.concurrent.Flow;
import java.util.concurrent.RejectedExecutionException;

/**
 * An {@link Agent} that runs against a remote AG-UI endpoint over HTTP. It
 * serializes the {@link RunAgentInput} as JSON, POSTs it to the configured
 * endpoint, and decodes the Server-Sent Events response into a stream of
 * {@link Event}s.
 *
 * <p>This client depends only on the JDK's {@link HttpClient} and an injected
 * {@link Serializer}; it is agnostic to the concrete JSON library used.
 *
 * <p>Each subscription to the returned publisher triggers a fresh run: the
 * request is sent when a subscriber subscribes, events are emitted in order, and
 * the publisher completes when the stream ends or signals {@code onError} if the
 * request fails or returns an error status.
 */
public final class HttpAgent implements Agent {

    private static final Duration DEFAULT_REQUEST_TIMEOUT = Duration.ofMinutes(5);

    /**
     * Shared executor used by the {@linkplain #HttpAgent(URI, Serializer) default
     * constructor}. Consuming an SSE response is a long-lived blocking operation,
     * so running it on a bounded pool shared across the JVM (such as
     * {@code ForkJoinPool.commonPool()}) risks starving that pool — a burst of
     * concurrent runs could occupy every worker and deadlock. A cached thread
     * pool sidesteps this: it creates threads on demand (reusing idle ones) and
     * is effectively unbounded, so a blocking stream read never starves other
     * runs.
     */
    private static final Executor DEFAULT_EXECUTOR = Executors.newCachedThreadPool();

    private final URI endpoint;
    private final Serializer serializer;
    private final HttpClient httpClient;
    private final Executor executor;
    private final Duration requestTimeout;

    /**
     * Creates an agent using a default {@link HttpClient} and a cached thread
     * pool for stream processing.
     *
     * @param endpoint   the URI of the remote AG-UI endpoint
     * @param serializer the serializer used to encode the input and decode events
     */
    public HttpAgent(URI endpoint, Serializer serializer) {
        this(endpoint, serializer, HttpClient.newHttpClient(), DEFAULT_EXECUTOR,
                DEFAULT_REQUEST_TIMEOUT);
    }

    /**
     * Creates an agent with full control over the HTTP client, executor and
     * request timeout.
     *
     * @param endpoint       the URI of the remote AG-UI endpoint
     * @param serializer     the serializer used to encode the input and decode
     *                       events
     * @param httpClient     the HTTP client to use
     * @param executor       runs one blocking task per subscription. The reader delivers
     *                       events directly and waits for demand. One thread suffices
     *                       for one run. Concurrent runs need separate workers.
     * @param requestTimeout the per-request timeout
     */
    public HttpAgent(URI endpoint, Serializer serializer, HttpClient httpClient, Executor executor,
                     Duration requestTimeout) {
        this.endpoint = Objects.requireNonNull(endpoint, "endpoint must not be null");
        this.serializer = Objects.requireNonNull(serializer, "serializer must not be null");
        this.httpClient = Objects.requireNonNull(httpClient, "httpClient must not be null");
        this.executor = Objects.requireNonNull(executor, "executor must not be null");
        this.requestTimeout = Objects.requireNonNull(requestTimeout, "requestTimeout must not be null");
    }

    @Override
    public Flow.Publisher<Event> run(RunAgentInput input) {
        Objects.requireNonNull(input, "input must not be null");
        return subscriber -> {
            var subscription = new RunSubscription(Objects.requireNonNull(subscriber));
            subscriber.onSubscribe(subscription);
            try {
                executor.execute(() -> stream(input, subscription));
            } catch (RejectedExecutionException rejected) {
                subscription.finish(rejected);
            }
        };
    }

    // One reader owns delivery. It never queues work behind itself, and an error
    // cannot overtake an already verified event waiting for demand.
    private final class RunSubscription implements Flow.Subscription {
        private final Flow.Subscriber<? super Event> subscriber;
        private long demand;
        private boolean cancelled;
        private boolean finished;
        private IllegalArgumentException invalidDemand;
        private InputStream body;

        RunSubscription(Flow.Subscriber<? super Event> subscriber) {
            this.subscriber = subscriber;
        }

        @Override
        public void request(long n) {
            if (n <= 0) {
                stop(new IllegalArgumentException("Demand must be positive"));
                return;
            }
            synchronized (this) {
                if (stopped()) return;
                demand = n >= Long.MAX_VALUE - demand ? Long.MAX_VALUE : demand + n;
                notifyAll();
            }
        }

        @Override
        public void cancel() {
            stop(null);
        }

        private void stop(IllegalArgumentException error) {
            InputStream response;
            synchronized (this) {
                if (finished || cancelled) return;
                if (error == null) cancelled = true;
                else if (invalidDemand == null) invalidDemand = error;
                response = body;
                notifyAll();
            }
            // Close the underlying stream directly to unblock a concurrent readLine().
            if (response != null) {
                try {
                    response.close();
                } catch (IOException ignored) {
                    // Cancellation has no terminal signal. Invalid demand takes precedence.
                }
            }
        }

        synchronized boolean stopped() {
            return cancelled || finished || invalidDemand != null;
        }

        synchronized boolean attach(InputStream response) {
            if (stopped()) return false;
            body = response;
            return true;
        }

        void deliver(Map<String, Object> frame) {
            synchronized (this) {
                while (demand == 0 && !stopped()) {
                    try {
                        wait();
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        throw new HttpAgentException("Interrupted waiting for demand", e);
                    }
                }
                if (stopped()) return;
                if (demand != Long.MAX_VALUE) demand--;
            }
            Event event = serializer.bind(frame, Event.class);
            if (stopped()) return;
            try {
                subscriber.onNext(event);
            } catch (RuntimeException failure) {
                cancel();
                throw failure;
            }
        }

        void finish(Throwable failure) {
            synchronized (this) {
                body = null;
                if (finished || cancelled) return;
                finished = true;
                if (invalidDemand != null) failure = invalidDemand;
            }
            if (failure == null) subscriber.onComplete();
            else subscriber.onError(failure);
        }
    }

    private void stream(RunAgentInput input, RunSubscription subscription) {
        try {
            if (!subscription.stopped()) readResponse(input, subscription);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            subscription.finish(e);
            return;
        } catch (Exception e) {
            subscription.finish(e);
            return;
        }
        subscription.finish(null);
    }

    private void readResponse(RunAgentInput input, RunSubscription subscription)
            throws IOException, InterruptedException {
        var outgoing = WireChecks.outgoing(serializer.parseTree(serializer.serialize(input)));
        HttpRequest request = HttpRequest.newBuilder(endpoint)
                .timeout(requestTimeout)
                .header("Content-Type", "application/json")
                .header("Accept", "text/event-stream")
                .POST(HttpRequest.BodyPublishers.ofString(serializer.serialize(outgoing)))
                .build();

        var response = httpClient.send(request, HttpResponse.BodyHandlers.ofInputStream());
        try (var body = response.body()) {
            // Cancellation can race send(), before a response exists to close.
            if (!subscription.attach(body)) return;
            if (response.statusCode() >= 400) {
                throw new HttpAgentException("AG-UI endpoint returned HTTP " + response.statusCode());
            }

            RunVerifier verifier = new RunVerifier();
            ChunkExpander chunks = new ChunkExpander(verifier, frame -> {
                verifier.accept(frame);
                subscription.deliver(frame);
            });
            SseEventParser parser = new SseEventParser();
            var reader = new BufferedReader(new InputStreamReader(body, StandardCharsets.UTF_8));
            String line;
            while (!subscription.stopped() && (line = reader.readLine()) != null) {
                parser.feed(line).ifPresent(data -> decode(data, chunks));
            }
            if (subscription.stopped()) return;
            parser.endOfStream();
            verifier.endOfStream();
        }
    }

    private void decode(String data, ChunkExpander chunks) {
        var checked = WireChecks.event(serializer.parseTree(data));
        if (checked != null) chunks.accept(checked);
    }
}
