# Rules

| Export | Kind | What it is |
| --- | --- | --- |
| `withRules` | function | Wraps a store so put, putFile, putStream, share and uploadLink keep to your rules |
| `RuleError` | class | The `StoreError` (`invalid_input`) a rule throws, with `rule` naming it |
| `isRuleError` | function | `true` when a value is a `RuleError` |
| `detectType` | function | Names a media type from the first bytes of content, or returns `undefined` |

Types: `CheckedContent`, `ContentCheck`, `RuleName`, `RulePutOptions`, `RulesStore`, `StoreRules`.

```ts
import type { BlobStore, RulesStore, StoreRules } from "@clockgrove/grovestore";

declare function withRules(store: BlobStore, rules: StoreRules): RulesStore;
```

Returns a store that keeps to `rules` on every call. It reads, lists and removes as `store` does. `put`, `putFile`, `putStream`, `share` and `uploadLink` check the rules first, and `openFiles` over it checks each name and claimed `contentType`. A refusal is a `RuleError` and nothing is stored or signed. A `RulesStore` is a `BlobStore` whose `put` also takes `RulePutOptions`: `contentType`, the type the caller claims, and `name`, the name the content will have; both are used only for the rules. `withRules` throws `invalid_input` for a rules object that is not valid.

| Rule | Type | Effect |
| --- | --- | --- |
| `maxSize` | `number` | The most bytes one blob may carry; a non-negative safe integer |
| `types` | `readonly string[]` | Allowed media types such as `image/png`; `image/*` allows a family; case and parameters are ignored |
| `matchType` | `boolean` | Refuse a claimed type that the first bytes contradict |
| `names` | `RegExp \| ((name: string) => boolean)` | Allowed names, checked wherever a name is given |
| `checks` | `readonly ContentCheck[]` | Run in order after the other rules and before any byte is sent |
| `maxLinkLifeS` | `number` | The longest `expiresInS` of a share or upload link; a positive safe integer |
| `forceDownload` | `boolean` | Every share link is made `attachment` |

The rules that read the content (`types`, `matchType`, `checks`, and `maxSize` for a stream) run after the content is hashed and before any byte is sent. A stream waits in `put`'s temporary file, so memory stays flat. `putStream` with a size and a content rule goes through that file too, so it needs a file system; it fails `hash_mismatch` when the bytes do not match the hash or size.

The type used against `types` is the claimed type when the bytes agree with it or show no known format, and the detected type otherwise. With `types` set, content of no known type and no claim is refused. With `matchType`, a claim that the bytes contradict is refused. `maxLinkLifeS` refuses a longer link; it does not shorten it. `forceDownload` on a store that cannot set response headers makes `share` fail `unsupported`. `readonly()` is the inner store's read-only view. `openFiles` over a `RulesStore` cannot `importOriginals` (`unsupported`, even on `file`, `s3`, `az` or `gs`): run the import on the inner store.

Rules stack: `withRules(withRules(store, a), b)` applies `a` and `b`, and the inner rules see the claimed type and name. An observer on the inner store sees a refused `put` or `putFile` as a failed call with `errorKind` `invalid_input`. A refused `share` or `uploadLink` sends nothing and is not observed.

## RuleError

`RuleError` is a `StoreError` of kind `invalid_input`. Its `rule` (also `details.rule`) is `"size"`, `"type"`, `"name"`, `"check"` or `"link"`, and `RuleName` is that union. `isRuleError(value)` is `true` for one.

## Checks

```ts
type ContentCheck = (
  file: CheckedContent,
  options: CallOptions,
) => boolean | undefined | Promise<boolean | undefined>;
```

A check returns `false` to refuse the content with rule `"check"` (`details.index` is its place in the list). Any other result lets it pass. A check that throws rejects the call with that error unchanged. `CheckedContent` is `{ hash, size, type?, claimedType?, name?, head, stream() }`: `type` is the detected type, `head` the first bytes (at most 4096) and `stream()` the whole content from its start, which may be called again.

## detectType

`detectType(head: Uint8Array): string | undefined` names a media type from the first bytes of content, or returns `undefined` when none is recognised. It knows `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/bmp`, `image/x-icon`, `image/tiff`, `image/avif`, `image/heic`, `video/mp4`, `audio/mp4`, `video/quicktime`, `video/webm`, `video/x-matroska`, `audio/ogg`, `audio/mpeg`, `audio/wav`, `audio/flac`, `application/pdf`, `application/zip`, `application/gzip`, `application/x-7z-compressed`, `application/vnd.rar`, `application/wasm`, `font/woff`, `font/woff2`, `font/ttf` and `font/otf`. Text formats have no signature and give `undefined`. Short signatures are checked with the header fields after them (a font's table directory, a bitmap's header size, an MPEG frame's layer, bitrate and sample rate, an ID3 version), so text that starts with `true`, `BM`, `ID3` or a UTF-16 byte order mark is not taken for a font, bitmap or audio.

## Direct uploads under rules

When the store `serveStore` serves is a `withRules` store, or a `FileStore` from `openFiles` over one, its direct uploads follow the rules too. `POST <name>?upload` checks the size, the claimed `contentType` and, for files, the name against the rules before a link is signed. `POST <name>?complete` reads the blob verified, then applies the type, name and size rules and the app's `checks` before a file entry is recorded; the entry gets the claimed type, or the type the rules settled on. A refusal answers 422 `{ error: { kind: "invalid_input", rule } }` and records nothing. The refused blob is removed only when no file entry points at it and the rules refuse its bytes whatever the claim: by size, by type, or by a check that did not look at `claimedType` or `name`. Otherwise it is kept. `POST <name>?stored` applies the same rules to bytes the store already holds, and never removes them.
