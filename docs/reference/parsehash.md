# parseHash

| Export | Kind | What it is |
| --- | --- | --- |
| `parseHash` | function | Reads a hash written as hex, `sha256:<hex>` or `sha256-<base64>` and returns the store's 64 lowercase hex form |

`parseHash(text)` reads a sha256 hash in the forms other tools print and returns the 64 lowercase hex characters that every store method takes. Store methods themselves still accept only that lowercase form.

```ts
import { isStoreError, parseHash } from "@clockgrove/grovestore";

const hex = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
console.log(parseHash(`sha256:${hex.toUpperCase()}`)); // 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
console.log(parseHash("sha256-LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=") === hex); // true

try {
  parseHash("md5:abc");
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // invalid_input
}
```

| Form | Example |
| --- | --- |
| 64 hex characters | `2CF2...9824` or `2cf2...9824`; any case |
| `sha256:` and hex | `sha256:2cf2...9824`; the prefix and the hex in any case |
| `sha256-` and base64 | `sha256-LPJN...LmCQ=`; the Subresource Integrity form, standard base64 of 32 bytes with its `=`, canonical |

Anything else fails `StoreError` of kind `invalid_input` with `details.hash` set to the input: a value that is not a string, another algorithm, the wrong length, base64url or unpadded base64, base64 that is not canonical, or text with spaces around it (nothing is trimmed). The same function is exported by the core entry.
