package com.agui.client.agent

import com.agui.core.types.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlin.test.*

private fun pageOrigin(): String = js("window.location.origin")

/**
 * Runs against the redirect that karma.config.d/redirect.js serves from the Karma server, whose
 * target serves a complete AG-UI run. The browser must not follow the redirect.
 */
class HttpAgentBrowserRedirectTest {

    @Test
    fun browserDoesNotFollowARedirect() = runTest {
        val origin = pageOrigin()
        val agent = HttpAgent(
            HttpAgentConfig(url = "$origin/agui-redirect/start?key=secret", headers = mapOf("X-API-Key" to "secret"))
        )
        val events = try {
            agent.runAgentObservable(RunAgentInput("t", "r")).toList()
        } finally {
            agent.dispose()
        }

        val client = createPlatformHttpClient(requestTimeout = 10_000, connectTimeout = 10_000)
        try {
            assertEquals("0", client.get("$origin/agui-redirect/hits").bodyAsText(), "the redirect target received a request")
        } finally {
            client.close()
        }
        val error = assertIs<RunErrorEvent>(events.singleOrNull(), "events: $events")
        assertEquals(
            "Refused a redirect from $origin: redirects are not followed; configure the final URL instead",
            error.message
        )
    }
}
