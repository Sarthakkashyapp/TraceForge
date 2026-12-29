import { describe, expect, it, vi } from 'vitest';
import { readEventStream } from '../../web/lib/read-events.js';

/** A stream that delivers exactly these pieces, and then ends or stays open. */
function streamOf(pieces: Uint8Array[], { open = false } = {}) {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(piece);
      if (!open) controller.close();
    },
    cancel,
  });
  return { body, cancel };
}
const read = async (body: ReadableStream<Uint8Array>) => {
  const seen: string[] = [];
  await readEventStream(body, (data) => seen.push(data));
  return seen;
};

describe('the event reader of the dashboard', () => {
  const text = 'id: 1\ndata: {"text":"₹1,200"}\n\n: keep-alive\n\nid: 2\ndata: {"text":"a\\n\\nb: "}\n\n';
  const expected = ['{"text":"₹1,200"}', '{"text":"a\\n\\nb: "}'];

  it('reads the same events however the network splits them, even inside one character', async () => {
    const bytes = new TextEncoder().encode(text);
    for (let size = 1; size <= bytes.length; size++) {
      const pieces: Uint8Array[] = [];
      for (let at = 0; at < bytes.length; at += size) pieces.push(bytes.slice(at, at + size));
      expect(await read(streamOf(pieces).body)).toEqual(expected);
    }
  });

  it('ignores an event that was cut off, so it is asked for again', async () => {
    const cut = new TextEncoder().encode(`${text}id: 3\ndata: {"text":"ha`);
    expect(await read(streamOf([cut]).body)).toEqual(expected);
  });

  it('gives up on a silent stream and closes it', async () => {
    const { body, cancel } = streamOf([new TextEncoder().encode(text)], { open: true });
    await expect(readEventStream(body, () => {}, 30)).rejects.toThrow('silent');
    expect(cancel).toHaveBeenCalledOnce();
  });
});
