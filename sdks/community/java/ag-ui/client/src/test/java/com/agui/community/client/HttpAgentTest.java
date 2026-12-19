package com.agui.community.client;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.CustomEvent;
import com.agui.community.core.event.Event;
import com.agui.community.spring.server.core.JacksonSerializer;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class HttpAgentTest {

    private HttpServer server;
    private URI endpoint;

    @BeforeEach
    void startServer() throws IOException {
        server = HttpServer.create(new InetSocketAddress("localhost", 0), 0);
        endpoint = URI.create("http://localhost:" + server.getAddress().getPort() + "/agent");
        server.start();
    }

    @AfterEach
    void stopServer() {
        server.stop(0);
    }

    /** Responds with the given raw body and status, then closes the stream. */
    private void respondWith(int status, String body) {
        server.createContext("/agent", exchange -> {
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(status, status >= 400 ? bytes.length : 0);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(bytes);
            }
        });
    }

    @Test
    void emitsAnEventPerSseDataPayload() throws InterruptedException {
        respondWith(200, """
                data: {"type":"RUN_STARTED","threadId":"t","runId":"r"}

                data: {"type":"CUSTOM","name":"beta","value":null}

                data: {"type":"RUN_FINISHED","threadId":"t","runId":"r"}

                """);

        HttpAgent agent = new HttpAgent(endpoint, new JacksonSerializer());
        CollectingSubscriber subscriber = new CollectingSubscriber();
        agent.run(sampleInput()).subscribe(subscriber);

        assertTrue(subscriber.awaitCompletion(5, TimeUnit.SECONDS), "run did not complete in time");
        assertEquals(List.of("RUN_STARTED", "beta", "RUN_FINISHED"), subscriber.payloads());
        assertNull(subscriber.error.get(), "run should complete without error");
    }

    @Test
    void emptyStreamIsTruncated() throws InterruptedException {
        respondWith(200, "");

        HttpAgent agent = new HttpAgent(endpoint, new JacksonSerializer());
        CollectingSubscriber subscriber = new CollectingSubscriber();
        agent.run(sampleInput()).subscribe(subscriber);

        assertTrue(subscriber.awaitCompletion(5, TimeUnit.SECONDS), "run did not complete in time");
        assertTrue(subscriber.payloads().isEmpty());
        assertInstanceOf(HttpAgentException.class, subscriber.error.get());
    }

    @Test
    void partialRunDoesNotSynthesizeSuccess() throws Exception {
        respondWith(200, """
                data: {"type":"RUN_STARTED","threadId":"t","runId":"r"}

                """);
        var subscriber = new CollectingSubscriber();
        new HttpAgent(endpoint, new JacksonSerializer()).run(sampleInput()).subscribe(subscriber);
        assertTrue(subscriber.awaitCompletion(5, TimeUnit.SECONDS));
        assertEquals(List.of("RUN_STARTED"), subscriber.payloads());
        assertInstanceOf(HttpAgentException.class, subscriber.error.get());
    }

    @Test
    void incompleteTerminalFrameIsTruncatedAfterTheValidPrefix() throws InterruptedException {
        // 1.0 basic/transports/http-sse, Errors and basic/transports, Truncation.
        respondWith(200, """
                data: {"type":"RUN_STARTED","threadId":"t","runId":"r"}

                data: {"type":"RUN_FINISHED","threadId":"t","runId":"r"}
                """);
        var subscriber = new CollectingSubscriber();
        new HttpAgent(endpoint, new JacksonSerializer()).run(sampleInput()).subscribe(subscriber);

        assertTrue(subscriber.awaitCompletion(5, TimeUnit.SECONDS));
        assertEquals(List.of("RUN_STARTED"), subscriber.payloads());
        var error = assertInstanceOf(HttpAgentException.class, subscriber.error.get());
        assertTrue(error.getMessage().contains("truncated"));
    }

    @Test
    void signalsErrorOnHttpErrorStatus() throws InterruptedException {
        respondWith(500, "boom");

        HttpAgent agent = new HttpAgent(endpoint, new JacksonSerializer());
        CollectingSubscriber subscriber = new CollectingSubscriber();
        agent.run(sampleInput()).subscribe(subscriber);

        assertTrue(subscriber.awaitCompletion(5, TimeUnit.SECONDS), "run did not terminate in time");
        Throwable error = subscriber.error.get();
        assertInstanceOf(HttpAgentException.class, error);
    }

    private static final String START = "data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t\",\"runId\":\"r\"}\n\n";
    private static final String END = "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t\",\"runId\":\"r\"}\n\n";

    private static String custom(int n) {
        return "data: {\"type\":\"CUSTOM\",\"name\":\"" + n + "\",\"value\":null}\n\n";
    }

    private HttpAgent agent(ExecutorService executor) {
        return new HttpAgent(endpoint, new JacksonSerializer(), HttpClient.newHttpClient(),
                executor, Duration.ofSeconds(5));
    }

    // Reactive Streams 3.12–13. Cancellation must also release the HTTP response.
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void cancellationStopsReaderAndReleasesConnection(boolean beforeHeaders) throws Exception {
        var connected = new CountDownLatch(1);
        var releaseHeaders = new CountDownLatch(1);
        var disconnected = new CountDownLatch(1);
        var cancelled = new CountDownLatch(1);
        server.createContext("/agent", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                connected.countDown();
                if (!releaseHeaders.await(5, TimeUnit.SECONDS)) return;
                exchange.getResponseHeaders().add("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, 0);
                var out = exchange.getResponseBody();
                out.write(START.getBytes(StandardCharsets.UTF_8));
                out.flush();
                for (int i = 0; i < 300; i++) {
                    Thread.sleep(10);
                    out.write(custom(i).getBytes(StandardCharsets.UTF_8));
                    out.flush();
                }
            } catch (IOException closed) {
                disconnected.countDown();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        });
        var reader = Executors.newFixedThreadPool(2);
        var subscriber = new CollectingSubscriber() {
            @Override public void onSubscribe(Flow.Subscription s) {
                subscription = s;
                s.request(1);
            }
            @Override public void onNext(Event item) {
                super.onNext(item);
                subscription.cancel();
                cancelled.countDown();
            }
        };
        try {
            agent(reader).run(sampleInput()).subscribe(subscriber);
            assertTrue(connected.await(5, TimeUnit.SECONDS));
            if (beforeHeaders) subscriber.subscription.cancel();
            releaseHeaders.countDown();
            if (!beforeHeaders) assertTrue(cancelled.await(5, TimeUnit.SECONDS));
            assertTrue(disconnected.await(1, TimeUnit.SECONDS), "server kept writing after cancellation");
            reader.shutdown();
            assertTrue(reader.awaitTermination(1, TimeUnit.SECONDS), "reader task did not exit");
            assertEquals(beforeHeaders ? List.of() : List.of("RUN_STARTED"), subscriber.payloads());
            assertFalse(subscriber.awaitCompletion(0, TimeUnit.SECONDS), "unexpected terminal signal");
        } finally {
            releaseHeaders.countDown();
            reader.shutdownNow();
        }
    }

    // Flow.Subscription.request and 1.0 basic/transports require ordered delivery.
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void oneWorkerDeliversMoreThanTheDefaultBufferInOrder(boolean oneAtATime) throws Exception {
        var body = new StringBuilder(START);
        var expected = new ArrayList<>(List.of("RUN_STARTED"));
        for (int i = 0; i < 400; i++) {
            body.append(custom(i));
            expected.add(Integer.toString(i));
        }
        respondWith(200, body.append(END).toString());
        expected.add("RUN_FINISHED");
        var reader = Executors.newSingleThreadExecutor();
        var subscriber = new CollectingSubscriber() {
            @Override public void onSubscribe(Flow.Subscription s) {
                subscription = s;
                s.request(oneAtATime ? 1 : Long.MAX_VALUE);
            }
            @Override public void onNext(Event item) {
                super.onNext(item);
                if (oneAtATime) subscription.request(1);
            }
        };
        try {
            agent(reader).run(sampleInput()).subscribe(subscriber);
            assertTrue(subscriber.awaitCompletion(5, TimeUnit.SECONDS), "delivery stalled");
            assertEquals(expected, subscriber.payloads());
            assertNull(subscriber.error.get());
        } finally {
            if (subscriber.subscription != null) subscriber.subscription.cancel();
            reader.shutdownNow();
        }
    }

    @Test
    void slowSubscriberGetsTheValidPrefixBeforeRejection() throws Exception {
        // 1.0 basic/transports, Truncation. A late error cannot discard an earlier event.
        respondWith(200, START + custom(1));
        var first = new CountDownLatch(1);
        var subscriber = new CollectingSubscriber() {
            @Override public void onSubscribe(Flow.Subscription s) {
                subscription = s;
                s.request(1);
            }
            @Override public void onNext(Event item) {
                super.onNext(item);
                first.countDown();
            }
        };
        new HttpAgent(endpoint, new JacksonSerializer()).run(sampleInput()).subscribe(subscriber);
        assertTrue(first.await(5, TimeUnit.SECONDS));
        assertFalse(subscriber.awaitCompletion(100, TimeUnit.MILLISECONDS));
        assertEquals(List.of("RUN_STARTED"), subscriber.payloads());
        subscriber.subscription.request(1);
        assertTrue(subscriber.awaitCompletion(5, TimeUnit.SECONDS));
        assertEquals(List.of("RUN_STARTED", "1"), subscriber.payloads());
        assertInstanceOf(HttpAgentException.class, subscriber.error.get());
    }

    @Test
    void nonPositiveDemandFailsOnce() throws Exception {
        // Reactive Streams 3.9.
        respondWith(200, START + END);
        var subscriber = new CollectingSubscriber() {
            @Override public void onSubscribe(Flow.Subscription s) { s.request(0); }
        };
        new HttpAgent(endpoint, new JacksonSerializer()).run(sampleInput()).subscribe(subscriber);
        assertTrue(subscriber.awaitCompletion(5, TimeUnit.SECONDS));
        assertInstanceOf(IllegalArgumentException.class, subscriber.error.get());
        assertTrue(subscriber.payloads().isEmpty());
    }

    private static RunAgentInput sampleInput() {
        return new RunAgentInput("thread-1", "run-1", List.of(), List.of());
    }

    /** Collects emitted events and the terminal signal, releasing a latch on completion or error. */
    private static class CollectingSubscriber implements Flow.Subscriber<Event> {
        volatile Flow.Subscription subscription;
        private final List<Event> events = new CopyOnWriteArrayList<>();
        final AtomicReference<Throwable> error = new AtomicReference<>();
        private final CountDownLatch done = new CountDownLatch(1);

        @Override
        public void onSubscribe(Flow.Subscription subscription) {
            subscription.request(Long.MAX_VALUE);
        }

        @Override
        public void onNext(Event item) {
            events.add(item);
        }

        @Override
        public void onError(Throwable throwable) {
            error.set(throwable);
            done.countDown();
        }

        @Override
        public void onComplete() {
            done.countDown();
        }

        boolean awaitCompletion(long timeout, TimeUnit unit) throws InterruptedException {
            return done.await(timeout, unit);
        }

        List<String> payloads() {
            return events.stream().map(e -> e instanceof CustomEvent c ? c.name() : e.type().value()).toList();
        }
    }
}
