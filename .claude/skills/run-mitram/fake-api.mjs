// A fake Anthropic Messages API (streaming) for driving M.I.T.R.A.M without a real model or key.
// The reply depends on the newest message; TAG is the capitalised word after the keyword, so
// replies say which chat they belong to ("LONG 30 ALPHA" -> "Working on ALPHA.").
//
//   tool result              -> "Finished <TAG>."                         (end_turn)
//   LONG <n> <TAG>           -> run_command "sleep <n>"                   (auto-approved by the driver's profile)
//   ASK <TAG>                -> run_command "touch asked.txt"             (needs approval)
//   EDIT <TAG>               -> edit_file hello.txt: "hi" -> "hi <TAG>"     (needs approval; seed hello.txt with "hi")
//   ECHO <TAG>               -> mcp__smoke__echo { text: TAG }           (an MCP tool; needs the smoke server
//                               from scripts/mcp-smoke-server.js configured as "smoke")
//   SERVE <TAG>              -> run_command background: true, prints a line a second for 10 minutes
//   DELEGATE <TAG>           -> delegate_task to a sub-agent that runs a new search every 1.5 s until it is asked to wrap up
//                               (send a message meanwhile to see it report early)
//   DEVSERVER <TAG>          -> run_command in the FOREGROUND that prints "Listening on http://localhost:5173" and keeps running
//   ...read_process_output.. -> read_process_output on the "background process pN" named in the message
//   FAIL [SLOW] <TAG>        -> HTTP 400 (after 4 s with SLOW, so you can switch chats first)
//   anything else            -> "Hello <TAG>."
//   POST .../audio/transcriptions -> {"text":"hello from the microphone"}  (voice in endpoint mode)
//
// Run alone: node fake-api.mjs [port]   (default 8787). Every request is logged to stdout.
import http from 'node:http';
import { pathToFileURL } from 'node:url';

let n = 0;

function events(blocks, stop) {
  const id = `msg_${++n}`;
  const out = [
    { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'fake', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } },
  ];
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      out.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      out.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
    } else {
      out.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: `toolu_${n}_${index}`, name: b.name, input: {} } });
      out.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    }
    out.push({ type: 'content_block_stop', index });
  });
  out.push({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } });
  out.push({ type: 'message_stop' });
  return out;
}

const textOf = (content) =>
  typeof content === 'string' ? content : content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
const isToolResult = (m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result');

/** Picks the reply for a request body. Returns { status, events } or { status, error }. */
export function reply(body) {
  const messages = body.messages;
  const last = messages[messages.length - 1];
  const lastText = textOf(last.content);
  const asked = [...messages].reverse().find((m) => m.role === 'user' && !isToolResult(m));
  const tag = (/\b(?:LONG \d+|ASK|EDIT|ECHO|HELLO|FAIL|SERVE|DEVSERVER|DELEGATE)\s+(?:SLOW\s+)?([A-Z]+)/.exec(asked ? textOf(asked.content) : '') || [])[1] || 'X';
  const tool = (name, input, text) => events([{ type: 'text', text }, { type: 'tool_use', name, input }], 'tool_use');

  // A sub-agent's requests start with its brief.
  const sub = textOf(messages[0].content).startsWith('SUBWORK');
  if (sub && /\[From the harness, not the user\]/.test(lastText)) {
    return { tag: 'SUB', events: events([{ type: 'text', text: 'Partial report from the sub-agent: listed the folder several times.' }], 'end_turn') };
  }
  // A different search each step, so the loop detector does not stop it before the test can.
  if (sub) return { tag: 'SUB', delay: 1500, events: tool('find_files', { glob: `*.ext${messages.length}` }, 'Still surveying.') };
  if (isToolResult(last)) return { tag, events: events([{ type: 'text', text: `Finished ${tag}.` }], 'end_turn') };
  if (/\bFAIL\b/.test(lastText)) return { tag, error: `fake failure for ${tag}`, delay: /\bSLOW\b/.test(lastText) ? 4000 : 0 };
  const long = /\bLONG (\d+)/.exec(lastText);
  if (long) return { tag, events: tool('run_command', { command: `sleep ${long[1]}` }, `Working on ${tag}.`) };
  if (/\bDELEGATE\b/.test(lastText)) {
    return { tag, events: tool('delegate_task', { description: 'Survey the code', prompt: 'SUBWORK survey the code', mode: 'explore' }, `Delegating for ${tag}.`) };
  }
  if (/\bDEVSERVER\b/.test(lastText)) {
    const command = 'echo "Listening on http://localhost:5173"; sleep 600';
    return { tag, events: tool('run_command', { command }, `Starting the dev server for ${tag}.`) };
  }
  if (/\bSERVE\b/.test(lastText)) {
    const command = 'for i in $(seq 1 600); do echo "listening, tick $i"; sleep 1; done';
    return { tag, events: tool('run_command', { command, background: true }, `Starting the server for ${tag}.`) };
  }
  if (/read_process_output/.test(lastText)) {
    const id = (/background process (p\d+)/.exec(lastText) || [])[1] || 'p1';
    return { tag, events: tool('read_process_output', { id }, `Reading ${id}.`) };
  }
  if (/\bEDIT\b/.test(lastText)) return { tag, events: tool('edit_file', { path: 'hello.txt', old_string: 'hi', new_string: `hi ${tag}` }, `Editing hello.txt for ${tag}.`) };
  if (/\bECHO\b/.test(lastText)) return { tag, events: tool('mcp__smoke__echo', { text: tag }, `Echoing ${tag} through MCP.`) };
  if (/\bASK\b/.test(lastText)) return { tag, events: tool('run_command', { command: 'touch asked.txt' }, `Need to touch a file for ${tag}.`) };
  return { tag, events: events([{ type: 'text', text: `Hello ${tag}.` }], 'end_turn') };
}

/** Starts the server. `log` gets one line per request. Resolves with the http.Server. */
export function startFakeApi(port = 8787, log = console.log) {
  const server = http.createServer((req, res) => {
    // A Whisper-style transcription endpoint, for voice in endpoint mode. Answers with a fixed
    // sentence and logs what it was sent, so a test can check the audio and the key arrived.
    if (req.method === 'POST' && req.url.includes('/audio/transcriptions')) {
      const parts = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => {
        const body = Buffer.concat(parts);
        const wav = body.indexOf('RIFF') >= 0 && body.indexOf('WAVE') >= 0;
        log(`transcription bytes=${body.length} wav=${wav} auth=${req.headers.authorization ? 'yes' : 'no'}`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: 'hello from the microphone' }));
      });
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url.includes('/messages')) {
        log(`unexpected ${req.method} ${req.url}`);
        res.writeHead(404).end('{}');
        return;
      }
      // A key containing BADKEY is rejected, as a real endpoint rejects a wrong key.
      if (Object.values(req.headers).some((v) => String(v).includes('BADKEY'))) {
        log('401 for a rejected key');
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
        return;
      }
      const body = JSON.parse(raw);
      const r = reply(body);
      const last = body.messages[body.messages.length - 1];
      log(`${new Date().toISOString().slice(11, 19)} messages=${body.messages.length} ${isToolResult(last) ? 'tool_result' : JSON.stringify(textOf(last.content).slice(0, 60))} -> ${r.error ? '400' : r.tag}`);
      if (r.error) {
        setTimeout(() => {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: r.error } }));
        }, r.delay);
        return;
      }
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        for (const e of r.events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
        res.end();
      }, r.delay ?? 0);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] || 8787);
  await startFakeApi(port);
  console.log(`fake api on ${port}`);
}
