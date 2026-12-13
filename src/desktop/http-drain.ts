import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

/** The loopback bridge buffers uploads before sending them. During quit an
 * abandoned partial request can otherwise keep Fastify open until a client
 * timeout. Never cut off a fully received request while its handler drains. */
export function trackLocalHttpRequests(server: Server) {
  const active = new Map<Socket, Set<IncomingMessage>>();
  let expired = false;

  function discardIncomplete(socket: Socket, requests: Set<IncomingMessage>) {
    if (!expired) return;
    for (const request of requests) if (request.complete) return;
    // Either no complete headers arrived, or the client never sent the body.
    socket.destroy();
  }

  function onConnection(socket: Socket) {
    active.set(socket, new Set());
    socket.once('close', () => active.delete(socket));
  }

  function onRequest(request: IncomingMessage, response: ServerResponse) {
    const { socket } = request;
    const requests = active.get(socket);
    if (!requests) return;
    requests.add(request);
    response.once('finish', () => {
      requests.delete(request);
      discardIncomplete(socket, requests);
    });
  }

  server.on('connection', onConnection);
  server.prependListener('request', onRequest);
  return async function drain(close: () => Promise<unknown>) {
    const timer = setTimeout(() => {
      expired = true;
      for (const [socket, requests] of active) discardIncomplete(socket, requests);
    }, 1500);
    timer.unref();
    try { await close(); }
    finally {
      clearTimeout(timer);
      server.off('connection', onConnection);
      server.off('request', onRequest);
    }
  };
}
