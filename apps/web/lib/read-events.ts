/** The backend writes something at least every 15 seconds. After this silence, the line is dead. */
const SILENCE_MS = 45_000;

/**
 * Reads one live stream until it ends. The browser's own EventSource cannot send a sign-in
 * header, and a token in the address would end up in logs, so the stream is read with fetch.
 */
export async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => void,
  silenceMs = SILENCE_MS,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const silence = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('The stream is silent.')), silenceMs);
      });
      const { done, value } = await Promise.race([reader.read(), silence]).finally(() => clearTimeout(timer));
      if (done) return;
      text += decoder.decode(value, { stream: true });
      // An empty line ends a message. The last piece may still be incomplete.
      const messages = text.split('\n\n');
      text = messages.pop()!;
      for (const message of messages) {
        const data = message.split('\n').find((line) => line.startsWith('data: '));
        // Lines that start with a colon only keep the connection open.
        if (data) onData(data.slice('data: '.length));
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}
