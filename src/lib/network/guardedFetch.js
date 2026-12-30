import { isLocalRequest } from "@/dashboardGuard";
import { fetchPublic } from "@/shared/utils/ssrfGuard.js";

/**
 * fetch() for URLs supplied by the caller of `request`.
 *
 * Callers on the host may reach self-hosted services; everyone else is limited to
 * public hosts (DNS-resolved). Redirects are refused by default because fetchPublic
 * replays the original headers, which would hand credentials to the redirect target.
 */
export function guardedFetch(request, { maxRedirects = 0, trustedOrigins = [] } = {}) {
  if (isLocalRequest(request)) return (url, init) => fetch(url, init);
  return (url, init) => fetchPublic(url, init, { maxRedirects, trustedOrigins });
}

export function isBlockedUrlError(error) {
  return Boolean(error?.message?.startsWith("Blocked URL"));
}
