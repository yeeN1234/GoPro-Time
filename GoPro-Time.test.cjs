const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { Script } = require('node:vm');
const { start, encode, watermarkFilter, ffmpeg } = require('./GoPro-Time.cjs');
const { findClock } = require('./GoPro-Metadata.js');

async function verifyChapterClock() {
  const original = Date.parse('2025-01-15T02:00:00Z') / 1000;
  const first = Date.parse('2025-01-15T10:00:00Z') / 1000;
  const second = Date.parse('2025-01-15T10:05:02Z') / 1000;
  function box(type, data) {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(header.length+data.length);
    header.write(type,4,'ascii');
    return Buffer.concat([header,data]);
  }
  async function readChapter(capture) {
    const mvhd = Buffer.alloc(12);
    mvhd.writeUInt32BE(original+2082844800,4);
    const zone = Buffer.from('545a4f4e7302000101e00000','hex');
    const cdat = Buffer.from('434441544a0800010000000000000000','hex');
    cdat.writeBigUInt64BE(BigInt(capture),8);
    const tags = Buffer.concat([zone,cdat]);
    const device = Buffer.alloc(8);
    device.write('DEVC');
    device[5] = 1;
    device.writeUInt16BE(tags.length,6);
    const mp4 = box('moov',Buffer.concat([box('mvhd',mvhd),box('udta',box('GPMF',Buffer.concat([device,tags])))]));
    return findClock({
      size: mp4.length,
      read: async (start,end) => mp4.buffer.slice(mp4.byteOffset+start,mp4.byteOffset+end)
    });
  }
  assert.deepEqual(await readChapter(first),{ clock:original, zone:480, localClock:first, source:'CDAT', duration:null });
  assert.deepEqual(await readChapter(second),{ clock:original, zone:480, localClock:second, source:'CDAT', duration:null });
  assert.deepEqual(await readChapter(0),{ clock:original, zone:480, localClock:first, source:'mvhd', duration:null });
  console.log('共用 MP4 開錄時間的章節，仍各自使用 CDAT；缺少 CDAT 時使用檔頭與時區');
}

async function verifyTimeline(browser, address, testDir, clock) {
  const chromeDir = path.join(testDir, 'chrome');
  const chrome = spawn(browser, ['--headless=new', '--remote-debugging-port=0',
    '--user-data-dir=' + chromeDir, '--window-size=1200,900', address], { windowsHide: true });
  let socket;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    let port;
    for (let i = 0; i < 100 && !port; i++) {
      port = (await fs.readFile(path.join(chromeDir, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0];
      if (!port) await wait(100);
    }
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    const page = pages.find(item => item.url.startsWith(address));
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    let id = 0;
    function call(method, params = {}) {
      const requestId = ++id;
      return new Promise((resolve, reject) => {
        function receive(event) {
          const msg = JSON.parse(event.data);
          if (msg.id !== requestId) return;
          socket.removeEventListener('message', receive);
          if (msg.error) reject(Error(msg.error.message));
          else resolve(msg.result);
        }
        socket.addEventListener('message', receive);
        socket.send(JSON.stringify({ id: requestId, method, params }));
      });
    }
    async function evaluate(expression) {
      const response = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture:true });
      if (response.exceptionDetails) throw Error(response.exceptionDetails.exception.description);
      return response.result.value;
    }
    async function keypress(key,code,modifiers=0) {
      await call('Input.dispatchKeyEvent',{ type:'keyDown', key, code, modifiers });
      await call('Input.dispatchKeyEvent',{ type:'keyUp', key, code, modifiers });
    }
    async function waitFor(expression,label) {
      for (let i=0; i<100; i++) {
        if (await evaluate(expression)) return;
        await wait(30);
      }
      assert.fail(label);
    }
    async function verifyShortcuts(cameraFile) {
      await evaluate("video.pause(); video.muted=true; document.activeElement?.blur()");
      const duration = await evaluate('video.duration');
      await keypress('Home','Home');
      await waitFor('!video.seeking && video.currentTime<0.04','Home did not seek to the opening');
      await keypress('l','KeyL');
      await waitFor('!video.seeking && Math.abs(video.currentTime-'+Math.min(duration,10)+')<0.08','L did not jump ten seconds');
      await keypress('j','KeyJ');
      await waitFor('!video.seeking && video.currentTime<0.04','J did not rewind ten seconds');
      await evaluate("el('seek').focus()");
      await keypress('ArrowRight','ArrowRight');
      await waitFor('!video.seeking && Math.abs(video.currentTime-5)<0.08','Right arrow did not jump five seconds');
      await keypress('ArrowLeft','ArrowLeft');
      await waitFor('!video.seeking && video.currentTime<0.04','Left arrow did not rewind five seconds');
      await keypress('6','Digit6');
      await waitFor('!video.seeking && Math.abs(video.currentTime-video.duration*0.6)<0.08','Numeric seek failed');
      await keypress('End','End');
      await waitFor('!video.seeking && Math.abs(video.currentTime-video.duration)<0.08','End did not seek to the ending');
      await keypress('0','Digit0');
      await waitFor('!video.seeking && video.currentTime<0.04','Zero did not seek to the opening');
      await keypress('k','KeyK');
      await waitFor('!video.paused && video.currentTime>0','K did not start playback');
      await keypress(' ','Space');
      assert.equal(await evaluate('video.paused'),true);
      await evaluate("video.volume=0.5; video.muted=false");
      await keypress('ArrowUp','ArrowUp');
      assert.equal(await evaluate('video.volume'),0.55);
      await keypress('ArrowDown','ArrowDown');
      assert.equal(await evaluate('video.volume'),0.5);
      await keypress('m','KeyM');
      assert.equal(await evaluate('video.muted'),true);
      await keypress('>','Period',8);
      assert.equal(await evaluate('video.playbackRate'),2);
      await keypress('<','Comma',8);
      assert.equal(await evaluate('video.playbackRate'),1);

      await evaluate('video.currentTime=1');
      await waitFor('!video.seeking && Math.abs(video.currentTime-1)<0.02','Could not prepare frame stepping');
      await waitFor('Number.isFinite(shownFrame) && Math.abs(shownFrame-1)<0.045','Could not observe displayed frame');
      const firstFrame = await evaluate('shownFrame');
      await keypress('.','Period');
      await waitFor('!video.seeking && Math.abs(shownFrame-'+(firstFrame+1/30)+')<0.012','Next frame did not move by one sample');
      await keypress(',','Comma');
      await waitFor('!video.seeking && Math.abs(shownFrame-'+firstFrame+')<0.012','Previous frame did not return to target');
      const beforeInput = await evaluate('video.currentTime');
      await evaluate("el('offset').focus()");
      await keypress('l','KeyL');
      assert.equal(await evaluate('video.currentTime'),beforeInput,'Shortcut fired while editing a field');
      await evaluate('document.activeElement.blur()');
      await keypress('?','Slash',8);
      assert.equal(await evaluate("el('shortcuts').open"),true);
      await keypress('Escape','Escape');
      await waitFor("!el('shortcuts').open",'Shortcut dialog did not close');
      await keypress('t','KeyT');
      assert.equal(await evaluate("el('workspace').classList.contains('theater')"),true);
      await keypress('t','KeyT');
      await keypress('i','KeyI');
      assert.equal(await evaluate("el('playerShell').classList.contains('mini')"),true);
      await keypress('Escape','Escape');
      assert.equal(await evaluate("el('playerShell').classList.contains('mini')"),false);
      await keypress('f','KeyF');
      await waitFor("document.fullscreenElement===el('playerShell')",'F did not enter fullscreen');
      await keypress('f','KeyF');
      await waitFor('!document.fullscreenElement','F did not exit fullscreen');
      await keypress('c','KeyC');
      assert.match(await evaluate("el('shortcutNotice').textContent"),/字幕/);
      await keypress('ArrowRight','ArrowRight',2);
      assert.match(await evaluate("el('shortcutNotice').textContent"),/章節/);
      await evaluate("(()=>{const captions=video.addTextTrack('captions');captions.mode='hidden';captions.addCue(new VTTCue(0,3,'測試字幕'));const chapters=video.addTextTrack('chapters');chapters.mode='hidden';chapters.addCue(new VTTCue(0.25,1.5,'第一章'));chapters.addCue(new VTTCue(1.5,3,'第二章'));})()");
      await keypress('c','KeyC');
      assert.equal(await evaluate("[...video.textTracks].find(t=>t.kind==='captions').mode"),'showing');
      await keypress('c','KeyC');
      assert.equal(await evaluate("[...video.textTracks].find(t=>t.kind==='captions').mode"),'disabled');
      await keypress('ArrowRight','ArrowRight',2);
      await waitFor("!video.seeking&&Math.abs(video.currentTime-1.5)<0.02",'Next chapter shortcut failed');
      await keypress('ArrowLeft','ArrowLeft',2);
      await waitFor("!video.seeking&&Math.abs(video.currentTime-0.25)<0.02",'Previous chapter shortcut failed');
      if (cameraFile) {
        await keypress('/','Slash');
        assert.equal(await evaluate('document.activeElement.id'),'cameraFilter');
        await evaluate('document.activeElement.blur()');
        if (process.env.GOPRO_TEST_LRV_ONLY) {
          await keypress('N','KeyN',8);
          await waitFor("!busy && source.name!=="+JSON.stringify(cameraFile),'Shift+N did not open the next clip');
          await keypress('P','KeyP',8);
          await waitFor("!busy && source.name==="+JSON.stringify(cameraFile),'Shift+P did not return to the previous clip');
          await evaluate('video.pause()');
        }
      }
      console.log('瀏覽器實按 YouTube 式快捷鍵，跳轉、逐格、倍速、音量、畫面模式與輸入保護通過');
    }
    let ready;
    for (let i = 0; i < 100 && !ready; i++) {
      ready = await evaluate("document.readyState === 'complete' && !!document.querySelector('#cameraList')")
        .catch(error => {
          if (!/context/i.test(error.message)) throw error;
        });
      if (!ready) await wait(100);
    }
    assert.ok(ready, 'App did not finish loading');
    const cameraFile = process.env.GOPRO_TEST_USB_FILE;
    if (cameraFile) {
      const search = JSON.stringify(cameraFile);
      const times = await evaluate("(async()=>{const start=performance.now();for(let i=0;i<450;i++){const rows=[...document.querySelectorAll('#cameraList .clip')];if(rows.length&&rows.every(row=>!row.querySelector('.capture-time').textContent.includes('讀取拍攝時間'))){const target=rows.find(row=>row.title.endsWith('/'+" + search + "));const time=target&&await(await fetch('/camera/time/'+target.dataset.cameraId)).json();return {rows:rows.length,loaded:rows.filter(row=>!row.querySelector('.pending')).length,label:target?.querySelector('.capture-time').textContent,time,ms:Math.round(performance.now()-start),unopened:!document.querySelector('video').hasAttribute('src')};}await new Promise(r=>setTimeout(r,100));}return null;})()");
      assert.ok(times && times.unopened, 'Camera times should load before selecting any video');
      assert.equal(times.loaded, times.rows);
      assert.equal(times.label, new Date(clock * 1000).toISOString().slice(0,19).replace('T',' '));
      assert.ok(times.time.bytesRead < 1000000, JSON.stringify(times.time));
      console.log('未開啟影片即讀取 ' + times.loaded + ' 支拍攝時間 · ' + times.ms + ' ms · ' +
        cameraFile + ' ' + times.label + ' · ' + times.time.bytesRead + ' bytes');
      if (process.env.GOPRO_TEST_CHAPTERS) {
        const expected = JSON.parse(process.env.GOPRO_TEST_CHAPTERS);
        const names = JSON.stringify(Object.keys(expected));
        const chapters = await evaluate("Object.fromEntries([...document.querySelectorAll('#cameraList .clip')].map(row=>[row.title.split('/').pop(),row.querySelector('.capture-time').textContent]).filter(([name])=>"+names+".includes(name)))");
        assert.deepEqual(chapters,expected);
        console.log('USB 總覽的指定章節均顯示自身拍攝時間');
      }
      const info = await evaluate("(async()=>{for(let i=0;i<150;i++){const clips=[...document.querySelectorAll('#cameraList .clip')];const match=clips.find(button=>button.title.endsWith('/'+" + search + "));if(match){const thumb=await fetch(match.querySelector('img').dataset.src);window.previewClick=performance.now();match.click();return {count:clips.length,status:document.querySelector('#cameraStatus').textContent,thumb:thumb.headers.get('Content-Type')};}await new Promise(r=>setTimeout(r,100));}return {error:document.querySelector('#cameraStatus').textContent};})()");
      assert.ok(info.count > 0, JSON.stringify(info));
      assert.equal(info.thumb, 'image/jpeg');
      if (process.env.GOPRO_TEST_USB_COUNT) assert.equal(info.count, Number(process.env.GOPRO_TEST_USB_COUNT));
      console.log('USB 自動總覽 · ' + info.status + ' · 點選 ' + cameraFile);
      const loading = await evaluate("(()=>{const card=document.querySelector('#importOverlay');const controls=['open','cameraFilter','cameraRefresh','play','seek','speed','offset','cutStart','cutEnd','markStart','markEnd','resetRange','proxy','downloadOriginal','exportBtn'];return {visible:!card.hidden,name:document.querySelector('#importName').textContent,locked:controls.every(id=>document.getElementById(id).disabled)&&[...document.querySelectorAll('.clip')].every(button=>button.disabled),selected:document.querySelector('.clip.loading')?.title}})()");
      assert.ok(loading.visible && loading.locked && loading.selected?.endsWith('/'+cameraFile),JSON.stringify(loading));
      assert.equal(loading.name,cameraFile);
      const live = await evaluate("(async()=>{for(let i=0;i<200;i++){if(video.currentTime>0&&el('importOverlay').hidden){video.pause();return { elapsed:Math.round(performance.now()-window.previewClick),media:video.getAttribute('src'),height:video.videoHeight,width:video.videoWidth,downloaded:!!source.id, duration:source.duration, buffered:video.buffered.length?video.buffered.end(0):0 };}await new Promise(r=>setTimeout(r,50));}return {error:el('renderStatus').textContent};})()");
      assert.match(live.media || '',/^\/camera\/lrv\//,JSON.stringify(live));
      assert.ok(live.width>0 && live.height>0 && !live.downloaded,JSON.stringify(live));
      const part = await fetch(address+live.media,{ headers:{ Range:'bytes=0-31' } });
      assert.equal(part.status,206);
      assert.equal((await part.arrayBuffer()).byteLength,32);
      if (live.duration>60) assert.ok(live.buffered<live.duration-5,JSON.stringify(live));
      console.log('USB LRV 開始播放 · ' + live.width + '×' + live.height + ' · ' + live.elapsed +
        ' ms · 已緩衝 ' + live.buffered.toFixed(2) + ' / ' + live.duration.toFixed(2) + ' 秒 · 原片尚未下載');
    }
    async function dragTimeline(label) {
      let slider;
      for (let i = 0; i < 100 && !slider; i++) {
        slider = await evaluate("(()=>{const s=document.querySelector('#seek');if(s?.disabled===false&&document.querySelector('#stamp').textContent){const r=s.getBoundingClientRect();return {x:r.x,width:r.width,y:r.y+r.height/2};}})()")
          .catch(error => {
            if (!/context/i.test(error.message)) throw error;
          });
        if (!slider) await wait(100);
      }
      assert.ok(slider, 'Timeline did not load: ' + await evaluate('document.body?.innerText'));
      const runMovement = (type, x, buttons) => call('Input.dispatchMouseEvent',
        { type, x, y: slider.y, button: 'left', buttons, clickCount: 1 });
      const start = performance.now();
      await runMovement('mousePressed', slider.x + slider.width * .20, 1);
      await runMovement('mouseMoved', slider.x + slider.width * .60, 1);
      const dragged = await evaluate("({ seconds: Number(document.querySelector('#seek').value), stamp: document.querySelector('#stamp').textContent })");
      const expected = new Date((clock + Math.floor(dragged.seconds)) * 1000).toISOString().slice(0,19).replace('T',' ');
      assert.equal(dragged.stamp, expected);
      await runMovement('mouseReleased', slider.x + slider.width * .60, 0);
      const position = await evaluate("(async()=>{const v=document.querySelector('video');for(let i=0;i<100;i++){if(!v.seeking&&Math.abs(v.currentTime-" + dragged.seconds + ")<0.02)return v.currentTime;await new Promise(r=>setTimeout(r,20));}throw Error('Video did not seek');})()");
      console.log(label + ' · Chrome 拖曳定位 ' + position.toFixed(3) + ' 秒，' +
        Math.round(performance.now() - start) + ' ms');
    }
    await dragTimeline(cameraFile ? 'USB 低畫質預覽' : '原片');
    await verifyShortcuts(cameraFile);
    if (process.env.GOPRO_TEST_LRV_ONLY) return;
    const rates = [0.0625,0.5,1,2,4,16];
    const initialSpeed = await evaluate("({ rate:video.playbackRate, selection:el('speed').value, options:[...el('speed').options].map(option=>Number(option.value)) })");
    assert.deepEqual(initialSpeed,{ rate:1, selection:'1', options:rates });
    const measured = await evaluate('(' + (async function measurePlayback(options) {
      const results = [];
      const wasMuted = video.muted;
      video.muted = true;
      try {
        for (const rate of options) {
          const control = document.querySelector('#speed');
          control.value = String(rate);
          control.dispatchEvent(new Event('change'));
          const seeked = new Promise(resolve => video.addEventListener('seeked',resolve,{ once:true }));
          const cue = rate === 16 ? 0 : 0.1;
          video.currentTime = cue;
          await seeked;
          await video.play();
          for (let i=0; i<100 && video.currentTime<=cue+0.005; i++) {
            await new Promise(resolve => setTimeout(resolve,10));
          }
          const startMedia = video.currentTime;
          const startWall = performance.now();
          const remainingMs = (video.duration-video.currentTime)*1000/rate;
          const interval = Math.min(rate < 0.1 ? 1000 : 420,remainingMs*0.7);
          await new Promise(resolve => setTimeout(resolve,interval));
          const actual = (video.currentTime-startMedia)/((performance.now()-startWall)/1000);
          video.pause();
          results.push({ rate, applied:video.playbackRate, actual });
        }
      } finally {
        video.pause();
        video.muted = wasMuted;
      }
      return results;
    }).toString() + ')(' + JSON.stringify(rates) + ')');
    for (const { rate, applied, actual } of measured) {
      assert.equal(applied,rate);
      assert.ok(actual >= rate*0.55 && actual <= rate*1.45,JSON.stringify(measured));
    }
    console.log('實測播放速度 ' + measured.map(({ rate, actual })=>rate + '×→' + actual.toFixed(3) + '×').join(' · '));
    await evaluate("el('speed').value='4'; el('speed').dispatchEvent(new Event('change'))");
    if (cameraFile) {
      assert.equal(await evaluate("document.querySelector('#importOverlay').hidden && !document.querySelector('#open').disabled && !document.querySelector('#cameraFilter').disabled && !document.querySelector('#offset').disabled && !document.querySelector('#exportBtn').disabled && [...document.querySelectorAll('.clip')].every(button=>!button.disabled)"),true);
      console.log('首幀可用後關閉載入畫面並恢復操作');
    }
    if (!cameraFile) {
      await evaluate("document.querySelector('#proxy').click()");
      const finished = await evaluate("(async()=>{for(let i=0;i<300;i++){if(document.querySelector('#proxy').textContent==='切回原始畫質')return true;await new Promise(r=>setTimeout(r,100));}return document.querySelector('#renderStatus').textContent;})()");
      assert.equal(finished, true);
      await dragTimeline('流暢預覽');
      assert.equal(await evaluate("video.playbackRate"),4);
      const reset = await evaluate("(async()=>{await load({ id:source.id, name:source.name, media:source.media });return { rate:video.playbackRate, selection:el('speed').value };})()");
      assert.deepEqual(reset,{ rate:1, selection:'1' });
      console.log('切換流暢預覽保留速度，開啟影片回到 1×');
      await dragTimeline('重新開啟原片');
    } else {
      assert.equal(await evaluate("source.id"),undefined);
    }
    await evaluate("el('speed').value='4'; el('speed').dispatchEvent(new Event('change'))");
    const selection = await evaluate("(async()=>{const video=document.querySelector('video');const mark=async(t,id)=>{video.currentTime=t;for(let i=0;i<100&&video.seeking;i++)await new Promise(r=>setTimeout(r,20));document.querySelector(id).click();};await mark(2.75,'#markStart');await mark(3.75,'#markEnd');const start=Number(document.querySelector('#cutStart').value),end=Number(document.querySelector('#cutEnd').value);document.querySelector('#exportBtn').click();return {start,end};})()");
    assert.deepEqual(selection, { start: 2.75, end: 3.75 });
    const status = await evaluate("(async()=>{for(let i=0;i<900;i++){const text=document.querySelector('#renderStatus').textContent;if(text.startsWith('已匯出'))return text;await new Promise(r=>setTimeout(r,100));}return document.querySelector('#renderStatus').textContent;})()");
    assert.match(status, /^已匯出 /);
    console.log('瀏覽器標記並匯出 2.750–3.750 秒，匯出維持原速');
    if (cameraFile) {
      await evaluate("el('downloadOriginal').click()");
      const saved = await evaluate("(async()=>{for(let i=0;i<300;i++){const s=el('renderStatus').textContent;if(s.startsWith('已下載原片'))return s;await new Promise(r=>setTimeout(r,100));}return el('renderStatus').textContent;})()");
      assert.match(saved,/^已下載原片 /);
      const recovered = await evaluate("(async()=>{const originalFetch=window.fetch;window.fetch=(url,...args)=>{if(url!=='/camera/preview')return originalFetch(url,...args);window.fetch=originalFetch;return Promise.resolve(new Response(JSON.stringify({error:'測試：USB 傳輸失敗'}),{status:503}));};document.querySelector('.clip[aria-current=true]').click();for(let i=0;i<80;i++){const active=document.querySelector('#cameraActivity');if(active.classList.contains('error'))return !active.hidden&&active.textContent.includes('USB 傳輸失敗')&&document.querySelector('#importOverlay').hidden&&!document.querySelector('#open').disabled&&!document.querySelector('.clip').disabled;await new Promise(r=>setTimeout(r,20));}return false;})()");
      assert.equal(recovered,true);
      console.log('模擬 USB 傳輸失敗後，顯示錯誤並恢復操作');
    }
  } finally {
    socket?.close();
    chrome.kill();
  }
}

async function main() {
  await verifyChapterClock();
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gopro-check-'));
  const input = process.env.GOPRO_TEST_INPUT || path.join(testDir, 'source.mp4');
  const output = path.join(testDir, 'watermarked.mp4');
  const preview = path.join(testDir, 'preview.mp4');
  const trimmed = path.join(testDir, 'trimmed.mp4');
  const downloaded = path.join(testDir,'original.mp4');
  const ff = (...args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args], { windowsHide: true });
  const timestamp = '2025-01-15T14:30:00Z';
  const clock = Date.parse(timestamp) / 1000;
  if (!process.env.GOPRO_TEST_INPUT) {
    ff('-f', 'lavfi', '-i', 'color=c=0x263241:s=640x360:r=30:d=12',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
      '-metadata', 'creation_time=' + timestamp, '-c:v', 'libx264', '-c:a', 'aac', input);
  }

  const server = await start({
    initialFile: process.env.GOPRO_TEST_USB_FILE ? undefined : input,
    chooseFile: async (save, name) => {
      assert.equal(save, true);
      if (name === process.env.GOPRO_TEST_USB_FILE) return downloaded;
      assert.match(name, /-區段浮水印\.mp4$/);
      return trimmed;
    }
  });
  try {
    const address = 'http://127.0.0.1:' + server.address().port;
    const page = await (await fetch(address)).text();
    const script = page.split('<script>')[1].split('</script>')[0];
    new Script(script);
    const parser = await fetch(address + '/GoPro-Metadata.js');
    assert.equal(parser.status, 200);
    new Script(await parser.text());
    const opened = await fetch(address + '/open', {
      method: 'POST', headers: { Origin: address, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: input })
    });
    assert.equal(opened.status, 200);
    const { media } = await opened.json();
    const url = address + media;
    const size = Number((await fetch(url, { method: 'HEAD' })).headers.get('Content-Length'));
    const { clock: recorded, zone, localClock: extracted } = await findClock({
      size,
      read: async (start, end) => {
        const response = await fetch(url, { headers: { Range: 'bytes=' + start + '-' + (end - 1) } });
        assert.equal(response.status, 206);
        return response.arrayBuffer();
      }
    });
    if (!process.env.GOPRO_TEST_INPUT) assert.equal(recorded, clock);
    if (process.env.GOPRO_TEST_EXPECTED_ZONE) assert.equal(zone, Number(process.env.GOPRO_TEST_EXPECTED_ZONE));
    console.log(path.basename(input) + ' · mvhd ' + new Date(recorded * 1000).toISOString() +
      ' · TZON ' + zone + ' · local ' + new Date(extracted * 1000).toISOString().slice(0,19));

    if (process.env.GOPRO_TEST_LRV_ONLY) {
      await verifyTimeline(process.env.GOPRO_TEST_BROWSER,address,testDir,Date.parse(process.env.GOPRO_TEST_LRV_CLOCK)/1000);
      return;
    }
    const render = {};
    await encode(input, output, watermarkFilter(extracted), false, render);
    await encode(input, preview, "scale=-2:'min(720,ih)',fps=30", true, {});
    assert.ok(render.seconds >= 3.9);

    const first = path.join(testDir, 'start.png');
    const later = path.join(testDir, 'later.png');
    ff('-ss', '0.2', '-i', output, '-frames:v', '1', first);
    ff('-ss', '2.2', '-i', output, '-frames:v', '1', later);
    assert.notDeepEqual(await fs.readFile(first), await fs.readFile(later));
    ff('-i', output, '-map', '0:a:0', '-f', 'null', '-');
    console.log('MP4 拍攝時間、HTTP 片段讀取、預覽轉檔、浮水印影片與音訊通過');
    console.log(first);
    console.log(later);
    if (process.env.GOPRO_TEST_BROWSER) {
      await verifyTimeline(process.env.GOPRO_TEST_BROWSER, address, testDir, extracted);
      // Probe the muxed duration without relying on browser seek duration.
      const probe = spawn(ffmpeg, ['-hide_banner', '-i', trimmed, '-t', '0', '-f', 'null', 'NUL'], { windowsHide: true });
      let details = '';
      probe.stderr.on('data', chunk => { details += chunk; });
      await once(probe,'close');
      const duration = Number(/Duration: 00:00:(\d+\.\d+)/.exec(details)?.[1]);
      assert.ok(duration >= .96 && duration <= 1.05, details);
      assert.match(details, /Audio: aac/);
      if (process.env.GOPRO_TEST_USB_FILE) {
        assert.match(details,/3840x2160/);
        assert.deepEqual(await fs.readFile(downloaded),await fs.readFile(input));
        console.log('由 LRV 匯出維持原片 4K，下載檔與 GoPro 原始檔逐位元組一致');
      }
      console.log('區段長度 ' + duration + ' 秒，音訊通過 · ' + trimmed);
    }
    console.log('匯出影片 ' + output);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
