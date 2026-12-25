// Plays movies the browser cannot open itself, MKV above all, without converting them first.
// The picture is handed over untouched in MP4 pieces. Sound the browser does not know (AC3, DTS, TrueHD) becomes stereo on the way.
import { Input, ALL_FORMATS, EncodedPacketSink, AudioSampleSink, Output, Mp4OutputFormat, NullTarget, EncodedVideoPacketSource,
  EncodedAudioPacketSource, AudioSampleSource, AudioSample, getFirstEncodableAudioCodec } from 'mediabunny';
export { BlobSource, CustomSource } from 'mediabunny';

const AHEAD = 30; // seconds of movie prepared beyond the current moment
const DECODERS = { // fetched only when a movie needs one
  ac3: async () => (await import('./mediabunny-ac3.min.mjs')).registerAc3Decoder(),
  dts: async () => (await import('./mediabunny-dts.min.mjs')).registerDtsDecoder(),
  truehd: async () => (await import('./mediabunny-truehd.min.mjs')).registerTrueHdDecoder(),
};
DECODERS.eac3 = DECODERS.ac3;
const loaded = {};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const idle = sb => sb.updating && new Promise(r => sb.addEventListener('updateend', r, { once: true }));

// Surround to stereo with the centre, where people speak, kept strong. The curve rounds off peaks instead of clipping them.
export function stereo(from, frames, channels) {
  const out = new Float32Array(frames * 2), centre = channels === 3 || channels >= 5, back = centre ? (channels === 5 ? 3 : 4) : 2;
  const soft = x => Math.abs(x) < 0.7 ? x : Math.sign(x) * (0.7 + 0.3 * Math.tanh((Math.abs(x) - 0.7) / 0.3));
  for (let i = 0; i < frames; i++) {
    const at = i * channels;
    for (let side = 0; side < 2; side++) {
      let x = from[at + side] * 0.7 + (centre ? from[at + 2] * 0.9 : 0);
      for (let c = back + side; c < channels; c += 2) x += from[at + c] * 0.4;
      out[i * 2 + side] = soft(x);
    }
  }
  return out;
}
function mixed(sample) {
  if (sample.numberOfChannels <= 2) return sample;
  const data = new Float32Array(sample.numberOfFrames * sample.numberOfChannels);
  sample.copyTo(data, { planeIndex: 0, format: 'f32' });
  const small = new AudioSample({ data: stereo(data, sample.numberOfFrames, sample.numberOfChannels), format: 'f32', numberOfChannels: 2, sampleRate: sample.sampleRate, timestamp: sample.timestamp });
  sample.close();
  return small;
}

// Plays the source in the <video>. failed(reason) is called once if it cannot; the returned function stops everything.
export function repack(v, source, failed) {
  const input = new Input({ source, formats: ALL_FORMATS }), lanes = [], Media = window.MediaSource;
  let ms, src, over = false, turn = 0;

  const stop = () => {
    if (over) return;
    over = true;
    v.removeEventListener('seeking', jump);
    input.dispose();
    if (src) URL.revokeObjectURL(src);
  };
  const fail = e => { if (!over) { stop(); failed(e?.message || String(e)); } };

  async function start() {
    const video = await input.getPrimaryVideoTrack(), audio = await input.getPrimaryAudioTrack();
    const pictures = video?.codec && `video/mp4; codecs="${await video.getCodecParameterString()}"`;
    if (!pictures) throw new Error('its picture is in an old format');
    if (!Media?.isTypeSupported(pictures)) throw new Error(`its picture format (${video.codec.toUpperCase()}) is not supported here`);
    ms = new Media();
    const opened = new Promise(r => ms.addEventListener('sourceopen', r, { once: true }));
    v.src = src = URL.createObjectURL(ms);
    await opened;
    if (over) return;
    ms.duration = await input.getDurationFromMetadata() || await input.computeDuration();

    const config = await video.getDecoderConfig(), packets = new EncodedPacketSink(video);
    lanes.push({ sb: ms.addSourceBuffer(pictures), open: out => { const s = new EncodedVideoPacketSource(video.codec); out.addVideoTrack(s); return x => s.add(x, { decoderConfig: config }); },
      read: async at => packets.packets(await packets.getKeyPacket(at, { verifyKeyPackets: true }) || await packets.getFirstKeyPacket() || undefined) });
    if (audio) lanes.push(await sound(audio));
    v.addEventListener('seeking', jump);
    jump();
  }

  async function sound(audio) {
    if (!audio.codec) throw new Error('its sound is in a format this page does not know');
    const config = await audio.getDecoderConfig(), type = `audio/mp4; codecs="${config?.codec}"`;
    if (config && Media.isTypeSupported(type)) {
      const packets = new EncodedPacketSink(audio);
      return { sb: ms.addSourceBuffer(type), open: out => { const s = new EncodedAudioPacketSource(audio.codec); out.addAudioTrack(s); return x => s.add(x, { decoderConfig: config }); },
        read: async at => packets.packets(await packets.getPacket(at) || undefined) };
    }
    await (loaded[audio.codec] ||= DECODERS[audio.codec]?.());
    const codec = await getFirstEncodableAudioCodec(['opus', 'aac'], { numberOfChannels: 2, sampleRate: audio.sampleRate });
    if (!codec || !await audio.canDecode()) throw new Error(`its sound format (${audio.codec.toUpperCase()}) is not supported here`);
    const samples = new AudioSampleSink(audio);
    return { sb: ms.addSourceBuffer(`audio/mp4; codecs="${codec === 'opus' ? 'opus' : 'mp4a.40.2'}"`),
      open: out => { const s = new AudioSampleSource({ codec, bitrate: 192e3, transform: codec === 'opus' ? { sampleRate: 48000 } : undefined }); out.addAudioTrack(s); return async x => { const y = mixed(x); await s.add(y); y.close(); }; },
      read: async at => samples.samples(at) };
  }

  const has = ({ sb, done }, t) => { // one unbroken stretch at a time, because every jump outside it starts afresh
    const b = sb.buffered, n = b.length - 1;
    return n >= 0 && t >= b.start(0) - 0.1 && (done || t < b.end(n) - 0.1);
  };
  function jump() {
    if (lanes.every(l => has(l, v.currentTime))) return;
    const mine = ++turn, at = v.currentTime;
    for (const l of lanes) { l.done = false; feed(l, at, () => !over && mine === turn).catch(e => { if (mine === turn) fail(e); }); }
  }

  async function feed(l, at, current) {
    const { sb } = l, pieces = [], keep = d => pieces.push(d);
    // Always start clean: half a piece left from before the jump would spoil the first new one. A removal cannot be cut short, only awaited.
    const clean = () => { if (ms.readyState === 'open') sb.abort(); };
    try { clean(); } catch { await idle(sb); if (!current()) return; clean(); }
    await idle(sb);
    if (!current()) return;
    if (sb.buffered.length) { sb.remove(0, Infinity); await idle(sb); }
    const out = new Output({ target: new NullTarget(), format: new Mp4OutputFormat({ fastStart: 'fragmented', minimumFragmentDuration: 0.5, onFtyp: keep, onMoov: keep, onMoof: keep, onMdat: keep }) });
    const add = l.open(out);
    await out.start();
    const hand = async () => { while (pieces.length && current()) { await append(sb, pieces[0], current); pieces.shift(); } };
    for await (const x of await l.read(at)) {
      if (!current()) { x.close?.(); break; }
      await add(x);
      await hand();
      while (current() && sb.buffered.length && sb.buffered.end(sb.buffered.length - 1) > v.currentTime + AHEAD) await sleep(200);
    }
    if (!current()) return out.cancel();
    await out.finalize();
    await hand();
    if (!current()) return;
    l.done = true;
    if (lanes.every(x => x.done && !x.sb.updating) && ms.readyState === 'open') ms.endOfStream();
  }
  async function append(sb, data, current) {
    while (current()) {
      await idle(sb);
      if (!current()) return;
      try { sb.appendBuffer(data); return await idle(sb); }
      catch (e) {
        if (e.name !== 'QuotaExceededError') throw e;
        // The browser's store is full: drop what was watched, then wait for more to be watched.
        if (v.currentTime > 10) { sb.remove(0, v.currentTime - 5); await idle(sb); }
        await sleep(300);
      }
    }
  }

  start().catch(fail);
  return stop;
}
