# Ordered blocks within an assistant message

**Proposal for discussion · [#2029](https://github.com/ag-ui-protocol/ag-ui/issues/2029)**

A drawing tutor sends a sentence, a sketch, and a caption in one answer.
The caption starts streaming while the final sketch is still rendering.
When the image arrives, it should replace the preview above the caption.
Opening the conversation tomorrow should give the reader the same sequence.

A message ID tells us which answer changed. Which *part* of that answer changed?

## One message, several addresses

Call an ordered, independently updatable unit within a message a **block**.
AG-UI already has much of this model in [`ContentPart`](../1.0/schema.json#L1330-L1350).
User and tool messages can carry ordered parts. Each part has an optional
`id`, explicitly reserved for matching a streamed part to its history entry.
An [assistant message](../1.0/schema.json#L1156-L1175) currently carries
one optional string and a separate list of tool calls. Concatenating two text passages
loses the boundary where a sketch belongs.

I propose reusing `ContentPart` and its `id` for assistant output. “Block”
describes the update semantics here. A second family of text and media types
would duplicate the existing ones.

## What survives a reload?

Here is one possible future representation of the message in a
`MESSAGES_SNAPSHOT`. The array form below would require a protocol change.

```json
{
  "id": "lesson",
  "role": "assistant",
  "content": [
    { "id": "intro", "type": "text", "text": "Draw a circle first." },
    {
      "id": "figure",
      "type": "image",
      "source": { "type": "url", "value": "https://example.org/circle.png" }
    },
    { "id": "caption", "type": "text", "text": "Keep the line light." }
  ]
}
```

The array defines reading order. Each `id` is unique within the message
and required for individually streamed parts. Another message can reuse
`figure`. A producer can still send a plain string for a simple reply.

## How the stream builds that message

Consider two operations between `TEXT_MESSAGE_START` and `TEXT_MESSAGE_END`
for `lesson`. The event name and additional field below are illustrative.

- **Append text.** `TEXT_MESSAGE_CONTENT` with a proposed `partId` appends
  `delta` to the named text part, creating it on first use.
- **Set a part.** A proposed `MESSAGE_PART_SNAPSHOT` carries `messageId`
  and a complete `part`. Its `part.id` selects the part to create or replace.

```jsonl
{"type":"TEXT_MESSAGE_CONTENT","messageId":"lesson","partId":"intro","delta":"Draw a circle first."}
{"type":"MESSAGE_PART_SNAPSHOT","messageId":"lesson","part":{"id":"figure","type":"image","source":{"type":"url","value":"https://example.org/preview.png"}}}
{"type":"TEXT_MESSAGE_CONTENT","messageId":"lesson","partId":"caption","delta":"Keep the line "}
{"type":"MESSAGE_PART_SNAPSHOT","messageId":"lesson","part":{"id":"figure","type":"image","source":{"type":"url","value":"https://example.org/circle.png"}}}
{"type":"TEXT_MESSAGE_CONTENT","messageId":"lesson","partId":"caption","delta":"light."}
```

Both operations target an open assistant message. First appearance
establishes position. Later writes to the same
`(messageId, partId)` keep that position and type. A change of type or a
text append to an image is invalid. Within a multipart message every text
delta names its part, so a consumer never has to guess which passage is open.

A useful conformance test would compare the result of folding the five
events above with the stored message. There should be exactly three parts,
one image in the middle, and the complete caption. Applying the final image
replacement twice while the message is open should give the same result.
Text appends still require ordered delivery and must be applied only once.

## Where does a block belong?

An image that the assistant refers to in its answer belongs in the message.
Progress while drawing it can use an [activity](../../docs/spec/1.0/events/activity.mdx).
The distinction matters on the next turn. A user can ask about the sketch,
while the progress widget is omitted from the messages sent back to the agent.

A tool call between two passages presents a related ordering problem.
For example, `intro → lookup → caption` and `intro → caption → lookup` can
produce identical text and `toolCalls` in a snapshot. If preserving that
order is in scope, a position in the array could reference a call by
`toolCallId`. The call would still live in `toolCalls`, its result would
remain a [tool message](../../docs/spec/1.0/events/tool-calls.mdx), and
replaying the reference would never execute the tool. This extension can
be decided separately from text and media.

## Compatibility and questions

A 1.0 reader expects a string in `AssistantMessage.content`. Widening that
field in place could break a reader even if it ignores unknown events.
The array example assumes both peers support a future version. For a 1.0
peer, keep the existing text events and string content, preserve tool calls
and results, and [warn about loss](../../docs/spec/1.0/basic/versioning.mdx)
if media or ordering cannot be represented.

- Should a future version widen `content`, or add a sibling `parts` field
  with a defined plain-text projection for older readers?
- Should ordered parts cover just the media in #2029 initially, or should
  they also preserve the position of tool calls?
