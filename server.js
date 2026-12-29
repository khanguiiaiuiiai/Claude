// Chat chung: 2 người - 1 AI - nhiều API key. Không cần cài thư viện nào (Node 18+).
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.APP_PASSWORD;
const MODEL = process.env.MODEL || 'claude-sonnet-5-6';
const API_URL = process.env.API_URL || 'https://api.anthropic.com/v1/messages';
const SAVE = path.join(__dirname, 'history.json');

// ANTHROPIC_KEYS = "Acc1=sk-ant-xxx,Acc2=sk-ant-yyy"
const keys = (process.env.ANTHROPIC_KEYS || '').split(',').map(s => s.trim()).filter(Boolean)
  .map((s, i) => {
    const at = s.indexOf('=');
    return at > 0
      ? { name: s.slice(0, at).trim(), key: s.slice(at + 1).trim(), status: 'ok' }
      : { name: 'Key ' + (i + 1), key: s, status: 'ok' };
  });

if (!PASSWORD) { console.error('Thiếu biến APP_PASSWORD'); process.exit(1); }

const SYSTEM = `Bạn đang giúp hai người cùng làm game trong một phòng chat chung.
Mỗi tin nhắn bắt đầu bằng [Tên] để biết ai đang nói. Trả lời bằng ngôn ngữ họ dùng.
Khi đưa code game, đưa TOÀN BỘ một file HTML hoàn chỉnh trong khối \`\`\`html để họ bấm chạy được.
Cuối mỗi lần sửa, ghi ngắn gọn: đã làm gì, vì sao, việc tiếp theo.`;

let history = [];
try { history = JSON.parse(fs.readFileSync(SAVE, 'utf8')); } catch {}
let current = 0, busy = false, partial = '';
const clients = new Set();

const state = () => ({
  type: 'state', history, busy, partial, current,
  keys: keys.map(k => ({ name: k.name, status: k.status }))   // không bao giờ gửi key về trình duyệt
});
const send = (res, data) => res.write(JSON.stringify(data) + '\n');
const broadcast = data => clients.forEach(c => send(c, data));
const save = () => fs.writeFile(SAVE, JSON.stringify(history), () => {});
const sleep = ms => new Promise(r => setTimeout(r, ms));

function callApi(key) {
  return fetch(API_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: MODEL, max_tokens: 32000, stream: true, system: SYSTEM,
      cache_control: { type: 'ephemeral' },
      messages: history.map(m => ({ role: m.role, content: m.role === 'user' ? `[${m.name}] ${m.text}` : m.text }))
    })
  });
}

async function getResponse() {
  let waits = 0;
  const tried = new Set();
  while (true) {
    const k = keys[current];
    if (!k) throw new Error('Chưa có key nào (biến ANTHROPIC_KEYS).');
    const res = await callApi(k.key);
    if (res.ok) { k.status = 'ok'; return res; }

    const body = await res.text();
    // Hết tiền hoặc key hỏng -> chuyển sang key kế tiếp
    const dead = res.status === 401 || res.status === 402 || /credit balance is too low/i.test(body);
    if (dead) {
      k.status = res.status === 401 ? 'key lỗi' : 'hết credit';
      tried.add(current);
      const next = keys.findIndex((_, i) => !tried.has(i));
      if (next < 0) throw new Error('Tất cả key đều hết credit hoặc lỗi.');
      current = next;
      broadcast({ type: 'info', text: `${k.name}: ${k.status}. Chuyển sang ${keys[current].name}.` });
      broadcast(state());
      continue;
    }
    // Giới hạn tốc độ / máy chủ bận -> chờ rồi thử lại, không đổi key để né giới hạn
    if ((res.status === 429 || res.status === 529) && waits < 3) {
      waits++;
      const sec = Math.min(Number(res.headers.get('retry-after')) || 10, 60);
      broadcast({ type: 'info', text: `API đang giới hạn/bận, thử lại sau ${sec} giây...` });
      await sleep(sec * 1000);
      continue;
    }
    throw new Error(`Lỗi API ${res.status}: ${body.slice(0, 300)}`);
  }
}

async function askAI() {
  busy = true; partial = '';
  broadcast(state());
  let stop = '', error = '';
  try {
    const res = await getResponse();
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const ev = JSON.parse(line.slice(5));
        if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
          partial += ev.delta.text;
          broadcast({ type: 'delta', text: ev.delta.text });
        }
        if (ev.type === 'message_delta') stop = ev.delta.stop_reason || stop;
        if (ev.type === 'error') throw new Error(ev.error.message);
      }
    }
  } catch (e) { error = e.message; }

  if (partial) history.push({ role: 'assistant', name: 'Claude', text: partial });
  busy = false; partial = '';
  save();
  broadcast(state());
  if (error) broadcast({ type: 'info', text: error + ' — bấm "Gửi lại" để thử tiếp.' });
  else if (stop === 'max_tokens') broadcast({ type: 'info', text: 'Câu trả lời bị cắt. Nhắn "viết tiếp".' });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = []; let size = 0;
    req.on('data', d => {
      size += d.length;
      if (size > 5e6) { reject(new Error('Quá lớn')); req.destroy(); } else parts.push(d);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(parts).toString() || '{}')); } catch (e) { reject(e); }
    });
  });
}

http.createServer(async (req, res) => {
  const reply = (code, data) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  };
  try {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    }
    if (req.headers['x-pass'] !== encodeURIComponent(PASSWORD)) {
      await sleep(500);
      return reply(401, { error: 'Sai mật khẩu' });
    }
    if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
      clients.add(res);
      send(res, state());
      const ping = setInterval(() => send(res, { type: 'ping' }), 20000);
      return req.on('close', () => { clearInterval(ping); clients.delete(res); });
    }
    const data = await readBody(req);
    if (busy) return reply(409, { error: 'AI đang trả lời, đợi chút nhé' });

    if (req.url === '/send') {
      const text = String(data.text || '').trim();
      if (!text) return reply(400, { error: 'Tin trống' });
      history.push({ role: 'user', name: String(data.name || 'Ẩn danh').slice(0, 20), text });
      save(); askAI();
    } else if (req.url === '/retry') {
      if (history.at(-1)?.role !== 'user') return reply(400, { error: 'Không có tin cần gửi lại' });
      askAI();
    } else if (req.url === '/key') {
      if (!keys[data.index]) return reply(400, { error: 'Không có key này' });
      current = data.index; broadcast(state());
    } else if (req.url === '/import') {
      const ok = Array.isArray(data.history) && data.history.every(m =>
        m && ['user', 'assistant'].includes(m.role) && typeof m.text === 'string' && m.text);
      if (!ok) return reply(400, { error: 'File không đúng' });
      history = data.history; save(); broadcast(state());
    } else if (req.url === '/clear') {
      history = []; save(); broadcast(state());
    } else return reply(404, { error: 'Không tìm thấy' });
    reply(200, { ok: true });
  } catch (e) {
    if (!res.headersSent) reply(500, { error: e.message });
  }
}).listen(PORT, () => console.log('Chạy ở cổng ' + PORT));
