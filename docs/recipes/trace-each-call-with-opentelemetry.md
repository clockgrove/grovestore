# Trace each call with OpenTelemetry

Pass an `observer` to `openBlobStore` and it is told when each call starts and ends. This one opens a span on `start` and closes it on `end`; `id` pairs the two. OpenTelemetry is your app's dependency, not the package's. A simple span processor exports in the background, so the program flushes the provider before it reads the spans.

```ts
import { SpanStatusCode, trace } from "@opentelemetry/api";
import type { Span } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
const tracer = provider.getTracer("grovestore-recipe");

const open = new Map<number, Span>();
const store = await openBlobStore("memory://traced", {
  observer(event) {
    if (event.phase === "start") {
      open.set(
        event.id,
        tracer.startSpan(`grovestore ${event.operation}`, {
          attributes: {
            "store.scheme": event.scheme,
            ...(event.hash && { "store.hash": event.hash }),
          },
        }),
      );
      return;
    }
    const span = open.get(event.id);
    open.delete(event.id);
    if (!span) return;
    span.setAttribute("store.bytes", event.bytes);
    span.setAttribute("store.outcome", event.outcome);
    if (event.errorKind) span.setAttribute("store.error_kind", event.errorKind);
    if (event.outcome === "failed") span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
  },
});

const hash = await store.put("hello");
await store.get(hash);
for await (const chunk of await store.getStream(hash)) void chunk;
try {
  await store.get("0".repeat(64));
} catch (error) {
  if (!isStoreError(error)) throw error;
}

await provider.forceFlush();
const rows = exporter.getFinishedSpans().map((span) => {
  const {
    "store.bytes": bytes,
    "store.outcome": outcome,
    "store.error_kind": kind,
  } = span.attributes;
  return `${span.name} ${bytes} ${outcome} ${kind ?? "-"}`;
});
console.log(rows[0]); // grovestore put 5 ok -
console.log(rows[1]); // grovestore get 5 ok -
console.log(rows[2]); // grovestore getStream 5 ok -
console.log(rows[3]); // grovestore get 0 failed not_found
```
