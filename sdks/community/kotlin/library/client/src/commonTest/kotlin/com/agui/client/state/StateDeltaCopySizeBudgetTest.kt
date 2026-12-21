package com.agui.client.state

import com.agui.core.types.*
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs

/**
 * The copies of one client run may write at most 16 MiB (16,777,216 bytes, a literal here, so a
 * changed budget fails these tests), measured as the estimated serialized size of each copied value.
 * The value cap alone does not bound size: one copied string is one value, however long it is.
 */
class StateDeltaCopySizeBudgetTest {
    private val sizeBudgetMessage = "JSON Patch copy size budget exceeded"

    // A string of 1,048,574 ASCII characters costs 1,048,574 + 2 = 1,048,576 bytes: exactly 1 MiB.
    private val mebibyteString = JsonPrimitive("x".repeat(1_048_574))
    private val seed = buildJsonObject {
        put("s", mebibyteString)
        put("n", 1)
    }

    private fun copy(from: String, path: String): JsonObject = buildJsonObject {
        put("op", "copy")
        put("from", from)
        put("path", path)
    }

    private fun delta(operations: List<JsonObject>) = StateDeltaEvent(delta = JsonArray(operations))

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

    @Test
    fun copiesOfALongStringPastSixteenMebibytesAreRefused() = runTest {
        // 17 copies of a 1 MiB string: 17 copied values, far within the value cap, but 17 MiB.
        val applied = applyInOneStream(seed, delta((1..17).map { copy("/s", "/c$it") }))

        assertIs<JsonPatchApplicationException>(applied.errors.single())
        assertEquals(sizeBudgetMessage, applied.errors.single().message)
        assertEquals(0, applied.states.size, "a refused delta must leave the state as it was")
    }

    @Test
    fun copiesApplyUntilTheyHaveWrittenSixteenMebibytes() = runTest {
        val applied = applyInOneStream(
            seed,
            // 16 copies of 1 MiB make exactly the budget, spread over two deltas of one run.
            delta((1..8).map { copy("/s", "/c$it") }),
            delta((9..16).map { copy("/s", "/c$it") }),
            // One byte-costing value more is past the budget: a copied number costs 8.
            delta(listOf(copy("/n", "/m")))
        )

        assertEquals(listOf(sizeBudgetMessage), applied.errors.map { it.message })
        assertEquals(2, applied.states.size)
        assertEquals((listOf("s", "n") + (1..16).map { "c$it" }).toSet(), applied.states.last().jsonObject.keys)
    }
}
