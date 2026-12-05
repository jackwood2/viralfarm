// Values the pages and the server share. None is a product decision: each is the preliminary app's own choice,
// stated in docs/handover/web-app.md.

/** How long a link to a video works when MEDIA_LINK_SECONDS is not set (lib/projects allows at most 900). */
export const DEFAULT_MEDIA_LINK_SECONDS = 300;
/** How often an open project page asks for the project's state (REQ-PROD-74: updated without a reload). */
export const PROJECT_POLL_MS = 3000;
/** How often every page asks for the balance (REQ-PROD-76: the new balance appears without a reload). */
export const BALANCE_POLL_MS = 5000;
/** The most bytes of one reference picture the app accepts in an upload (REQ-PROD-69 reduces it on arrival). */
export const UPLOAD_MAX_BYTES = 10_000_000;
/** The most characters of one message a creator sends. */
export const MESSAGE_MAX_CHARS = 8000;
