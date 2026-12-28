import { StoreError } from "./blob-store-core.ts";

type Inputs<T> = Iterable<T> | AsyncIterable<T>;

// Capture the method once, but leave opening the iterator to the consumer.
export function checkedInputs<T>(inputs: Inputs<T>): Inputs<T> {
  // Strings are iterable, but a single name is never a list of names.
  if (inputs !== null && (typeof inputs === "object" || typeof inputs === "function")) {
    const source = inputs as Partial<AsyncIterable<T> & Iterable<T>>;
    const asyncIterator = source[Symbol.asyncIterator];
    if (typeof asyncIterator === "function")
      return { [Symbol.asyncIterator]: () => asyncIterator.call(source) };
    const iterator = source[Symbol.iterator];
    if (typeof iterator === "function") return { [Symbol.iterator]: () => iterator.call(source) };
  }
  throw new StoreError("invalid_input", "Expected a list (an iterable or async iterable object)");
}

export function iteratorOf<T>(inputs: Inputs<T>): AsyncIterator<T> | Iterator<T> {
  const list = checkedInputs(inputs);
  return Symbol.asyncIterator in list ? list[Symbol.asyncIterator]() : list[Symbol.iterator]();
}
