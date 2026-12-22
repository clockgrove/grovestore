# Example: store a file by its hash

A command-line program that stores a file in a folder store, reads it back, prints what `describe()` reports, and shows the typed error for an unknown scheme. It imports only `@clockgrove/grovestore` and Node built-ins.

## Run it

From this folder, with Node 24 or later:

```sh
npm install
printf 'hello' > hello.txt
node app.ts ./store hello.txt
```

It prints (the identity is your OS user name):

```text
stored 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
has true
read 5 bytes, same
identity <your user name>
auth local
put allowed probe
refused unknown_scheme: No store adapter serves "nowhere"; available schemes: az, file, gs, https, s3
```

The blob is now at `store/sha256/2cf24dba…9824`. Run it again and the store is unchanged: the same bytes are the same blob.

## What it shows

| Step                  | Call                                                     |
| --------------------- | -------------------------------------------------------- |
| Open a folder store   | `openBlobStore(pathToFileURL(folder).href)`              |
| Store bytes           | `store.put(bytes)` returns the SHA-256 hex               |
| Check and read back   | `store.has(hash)`, `store.blob(hash).bytes()` (verified) |
| See what it may do    | `store.describe()`                                       |
| Handle errors by kind | `isStoreError(error)` and `error.kind`                   |

More: the [GroveStore README](../../README.md) and [docs](../../docs).
