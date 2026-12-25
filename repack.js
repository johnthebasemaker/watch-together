// Plays movies the browser cannot open itself, MKV above all, without converting them first.
// The picture is handed over untouched in MP4 pieces. Sound the browser does not know (AC3, DTS, TrueHD) becomes stereo on the way.
import { Input, ALL_FORMATS, EncodedPacketSink, AudioSampleSink, VideoSampleSink, Output, Mp4OutputFormat, NullTarget, EncodedVideoPacketSource,
  EncodedAudioPacketSource, AudioSampleSource, VideoSampleSource, AudioSample, getFirstEncodableAudioCodec, canEncodeVideo } from 'mediabunny';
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

// The sound track, untouched where direct(type) says so, otherwise as stereo in a format every browser knows.
async function soundOf(audio, direct) {
  if (!audio.codec) throw new Error('its sound is in a format this page does not know');
  const config = await audio.getDecoderConfig(), known = `audio/mp4; codecs="${config?.codec}"`;
  if (config && direct(known)) {
    const packets = new EncodedPacketSink(audio);
    return { type: known, open: out => { const s = new EncodedAudioPacketSource(audio.codec); out.addAudioTrack(s); return { s, add: x => s.add(x, { decoderConfig: config }) }; },
      read: async at => packets.packets(await packets.getPacket(at) || undefined) };
  }
  await (loaded[audio.codec] ||= DECODERS[audio.codec]?.());
  const codec = await getFirstEncodableAudioCodec(['opus', 'aac'], { numberOfChannels: 2, sampleRate: audio.sampleRate });
  if (!codec || !await audio.canDecode()) throw new Error(`its sound format (${audio.codec.toUpperCase()}) is not supported here`);
  const samples = new AudioSampleSink(audio);
  return { type: `audio/mp4; codecs="${codec === 'opus' ? 'opus' : 'mp4a.40.2'}"`,
    open: out => { const s = new AudioSampleSource({ codec, bitrate: 192e3, transform: codec === 'opus' ? { sampleRate: 48000 } : undefined }); out.addAudioTrack(s); return { s, add: async x => { const y = mixed(x); await s.add(y); y.close(); } }; },
    read: async at => samples.samples(at) };
}
const pieces = give => new Output({ target: new NullTarget(), format: new Mp4OutputFormat({ fastStart: 'fragmented', minimumFragmentDuration: 0.5, onFtyp: give, onMoov: give, onMoof: give, onMdat: give }) });

// For a friend whose device cannot show the picture: this device converts the movie to H.264, which every browser knows, while it plays.
export async function converter(source) {
  const input = new Input({ source, formats: ALL_FORMATS });
  const video = await input.getPrimaryVideoTrack(), audio = await input.getPrimaryAudioTrack();
  if (!video?.codec || !await video.canDecode()) throw new Error('this device cannot convert it');
  const size = most => { const width = Math.min(most, video.displayWidth) & ~1; return { width, height: Math.round(video.displayHeight * width / video.displayWidth / 2) * 2 }; };
  const { averageBitrate } = await video.computePacketStats(500), bitrate = Math.round(Math.min(6e6, Math.max(2e6, averageBitrate * 1.6))); // H.264 needs more than HEVC for the same picture
  const setup = { codec: 'avc', bitrate, keyFrameInterval: 2, transform: { ...size(1920), fit: 'fill', force: await video.hasHighDynamicRange() } };
  if (!await canEncodeVideo('avc', { ...size(1920), bitrate })) throw new Error('this device cannot convert it');
  const sound = audio && await soundOf(audio, () => audio.codec === 'aac');
  return {
    type: `video/mp4; codecs="avc1.640028${sound ? ', ' + /"(.+)"/.exec(sound.type)[1] : ''}"`,
    get rate() { return (setup.bitrate + 192e3) / 8; }, stop: () => input.dispose(),
    fit(bits) { // for a line that carries only so many bits per second; says whether that changed anything
      const next = Math.round(Math.max(8e5, bits - 192e3));
      if (next > setup.bitrate * 0.9) return false;
      setup.bitrate = next;
      if (setup.bitrate < 2.5e6) Object.assign(setup.transform, size(1280)); // few bits look better on a smaller picture
      return true;
    },
    // Hands out the movie from `at` on. more() waits while enough is ready, and says false to stop.
    async run(at, give, more) {
      const out = pieces(give), s = new VideoSampleSource(setup); out.addVideoTrack(s);
      const lanes = [{ s, add: async x => { await s.add(x); x.close(); }, read: new VideoSampleSink(video).samples(at), t: at }];
      if (sound) lanes.push({ ...sound.open(out), read: await sound.read(at), t: at });
      await out.start();
      try {
        while (lanes.length) { // picture and sound in step, so that neither piles up waiting for the other
          if (!await more()) return out.cancel();
          const l = lanes.reduce((a, b) => b.t < a.t ? b : a), { value: x, done } = await l.read.next();
          if (done) { l.s.close(); lanes.splice(lanes.indexOf(l), 1); continue; }
          l.t = x.timestamp; await l.add(x);
        }
        await out.finalize();
      } finally { for (const l of lanes) l.read.return(); }
    },
  };
}

// Plays the source in the <video>. failed(reason) is called once if it cannot; the returned function stops everything.
// sent: instead of a source, the friend's device converts: { type, duration, at(), parts(at) }.
export function repack(v, source, failed, sent) {
  const input = sent ? null : new Input({ source, formats: ALL_FORMATS }), lanes = [], Media = window.MediaSource;
  let ms, src, over = false, turn = 0;

  const stop = () => {
    if (over) return;
    over = true;
    v.removeEventListener('seeking', jump);
    input?.dispose();
    if (src) URL.revokeObjectURL(src);
  };
  const fail = e => { if (!over) { stop(); failed(e?.message || String(e)); } };

  async function open() {
    ms = new Media();
    const opened = new Promise(r => ms.addEventListener('sourceopen', r, { once: true }));
    v.src = src = URL.createObjectURL(ms);
    await opened;
  }
  async function start() {
    if (sent) {
      if (!Media?.isTypeSupported(sent.type)) throw new Error('its converted form is not supported here');
      await open();
      if (over) return;
      ms.duration = sent.duration;
      lanes.push({ sb: ms.addSourceBuffer(sent.type), parts: sent.parts });
      v.currentTime = sent.at(); // straight to the shared place, so nothing is converted in vain
    } else await prepare();
    if (over) return;
    v.addEventListener('seeking', jump);
    jump();
  }
  async function prepare() {
    const video = await input.getPrimaryVideoTrack(), audio = await input.getPrimaryAudioTrack();
    const pictures = video?.codec && `video/mp4; codecs="${await video.getCodecParameterString()}"`;
    if (!pictures) throw new Error('its picture is in an old format');
    if (!Media?.isTypeSupported(pictures)) throw new Error(`its picture format (${video.codec.toUpperCase()}) is not supported here`);
    await open();
    if (over) return;
    ms.duration = await input.getDurationFromMetadata() || await input.computeDuration();

    const config = await video.getDecoderConfig(), packets = new EncodedPacketSink(video);
    lanes.push({ sb: ms.addSourceBuffer(pictures), open: out => { const s = new EncodedVideoPacketSource(video.codec); out.addVideoTrack(s); return { add: x => s.add(x, { decoderConfig: config }) }; },
      read: async at => packets.packets(await packets.getKeyPacket(at, { verifyKeyPackets: true }) || await packets.getFirstKeyPacket() || undefined) });
    if (audio) { const l = await soundOf(audio, type => Media.isTypeSupported(type)); lanes.push({ ...l, sb: ms.addSourceBuffer(l.type) }); }
  }

  const has = ({ sb, done }, t) => { // one unbroken stretch at a time, because every jump outside it starts afresh
    const b = sb.buffered, n = b.length - 1;
    return n >= 0 && t >= b.start(0) - 0.1 && (done || t < b.end(n) - 0.1);
  };
  const due = (l, t) => !l.done && !l.sb.buffered.length && t >= l.at - 0.1 && t < l.at + 1; // already on its way
  function jump() {
    if (lanes.every(l => has(l, v.currentTime) || due(l, v.currentTime))) return;
    const mine = ++turn, at = v.currentTime;
    for (const l of lanes) { l.done = false; l.at = at; feed(l, at, () => !over && mine === turn).catch(e => { if (mine === turn) fail(e); }); }
  }

  async function feed(l, at, current) {
    const { sb } = l, ready = [];
    // Always start clean: half a piece left from before the jump would spoil the first new one. A removal cannot be cut short, only awaited.
    const clean = () => { if (ms.readyState === 'open') sb.abort(); };
    try { clean(); } catch { await idle(sb); if (!current()) return; clean(); }
    await idle(sb);
    if (!current()) return;
    if (sb.buffered.length) { sb.remove(0, Infinity); await idle(sb); }
    const full = async () => { while (current() && sb.buffered.length && sb.buffered.end(sb.buffered.length - 1) > v.currentTime + AHEAD) await sleep(200); };
    if (l.parts) for await (const data of l.parts(at)) {
      if (!current()) return;
      await append(sb, data, current);
      await full();
    } else {
      const out = pieces(d => ready.push(d)), { add } = l.open(out);
      await out.start();
      const hand = async () => { while (ready.length && current()) { await append(sb, ready[0], current); ready.shift(); } };
      for await (const x of await l.read(at)) {
        if (!current()) { x.close?.(); break; }
        await add(x);
        await hand();
        await full();
      }
      if (!current()) return out.cancel();
      await out.finalize();
      await hand();
    }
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
