package com.agui.client.agent

import com.agui.core.types.*
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import io.ktor.client.request.*
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.*

/**
 * Two local servers: the first answers every request with a redirect to the second, which
 * serves a complete AG-UI run. The platform client must never reach the second.
 */
class HttpAgentRedirectJvmTest {
    private val targetRequests = AtomicInteger()

    private val target = serve { exchange ->
        targetRequests.incrementAndGet()
        exchange.responseHeaders.add("Content-Type", "text/event-stream")
        exchange.sendResponseHeaders(200, 0)
        exchange.responseBody.use {
            it.write(
                ("data: {\"type\":\"RUN_STARTED\",\"threadId\":\"t\",\"runId\":\"r\"}\n\n" +
                    "data: {\"type\":\"RUN_FINISHED\",\"threadId\":\"t\",\"runId\":\"r\"}\n\n").encodeToByteArray()
            )
        }
    }

    /** Answers with the status that ends the request path, e.g. /run/307. */
    private val redirector = serve { exchange ->
        val status = exchange.requestURI.path.substringAfterLast('/').toInt()
        exchange.responseHeaders.add("Location", "http://127.0.0.1:${target.address.port}/collect")
        exchange.sendResponseHeaders(status, -1)
        exchange.close()
    }

    private val origin = "http://127.0.0.1:${redirector.address.port}"

    private fun serve(handler: (HttpExchange) -> Unit): HttpServer =
        HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0).apply {
            createContext("/", handler)
            start()
        }

    @AfterTest
    fun stopServers() {
        redirector.stop(0)
        target.stop(0)
    }

    @Test
    fun runFailsOnARedirectAndNeverReachesItsTarget() = runBlocking {
        for (status in listOf(301, 302, 303, 307, 308)) {
            val agent = HttpAgent(
                HttpAgentConfig(url = "$origin/run/$status?key=secret", headers = mapOf("X-API-Key" to "secret"))
            )
            try {
                val events = agent.runAgentObservable(RunAgentInput("t", "r")).toList()
                val error = assertIs<RunErrorEvent>(events.singleOrNull(), "events for $status: $events")
                assertEquals(
                    "Refused a $status redirect from $origin: " +
                        "redirects are not followed; configure the final URL instead",
                    error.message
                )
            } finally {
                agent.dispose()
            }
        }
        assertEquals(0, targetRequests.get(), "the redirect target received a request")
    }

    @Test
    fun platformClientDoesNotFollowAGetRedirect() = runBlocking {
        val client = createPlatformHttpClient(requestTimeout = 10_000, connectTimeout = 10_000)
        try {
            assertEquals(302, client.get("$origin/run/302").status.value)
        } finally {
            client.close()
        }
        assertEquals(0, targetRequests.get(), "the redirect target received a request")
    }
}
