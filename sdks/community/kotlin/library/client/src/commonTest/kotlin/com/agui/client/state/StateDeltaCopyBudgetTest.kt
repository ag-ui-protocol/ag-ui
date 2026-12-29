package com.agui.client.state

import com.agui.client.agent.AbstractAgent
import com.agui.core.types.*
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.asFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

/**
 * A copy writes as many values as its source holds, so a copy of the root into a new member
 * doubles the document. The copies of one client run may write 1,000,000 values (a literal here,
 * so a changed budget fails these tests). Copied subtrees are shared, so a large document costs
 * little memory, but every walk of it (encoding it into the next run's input, comparing it,
 * printing it) takes time exponential in the number of copies: nothing here compares or prints a
 * document that could be large.
 */
class StateDeltaCopyBudgetTest {
    private val budget = 1_000_000
    private val budgetMessage = "Copy operations in this run exceed the budget of 1000000 copied JSON values"

    // "/a" holds 1000 values: the array and its 999 numbers.
    private val zeros = JsonArray(List(999) { JsonPrimitive(0) })
    private val seed = buildJsonObject { put("a", zeros) }

    private fun json(text: String): JsonElement = AgUiJson.parseToJsonElement(text)

    private fun copy(from: String, path: String): JsonObject = buildJsonObject {
        put("op", "copy")
        put("from", from)
        put("path", path)
    }

    private fun delta(operations: List<JsonObject>) = StateDeltaEvent(delta = JsonArray(operations))

    // "" names the root: each copy doubles the document.
    private fun rootCopies(count: Int): List<JsonObject> = (1..count).map { copy("", "/c$it") }

    private fun copiesOfA(count: Int, path: String) = delta(List(count) { copy("/a", path) })

    /**
     * Values in [root], containers and primitives alike, counted as the document holds them: a
     * subtree that copies share counts each time it appears. Iterative, and it stops at ten times
     * the budget, so a document that grew exponentially cannot exhaust the test run.
     */
    private fun logicalValues(root: JsonElement): Int {
        var count = 0
        val pending = ArrayDeque<JsonElement>()
        pending.addLast(root)
        while (pending.isNotEmpty() && count < 10 * budget) {
            when (val value = pending.removeLast()) {
                is JsonObject -> pending.addAll(value.values)
                is JsonArray -> pending.addAll(value)
                else -> Unit
            }
            count++
        }
        return count
    }

    private suspend fun applyInOneStream(initial: JsonElement, vararg deltas: StateDeltaEvent): Applied {
        val errors = mutableListOf<Throwable>()
        val states = defaultApplyEvents(
            RunAgentInput(threadId = "thread", runId = "run", state = initial),
            flowOf(*deltas),
            stateHandler = stateHandler(onError = { error, _ -> errors += error })
        ).toList().mapNotNull { it.state }
        return Applied(states, errors)
    }

    private class Applied(val states: List<JsonElement>, val errors: List<Throwable>)

    private suspend fun assertRefusedPastTheBudget(initial: JsonElement, copies: List<JsonObject>) {
        val applied = applyInOneStream(initial, delta(copies))

        val final = applied.states.lastOrNull() ?: initial
        val values = logicalValues(final)
        assertTrue(values <= budget, "${copies.size} copies built a state of $values values")
        assertIs<JsonPatchApplicationException>(applied.errors.single())
        assertEquals(budgetMessage, applied.errors.single().message)
        assertEquals(initial, final, "a refused delta must leave the state as it was")
    }

    @Test
    fun rootCopiesPastTheBudgetAreRefused() = runTest {
        // 21 copies, about 0.8 KB of delta, would make {} a document of 2^21 = 2,097,152 values.
        assertRefusedPastTheBudget(JsonObject(emptyMap()), rootCopies(21))
    }

    @Test
    fun alternatingCopiesPastTheBudgetAreRefused() = runTest {
        // No copy writes into its own source: "/a" goes into a new member of "/c", then "/c" into a
        // new member of "/a". Both grow like Fibonacci numbers: 30 copies, about 1.3 KB of delta,
        // would build 3,524,579 values.
        val copies = (1..15).flatMap { k -> listOf(copy("/a", "/c/d_$k"), copy("/c", "/a/e_$k")) }

        assertRefusedPastTheBudget(json("""{"a":{},"c":{}}"""), copies)
    }

    @Test
    fun copiesApplyUntilTheyHaveWrittenTheWholeBudget() = runTest {
        val applied = applyInOneStream(
            seed,
            // A small copy applies.
            copiesOfA(1, "/b"),
            // 999 more copies of the 1000 values in "/a" make exactly the budget.
            copiesOfA(999, "/b"),
            // Only copies count: an add, a replace and a move write values that the delta or the
            // state already holds.
            StateDeltaEvent(json("""[
                {"op":"add","path":"/x","value":[1,2,3]},
                {"op":"replace","path":"/x","value":[4,5,6]},
                {"op":"move","from":"/b","path":"/m"}
            ]""").jsonArray),
            // One value more, a copied number, is past the budget.
            delta(listOf(copy("/a/0", "/c")))
        )

        assertEquals(listOf(budgetMessage), applied.errors.map { it.message })
        assertEquals(
            listOf(
                buildJsonObject { put("a", zeros); put("b", zeros) },
                buildJsonObject { put("a", zeros); put("b", zeros) },
                buildJsonObject { put("a", zeros); put("m", zeros); put("x", json("[4,5,6]")) }
            ),
            applied.states
        )
    }

    @Test
    fun aRefusedCopySpendsTheRestOfTheBudget() = runTest {
        // "/big" holds 2^21 - 1 = 2,097,151 values through shared subtrees, as copies build them.
        var big: JsonElement = JsonObject(emptyMap())
        repeat(20) { big = JsonObject(mapOf("l" to big, "r" to big)) }
        val initial = JsonObject(mapOf("big" to big, "one" to JsonPrimitive(1)))

        val applied = applyInOneStream(
            initial,
            delta(listOf(copy("/big", "/x"))),
            // One value fits in what the refused copy left, but the refusal spent it: a run
            // cannot make the client count up to the budget more than once.
            delta(listOf(copy("/one", "/y")))
        )

        assertEquals(listOf(budgetMessage, budgetMessage), applied.errors.map { it.message })
        assertEquals(0, applied.states.size, "a refused delta must leave the state as it was")
    }

    @Test
    fun aRunSharesOneBudgetAcrossItsDeltas() = runTest {
        for (client in ClientRun.entries) {
            // One root copy per delta, so every delta alone is far within the budget.
            val agent = ScriptedAgent(serverRun("server-1", rootCopies(21).map { delta(listOf(it)) }))

            agent.startRun(client)

            val values = logicalValues(agent.state)
            assertTrue(values <= budget, "$client: 21 deltas of one root copy each built a state of $values values")
            // Copies 1 to 19 write 2^19 - 1 values; the 20th would take the run past the budget.
            assertEquals(524_288, values, "$client")
            assertEquals(emptyList(), agent.errors, "$client")
        }
    }

    @Test
    fun onlyTheClientStartsANewBudget() = runTest {
        for (client in ClientRun.entries) {
            // 600 copies of the 1000 values in "/a" use more than half the budget.
            val agent = ScriptedAgent(
                // One stream that carries two server runs. RUN_STARTED is a server event.
                serverRun("server-1", listOf(StateSnapshotEvent(seed), copiesOfA(600, "/b"))) +
                    serverRun("server-2", listOf(copiesOfA(600, "/c"))),
                serverRun("server-3", listOf(copiesOfA(600, "/d")))
            )

            agent.startRun(client)
            assertEquals(
                setOf("a", "b"),
                agent.state.jsonObject.keys,
                "$client: the copies of the second server run applied; RUN_STARTED must not start a new budget"
            )

            agent.startRun(client)
            assertEquals(
                setOf("a", "b", "d"),
                agent.state.jsonObject.keys,
                "$client: the copies of a new client run were refused; it must start a new budget"
            )
            assertEquals(emptyList(), agent.errors, "$client")
        }
    }

    @Test
    fun stateManagerKeepsOneBudgetForItsWholeLife() = runTest {
        val errors = mutableListOf<Throwable>()
        val manager = StateManager(handler = stateHandler(onError = { error, _ -> errors += error }))

        for (operation in rootCopies(21)) {
            // A StateManager sees only server events, and RUN_STARTED is one of them.
            manager.processEvent(RunStartedEvent(threadId = "thread", runId = "run"))
            manager.processEvent(delta(listOf(operation)))
        }

        val values = logicalValues(manager.currentState.value)
        assertTrue(values <= budget, "21 deltas of one root copy each built a state of $values values")
        assertEquals(524_288, values)
        assertEquals(listOf(budgetMessage, budgetMessage), errors.map { it.message })
    }

    private fun serverRun(runId: String, events: List<BaseEvent>): List<BaseEvent> =
        listOf<BaseEvent>(RunStartedEvent(threadId = "thread", runId = runId)) + events +
            RunFinishedEvent(threadId = "thread", runId = runId)

    /** The ways a client starts a run. */
    private enum class ClientRun { RUN_AGENT, RUN_AGENT_OBSERVABLE }

    private suspend fun AbstractAgent.startRun(client: ClientRun) = when (client) {
        ClientRun.RUN_AGENT -> runAgent()
        ClientRun.RUN_AGENT_OBSERVABLE -> runAgentObservable().collect()
    }

    /** Answers the client's runs with [streams], one per run, in order. */
    private class ScriptedAgent(private vararg val streams: List<BaseEvent>) : AbstractAgent() {
        private var runs = 0
        val errors = mutableListOf<Throwable>()

        override fun run(input: RunAgentInput): Flow<BaseEvent> = streams[runs++].asFlow()

        override fun onError(error: Throwable) {
            errors += error
        }
    }
}
