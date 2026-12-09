import type { FastifyRequest } from 'fastify';

// Path segments that are secrets themselves: guest pages, approval and privacy links, invoice pay links
const SECRET_PATH = /^(\/(?:portal\/approval|portal\/privacy\/confirm|billing\/pay|portal(?!\/(?:media|ad|oauth|webhooks|preview|privacy)\b)))\/[^/?#]+/;
// Query values that are secrets: password reset and invitation links, OAuth codes and state
const SECRET_QUERY = /([?&](?:token|code|state|s|a|id_token|access_token)=)[^&#]*/gi;

/** The URL as it may be written to the log: tokens and codes replaced by "…". */
export function redactUrl(url: string) {
  return url.replace(SECRET_PATH, '$1/…').replace(SECRET_QUERY, '$1…');
}

/** Request serializer for the logger, the default fields with the URL redacted. */
export const requestSerializer = (req: FastifyRequest) => ({
  method: req.method,
  url: redactUrl(req.url ?? ''),
  host: req.host,
  remoteAddress: req.ip,
  remotePort: req.socket?.remotePort,
});
