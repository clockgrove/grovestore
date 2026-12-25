# Limits on names

Names are case-sensitive on every platform. A name is refused with `invalid_input` when it is empty, has an empty part (`a//b`, a leading or trailing `/`), has a `.` or `..` part (which would climb out), or holds a NUL or an unpaired surrogate.

Length is counted in the encoded form: the lowercase ASCII letters, digits, `.`, `_` and `-` count one each, and every other byte of the UTF-8 form counts three. Each part between slashes may be up to 240 and the whole name up to 900.

The encoding keeps names that Windows treats as equal or reserved apart: `a` and `a.` are different names, as are `con` and `nul` and every other device name, so a store folder reads back the same on every platform.

On `s3`, `az`, `gs` and `r2` a key is at most 1024 bytes (950 characters on `vercel-blob`, so put 950 for 1024 below), and the longest key a save writes is its marker: the store's prefix, `metadata/`, then 109 characters plus the encoded name (110 or more with an expiry past the year 5188). So on those stores a name may be at most 1024 − 109 − the length of `<prefix>/metadata/` characters long: 898 on `s3://bucket/pre/fix`, while with no prefix or one of up to 5 characters the general 900 is the lower limit. A store with a long prefix lowers the limit by as much, so keep prefixes short.

The `file` adapter limits a name by the platform's longest path: 4095 bytes on Linux, 1023 on macOS and 32758 on Windows. From that it subtracts the length of the store folder's `<folder>/metadata/` path and 6 for the hash fan-out (`hashes/ab/cd/`). So a name may be at most the platform's longest path − 116 − the length of `<folder>/metadata` characters long: on macOS that is 898 less the folder path's length, always below 900, and on Linux it is below 900 only for a folder path longer than 3070 bytes. macOS also counts the folder's path with its links followed, so there the longer of the two applies: a folder under `/var` is really under `/private/var`, 8 longer. A record is first written as a 41-character temporary file beside its last part, so a name whose last part is shorter than 41 characters may be that much shorter again. `memory` has no limit beyond 900.

`put` refuses a name that does not fit with `invalid_input` and `details.reason` `too_long`, before it stores the file, so a refused name leaves nothing in the store. The message and `details.maxLength` give how long the encoded name may be in that store (on `file`, for a name with that last part); for a part that is too long, `details.maxPartLength` is 240.
