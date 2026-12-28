/** The registry's URL has already resolved dot segments. Trim literal slashes before decoding
 * so an encoded slash remains part of the key. Azure's first segment is the container. */
export function storeAddress(uri: URL) {
  const scheme = uri.protocol.slice(0, -1);
  const path = uri.pathname;
  let start = 0;
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;

  let bucket = uri.host;
  let account: string | undefined;
  if (scheme === "az") {
    account = uri.hostname.toLowerCase();
    const separator = path.indexOf("/", 1);
    bucket = path.slice(1, separator < 0 ? end : separator);
    start = separator < 0 ? end : separator + 1;
  } else {
    while (start < end && path[start] === "/") start++;
  }

  const root = start < end ? decodeURIComponent(path.slice(start, end)) + "/" : "";
  return { scheme, bucket, account, blobRoot: root + "sha256/", metadataRoot: root + "metadata/" };
}
