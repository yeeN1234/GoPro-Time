const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { randomUUID, randomInt } = require('node:crypto');
const { once } = require('node:events');
const { findClock } = require('./GoPro-Metadata.js');

const ffmpeg = process.env.GOPRO_FFMPEG || (fs.existsSync(path.join(__dirname, 'ffmpeg.exe'))
  ? path.join(__dirname, 'ffmpeg.exe') : 'ffmpeg');
const sessions = new Map();
const sessionNames = new Map();
const jobs = new Map();
const previews = new Set();
const cameraFiles = new Map();
const cameraTimes = new Map();
const cameraPreviews = new Map();
const imports = new Map();
let catalogRequest;
let cameras = new Map();
process.on('exit', () => {
  for (const file of previews) {
    try { fs.unlinkSync(file); } catch {}
  }
});
process.on('SIGINT', () => process.exit(0));

function run(program, args, onProgress = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => {
      stdout += chunk;
      onProgress(String(chunk));
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2400); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(stdout) : reject(Error(stderr.trim() || '程序結束，代碼 ' + code)));
  });
}

async function picker(save, name = '') {
  const dialog = save ? 'SaveFileDialog' : 'OpenFileDialog';
  const defaultName = name.replaceAll("'", "''");
  const script = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.Opacity = 0',
    '$owner.Show()',
    '$dialog = New-Object System.Windows.Forms.' + dialog,
    "$dialog.Filter = 'MP4 (*.mp4)|*.mp4'",
    "$dialog.FileName = '" + defaultName + "'",
    'if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $dialog.FileName }',
    '$owner.Dispose()'
  ].join('\n');
  return (await run('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')])).trim();
}

async function streamFile(req, res, filename) {
  const { size } = await fsp.stat(filename);
  const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' };
  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { ...headers, 'Content-Length': size });
    if (req.method === 'HEAD') return res.end();
    return pipeline(fs.createReadStream(filename), res);
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match?.[1] ? Number(match[1]) : Math.max(0, size - Number(match?.[2]));
  const end = match?.[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!match || start > end || !Number.isSafeInteger(start)) {
    return res.writeHead(416, { 'Content-Range': 'bytes */' + size }).end();
  }
  res.writeHead(206, { ...headers, 'Content-Range': 'bytes ' + start + '-' + end + '/' + size, 'Content-Length': end - start + 1 });
  if (req.method === 'HEAD') return res.end();
  return pipeline(fs.createReadStream(filename, { start, end }), res);
}

async function register(filename, displayName) {
  const fullPath = await fsp.realpath(filename);
  if (path.extname(fullPath).toLowerCase() !== '.mp4' || !(await fsp.stat(fullPath)).isFile()) {
    throw Error('請選取 MP4 檔案');
  }
  const id = randomUUID();
  sessions.set(id, fullPath);
  const name = displayName || path.basename(fullPath);
  sessionNames.set(id, name);
  return { id, name, media: '/media/' + id };
}

async function discoverCamera() {
  const script = [
    '$indices = @(Get-CimInstance Win32_NetworkAdapter -Filter "NetEnabled = TRUE" |',
    "Where-Object { $_.PNPDeviceID -like 'USB\\VID_2672&*' } | Select-Object -ExpandProperty InterfaceIndex)",
    'if ($indices.Count) { Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $indices | Select-Object -ExpandProperty IPAddress }'
  ].join('\n');
  const addresses = await run('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]);
  const candidates = addresses.trim().split(/\s+/).filter(ip => /^172\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip));
  const connected = await Promise.all(candidates.map(async ip => {
    const origin = 'http://' + ip.replace(/\.\d+$/, '.51') + ':8080';
    try {
      const response = await fetch(origin + '/gopro/camera/info', { signal: AbortSignal.timeout(2500), redirect: 'error' });
      if (!response.ok) return null;
      const info = await response.json();
      return typeof info.model_name === 'string' ? { origin, model: info.model_name, serial: info.serial_number } : null;
    } catch { return null; }
  }));
  return connected.find(Boolean) || null;
}

async function cameraCatalog() {
  const camera = await discoverCamera();
  if (!camera) {
    cameras.clear();
    return { model: null, videos: [] };
  }
  const response = await fetch(camera.origin + '/gopro/media/list', {
    signal: AbortSignal.timeout(6000), redirect: 'error'
  });
  if (!response.ok) throw Error('無法讀取 GoPro 影片清單（' + response.status + '）');
  const list = await response.json();
  const current = new Map();
  for (const directory of list.media ?? []) {
    if (!/^[a-z0-9_-]+$/i.test(directory.d)) continue;
    for (const file of directory.fs ?? []) {
      if (!/^[a-z0-9_-]+\.mp4$/i.test(file.n)) continue;
      const bytes = Number(file.s);
      const key = [camera.origin, camera.serial, directory.d, file.n, file.mod, file.s].join('/');
      const id = cameraFiles.get(key) || randomUUID();
      cameraFiles.set(key, id);
      current.set(id, {
        id, key, origin: camera.origin, folder: directory.d, name: file.n,
        bytes: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null,
        order: Number(file.cre) || 0
      });
    }
  }
  cameras = current;
  const videos = [...current.values()].sort((a,b) => b.order-a.order || b.name.localeCompare(a.name))
    .map(({ id, folder, name, bytes }) => ({ id, folder, name, bytes }));
  return { model: camera.model, videos };
}

function cameraFileUrl(file, name = file.name) {
  return file.origin + '/videos/DCIM/' + encodeURIComponent(file.folder) + '/' + encodeURIComponent(name);
}

async function findCameraPreview(file) {
  const stem = file.name.replace(/\.mp4$/i, '');
  const names = new Set([stem.replace(/^G[HX]/i,'GL') + '.LRV',stem + '.LRV']);
  for (const name of names) {
    const url = cameraFileUrl(file,name);
    const response = await fetch(url, { method:'HEAD', signal:AbortSignal.timeout(4000), redirect:'error' });
    if (response.ok && response.headers.get('content-type')?.startsWith('video/') &&
      Number(response.headers.get('content-length')) > 0) {
      cameraPreviews.set(file.id,url);
      return '/camera/lrv/' + file.id;
    }
  }
  return null;
}

function openCameraFile(url, options = {}) {
  return new Promise((resolve,reject) => {
    const request = http.request(url,{ timeout:20000, ...options },resolve);
    request.on('timeout',() => request.destroy(Error('GoPro USB 傳輸逾時，請確認相機仍開機。')));
    request.on('error',reject);
    request.end();
  });
}

async function streamCameraPreview(req,res,url) {
  const controller = new AbortController();
  const close = () => controller.abort();
  res.once('close',close);
  try {
    const headers = req.headers.range ? { Range:req.headers.range } : {};
    const camera = await openCameraFile(url,{ method:req.method, headers, signal:controller.signal });
    if (![200,206,416].includes(camera.statusCode)) {
      camera.resume();
      return res.writeHead(502).end();
    }
    const outbound = { 'Content-Type':'video/mp4', 'Accept-Ranges':'bytes', 'Cache-Control':'no-store' };
    for (const key of ['content-length','content-range']) {
      if (camera.headers[key]) outbound[key] = camera.headers[key];
    }
    res.writeHead(camera.statusCode,outbound);
    if (req.method === 'HEAD') {
      camera.resume();
      return res.end();
    }
    await pipeline(camera,res);
  } finally {
    res.off('close',close);
  }
}

async function readCameraTime(file) {
  let size;
  let chunkStart = 0;
  let chunk;
  let bytesRead = 0;
  async function readChunk(start, end) {
    const response = await fetch(cameraFileUrl(file), {
      headers: { Range: 'bytes=' + start + '-' + (end-1) },
      signal: AbortSignal.timeout(5000),
      redirect: 'error'
    });
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
    const total = Number(range?.[3]);
    const expected = Math.min(end,total)-start;
    if (response.status !== 206 || !range || !Number.isSafeInteger(total) || (size && total !== size) ||
      Number(range[1]) !== start || expected <= 0 || Number(range[2]) !== start+expected-1) {
      await response.body?.cancel();
      throw Error('GoPro 未提供可用的 MP4 區段讀取。');
    }
    const data = await response.arrayBuffer();
    if (data.byteLength !== expected) throw Error('GoPro 傳回的時間資料不完整。');
    size = total;
    bytesRead += data.byteLength;
    chunkStart = start;
    chunk = data;
  }

  const blockSize = 8192;
  await readChunk(0,blockSize);
  const result = await findClock({
    size,
    read: async (start,end) => {
      if (start < chunkStart || end > chunkStart+chunk.byteLength) {
        await readChunk(start,Math.min(size,Math.max(end,start+blockSize)));
      }
      return chunk.slice(start-chunkStart,end-chunkStart);
    }
  });
  return { ...result, bytesRead };
}

function cachedCameraTime(file) {
  if (!cameraTimes.has(file.key)) {
    cameraTimes.set(file.key, readCameraTime(file).catch(error => {
      cameraTimes.delete(file.key);
      throw error;
    }));
  }
  return cameraTimes.get(file.key);
}

function downloadCameraFile(file) {
  const cached = imports.get(file.key);
  if (cached) return cached;
  const id = randomUUID();
  const job = { status: 'working', bytes: 0, total: file.bytes };
  const output = path.join(os.tmpdir(), 'GoPro-USB-' + id + '.mp4');
  jobs.set(id, job);
  const ready = (async () => {
    try {
      const response = await openCameraFile(cameraFileUrl(file));
      if (response.statusCode !== 200) {
        response.resume();
        throw Error('GoPro 無法傳送影片（' + response.statusCode + '）');
      }
      const length = Number(response.headers['content-length']);
      if (Number.isSafeInteger(length) && length > 0) job.total = length;
      const progress = new Transform({
        transform(chunk, encoding, done) {
          job.bytes += chunk.length;
          done(null, chunk);
        }
      });
      await pipeline(response, progress, fs.createWriteStream(output, { flags: 'wx' }));
      if (!job.bytes || (job.total && job.bytes !== job.total)) throw Error('影片傳輸不完整，請再點一次影片重試。');
      previews.add(output);
      job.input = await register(output, file.name);
      job.status = 'done';
      return job.input;
    } catch (error) {
      await fsp.rm(output, { force: true }).catch(() => {});
      job.status = 'error';
      job.error = error.message;
      imports.delete(file.key);
      return null;
    }
  })();
  const transfer = { id, ready };
  imports.set(file.key,transfer);
  return transfer;
}

async function requireOriginal(file, job) {
  const transfer = downloadCameraFile(file);
  job.transfer = jobs.get(transfer.id);
  const input = await transfer.ready;
  if (!input) throw Error(job.transfer.error);
  delete job.transfer;
  return input;
}

function startJob(work) {
  const id = randomUUID();
  const job = { status:'working', seconds:0 };
  jobs.set(id,job);
  work(job).then(() => { job.status = 'done'; })
    .catch(error => { job.status = 'error'; job.error = error.message; });
  return { id };
}

async function encode(input, output, filter, proxy, job, range) {
  const temp = path.join(path.dirname(output), '.' + randomUUID() + '.mp4');
  try {
    await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1',
      ...(range && range.start > 0 ? ['-ss', String(range.start)] : []),
      '-i', input, ...(range ? ['-t', (range.end-range.start).toFixed(6)] : []),
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', filter,
      ...(range ? ['-write_tmcd', '0'] : []),
      '-c:v', 'libx264', '-preset', proxy ? 'ultrafast' : 'fast', '-crf', proxy ? '22' : '19',
      '-pix_fmt', 'yuv420p', ...(proxy ? ['-force_key_frames', 'expr:gte(t,n_forced*0.5)'] : []),
      '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-n', temp], chunk => {
      const match = [...chunk.matchAll(/out_time_(?:us|ms)=(\d+)/g)].pop();
      if (match) job.seconds = Number(match[1]) / 1e6;
    });
    await fsp.copyFile(temp, output, fs.constants.COPYFILE_EXCL);
  } finally {
    await fsp.rm(temp, { force: true }).catch(() => {});
  }
}

function watermarkFilter(clock) {
  return "drawtext=fontfile='C\\:/Windows/Fonts/consola.ttf':text='%{pts\\:gmtime\\:" + clock +
    "}':fontsize=h/24:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=6:x=w*0.035:y=h*0.05";
}

async function start({ chooseFile = picker, initialFile } = {}) {
  const server = http.createServer((req, res) => serve(req, res, server, chooseFile, initialFile));
  for (let attempt=0; attempt<5; attempt++) {
    try {
      server.listen(randomInt(51000,61000), '127.0.0.1');
      await once(server, 'listening');
      return server;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error;
    }
  }
  throw Error('無法啟動 GoPro App 的本機連線。');
}

async function serve(req, res, server, chooseFile, initialFile) {
  const send = (data, code = 200) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  try {
    const address = 'http://127.0.0.1:' + server.address().port;
    if (req.headers.host !== new URL(address).host) return send({ error: '無效的本機位址' }, 403);
    const url = new URL(req.url, address);
    if (req.method === 'GET' && url.pathname === '/') {
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(await fsp.readFile(path.join(__dirname, 'GoPro-Time.html')));
    }
    if (req.method === 'GET' && url.pathname === '/GoPro-Metadata.js') {
      return res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
        .end(await fsp.readFile(path.join(__dirname, 'GoPro-Metadata.js')));
    }
    if (req.method === 'GET' && url.pathname === '/initial') {
      return send(initialFile ? await register(initialFile) : null);
    }
    if (req.method === 'GET' && url.pathname === '/camera') {
      catalogRequest ??= cameraCatalog().finally(() => { catalogRequest = null; });
      return send(await catalogRequest);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/camera/time/')) {
      const file = cameras.get(url.pathname.slice('/camera/time/'.length));
      return file ? send(await cachedCameraTime(file)) : send({ error: '找不到相機上的影片。' }, 404);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/camera/thumb/')) {
      const file = cameras.get(url.pathname.slice('/camera/thumb/'.length));
      if (!file) return res.writeHead(404).end();
      const mediaPath = encodeURIComponent(file.folder) + '/' + encodeURIComponent(file.name);
      const thumbnail = await fetch(file.origin + '/gopro/media/thumbnail?path=' + mediaPath, {
        signal: AbortSignal.timeout(4000), redirect: 'error'
      });
      if (!thumbnail.ok || thumbnail.headers.get('content-type') !== 'image/jpeg') return res.writeHead(404).end();
      return res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' })
        .end(Buffer.from(await thumbnail.arrayBuffer()));
    }
    if (url.pathname.startsWith('/camera/lrv/') && ['GET','HEAD'].includes(req.method)) {
      const stream = cameraPreviews.get(url.pathname.slice('/camera/lrv/'.length));
      return stream ? await streamCameraPreview(req,res,stream) : res.writeHead(404).end();
    }
    if (url.pathname.startsWith('/media/') && ['GET', 'HEAD'].includes(req.method)) {
      const input = sessions.get(url.pathname.slice(7));
      return input ? await streamFile(req, res, input) : send({ error: '找不到影片' }, 404);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/jobs/')) {
      const job = jobs.get(url.pathname.slice(6));
      return job ? send(job) : send({ error: '找不到處理工作' }, 404);
    }
    if (req.method !== 'POST' || req.headers.origin !== address || !req.headers['content-type']?.startsWith('application/json')) {
      return send({ error: '無效的本機請求' }, 403);
    }
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16000) return send({ error: '請求太大' }, 413);
    }
    const data = JSON.parse(body);
    if (url.pathname === '/camera/preview') {
      const file = cameras.get(data.id);
      return file ? send({ name:file.name, cameraId:file.id, media:await findCameraPreview(file) }) :
        send({ error:'相機影片清單已更新，請重新選擇影片。' },404);
    }
    if (url.pathname === '/camera/save') {
      const file = cameras.get(data.cameraId);
      const input = sessions.get(data.id);
      if (!file && !input) return send({ error:'請確認 GoPro 仍連線。' },404);
      const output = await chooseFile(true,file?.name ?? sessionNames.get(data.id));
      if (!output) return send(null);
      if (fs.existsSync(output)) throw Error('目的檔案已存在，請另取檔名');
      return send(startJob(async job => {
        const original = input ? { id:data.id, name:sessionNames.get(data.id), media:'/media/'+data.id } : await requireOriginal(file,job);
        await fsp.copyFile(sessions.get(original.id),output,fs.constants.COPYFILE_EXCL);
        job.input = original;
        job.output = output;
      }));
    }
    if (url.pathname === '/open') {
      const filename = data.path || await chooseFile(false);
      return send(filename ? await register(filename) : null);
    }
    const proxy = url.pathname === '/proxy';
    if (!proxy && url.pathname !== '/export') return send({ error: '找不到操作' }, 404);
    const input = sessions.get(data.id);
    const camera = cameras.get(data.cameraId);
    if ((!input && !camera) || (!proxy && !Number.isSafeInteger(data.clock))) return send({ error: '影片或時間無效，請確認 GoPro 仍連線。' }, 400);
    const range = proxy || data.range == null ? null : data.range;
    if (range && (!Number.isFinite(range.start) || !Number.isFinite(range.end) ||
      range.start < 0 || range.end <= range.start)) return send({ error: '請選擇有效的匯出起點和終點。' }, 400);
    await run(ffmpeg, ['-version']).catch(error => {
      if (error.code === 'ENOENT') throw Error('找不到 FFmpeg。請把 ffmpeg.exe 放在 App 同一個資料夾，或安裝到 PATH。');
      throw error;
    });
    const output = proxy ? path.join(os.tmpdir(), 'GoPro-preview-' + randomUUID() + '.mp4')
      : await chooseFile(true, (sessionNames.get(data.id) ?? camera.name).replace(/\.mp4$/i, '') +
        (range ? '-區段浮水印.mp4' : '-時間浮水印.mp4'));
    if (!output) return send(null);
    if (fs.existsSync(output)) throw Error('目的檔案已存在，請另取檔名');
    const filter = proxy ? "scale=-2:'min(720,ih)',fps=30" : watermarkFilter(data.clock + (range?.start ?? 0));
    return send(startJob(async job => {
      const original = input ? null : await requireOriginal(camera,job);
      await encode(input ?? sessions.get(original.id), output, filter, proxy, job, range);
      if (proxy) {
        previews.add(output);
        job.preview = await register(output);
      }
      else job.output = output;
      if (original) job.input = original;
    }));
  } catch (error) {
    if (!res.headersSent && !res.destroyed) send({ error: error.message }, 500);
    else if (!res.destroyed) res.destroy();
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  start({ initialFile: args.find(arg => arg !== '--open') }).then(server => {
    const address = 'http://127.0.0.1:' + server.address().port;
    console.log(address);
    if (args.includes('--open')) {
      spawn('rundll32.exe', ['url.dll,FileProtocolHandler', address], { windowsHide: true }).on('error', console.error);
    }
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { start, encode, watermarkFilter, ffmpeg };
