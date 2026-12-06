'use strict';

async function findBox(file, name, start=0, end=file.size) {
  for (let pos=start; pos+8<=end;) {
    const bytes = await file.read(pos, Math.min(end,pos+16));
    const view = new DataView(bytes);
    let size = view.getUint32(0), header = 8;
    const type = String.fromCharCode(...new Uint8Array(bytes,4,4));
    if (size===1) { size=Number(view.getBigUint64(8)); header=16; }
    if (size===0) size=end-pos;
    if (size<header || size>end-pos) throw Error('MP4 區塊長度異常');
    if (type===name) return { start: pos+header, end: pos+size };
    pos+=size;
  }
  return null;
}
function readGoproTime(view, metadata, start=0, end=view.byteLength, depth=0) {
  for (let pos=start; pos+8<=end;) {
    const key = view.getUint32(pos);
    if (!key) break;
    const type = view.getUint8(pos+4);
    const length = view.getUint8(pos+5) * view.getUint16(pos+6);
    const data = pos+8;
    const next = data+length;
    if (next>end) break;
    if (metadata.zone===null && key===0x545a4f4e && type===115 && length===2) {
      const minutes = view.getInt16(data);
      if (minutes>=-720 && minutes<=840) metadata.zone = minutes;
    }
    // CDAT contains local civil time, encoded as seconds from the Unix epoch.
    if (metadata.capture===null && key===0x43444154) {
      const seconds = type===74 && length===8 ? Number(view.getBigUint64(data)) :
        type===76 && length===4 ? view.getUint32(data) : 0;
      if (seconds>0 && Number.isFinite(new Date(seconds*1000).getTime())) metadata.capture = seconds;
    }
    if (type===0 && length && depth<3) {
      readGoproTime(view,metadata,data,next,depth+1);
    }
    if (metadata.capture!==null && metadata.zone!==null) return;
    pos=next+(4-length%4)%4;
  }
}
async function findClock(file) {
  const movie = await findBox(file,'moov');
  const header = movie && await findBox(file,'mvhd',movie.start,movie.end);
  if (!header || header.end-header.start<8) throw Error('找不到 MP4 拍攝時間欄位');
  const view = new DataView(await file.read(header.start, Math.min(header.end,header.start+32)));
  const version = view.getUint8(0);
  if (version>1 || (version===1 && view.byteLength<12)) throw Error('無法解析 mvhd');
  const seconds = version ? Number(view.getBigUint64(4)) : view.getUint32(4);
  const clock = seconds-2082844800;
  if (!seconds || !Number.isFinite(new Date(clock*1000).getTime())) throw Error('沒有有效的拍攝時間');
  let duration = null;
  if (view.byteLength >= (version ? 32 : 20)) {
    const scale = view.getUint32(version ? 20 : 12);
    const ticks = version ? Number(view.getBigUint64(24)) : view.getUint32(16);
    if (scale && Number.isSafeInteger(ticks) && ticks > 0) duration = ticks/scale;
  }

  const userData = await findBox(file,'udta',movie.start,movie.end);
  const gpmf = userData && await findBox(file,'GPMF',userData.start,userData.end);
  const metadata = { capture:null, zone:null };
  if (gpmf) {
    const prefixEnd = Math.min(gpmf.end,gpmf.start+4096);
    readGoproTime(new DataView(await file.read(gpmf.start,prefixEnd)),metadata);
    if ((metadata.capture===null || metadata.zone===null) && prefixEnd<gpmf.end) {
      readGoproTime(new DataView(await file.read(gpmf.start,Math.min(gpmf.end,gpmf.start+1048576))),metadata);
    }
  }
  return {
    clock,
    zone: metadata.zone,
    localClock: metadata.capture ?? clock+(metadata.zone ?? 0)*60,
    source: metadata.capture!==null ? 'CDAT' : 'mvhd',
    duration
  };
}

async function findFrameInterval(file) {
  const movie = await findBox(file,'moov');
  if (!movie) return null;
  for (let pos=movie.start; pos<movie.end;) {
    const track = await findBox(file,'trak',pos,movie.end);
    if (!track) break;
    pos = track.end;
    const media = await findBox(file,'mdia',track.start,track.end);
    const handler = media && await findBox(file,'hdlr',media.start,media.end);
    if (!handler || handler.end-handler.start<12) continue;
    if (new DataView(await file.read(handler.start+8,handler.start+12)).getUint32(0)!==0x76696465) continue;
    const mediaHeader = await findBox(file,'mdhd',media.start,media.end);
    const info = await findBox(file,'minf',media.start,media.end);
    const table = info && await findBox(file,'stbl',info.start,info.end);
    const timing = table && await findBox(file,'stts',table.start,table.end);
    if (!mediaHeader || mediaHeader.end-mediaHeader.start<16 || !timing || timing.end-timing.start<16) return null;
    const header = new DataView(await file.read(mediaHeader.start,Math.min(mediaHeader.end,mediaHeader.start+24)));
    const version = header.getUint8(0);
    if (version>1 || (version===1 && header.byteLength<24)) return null;
    const scale = header.getUint32(version ? 20 : 12);
    const time = new DataView(await file.read(timing.start,timing.start+16));
    const interval = time.getUint32(4) && scale ? time.getUint32(12)/scale : 0;
    return interval>0 ? interval : null;
  }
  return null;
}

if (typeof module === 'object') module.exports = { findClock, findFrameInterval };
