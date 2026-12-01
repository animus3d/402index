/**
 * Skip work for a request whose connection is already gone.
 *
 * Node only sees a request when the event loop gets to it. If the loop was blocked long
 * enough for the client (or the edge proxy) to give up, the socket is destroyed or no
 * longer writable by the time the handler would run, and any SQL it runs is wasted.
 */
export function dropAbandonedRequests(req, res, next) {
  const socket = req.socket
  if (socket && (socket.destroyed || socket.writable === false)) {
    return // nothing to answer; do not run the handler
  }
  next()
}
