import {
  createActivityPubRequest,
  type CryptoKeyLike,
  type DocumentLoader,
  type DocumentLoaderFactoryOptions,
  type DocumentLoaderOptions,
  FetchError,
  getRemoteDocument,
  logRequest,
  type RemoteDocument,
  resolveDocumentLoaderTimeout,
  UrlError,
  withDocumentLoaderTimeout,
} from "@fedify/vocab-runtime";
import {
  openDirectFetch,
  openPublicFetch,
  type PublicFetchSession,
} from "@fedify/vocab-runtime/internal";
import { getLogger } from "@logtape/logtape";
import type { TracerProvider } from "@opentelemetry/api";
import { curry } from "es-toolkit";
import {
  type DoubleKnockOpenHop,
  doubleKnockScoped,
  type HttpMessageSignaturesSpecDeterminer,
  type HttpSigningIdentity,
  type HttpSigningPlan,
  toHttpSigningPlan,
} from "../sig/http.ts";
import { validateCryptoKey } from "../sig/key.ts";
import type { SignaturePolicy } from "../sig/policy.ts";
import {
  planHttpSigning,
  planHttpSigningWithKeys,
} from "../federation/signing-policy.ts";

const logger = getLogger(["fedify", "utils", "docloader"]);
const DEFAULT_MAX_REDIRECTION = 20;

/**
 * The keys that sign HTTP requests in each HTTP signature scheme.
 * A scheme without a key does not sign the requests.
 * @since 2.5.0
 */
export interface HttpSigningKeys {
  /**
   * The key that signs the requests in HTTP Signatures (draft-cavage).
   */
  readonly httpSignatures?: {
    readonly keyId: URL;
    readonly privateKey: CryptoKeyLike;
  };

  /**
   * The key that signs the requests in HTTP Message Signatures (RFC 9421).
   */
  readonly httpMessageSignatures?: {
    readonly keyId: URL;
    readonly privateKey: CryptoKeyLike;
  };
}

/**
 * The options that a custom
 * `FederationOptions.authenticatedDocumentLoaderFactory` gets.  A factory
 * that passes them on to {@link getAuthenticatedDocumentLoader} signs
 * requests as Fedify's built-in authenticated document loader does.
 * @since 2.5.0
 */
export interface AuthenticatedDocumentLoaderFactoryOptions extends DocumentLoaderFactoryOptions {
  /**
   * The signature policy that decides which HTTP signature schemes sign the
   * requests with the identity.  A scheme that the policy turns off, or
   * whose `sign` setting the identity's key does not match, does not sign
   * the requests, and double-knocking never retries with it.  If omitted,
   * the requests are signed with the identity in both HTTP Message
   * Signatures (RFC 9421) and HTTP Signatures (draft-cavage).
   *
   * When Fedify calls a custom
   * `FederationOptions.authenticatedDocumentLoaderFactory`, it sets this
   * to its `FederationOptions.signaturePolicy` in the options that
   * the factory gets, so a factory that passes its options on to
   * {@link getAuthenticatedDocumentLoader} follows the policy.
   */
  signaturePolicy?: SignaturePolicy;

  /**
   * The keys to sign the requests with in each HTTP signature scheme,
   * instead of the identity.  The policy can choose different keys of
   * an actor for the two schemes, e.g., a larger RSA key for HTTP Signatures
   * (draft-cavage), while a document loader factory gets a single identity.
   * If set, the requests are signed only with these keys, and
   * the {@link AuthenticatedDocumentLoaderFactoryOptions.signaturePolicy}
   * can still turn off a scheme or rule out its key.
   *
   * When Fedify calls a custom
   * `FederationOptions.authenticatedDocumentLoaderFactory` while
   * `FederationOptions.signaturePolicy` is set, it sets this to the keys
   * that the policy chooses, so a factory that passes its options on to
   * {@link getAuthenticatedDocumentLoader} signs requests with the same keys
   * as the built-in loader.  A factory that signs requests with another
   * identity than the one it gets should remove this property from
   * the options it passes on.
   */
  signingKeys?: HttpSigningKeys;
}

/**
 * Options for {@link getAuthenticatedDocumentLoader}.
 * @see {@link getAuthenticatedDocumentLoader}
 * @since 1.3.0
 */
export interface GetAuthenticatedDocumentLoaderOptions extends AuthenticatedDocumentLoaderFactoryOptions {
  /**
   * An optional spec determiner for HTTP Message Signatures.
   * It determines the spec to use for signing requests.
   * It is used for double-knocking
   * (see <https://swicg.github.io/activitypub-http-signature/#how-to-upgrade-supported-versions>).
   * @since 1.6.0
   */
  specDeterminer?: HttpMessageSignaturesSpecDeterminer;

  /**
   * The OpenTelemetry tracer provider.  If omitted, the global tracer provider
   * is used.
   * @since 1.6.0
   */
  tracerProvider?: TracerProvider;
}

/**
 * Gets an authenticated {@link DocumentLoader} for the given identity.
 * Note that an authenticated document loader intentionally does not cache
 * the fetched documents.
 * At most 20 HTTP redirects and alternate document links are followed in total
 * per call.  Revisiting a URL within that chain throws a {@link FetchError}.
 * Each call, including its double-knocking retries, times out after
 * 10 seconds by default; see {@link DocumentLoaderFactoryOptions.timeout}.
 * @param identity The identity to get the document loader for.
 *                 The actor's key pair.  It is not used if
 *                 the {@link AuthenticatedDocumentLoaderFactoryOptions.signingKeys}
 *                 option is set.
 * @param options The options for the document loader.
 * @returns The authenticated document loader.
 * @throws {TypeError} If the key is invalid or unsupported, or if
 *                    the {@link AuthenticatedDocumentLoaderFactoryOptions.signaturePolicy}
 *                    lets no HTTP signature scheme sign with the key.
 * @throws {RangeError} If the `timeout` option is invalid.
 * @since 0.4.0
 */
export function getAuthenticatedDocumentLoader(
  identity: { keyId: URL; privateKey: CryptoKeyLike },
  options: GetAuthenticatedDocumentLoaderOptions = {},
): DocumentLoader {
  if (options.signingKeys != null) {
    return createAuthenticatedDocumentLoader(
      planHttpSigningWithKeys(options.signaturePolicy, options.signingKeys, {
        description: "the requests of the authenticated document loader",
        // The keys are usually the ones that Fedify has already chosen with
        // the policy, and has diagnosed if no key satisfies the policy:
        diagnose: false,
      }),
      options,
    );
  }
  if (options.signaturePolicy == null) {
    return createAuthenticatedDocumentLoader(identity, options);
  }
  const plan = planHttpSigning(options.signaturePolicy, [identity], {
    description: "the requests of the authenticated document loader",
    properties: { keyId: identity.keyId.href },
    // The identity is usually the one that Fedify has already chosen with
    // the policy among all the keys of the actor, and has diagnosed if no
    // key satisfies the policy; it does not have to be diagnosed again for
    // the schemes that the policy chose another key for:
    diagnose: false,
  });
  return createAuthenticatedDocumentLoader(plan, options);
}

/**
 * The dependencies of {@link createAuthenticatedDocumentLoader}, for tests.
 */
export interface AuthenticatedDocumentLoaderDependencies {
  /**
   * Opens a fetch session for each hop, instead of `openPublicFetch()` (or
   * `openDirectFetch()` if private addresses are allowed).
   */
  readonly openHop?: DoubleKnockOpenHop;
}

/**
 * The placeholder that the alternate document callback of
 * `getRemoteDocument()` returns, so that the alternate document is loaded
 * after the current hop is closed.
 */
const ALTERNATE_PLACEHOLDER: RemoteDocument = Object.freeze({
  contextUrl: null,
  document: null,
  documentUrl: "about:blank",
});

type LoadResult =
  | { readonly document: RemoteDocument }
  | { readonly alternateUrl: string };

/**
 * The implementation of {@link getAuthenticatedDocumentLoader}.  This is not
 * exported from any entry point.
 * @param signing The identity to get the document loader for, or
 *                the identities to sign requests with in each HTTP signature
 *                scheme.  The plan must have at least one identity.
 * @param options The options for the document loader.
 * @param deps The dependencies, for tests.
 * @returns The authenticated document loader.
 * @throws {TypeError} If the key is invalid or unsupported.
 */
export function createAuthenticatedDocumentLoader(
  signing: HttpSigningIdentity | HttpSigningPlan,
  {
    allowPrivateAddress,
    maxRedirection,
    userAgent,
    specDeterminer,
    timeout,
    tracerProvider,
  }: GetAuthenticatedDocumentLoaderOptions = {},
  deps: AuthenticatedDocumentLoaderDependencies = {},
): DocumentLoader {
  const plan = toHttpSigningPlan(signing);
  if (plan.rfc9421 == null && plan.draft == null) {
    throw new TypeError("No identity to sign requests with.");
  }
  if (plan.rfc9421 != null) validateCryptoKey(plan.rfc9421.privateKey);
  if (plan.draft != null) validateCryptoKey(plan.draft.privateKey);
  const resolvedTimeout = resolveDocumentLoaderTimeout(timeout);
  async function load(
    url: string,
    options?: DocumentLoaderOptions,
    redirected = 0,
    visited = new Set<string>(),
  ): Promise<RemoteDocument> {
    options?.signal?.throwIfAborted();
    let currentUrl = new URL(url).href;
    validateUrl(currentUrl);
    visited.add(currentUrl);
    const originalRequest = createActivityPubRequest(currentUrl, { userAgent });
    function follow(nextUrl: string): void {
      options?.signal?.throwIfAborted();
      if (redirected >= DEFAULT_MAX_REDIRECTION) {
        throw new FetchError(
          currentUrl,
          `Too many redirections (${redirected + 1})`,
        );
      }
      if (visited.has(nextUrl)) {
        throw new FetchError(currentUrl, `Redirect loop detected: ${nextUrl}`);
      }
      redirected++;
    }
    const result = await doubleKnockScoped<LoadResult>(
      originalRequest,
      plan,
      {
        maxRedirection,
        specDeterminer,
        log: curry(logRequest)(logger),
        tracerProvider,
        signal: options?.signal,
        validateRedirect: (nextUrl) => {
          follow(nextUrl);
          // Addresses are validated when the next hop is opened:
          validateUrl(nextUrl);
          visited.add(nextUrl);
          currentUrl = nextUrl;
        },
      },
      (hopUrl) => openHop(hopUrl, options),
      async (response) => {
        options?.signal?.throwIfAborted();
        let alternateUrl: string | undefined;
        const document = await getRemoteDocument(
          currentUrl,
          response,
          (url) => {
            alternateUrl = url;
            return Promise.resolve(ALTERNATE_PLACEHOLDER);
          },
          options,
        );
        if (alternateUrl == null) return { document };
        // A Link header alternate leaves the body unread.  getRemoteDocument()
        // has already started cancelling it then; otherwise, start it here
        // without awaiting, since the cancellation of a tee branch (e.g., a
        // body cloned by a fetch mock) may never settle:
        if (!response.bodyUsed && response.body?.locked !== true) {
          response.body?.cancel().catch((error) => {
            logger.debug(
              "Failed to cancel the response body from {url}: {error}",
              { url: currentUrl, error },
            );
          });
        }
        return { alternateUrl };
      },
    );
    options?.signal?.throwIfAborted();
    if ("document" in result) return result.document;
    // The alternate document is loaded after the current hop is closed:
    follow(result.alternateUrl);
    return load(result.alternateUrl, options, redirected, visited);
  }

  function openUnvalidatedHop(
    url: string,
    signal?: AbortSignal,
  ): Promise<PublicFetchSession> {
    if (deps.openHop != null) return deps.openHop(url);
    return allowPrivateAddress
      ? openDirectFetch(url)
      : openPublicFetch(url, { signal });
  }

  async function openHop(
    url: string,
    options?: DocumentLoaderOptions,
  ): Promise<PublicFetchSession> {
    try {
      const session = await openUnvalidatedHop(url, options?.signal);
      if (options?.signal?.aborted) {
        await session.close();
        options.signal.throwIfAborted();
      }
      return session;
    } catch (error) {
      if (error instanceof UrlError) {
        if (error.reason === "dns") {
          logger.debug("DNS lookup failed for {url}", { url, error });
        } else {
          logger[options?.suppressError ? "warn" : "error"](
            "Disallowed private URL: {url}",
            { url, error },
          );
        }
      }
      throw error;
    }
  }

  function validateUrl(url: string): void {
    const parsedUrl = new URL(url);
    const protocol = parsedUrl.protocol;
    if (protocol !== "http:" && protocol !== "https:") {
      throw new UrlError(`Unsupported protocol: ${protocol}`);
    }
    // When merging forward, keep this guard independent of allowPrivateAddress:
    // private-address opt-in must not permit credentials on any followed URL.
    if (parsedUrl.username !== "" || parsedUrl.password !== "") {
      throw new UrlError("URLs with credentials are not allowed");
    }
  }
  return withDocumentLoaderTimeout(
    (url, options) => load(url, options),
    resolvedTimeout,
  );
}
