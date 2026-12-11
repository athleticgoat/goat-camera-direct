'use strict';

const $ = id => document.getElementById(id);
const show = (id, visible) => { $(id).hidden = !visible; };
const status = text => { $('status').textContent = text; };
const MAX_BYTES = 64_000_000;
const CHUNK_BYTES = 16_384;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const invitation = new URLSearchParams(location.hash.slice(1));
const offerCode = invitation.get('o');
const audioRequested = invitation.get('audio') === '1';
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
window.addEventListener('hashchange', () => {
  // Safari peut réutiliser l’onglet lorsqu’on scanne une nouvelle invitation.
  if (new URLSearchParams(location.hash.slice(1)).has('o')) location.reload();
});

let stream;
let peer;
let channel;
let recorder;
let take;
let durationLimit;
let replyCode;
let wakeLock;
let acknowledgement;
let recordingType;

function base64URL(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function transform(input, codec, maxLength) {
  const reader = new Blob([input]).stream().pipeThrough(codec).getReader();
  const parts = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new Uint8Array(await new Blob(parts).arrayBuffer());
      length += value.length;
      if (length > maxLength) throw new Error('QR trop volumineux.');
      parts.push(value);
    }
  } finally { await reader.cancel(); }
}

function localAddress(address) {
  if (typeof address !== 'string') return false;
  const lower = address.toLowerCase();
  if (lower.endsWith('.local')) return true;
  if (lower.includes(':')) return /^(fc|fd|fe[89ab])/i.test(lower);
  const fields = address.split('.');
  if (fields.length !== 4 || fields.some(part => !/^\d{1,3}$/.test(part) || +part > 255)) return false;
  const [a, b] = fields.map(Number);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

function localSDP(sdp) {
  if (typeof sdp !== 'string') throw new Error('Invitation invalide.');
  const lines = sdp.split(/\r?\n/).filter(Boolean);
  const media = lines.filter(line => line.startsWith('m='));
  if (media.length !== 1 || !media[0].startsWith('m=application ') ||
      !lines.some(line => line.startsWith('a=fingerprint:sha-256 '))) throw new Error('Invitation invalide.');
  const candidates = lines.filter(line => {
    if (!line.startsWith('a=candidate:')) return false;
    const fields = line.split(' ');
    return fields[2]?.toLowerCase() === 'udp' && fields[6] === 'typ' && fields[7] === 'host' && localAddress(fields[4]);
  }).slice(0, 12);
  if (!candidates.length) throw new Error('Aucune adresse locale. Mets les deux appareils sur le même Wi-Fi.');
  return [...lines.filter(line => !line.startsWith('a=candidate:') && line !== 'a=end-of-candidates'),
    ...candidates, 'a=end-of-candidates', ''].join('\r\n');
}

async function decodeOffer() {
  if (!/^[\w-]{1,2500}$/.test(offerCode)) throw new Error('Invitation invalide.');
  const payload = offerCode.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(offerCode.length / 4) * 4, '=');
  const raw = Uint8Array.from(atob(payload), character => character.charCodeAt(0));
  const decoded = await transform(raw, new DecompressionStream('deflate'), 12_288);
  const offer = JSON.parse(new TextDecoder().decode(decoded));
  if (offer.version !== 1 || typeof offer.id !== 'string' || !UUID.test(offer.id)) throw new Error('Invitation invalide.');
  return { id: offer.id, sdp: localSDP(offer.sdp) };
}

function waitForCandidates(link) {
  if (link.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve, reject) => {
    function finish(error) {
      clearTimeout(timer);
      link.removeEventListener('icegatheringstatechange', update);
      if (error) reject(error); else resolve();
    }
    function update() { if (link.iceGatheringState === 'complete') finish(); }
    const timer = setTimeout(() => finish(new Error('Le réseau local ne répond pas.')), 5000);
    link.addEventListener('icegatheringstatechange', update);
    update();
  });
}

function send(message) {
  if (channel?.readyState !== 'open') return false;
  channel.send(JSON.stringify(message));
  return true;
}

async function requestWakeLock() {
  try {
    if (!wakeLock || wakeLock.released) wakeLock = await navigator.wakeLock?.request('screen');
  } catch { /* Safari peut gérer lui-même la veille. */ }
}

function stopCamera() {
  for (const track of stream?.getTracks() ?? []) track.stop();
  $('viewfinder').srcObject = null;
  show('preview', false);
  if (wakeLock && !wakeLock.released) void wakeLock.release();
}

async function pair(withAudio) {
  $('enable').disabled = true;
  $('silent').disabled = true;
  status(withAudio ? 'Ouverture de la caméra et du micro…' : 'Ouverture de la caméra…');
  try {
    if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection || !window.MediaRecorder ||
        !window.CompressionStream || !window.DecompressionStream) {
      throw new Error('Ouvre le lien dans une version récente de Safari.');
    }
    const types = withAudio
      ? ['video/mp4;codecs="avc1.4D002A,mp4a.40.2"', 'video/mp4']
      : ['video/mp4;codecs="avc1.4D002A"', 'video/mp4;codecs="avc1"', 'video/mp4'];
    recordingType = types.find(type => MediaRecorder.isTypeSupported(type));
    if (!recordingType) throw new Error('Ce navigateur ne peut pas filmer en MP4. Essaie avec Safari à jour.');
    const offer = await decodeOffer();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: withAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60, max: 60 } }
    });
    $('viewfinder').srcObject = stream;
    show('preview', true);
    for (const track of stream.getVideoTracks()) {
      track.onended = () => {
        if (take) send({ kind: 'failed', take });
        peer?.close();
        status('Caméra fermée. Crée un nouveau QR sur l’iPhone pour recommencer.');
      };
    }
    void requestWakeLock();
    const link = new RTCPeerConnection({ iceServers: [] });
    peer = link;
    link.ondatachannel = event => {
      if (event.channel.label !== 'goat-camera-v1' || channel) { event.channel.close(); return; }
      channel = event.channel;
      channel.onmessage = event => { if (typeof event.data === 'string') handleMessage(event.data); };
      channel.onopen = () => {
        show('reply', false);
        status('Caméra prête. Démarre la prise dans Goat Lab sur l’iPhone.');
        send({ kind: 'ready' });
      };
      channel.onclose = () => {
        if (recorder?.state === 'recording') recorder.stop();
        if (!acknowledgement) status('Liaison interrompue. Si un clip est disponible, enregistre sa copie.');
      };
    };
    link.onconnectionstatechange = () => {
      if (link.connectionState === 'failed' && !acknowledgement) {
        status('Connexion impossible. Vérifie le Wi-Fi et l’autorisation Réseau local, puis crée un nouveau QR.');
      }
    };
    await link.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    await link.setLocalDescription(await link.createAnswer());
    await waitForCandidates(link);
    const reply = JSON.stringify({ version: 1, id: offer.id, sdp: localSDP(link.localDescription.sdp) });
    const compressed = await transform(new TextEncoder().encode(reply), new CompressionStream('deflate'), 1800);
    replyCode = 'goat-direct:1:' + base64URL(compressed);
    const qr = qrcode(0, 'M');
    qr.addData(replyCode, 'Byte');
    qr.make();
    $('code').src = qr.createDataURL(6, 24);
    show('enable', false);
    show('silent', false);
    show('reply', true);
    status('Scanne maintenant le QR de retour avec ton iPhone.');
  } catch (error) {
    peer?.close();
    peer = undefined;
    channel = undefined;
    stopCamera();
    $('enable').disabled = false;
    $('silent').disabled = false;
    status(error.name === 'NotAllowedError' ? (withAudio
      ? 'Autorise la caméra et le micro, ou continue sans micro pour le calage manuel.'
      : 'Autorise l’accès à la caméra dans Safari, puis réessaie.') :
      error.name === 'NotReadableError' ? 'La caméra est occupée. Ferme l’autre app caméra, puis réessaie.' :
      error.message || 'Impossible d’ouvrir la caméra.');
  }
}

function handleMessage(text) {
  if (text.length > 256) return;
  let message;
  try { message = JSON.parse(text); } catch { return; }
  if (!message || typeof message.take !== 'string' || !UUID.test(message.take)) return;
  if (message.kind === 'start' && !take) { start(message.take); return; }
  if (message.take !== take) return;
  if ((message.kind === 'stop' || message.kind === 'failed') && recorder?.state === 'recording') recorder.stop();
  if (message.kind === 'received') {
    acknowledgement = true;
    status('Clip B reçu par Goat Lab. Tu peux fermer Safari.');
  }
}

function start(id) {
  take = id;
  const parts = [];
  let failed = false;
  try {
    recorder = new MediaRecorder(stream, { mimeType: recordingType, videoBitsPerSecond: 12_000_000 });
    recorder.onstart = () => {
      status('Prise en cours…');
      send({ kind: 'started', take });
      durationLimit = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, 19_800);
    };
    recorder.ondataavailable = event => { if (event.data.size) parts.push(event.data); };
    recorder.onerror = () => {
      failed = true;
      send({ kind: 'failed', take });
      status('Safari a interrompu la prise.');
    };
    recorder.onstop = () => {
      clearTimeout(durationLimit);
      const movie = new Blob(parts, { type: 'video/mp4' });
      stopCamera();
      if (movie.size) {
        $('download').href = URL.createObjectURL(movie);
        show('download', true);
      }
      if (!failed) void sendMovie(movie);
    };
    recorder.start();
  } catch {
    send({ kind: 'failed', take });
    status('Safari n’a pas pu démarrer l’enregistrement.');
  }
}

async function sendMovie(movie) {
  if (movie.size < 1024 || movie.size > MAX_BYTES) {
    send({ kind: 'failed', take });
    status('La taille du clip empêche le transfert direct. Enregistre sa copie.');
    return;
  }
  try {
    if (!send({ kind: 'manifest', take, bytes: movie.size })) throw new Error();
    status('Envoi direct du clip B vers l’iPhone…');
    const end = performance.now() + 85_000;
    for (let offset = 0; offset < movie.size; offset += CHUNK_BYTES) {
      while (channel.bufferedAmount > 262_144) {
        if (performance.now() > end || channel.readyState !== 'open') throw new Error();
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      if (performance.now() > end || channel.readyState !== 'open') throw new Error();
      channel.send(await movie.slice(offset, offset + CHUNK_BYTES).arrayBuffer());
    }
    send({ kind: 'complete', take });
    setTimeout(() => {
      if (!acknowledgement) status('Réception non confirmée. Tu peux enregistrer une copie du clip B.');
    }, 15_000);
  } catch {
    send({ kind: 'failed', take });
    status('Transfert interrompu. Enregistre une copie du clip B.');
  }
}

if (offerCode) {
  show('enable', true);
  if (audioRequested) {
    $('enable').textContent = 'Autoriser la caméra et le micro';
    show('silent', true);
    status('Le son du clip permet de retrouver les deux claps. Il reste dans la vidéo.');
  } else {
    status('Autorise la caméra pour préparer le QR de retour.');
  }
  $('enable').addEventListener('click', () => pair(audioRequested));
  $('silent').addEventListener('click', () => pair(false));
}
$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(replyCode); status('Code de retour copié.'); }
  catch { status('Scanne le QR de retour depuis Goat Lab sur l’iPhone.'); }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && stream?.getVideoTracks().some(track => track.readyState === 'live')) void requestWakeLock();
});
