import {
  type BlobHandle,
  type BlobStore,
  type CallOptions,
  checkPutStream,
  checkStreamContent,
  INSPECT,
  type InspectedContent,
  type Inspector,
  inspectorOf,
  type PutFileOptions,
  type PutSource,
  type PutSourceOptions,
  type PutStreamOptions,
  type ReadonlyBlobStore,
  type ShareOptions,
  shareRecords,
  StoreError,
  spoolStream,
  streamMismatch,
  type UploadLinkOptions,
  validMaxSize,
} from "./blob-store-core.ts";
import { decodeGzip } from "./blob-store-gzip.ts";
import {
  HEAD_BYTES,
  DETECTABLE_TYPES,
  detectType,
  normalType,
  typeMatches,
} from "./blob-store-sniff.ts";

export type RuleName = "size" | "type" | "name" | "check" | "link";

/** A rule of withRules refused the call. Its kind is invalid_input and nothing was stored or signed. */
export class RuleError extends StoreError {
  readonly rule: RuleName;

  constructor(rule: RuleName, message: string, details: Record<string, unknown> = {}) {
    super("invalid_input", message, { details: { ...details, rule } });
    this.name = "RuleError";
    this.rule = rule;
  }
}

export const isRuleError = (e: unknown): e is RuleError => e instanceof RuleError;

/** What a content check sees of a file that passed the size, type and name rules. */
export interface CheckedContent {
  hash: string;
  size: number;
  /** The type worked out from the first bytes, when they show a common format. */
  type?: string;
  /** The type the caller claimed. */
  claimedType?: string;
  name?: string;
  /** The first bytes, at most 4096. */
  head: Uint8Array;
  /** The whole content from its start; may be called again. */
  stream(): ReadableStream<Uint8Array>;
}

/** Refuses a file by returning false, or any error by throwing; may be async. */
export type ContentCheck = (
  file: CheckedContent,
  options: CallOptions,
) => boolean | undefined | Promise<boolean | undefined>;

export interface StoreRules {
  /** The most bytes one blob may carry. */
  maxSize?: number;
  /** Allowed media types, such as `image/png`; `image/*` allows a whole family. Parameters and case are ignored. */
  types?: readonly string[];
  /** Refuse content whose first bytes show a type other than the claimed one. */
  matchType?: boolean;
  /** Allowed names: a pattern or a function. Applies where a name is given. */
  names?: RegExp | ((name: string) => boolean);
  /** Checks that run in order after the other rules and before the content is stored. */
  checks?: readonly ContentCheck[];
  /** The longest life, in seconds, of a share or upload link. */
  maxLinkLifeS?: number;
  /** Make every share link save the file instead of showing it. */
  forceDownload?: boolean;
}

export interface RulePutOptions extends PutSourceOptions {
  /** The type the caller claims, used only for the rules. */
  contentType?: string;
  /** The name the content will have, used only for the rules. */
  name?: string;
}

export interface RulesStore extends BlobStore {
  put(bytes: Uint8Array, options?: RulePutOptions): Promise<string>;
  put(source: PutSource, options?: RulePutOptions): Promise<string>;
}

/** Internal: what a caller knows of content before it has any byte. */
export interface Claim {
  contentType?: string;
  name?: string;
}

/** Internal: build the same claim for streamed and stored content. */
export function contentClaim(contentType?: string, name?: string): Claim {
  const claim: Claim = {};
  if (contentType !== undefined) claim.contentType = contentType;
  if (name !== undefined) claim.name = name;
  return claim;
}

/** Internal option of putStream for a declared type or alternative claims for one hash. */
export const STREAM_CLAIM: unique symbol = Symbol("grovestore.streamClaim");

/** Internal: an out-parameter that receives the type the rules settled on. */
export interface FoundType {
  type?: string;
}

/** Internal option of a rules store's put: where to record the settled type. */
export const FOUND_TYPE: unique symbol = Symbol("grovestore.foundType");

/** Internal option of putStream: the caller already checked this content against `rulesOf(store)`, so the rules stores pass it on unchecked. */
export const RULES_CHECKED: unique symbol = Symbol("grovestore.rulesChecked");

/** Internal: the rules of a store, for code that checks content the store did not receive through put. */
export interface RuleSet {
  readonly matchType: boolean;
  allowsType(type: string): boolean;
  checkType(claimed: string, detected: string | undefined): void;
  inspector(claim: Claim, found?: FoundType): Inspector;
  checkClaim(claim: Claim & { size?: number }): void;
  /** Sync checks the original content but limits the size of the stored blob. */
  checkContent(
    content: InspectedContent,
    claim: Claim,
    storedSize?: number,
  ): Promise<string | undefined>;
  /** Whether the rules refuse these bytes whatever type is claimed and with no name: true for content no caller could store. */
  refusesBytes(content: InspectedContent): Promise<boolean>;
}

/** One wrapper's own rules: what its calls use beyond what `rulesOf` gives. */
interface OwnRules extends RuleSet {
  readonly needsContent: boolean;
  checkLink(expiresInS: number): void;
}

/** A refusal of the rules: a RuleError, or a check's own invalid_input error. */
export const isRefusal = (e: unknown): boolean =>
  e instanceof RuleError || (e instanceof StoreError && e.kind === "invalid_input");

const rulesByStore = new WeakMap<object, { rules: RuleSet; base: BlobStore }>();

export function rulesOf(store: object): RuleSet | undefined {
  return rulesByStore.get(store)?.rules;
}

const bad = (message: string, details: Record<string, unknown> = {}) =>
  new StoreError("invalid_input", message, { details: { operation: "withRules", ...details } });

const TYPE_RULE = /^[a-z0-9!#$&^_.+-]+\/(?:\*|[a-z0-9!#$&^_.+-]+)$/;

export function typeList(entries: readonly string[] | undefined, field: "types" | "contentTypes") {
  if (entries === undefined) return undefined;
  const operation = field === "types" ? "withRules" : "serveStore";
  if (!Array.isArray(entries))
    throw new StoreError("invalid_input", `${field} is a list of media types`, {
      details: { operation },
    });
  const types: string[] = [];
  for (const type of entries) {
    const normalized = typeof type === "string" ? normalType(type) : "";
    if (!TYPE_RULE.test(normalized))
      throw new StoreError(
        "invalid_input",
        `${field} holds media types such as image/png or image/*`,
        { details: { operation, type } },
      );
    types.push(normalized);
  }
  return {
    types,
    allows(raw: string | undefined) {
      if (raw === undefined) return false;
      const type = normalType(raw);
      return types.some((rule) =>
        rule.endsWith("/*") ? type.startsWith(rule.slice(0, -1)) : rule === type,
      );
    },
  };
}

function checkRules(rules: StoreRules): void {
  if (typeof rules !== "object" || rules === null) throw bad("withRules takes a rules object");
  const { maxSize, matchType, names, checks, maxLinkLifeS, forceDownload } = rules;
  if (!validMaxSize(maxSize)) throw bad("maxSize is a non-negative integer", { maxSize });
  if (maxLinkLifeS !== undefined && (!Number.isSafeInteger(maxLinkLifeS) || maxLinkLifeS < 1))
    throw bad("maxLinkLifeS is a positive integer", { maxLinkLifeS });
  if (matchType !== undefined && typeof matchType !== "boolean")
    throw bad("matchType is a boolean");
  if (forceDownload !== undefined && typeof forceDownload !== "boolean")
    throw bad("forceDownload is a boolean");
  if (names !== undefined && !(names instanceof RegExp) && typeof names !== "function")
    throw bad("names is a RegExp or a function");
  if (checks !== undefined) {
    if (!Array.isArray(checks) || checks.some((check) => typeof check !== "function"))
      throw bad("checks is a list of functions");
  }
}

function makeRuleSet(rules: StoreRules): OwnRules {
  const { maxSize, matchType, names, maxLinkLifeS } = rules;
  const list = typeList(rules.types, "types");
  const checks = rules.checks ? [...rules.checks] : [];

  const refuseSize = (size: number) =>
    new RuleError("size", "The content is longer than the rules allow", { maxSize, size });
  const refuseType = (details: Record<string, unknown>) =>
    new RuleError("type", "The content type is not allowed by the rules", details);

  function checkName(name: string | undefined): void {
    if (name === undefined || names === undefined) return;
    let ok: boolean;
    if (names instanceof RegExp) {
      names.lastIndex = 0;
      ok = names.test(name);
      names.lastIndex = 0;
    } else {
      ok = names(name) !== false;
    }
    if (!ok) throw new RuleError("name", "The name is not allowed by the rules", { name });
  }

  function checkLink(expiresInS: number): void {
    if (maxLinkLifeS !== undefined && expiresInS > maxLinkLifeS)
      throw new RuleError("link", "The link would last longer than the rules allow", {
        expiresInS,
        maxLinkLifeS,
      });
  }

  function settle(claimed: string | undefined, detected: string | undefined): string | undefined {
    const claimedType = claimed === undefined ? undefined : normalType(claimed);
    const match = claimedType === undefined ? "unknown" : typeMatches(claimedType, detected);
    if (matchType && match === "mismatch")
      throw refuseType({ type: detected, claimedType, reason: "mismatch" });
    const effective =
      claimedType !== undefined && match !== "mismatch" ? claimedType : (detected ?? claimedType);
    if (list !== undefined) {
      if (effective === undefined) throw refuseType({ claimedType, reason: "unknown" });
      if (!list.allows(effective)) throw refuseType({ type: detected, claimedType, effective });
    }
    return effective;
  }

  function checkedContent(content: InspectedContent, detected: string | undefined): CheckedContent {
    const file: CheckedContent = {
      hash: content.hash,
      size: content.size,
      head: content.head,
      stream: () => content.open(),
    };
    if (detected !== undefined) file.type = detected;
    return file;
  }

  async function checkContent(
    content: InspectedContent,
    claim: Claim,
    storedSize = content.size,
  ): Promise<string | undefined> {
    if (maxSize !== undefined && storedSize > maxSize) throw refuseSize(storedSize);
    checkName(claim.name);
    const detected = detectType(content.head);
    const effective = settle(claim.contentType, detected);
    const file = checkedContent(content, detected);
    if (claim.contentType !== undefined) file.claimedType = claim.contentType;
    if (claim.name !== undefined) file.name = claim.name;
    const options: CallOptions = content.signal ? { signal: content.signal } : {};
    for (const [index, check] of checks.entries()) {
      if ((await check(file, options)) === false)
        throw new RuleError("check", "A check of the rules refused the content", {
          index,
          hash: content.hash,
          ...(claim.name === undefined ? {} : { name: claim.name }),
        });
    }
    return effective;
  }

  // The types a caller could claim: none, each allowed type, and for a family rule each detectable member and an undetectable one.
  const claims: Array<string | undefined> = [undefined];
  for (const rule of list?.types ?? []) {
    if (!rule.endsWith("/*")) claims.push(rule);
    else {
      const family = rule.slice(0, -1);
      for (const type of DETECTABLE_TYPES) if (type.startsWith(family)) claims.push(type);
      claims.push(`${family}x-undetectable`);
    }
  }

  async function refusesBytes(content: InspectedContent): Promise<boolean> {
    if (maxSize !== undefined && content.size > maxSize) return true;
    const detected = detectType(content.head);
    const allowed = claims.some((claimed) => {
      try {
        settle(claimed, detected);
        return true;
      } catch (e) {
        if (isRuleError(e)) return false;
        throw e;
      }
    });
    if (!allowed) return true;
    // A check that looks at the claimed type or the name could accept another claim, so its refusal says nothing about the bytes.
    const options: CallOptions = content.signal ? { signal: content.signal } : {};
    for (const check of checks) {
      const { file, looked } = watchClaim(checkedContent(content, detected));
      try {
        if ((await check(file, options)) === false && !looked()) return true;
      } catch (e) {
        if (!isRefusal(e)) throw e;
        if (!looked()) return true;
      }
    }
    return false;
  }

  return {
    matchType: matchType === true,
    allowsType: (type) => !list || list.allows(type),
    checkType: settle,
    needsContent: list !== undefined || matchType === true || checks.length > 0,
    refusesBytes,
    checkClaim({ size, contentType: type, name }) {
      if (size !== undefined && maxSize !== undefined && size > maxSize) throw refuseSize(size);
      checkName(name);
      if (type !== undefined && list !== undefined && !list.allows(type))
        throw refuseType({ claimedType: type });
    },
    checkLink,
    checkContent,
    inspector(claim, found) {
      return {
        ...(maxSize === undefined ? {} : { maxSize }),
        tooLong: () => refuseSize(maxSize as number),
        async inspect(content) {
          const type = await checkContent(content, claim);
          if (found) {
            if (type === undefined) delete found.type;
            else found.type = type;
          }
        },
      };
    },
  };
}

/** Content without a claim, and whether anything looked for the claimed type or the name in it. */
function watchClaim(content: CheckedContent): { file: CheckedContent; looked: () => boolean } {
  let looked = false;
  const note = (key: string | symbol) => {
    if (key === "claimedType" || key === "name") looked = true;
  };
  const file = new Proxy(content, {
    get(target, key) {
      note(key);
      return Reflect.get(target, key);
    },
    has(target, key) {
      note(key);
      return Reflect.has(target, key);
    },
    getOwnPropertyDescriptor(target, key) {
      note(key);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    ownKeys(target) {
      looked = true;
      return Reflect.ownKeys(target);
    },
  });
  return { file, looked: () => looked };
}

/** Puts an inspector before another one: both see the content, the tighter cap applies. */
function chain(own: Inspector, outer: Inspector | undefined): Inspector {
  if (!outer) return own;
  const useOuter =
    outer.maxSize !== undefined && (own.maxSize === undefined || outer.maxSize < own.maxSize);
  const cap = useOuter ? outer : own;
  const declaredSize = outer.declaredSize ?? own.declaredSize;
  return {
    ...(declaredSize === undefined ? {} : { declaredSize }),
    ...(cap.maxSize === undefined ? {} : { maxSize: cap.maxSize }),
    ...(cap.tooLong ? { tooLong: () => (cap.tooLong as () => Error)() } : {}),
    async inspect(content) {
      await outer.inspect(content);
      await own.inspect(content);
    },
  };
}

/** The rules of a store wrapped in more rules: the inner ones apply first, then the outer ones. */
function stackRules(inner: RuleSet, outer: RuleSet): RuleSet {
  return {
    matchType: inner.matchType || outer.matchType,
    allowsType: (type) => inner.allowsType(type) && outer.allowsType(type),
    checkType(claimed, detected) {
      inner.checkType(claimed, detected);
      outer.checkType(claimed, detected);
    },
    checkClaim(claim) {
      inner.checkClaim(claim);
      outer.checkClaim(claim);
    },
    inspector(claim, found) {
      return chain(outer.inspector(claim, found), inner.inspector(claim));
    },
    async checkContent(content, claim, storedSize) {
      await inner.checkContent(content, claim, storedSize);
      return outer.checkContent(content, claim, storedSize);
    },
    async refusesBytes(content) {
      return (await inner.refusesBytes(content)) || outer.refusesBytes(content);
    },
  };
}

export interface StreamClaim extends Claim {
  newEntry?: boolean;
  gzip?: { originalHash: string; originalSize: number };
}

// The same declaration must pass every layer. Decode a stored gzip at most once,
// even when several entries claim different types for its original content.
async function checkAlternatives(rules: RuleSet, stored: InspectedContent, claims: StreamClaim[]) {
  const { signal } = stored;
  let failure: { error: unknown } | undefined;
  let original: Awaited<ReturnType<typeof spoolStream>> | undefined;
  let accepted = false;
  try {
    for (const claim of claims) {
      signal?.throwIfAborted();
      // A passing alternative cannot excuse a mismatch on another new entry.
      const requiredType = rules.matchType && claim.newEntry ? claim.contentType : undefined;
      if (accepted && requiredType === undefined) continue;
      let content = stored;
      if (claim.gzip) {
        const { originalHash, originalSize } = claim.gzip;
        original ??= await spoolStream(
          decodeGzip(stored.open(), { hash: stored.hash, originalHash, originalSize }, signal),
          {
            operation: "put",
            signal,
            headBytes: HEAD_BYTES,
            checkSize(size) {
              if (size > originalSize) throw streamMismatch(originalHash, originalSize);
            },
          },
        );
        const { hash, size, head, temp } = original;
        checkStreamContent(originalHash, originalSize, hash, size);
        content = { hash, size, head, open: () => temp.read(), ...(signal ? { signal } : {}) };
      }
      if (requiredType !== undefined) rules.checkType(requiredType, detectType(content.head));
      if (accepted) continue;
      try {
        await rules.checkContent(content, claim, stored.size);
        if (!rules.matchType) return;
        accepted = true;
      } catch (error) {
        // A content check can refuse by throwing any error.
        signal?.throwIfAborted();
        if (!isRefusal(error)) failure ??= { error };
        if (claim === claims.at(-1)) throw failure ? failure.error : error;
      }
    }
    if (accepted) return;
    throw new StoreError("invalid_input", "A stream needs at least one claim");
  } finally {
    await original?.temp.remove().catch(() => {});
  }
}

/** Wraps a store so that put, putFile, putStream, share and uploadLink keep to the rules. */
export function withRules(store: BlobStore, rules: StoreRules): RulesStore {
  checkRules(rules);
  const set = makeRuleSet(rules);
  const { forceDownload } = rules;
  // A rules store inside keeps its own rules: the claim is passed on so that they see it too.
  const inner = rulesByStore.get(store);
  const innerRules = inner?.rules;
  const rulesForStore = innerRules ? stackRules(innerRules, set) : set;
  const base = inner?.base ?? store;

  function putInspected(
    source: PutSource,
    options: PutSourceOptions,
    claim: Claim,
    own: Inspector,
  ) {
    return store.put(source, {
      ...options,
      ...(innerRules ? claim : {}),
      [INSPECT]: chain(own, inspectorOf(options)),
    } as PutSourceOptions);
  }

  const view: Record<string, unknown> = {
    uri: store.uri,
    describe: (options?: CallOptions) => store.describe(options),
    get: (hash: string, options?: CallOptions) => store.get(hash, options),
    has: (hash: string, options?: CallOptions) => store.has(hash, options),
    stat: (hash: string, options?: CallOptions) => store.stat(hash, options),
    getStream: (hash: string, options?: Parameters<BlobStore["getStream"]>[1]) =>
      store.getStream(hash, options),
    getFile: (hash: string, path: string, options?: Parameters<BlobStore["getFile"]>[2]) =>
      store.getFile(hash, path, options),
    readonly: (): ReadonlyBlobStore => store.readonly(),
    async put(
      source: PutSource,
      options?: RulePutOptions & { [FOUND_TYPE]?: FoundType },
    ): Promise<string> {
      const { contentType, name, [FOUND_TYPE]: found, ...rest } = options ?? {};
      set.checkClaim({ name });
      const claim = contentClaim(contentType, name);
      const own = set.inspector(claim, found);
      return putInspected(source, rest, claim, own);
    },
    putFile: (path: string, options?: PutFileOptions) =>
      store.putFile(path, {
        ...options,
        [INSPECT]: chain(set.inspector({}), inspectorOf(options)),
      } as PutFileOptions),
    async putStream(
      hash: string,
      stream: ReadableStream<Uint8Array>,
      options: PutStreamOptions & { [STREAM_CLAIM]?: Claim | StreamClaim[] },
    ): Promise<string> {
      if ((options as { [RULES_CHECKED]?: boolean } | undefined)?.[RULES_CHECKED])
        return store.putStream(hash, stream, options);
      const { size } = checkPutStream(hash, stream, options);
      set.checkClaim({ size });
      if (!set.needsContent) return store.putStream(hash, stream, options);
      const { size: _size, [STREAM_CLAIM]: claim = {}, ...rest } = options;
      const alternatives = Array.isArray(claim);
      if (alternatives) rulesForStore.checkClaim({ size });
      const own: Inspector = {
        declaredSize: size,
        maxSize: size,
        tooLong: () => streamMismatch(hash, size),
        async inspect(content) {
          checkStreamContent(hash, size, content.hash, content.size);
          if (alternatives) await checkAlternatives(rulesForStore, content, claim);
          else await set.checkContent(content, claim);
        },
      };
      if (alternatives) {
        // The inspector already applies the whole stack, so no layer should check a second time.
        await base.put(stream, {
          ...rest,
          [INSPECT]: chain(own, inspectorOf(rest)),
        } as PutSourceOptions);
      } else await putInspected(stream, rest, claim, own);
      return hash;
    },
    blob(hash: string): BlobHandle {
      const handle = store.blob(hash);
      if (!handle.share) return handle;
      const share = view.share as (hash: string, options: ShareOptions) => Promise<unknown>;
      return { ...handle, share: (options: ShareOptions) => share(hash, options) } as BlobHandle;
    },
  };

  const {
    getRangeUnverified,
    list,
    listEntries,
    remove,
    removeIf,
    abandonUpload,
    share,
    uploadLink,
  } = store;
  if (getRangeUnverified)
    view.getRangeUnverified = (...args: Parameters<typeof getRangeUnverified>) =>
      getRangeUnverified.apply(store, args);
  if (list) view.list = (options?: Parameters<typeof list>[0]) => list.call(store, options);
  if (listEntries)
    view.listEntries = (options?: Parameters<typeof listEntries>[0]) =>
      listEntries.call(store, options);
  if (remove)
    view.remove = (hash: string, options?: CallOptions) => remove.call(store, hash, options);
  if (removeIf)
    view.removeIf = (...args: Parameters<typeof removeIf>) => removeIf.apply(store, args);
  if (abandonUpload)
    view.abandonUpload = (token: string, options?: CallOptions) =>
      abandonUpload.call(store, token, options);
  if (share)
    view.share = async (hash: string, options: ShareOptions) => {
      if (options && typeof options.expiresInS === "number") set.checkLink(options.expiresInS);
      return share.call(
        store,
        hash,
        forceDownload ? { ...options, disposition: "attachment" } : options,
      );
    };
  if (uploadLink)
    view.uploadLink = async (hash: string, options: UploadLinkOptions) => {
      if (options && typeof options.size === "number") set.checkClaim({ size: options.size });
      if (options && typeof options.expiresInS === "number") set.checkLink(options.expiresInS);
      return uploadLink.call(store, hash, options);
    };

  const result = Object.freeze(view) as unknown as RulesStore;
  rulesByStore.set(result, { rules: rulesForStore, base });
  shareRecords(store, result);
  return result;
}
