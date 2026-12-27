import type { RequestHandler } from 'express';

/**
 * Sends one event per second to prove that Server-Sent Events work on the host.
 * It ends by itself, so an abandoned browser tab cannot hold a connection forever.
 */
export function streamCheck({ ticks = 20, intervalMs = 1000, maxOpen = 50 } = {}): RequestHandler {
  let open = 0;
  return (_req, res) => {
    if (open >= maxOpen) {
      res.status(503).json({ error: { code: 'BUSY', message: 'Too many open streams.' } });
      return;
    }
    open += 1;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      // Asks proxies to pass events on immediately instead of collecting them.
      'X-Accel-Buffering': 'no',
    });

    let sent = 0;
    const send = () => {
      sent += 1;
      res.write(`id: ${sent}\nevent: tick\ndata: ${JSON.stringify({ tick: sent, of: ticks })}\n\n`);
      if (sent === ticks) res.end('event: done\ndata: {}\n\n');
    };
    const timer = setInterval(send, intervalMs);
    // "close" fires after a normal end and when the browser leaves early.
    res.on('close', () => {
      clearInterval(timer);
      open -= 1;
    });
    send();
  };
}
