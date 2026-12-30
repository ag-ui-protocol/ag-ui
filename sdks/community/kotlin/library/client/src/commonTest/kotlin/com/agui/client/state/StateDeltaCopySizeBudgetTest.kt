package com.agui.client.state

import com.agui.core.types.*
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertTrue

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

    @Test
    fun theCostOfACopyIsItsEstimatedSerializedSize() {
        // {"k":[true,null,1,"é"]}: object 2 + key "k" (1 + 3) + array (2 + 4+1 + 4+1 + 8+1 + (2+2)+1).
        val value = buildJsonObject {
            put("k", JsonArray(listOf(JsonPrimitive(true), JsonNull, JsonPrimitive(1), JsonPrimitive("é"))))
        }
        assertEquals(32L, estimatedCopyBytes(value, limit = MAX_COPY_BYTES))
        // A character outside the BMP is 4 bytes of UTF-8 (one surrogate pair in a Kotlin String).
        assertEquals(6L, estimatedCopyBytes(JsonPrimitive("😀"), limit = MAX_COPY_BYTES))
        assertEquals(4L, estimatedCopyBytes(JsonPrimitive(false), limit = MAX_COPY_BYTES))
        assertEquals(16_777_216L, MAX_COPY_BYTES)
    }

    @Test
    fun theEstimateStopsOnceItPassesTheLimit() {
        // 2^40 leaves through shared subtrees: a full walk would never end.
        var huge: JsonElement = JsonPrimitive(0)
        repeat(40) { huge = JsonArray(listOf(huge, huge)) }

        val cost = estimatedCopyBytes(huge, limit = 1_000)

        assertTrue(cost > 1_000)
        assertTrue(cost < 2_000, "the walk went $cost bytes past a limit of 1000")
        // A long string stops counting too.
        assertTrue(estimatedCopyBytes(mebibyteString, limit = 10) in 11L..100L)
    }

    @Test
    fun aRefusedCopySpendsTheRestOfTheSizeBudget() = runTest {
        val applied = applyInOneStream(
            seed,
            delta((1..17).map { copy("/s", "/c$it") }),
            // A copied number would fit in what the refused delta left, but the refusal spent it.
            delta(listOf(copy("/n", "/m")))
        )

        assertEquals(listOf(sizeBudgetMessage, sizeBudgetMessage), applied.errors.map { it.message })
        assertEquals(0, applied.states.size)
    }

    // kotlinx.serialization keeps a number's literal text and writes it out unchanged, so a number
    // literal of 1,048,576 digits is 1 MiB in every copy, as a string is.
    private val mebibyteNumber = AgUiJson.parseToJsonElement("9".repeat(1_048_576))

    @Test
    fun aNumberCostsTheLengthOfItsLiteralAndAtLeastEight() {
        assertEquals(1_048_576L, estimatedCopyBytes(mebibyteNumber, limit = MAX_COPY_BYTES))
        assertEquals(8L, estimatedCopyBytes(AgUiJson.parseToJsonElement("1"), limit = MAX_COPY_BYTES))
        assertEquals(10L, estimatedCopyBytes(AgUiJson.parseToJsonElement("1.5e-30000"), limit = MAX_COPY_BYTES))
        // A long literal stops counting too.
        assertTrue(estimatedCopyBytes(mebibyteNumber, limit = 10) in 11L..100L)
    }

    @Test
    fun copiesOfALongNumberLiteralPastSixteenMebibytesAreRefused() = runTest {
        val add = buildJsonObject {
            put("op", "add")
            put("path", "/big")
            put("value", mebibyteNumber)
        }
        // 17 copies of a 1 MiB number literal: 17 copied values, far within the value cap, but 17 MiB.
        val applied = applyInOneStream(seed, delta(listOf(add) + (1..17).map { copy("/big", "/c$it") }))

        assertIs<JsonPatchApplicationException>(applied.errors.single())
        assertEquals(sizeBudgetMessage, applied.errors.single().message)
        assertEquals(0, applied.states.size, "a refused delta must leave the state as it was")
    }

    /** An array of [size] zeros that counts how many of its elements anything has read. */
    private class CountingZeros(override val size: Int) : AbstractList<JsonElement>() {
        var reads = 0
        override fun get(index: Int): JsonElement {
            reads++
            return JsonPrimitive(0)
        }
    }

    @Test
    fun aRefusalSpendsBothBudgetsSoLaterCopiesAreRefusedWithoutAWalk() {
        // Past the size budget: the string alone costs MAX_COPY_BYTES + 2.
        val sizeRefused = JsonPatchCopyBudget()
        assertEquals(
            sizeBudgetMessage,
            assertFailsWith<JsonPatchApplicationException> {
                sizeRefused.charge(JsonPrimitive("x".repeat(MAX_COPY_BYTES.toInt())))
            }.message
        )
        val afterSize = CountingZeros(10_000)
        assertEquals(
            sizeBudgetMessage,
            assertFailsWith<JsonPatchApplicationException> { sizeRefused.charge(JsonArray(afterSize)) }.message
        )
        assertEquals(0, afterSize.reads, "a copy after a size refusal walked its source")

        // Past the value budget: 2^21 shared leaves, over 1,000,000 values.
        val valueRefused = JsonPatchCopyBudget()
        var doubled: JsonElement = JsonPrimitive(0)
        repeat(21) { doubled = JsonArray(listOf(doubled, doubled)) }
        val valueMessage = assertFailsWith<JsonPatchApplicationException> { valueRefused.charge(doubled) }.message
        val afterValues = CountingZeros(10_000)
        assertEquals(
            valueMessage,
            assertFailsWith<JsonPatchApplicationException> { valueRefused.charge(JsonArray(afterValues)) }.message
        )
        assertEquals(0, afterValues.reads, "a copy after a value refusal walked its source")
    }
}
