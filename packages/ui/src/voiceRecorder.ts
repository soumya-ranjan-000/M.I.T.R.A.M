import { createSilenceGate, encodeWav, rms } from '@mitram/core/voice/wav';

/** A recording in progress. */
export interface Recording {
  /** Stop and deliver what was recorded. */
  stop(): void;
  /** Stop and deliver nothing. */
  cancel(): void;
}

export type RecordingResult = { wav: Uint8Array } | { error: string };

/**
 * Records from the microphone in this window, for a host that asked with `voiceRecord`.
 *
 * Only the desktop host asks: a VS Code webview cannot use the microphone, which is why the
 * extension opens a page in the browser instead. The algorithm is the voice page's — capture,
 * stop after a pause in speech, encode 16 kHz WAV — so both produce the same file for the same
 * endpoint.
 *
 * `ScriptProcessorNode` rather than an `AudioWorklet`: a worklet is a separate module loaded by
 * URL, which this bundle would have to ship as its own file, for a recording that is at most two
 * minutes of one channel.
 */
export async function startRecording(options: { maxSeconds: number; onDone: (result: RecordingResult) => void }): Promise<Recording> {
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (error) {
    const name = (error as DOMException)?.name;
    const message =
      name === 'NotAllowedError'
        ? 'The microphone was blocked.'
        : name === 'NotFoundError'
          ? 'No microphone was found.'
          : `Could not open the microphone: ${(error as Error)?.message ?? String(error)}`;
    options.onDone({ error: message });
    return { stop() {}, cancel() {} };
  }

  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  const gate = createSilenceGate();
  let done = false;

  const finish = (deliver: boolean) => {
    if (done) return;
    done = true;
    clearTimeout(limit);
    const rate = ctx.sampleRate;
    stream.getTracks().forEach((track) => track.stop());
    try {
      processor.disconnect();
      source.disconnect();
    } catch {
      // Already disconnected.
    }
    void ctx.close();
    if (!deliver) return;
    if (!gate.spoke) {
      options.onDone({ error: 'No speech was heard. Check your microphone and try again.' });
      return;
    }
    options.onDone({ wav: encodeWav(chunks, rate) });
  };

  const limit = setTimeout(() => finish(true), options.maxSeconds * 1000);
  processor.onaudioprocess = (event) => {
    if (done) return;
    const data = event.inputBuffer.getChannelData(0);
    chunks.push(new Float32Array(data));
    if (gate.feed(rms(data), Date.now())) finish(true);
  };
  source.connect(processor);
  processor.connect(ctx.destination);

  return { stop: () => finish(true), cancel: () => finish(false) };
}
