import assert from 'node:assert/strict';
import { patchStreamingPrototype } from '../src/hijack/stream-interceptor.js';

function setup(type = 'normal') {
  let chat = [{ name: 'A', mes: '...', swipes: ['...'], swipe_id: 0, swipe_info: [{}] }];
  const calls = [];
  const frames = [];
  const hidden = [];
  const deferred = [];
  let frameCallback;
  const proto = {
    async onProgressStreaming(id, text, isFinal) {
      calls.push({ id, text, isFinal, processor: this });
      chat[id].mes = text;
      chat[id].gen_started = this.timeStarted;
      chat[id].gen_finished = new Date();
      if (this.type === 'swipe' || this.type === 'continue' || !isFinal) {
        chat[id].swipes[chat[id].swipe_id] = text;
      }
    },
  };
  const original = proto.onProgressStreaming;
  const handle = patchStreamingPrototype(proto, {
    getChat: () => chat,
    isEnabled: () => true,
    requestFrame: (fn) => { frameCallback = fn; return 1; },
    cancelFrame: () => { frameCallback = undefined; },
    fastStreamView: {
      render: (frame) => frames.push(frame),
      hide: (id) => hidden.push(id),
    },
    onDeferredMesState: (id, active) => deferred.push([id, active]),
  });
  const processor = { type, messageId: 0, timeStarted: new Date('2026-01-01'), swipes: [], toolCalls: [], images: [], reasoningHandler: { state: 'none', reasoning: '', type: null }, promptReasoning: { prefixReasoning: '' } };
  Object.setPrototypeOf(processor, proto);
  return { chat: () => chat, setChat: (next) => { chat = next; }, calls, frames, hidden, deferred, frame: () => frameCallback?.(), proto, original, handle, processor };
}

for (const type of ['normal', undefined]) {
  const h = setup(type);
  h.processor.type = type;
  h.processor.reasoningHandler.type = 'model';
  await h.processor.onProgressStreaming(0, 'partial', false);
  await h.processor.onProgressStreaming(0, 'partial text', false);
  assert.equal(h.calls.length, 0, 'ordinary chunks are coalesced');
  assert.equal(h.chat()[0].mes, '...', 'native message is not written early');
  assert.equal(h.chat()[0].swipes[0], '...', 'native swipe is not written early');
  assert.equal(h.chat()[0].gen_started, undefined, 'timestamps are not fabricated');
  h.frame();
  assert.equal(h.frames.at(-1).text, 'partial text');
  await h.processor.onProgressStreaming(0, 'complete', true);
  assert.equal(h.calls.length, 1);
  assert.equal(h.chat()[0].mes, 'complete');
  assert.equal(h.hidden.length > 0, true);
  h.handle.uninstall();
  assert.equal(h.proto.onProgressStreaming, h.original);
}

for (const type of ['impersonate', 'continue', 'swipe', 'quiet', 'unknown']) {
  const h = setup(type);
  await h.processor.onProgressStreaming(0, 'native', false);
  assert.equal(h.calls.length, 1, `${type} uses native progress`);
  assert.equal(h.frames.length, 0);
  h.handle.uninstall();
}

{
  const h = setup();
  h.processor.reasoningHandler.reasoning = 'thought';
  await h.processor.onProgressStreaming(0, 'answer', false);
  assert.equal(h.calls.length, 1, 'reasoning uses native progress');
  h.handle.uninstall();
}

{
  const h = setup();
  await h.processor.onProgressStreaming(0, 'seen fragment', false);
  assert.equal(await h.handle.finishActiveStream(), true);
  assert.equal(h.chat()[0].mes, 'seen fragment', 'stop hands seen text to native');
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].isFinal, false, 'stop retains incomplete text');
  assert.equal(await h.handle.finishActiveStream(), false, 'stop is idempotent');
  h.handle.uninstall();
}

{
  const h = setup();
  await h.processor.onProgressStreaming(0, 'old chat', false);
  h.setChat([{ name: 'B', mes: 'safe', swipes: ['safe'], swipe_id: 0, swipe_info: [{}] }]);
  assert.equal(await h.handle.finishActiveStream(), false, 'chat switch cannot write into a new chat');
  assert.equal(h.chat()[0].mes, 'safe');
  h.handle.uninstall();
}

{
  const h = setup();
  await h.processor.onProgressStreaming(0, 'before reasoning', false);
  h.processor.reasoningHandler.reasoning = 'thought';
  await h.processor.onProgressStreaming(0, 'after reasoning', false);
  assert.equal(h.calls.length, 1, 'native resumes on reasoning transition');
  assert.equal(h.calls[0].text, 'after reasoning');
  assert.equal(h.deferred.at(-1)[1], false);
  h.handle.uninstall();
}

{
  const h = setup();
  await h.processor.onProgressStreaming(0, 'old partial', false);
  h.chat().splice(0, 1, { mes: 'fresh' });
  assert.equal(await h.handle.finishActiveStream(), false, 'ST may reuse the same chat array');
  assert.equal(h.chat()[0].mes, 'fresh');
  h.handle.uninstall();
}
{
  const h = setup();
  await h.processor.onProgressStreaming(0, '<think>draft', false);
  assert.equal(h.calls.length, 1, 'Inline reasoning is handled by ST');
  h.handle.uninstall();
}
{
  const h = setup();
  const installed = h.proto.onProgressStreaming;
  let companionCalls = 0;
  const companion = h.proto.onProgressStreaming = function (...args) {
    companionCalls++;
    return installed.apply(this, args);
  };
  h.handle.uninstall();
  assert.equal(h.proto.onProgressStreaming, companion, 'Preserve a later extension wrapper on uninstall');
  await h.processor.onProgressStreaming(0, 'native after uninstall', false);
  assert.equal(companionCalls, 1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.chat()[0].mes, 'native after uninstall');
  assert.equal(h.handle.telemetry.totalChunks, 0);
}
console.log('stream regression: pass');
