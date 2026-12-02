// A fake ModelArk upstream for the tests: Seed chat, Seedream images, Seedance tasks.
// It runs inside the test process on a free local port. The real API is never called.
import http from 'node:http';

export const FAKE_KEY = 'fake-key-for-tests';
// 1x1 JPEG
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=', 'base64');
const STORY = {
  title: '가짜 제목', tagline: '테스트 태그라인', logline: '테스트 로그라인', synopsis: '테스트 시놉시스',
  poster_prompt: 'A test poster prompt. Keep the lower third darker for title placement. No text, no letters, no logos.',
  video_prompt: 'A test video prompt.',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readAll = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString())); });
const send = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

/**
 * stats: what the upstream received (every counted request is one the real service could bill).
 * mode:  how it answers. Change it from a test:
 *   chatDelayMs / imageDelayMs / submitDelayMs   wait before answering
 *   imageDrop / submitDrop   take this many requests, then cut the connection without a reply
 *   imageFail / submitFail   HTTP statuses to answer with next, one per request (e.g. [503])
 *   task                     'running' | 'succeeded' | 'failed' | 'gone' (404 for every lookup)
 */
export async function startFakeArk() {
  const stats = { chat: 0, image: 0, videoSubmit: 0, videoGet: 0 };
  const mode = { chatDelayMs: 0, imageDelayMs: 0, submitDelayMs: 0, imageDrop: 0, submitDrop: 0, imageFail: [], submitFail: [], task: 'running' };
  let url;
  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (req.method === 'GET' && p === '/files/video.mp4') { res.writeHead(200, { 'Content-Type': 'video/mp4' }); return res.end(Buffer.from('fake mp4 bytes')); }
    if (req.headers.authorization !== `Bearer ${FAKE_KEY}`) return send(res, 401, { error: { code: 'AuthenticationError', message: 'bad key' } });
    if (req.method === 'POST' && p === '/chat/completions') {
      await readAll(req); stats.chat++;
      await sleep(mode.chatDelayMs);
      return send(res, 200, { choices: [{ message: { content: JSON.stringify(STORY) } }] });
    }
    if (req.method === 'POST' && p === '/images/generations') {
      await readAll(req); stats.image++;
      await sleep(mode.imageDelayMs);
      if (mode.imageDrop > 0) { mode.imageDrop--; return req.socket.destroy(); }
      if (mode.imageFail.length) { const st = mode.imageFail.shift(); return send(res, st, { error: { code: `Mock${st}`, message: 'mock failure' } }); }
      return send(res, 200, { data: [{ b64_json: JPEG.toString('base64') }] });
    }
    if (req.method === 'POST' && p === '/contents/generations/tasks') {
      await readAll(req); stats.videoSubmit++;
      const id = `cgt-fake-${stats.videoSubmit}`;
      await sleep(mode.submitDelayMs);
      if (mode.submitDrop > 0) { mode.submitDrop--; return req.socket.destroy(); } // accepted, but the reply never arrives
      if (mode.submitFail.length) { const st = mode.submitFail.shift(); return send(res, st, { error: { code: `Mock${st}`, message: 'mock failure' } }); }
      return send(res, 200, { id });
    }
    const m = /^\/contents\/generations\/tasks\/(.+)$/.exec(p);
    if (req.method === 'GET' && m) {
      stats.videoGet++;
      if (mode.task === 'gone') return send(res, 404, { error: { code: 'ResourceNotFound', message: 'task not found' } });
      if (mode.task === 'succeeded') return send(res, 200, { id: m[1], status: 'succeeded', content: { video_url: `${url}/files/video.mp4` } });
      if (mode.task === 'failed') return send(res, 200, { id: m[1], status: 'failed', error: { code: 'MockFailed', message: 'mock task failure' } });
      return send(res, 200, { id: m[1], status: 'running' });
    }
    send(res, 404, { error: { code: 'NotFound', message: p } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
  return { url, stats, mode, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
