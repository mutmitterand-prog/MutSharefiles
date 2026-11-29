(function () {
  'use strict';
  var STORAGE_KEY = 'transfert.pcs';
  var $ = function (id) { return document.getElementById(id); };
  var messageEl = $('message');
  var scanning = false;
  var stream = null;

  var SVG_NS = 'http://www.w3.org/2000/svg';
  function svgIcon(paths, size) {
    var s = size || 20;
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(s));
    svg.setAttribute('height', String(s));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    paths.forEach(function (spec) {
      var el = document.createElementNS(SVG_NS, spec[0]);
      var attrs = spec[1];
      Object.keys(attrs).forEach(function (k) { el.setAttribute(k, attrs[k]); });
      svg.appendChild(el);
    });
    return svg;
  }

  function say(text, info) {
    messageEl.textContent = text || '';
    messageEl.className = info ? 'info' : '';
  }

  function loadPcs() {
    try {
      var list = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }
  function savePcs(list) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list)); } catch (e) { /* stockage indisponible */ }
  }
  function remember(origin, name) {
    var list = loadPcs().filter(function (pc) { return pc.origin !== origin; });
    list.unshift({ origin: origin, name: name || origin, lastUsed: Date.now() });
    savePcs(list.slice(0, 10));
  }

  function renderList() {
    var list = loadPcs();
    $('saved').hidden = list.length === 0;
    var ul = $('pc-list');
    ul.textContent = '';
    list.forEach(function (pc) {
      var li = document.createElement('li');
      var info = document.createElement('div');
      info.className = 'row-main';
      var title = document.createElement('span');
      title.className = 'row-title';
      title.textContent = pc.name;
      var sub = document.createElement('span');
      sub.className = 'row-sub tabular';
      sub.textContent = pc.origin;
      info.appendChild(title);
      info.appendChild(sub);

      var open = document.createElement('button');
      open.type = 'button';
      open.className = 'btn-row-open';
      open.textContent = 'Ouvrir';
      open.addEventListener('click', function () { openPc(pc.origin, null, true); });

      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn-icon-remove';
      remove.setAttribute('aria-label', 'Oublier ' + pc.name);
      remove.appendChild(svgIcon([
        ['line', { x1: '18', y1: '6', x2: '6', y2: '18' }],
        ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }],
      ], 18));
      remove.addEventListener('click', function () {
        savePcs(loadPcs().filter(function (item) { return item.origin !== pc.origin; }));
        renderList();
      });

      li.appendChild(info);
      li.appendChild(open);
      li.appendChild(remove);
      ul.appendChild(li);
    });
  }

  function lanPlugin() {
    return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Lan;
  }
  function failure(reason, detail) {
    var e = new Error(reason);
    e.reason = reason;
    e.detail = detail || '';
    return e;
  }

  // Sonde native Android (hors WebView : pas de blocage « contenu mixte »/CORS) ; repli sur fetch dans un navigateur.
  async function fetchInfo(origin) {
    var lan = lanPlugin();
    if (lan && lan.probe) {
      var r = await lan.probe({ url: origin + '/api/info', timeoutMs: 5000 });
      if (!r.ok) throw failure(r.reason || 'error', r.message);
      if (r.status !== 200) throw failure('other', 'HTTP ' + r.status);
      var info;
      try { info = JSON.parse(r.body); } catch (e) { throw failure('other', 'réponse illisible'); }
      if (!info || info.appName !== 'TRANSFERT') throw failure('other', 'autre service');
      return info;
    }
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 5000);
    try {
      var response = await fetch(origin + '/api/info', { signal: controller.signal });
      if (!response.ok) throw failure('other', 'HTTP ' + response.status);
      var data = await response.json();
      if (!data || data.appName !== 'TRANSFERT') throw failure('other', 'autre service');
      return data;
    } catch (e) {
      if (e && e.reason) throw e;
      throw failure(e && e.name === 'AbortError' ? 'timeout' : 'error', e && e.message);
    } finally {
      clearTimeout(timer);
    }
  }

  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

  async function findPc(origin, alts) {
    var origins = window.PcAddress.candidateOrigins(origin, alts);
    var reasons = {};
    for (var round = 0; round < 2; round++) {
      for (var i = 0; i < origins.length; i++) {
        try {
          var info = await fetchInfo(origins[i]);
          return { origin: origins[i], info: info };
        } catch (e) {
          reasons[origins[i]] = e && e.reason ? e.reason : 'error';
        }
      }
      if (round === 0) await sleep(700);
    }
    return { failed: reasons };
  }

  function explain(origin, reasons, fromSavedList) {
    var list = Object.keys(reasons).map(function (k) { return reasons[k]; });
    var has = function (r) { return list.indexOf(r) !== -1; };
    var tried = Object.keys(reasons).join(', ');
    if (fromSavedList) {
      return 'Cette adresse enregistrée ne répond plus (' + origin + '). Le port ou l\u2019adresse du PC a probablement changé. Scannez le QR code ACTUEL affiché sur le PC, ou supprimez cette entrée.';
    }
    if (has('refused')) {
      return 'Le PC est joignable mais TRANSFERT n\u2019écoute pas sur ' + origin + '. Le port a changé depuis ce QR code : relancez TRANSFERT et scannez le QR code ACTUEL.';
    }
    if (has('other')) {
      return 'Une autre application répond à cette adresse (' + origin + '), pas TRANSFERT. Scannez le QR code ACTUEL du PC.';
    }
    if (has('unreachable')) {
      return 'Le téléphone ne trouve aucun chemin vers le PC (' + tried + '). Vérifiez que le téléphone et le PC sont sur le MÊME Wi-Fi (pas le réseau invité, pas les données mobiles).';
    }
    return 'PC introuvable (' + tried + '), délai dépassé. Cause la plus fréquente : le pare-feu Windows bloque la connexion. Sur le PC, relancez TRANSFERT et acceptez « Autoriser dans le pare-feu », ou vérifiez que l\u2019isolation client Wi-Fi de la box est désactivée.';
  }

  async function openPc(origin, pair, fromSavedList, alts) {
    say('Connexion au PC…', true);
    var found = await findPc(origin, alts);
    if (!found.origin) {
      say(explain(origin, found.failed, fromSavedList));
      return;
    }
    origin = found.origin;
    remember(origin, found.info.computerName);
    window.location.href = origin + '/' + (pair ? '?pair=' + encodeURIComponent(pair) : '');
  }

  function stopScan() {
    scanning = false;
    if (stream) stream.getTracks().forEach(function (track) { track.stop(); });
    stream = null;
    $('scanner').hidden = true;
    $('home').hidden = usbExplorerOpen;
  }

  function createQrDetector() {
    if (typeof window.BarcodeDetector !== 'function') return null;
    try { return new window.BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { return null; }
  }

  function handleQrPayload(raw) {
    try {
      var target = window.PcAddress.parseServerAddress(raw);
      stopScan();
      openPc(target.origin, target.pair, false, target.alts);
    } catch (e) {
      stopScan();
      say(e && e.message ? e.message : 'QR code non reconnu.');
    }
  }

  function adaptiveThresholdQr(imageData) {
    var w = imageData.width;
    var h = imageData.height;
    var src = imageData.data;
    var lum = new Uint8Array(w * h);
    var integral = new Uint32Array((w + 1) * (h + 1));
    var stride = w + 1;
    for (var y = 0; y < h; y++) {
      var rowSum = 0;
      for (var x = 0; x < w; x++) {
        var idx = (y * w + x) * 4;
        var l = Math.round(src[idx] * 0.299 + src[idx + 1] * 0.587 + src[idx + 2] * 0.114);
        lum[y * w + x] = l;
        rowSum += l;
        integral[(y + 1) * stride + (x + 1)] = integral[y * stride + (x + 1)] + rowSum;
      }
    }
    var radius = Math.max(8, Math.round(Math.min(w, h) / 14));
    for (var py = 0; py < h; py++) {
      var y1 = Math.max(0, py - radius);
      var y2 = Math.min(h - 1, py + radius);
      for (var px = 0; px < w; px++) {
        var x1 = Math.max(0, px - radius);
        var x2 = Math.min(w - 1, px + radius);
        var area = (x2 - x1 + 1) * (y2 - y1 + 1);
        var sum = integral[(y2 + 1) * stride + (x2 + 1)]
          - integral[y1 * stride + (x2 + 1)]
          - integral[(y2 + 1) * stride + x1]
          + integral[y1 * stride + x1];
        var v = lum[py * w + px] * area < sum * 0.88 ? 0 : 255;
        var outIdx = (py * w + px) * 4;
        src[outIdx] = v;
        src[outIdx + 1] = v;
        src[outIdx + 2] = v;
        src[outIdx + 3] = 255;
      }
    }
    return window.jsQR(src, w, h, { inversionAttempts: 'attemptBoth' });
  }

  async function decodeImageFile(file) {
    var bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () {
      return createImageBitmap(file);
    });
    try {
      var detector = createQrDetector();
      if (detector) {
        try {
          var found = await detector.detect(bitmap);
          for (var i = 0; i < found.length; i++) {
            if (found[i] && found[i].rawValue) return found[i].rawValue;
          }
        } catch (e) { /* repli jsQR */ }
      }
      var canvas = $('canvas');
      var ctx = canvas.getContext('2d', { willReadFrequently: true });
      var w = bitmap.width;
      var h = bitmap.height;
      var minDim = Math.min(w, h);
      var scales = [720, 1080, 1600];
      for (var s = 0; s < scales.length; s++) {
        var sc = Math.min(1, scales[s] / Math.max(w, h));
        canvas.width = Math.max(1, Math.round(w * sc));
        canvas.height = Math.max(1, Math.round(h * sc));
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        var img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        var direct = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
        if (direct && direct.data) return direct.data;
        var adapted = adaptiveThresholdQr(img);
        if (adapted && adapted.data) return adapted.data;
      }
      var crops = [0.70, 0.50, 0.35];
      for (var c = 0; c < crops.length; c++) {
        var side = Math.round(minDim * crops[c]);
        var sx = Math.max(0, Math.round((w - side) / 2));
        var sy = Math.max(0, Math.round((h - side) / 2));
        canvas.width = Math.min(900, side);
        canvas.height = Math.min(900, side);
        ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, canvas.width, canvas.height);
        var cimg = ctx.getImageData(0, 0, canvas.width, canvas.height);
        var ccode = window.jsQR(cimg.data, cimg.width, cimg.height, { inversionAttempts: 'attemptBoth' });
        if (ccode && ccode.data) return ccode.data;
        var cadapted = adaptiveThresholdQr(cimg);
        if (cadapted && cadapted.data) return cadapted.data;
      }
      return null;
    } finally {
      bitmap.close();
    }
  }

  async function startScan() {
    say('');
    var lan = lanPlugin();
    if (lan && lan.ensureCameraPermission) {
      try {
        var perm = await lan.ensureCameraPermission();
        if (perm && perm.granted === false) {
          say("Accès à la caméra refusé. Autorisez la caméra pour TRANSFERT dans les réglages d'Android, ou importez une photo du QR code.");
          return;
        }
      } catch (e) { /* continue et tente getUserMedia */ }
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      say("La caméra en direct n'est pas disponible sur cet appareil. Utilisez l'adresse manuelle.");
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    } catch (e) {
      say("Accès à la caméra refusé. Autorisez la caméra pour TRANSFERT dans les réglages d'Android, ou saisissez l'adresse à la main.");
      return;
    }
    var video = $('video');
    var canvas = $('canvas');
    var context = canvas.getContext('2d', { willReadFrequently: true });
    var detector = createQrDetector();
    video.srcObject = stream;
    await video.play();
    $('home').hidden = true;
    $('usb-explorer').hidden = true;
    $('scanner').hidden = false;
    scanning = true;

    var lastScanAt = 0;
    var busy = false;
    var tick = async function (now) {
      if (!scanning) return;
      if (!busy && now - lastScanAt >= 110 && video.readyState >= video.HAVE_CURRENT_DATA && video.videoWidth > 0) {
        lastScanAt = now;
        busy = true;
        try {
          if (detector) {
            try {
              var hits = await detector.detect(video);
              for (var i = 0; i < hits.length; i++) {
                if (hits[i] && hits[i].rawValue) {
                  handleQrPayload(hits[i].rawValue);
                  return;
                }
              }
            } catch (e) { detector = null; }
          }
          var vw = video.videoWidth;
          var vh = video.videoHeight;
          var sc = Math.min(1, 800 / Math.max(vw, vh));
          canvas.width = Math.max(1, Math.round(vw * sc));
          canvas.height = Math.max(1, Math.round(vh * sc));
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          var image = context.getImageData(0, 0, canvas.width, canvas.height);
          var code = window.jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' });
          if (code && code.data) {
            handleQrPayload(code.data);
            return;
          }
        } finally {
          busy = false;
        }
      }
      if (scanning) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  $('scan').addEventListener('click', startScan);
  $('scan-cancel').addEventListener('click', stopScan);
  $('scan-pick').addEventListener('click', function () { $('scan-file').click(); });
  $('scan-file').addEventListener('change', async function (event) {
    var file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      var raw = await decodeImageFile(file);
      if (!raw) {
        stopScan();
        say('Aucun QR code détecté sur cette image. Rapprochez-vous du QR code ou saisissez l\u2019adresse à la main.');
        return;
      }
      handleQrPayload(raw);
    } catch (e) {
      stopScan();
      say('Impossible de lire cette image.');
    }
  });
  $('manual').addEventListener('submit', function (event) {
    event.preventDefault();
    try {
      var target = window.PcAddress.parseServerAddress($('manual-url').value);
      openPc(target.origin, target.pair, false, target.alts);
    } catch (e) {
      say(e.message);
    }
  });

  // ---- USB OTG : deux modes natifs (Capacitor).
  //  - « direct » : pilotes intégrés FAT16/FAT32 & exFAT (lecture + écriture) et NTFS (lecture), indépendants du montage Android ;
  //  - « saf »    : sélecteur Android (Storage Access Framework), lecture/écriture si Android a monté le volume.
  var usbMode = null;
  var usbTreeUri = null;
  var usbCurrentUri = null;
  var usbCurrentName = 'Racine';
  var usbStack = [];
  var usbWritable = false;
  var usbWriteNotice = '';
  var usbDriveMeta = { deviceName: '', title: '', type: '', size: -1, free: -1 };
  var usbItems = [];
  var usbFilter = '';
  var usbSortMode = 'name';
  var usbExplorerOpen = false;
  var selectMode = false;
  var selectedMap = {};
  var renderSeq = 0;
  var progressTimer = null;
  var shareProgressTimer = null;
  var toastTimer = null;
  var pairedPc = { paired: false, origin: '', token: '', computerName: '' };
  var pendingShareItems = [];
  var pendingSharePaths = [];

  function usbPlugin() { return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.UsbStorage; }
  function directPlugin() { return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.UsbDirect; }
  function activePlugin() { return usbMode === 'direct' ? directPlugin() : usbPlugin(); }

  function formatBytes(bytes) {
    if (bytes === undefined || bytes === null || bytes < 0) return 'Taille inconnue';
    if (bytes === 0) return '0 o';
    var units = ['o', 'Ko', 'Mo', 'Go', 'To'], i = 0, n = bytes;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return (i ? n.toFixed(1).replace('.', ',') : String(Math.round(n))) + ' ' + units[i];
  }

  function fileExtension(name) {
    var idx = (name || '').lastIndexOf('.');
    if (idx <= 0 || idx === name.length - 1) return '';
    return name.slice(idx + 1).toUpperCase().slice(0, 6);
  }

  function fileKind(ext) {
    if (!ext) return 'other';
    if (/^(MP4|MKV|MOV|AVI|WEBM|M4V|JPG|JPEG|PNG|WEBP|GIF|HEIC|MP3|WAV|FLAC|M4A|AAC|OGG)$/.test(ext)) return 'media';
    if (/^(PDF|DOC|DOCX|TXT|MD|CSV|XLS|XLSX|PPT|PPTX|ODT)$/.test(ext)) return 'doc';
    if (/^(ZIP|RAR|7Z|TAR|GZ|APK|ISO|EXE)$/.test(ext)) return 'archive';
    return 'other';
  }

  function isThumbEligible(item, ext) {
    return usbMode === 'direct' && !item.directory && /^(JPG|JPEG|PNG|WEBP|GIF|BMP)$/.test(ext) && item.size > 0 && item.size <= 25 * 1024 * 1024;
  }

  function makeEntryIcon(isDir, ext) {
    var kind = isDir ? 'dir' : fileKind(ext);
    var box = document.createElement('div');
    box.className = 'file-icon ' + kind;
    var svg;
    if (isDir) {
      svg = svgIcon([['path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' }]], 20);
    } else if (kind === 'media') {
      svg = svgIcon([
        ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }],
        ['circle', { cx: '8.5', cy: '8.5', r: '1.5' }],
        ['polyline', { points: '21 15 16 10 5 21' }],
      ], 20);
    } else if (kind === 'archive') {
      svg = svgIcon([
        ['path', { d: 'M21 8v13H3V8' }],
        ['path', { d: 'M1 3h22v5H1z' }],
        ['path', { d: 'M10 12h4' }],
      ], 20);
    } else if (kind === 'doc') {
      svg = svgIcon([
        ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
        ['polyline', { points: '14 2 14 8 20 8' }],
        ['line', { x1: '16', y1: '13', x2: '8', y2: '13' }],
        ['line', { x1: '16', y1: '17', x2: '8', y2: '17' }],
      ], 20);
    } else {
      svg = svgIcon([
        ['path', { d: 'M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z' }],
        ['polyline', { points: '13 2 13 9 20 9' }],
      ], 20);
    }
    box.appendChild(svg);
    return box;
  }

  function showLoading(title, phase) {
    $('usb-loading-title').textContent = title || 'Connexion au support…';
    $('usb-loading-phase').textContent = phase || 'Initialisation en cours';
    $('usb-loading').hidden = false;
  }

  function hideLoading() {
    $('usb-loading').hidden = true;
  }

  function setEntryAlert(text, kind) {
    var el = $('usb-status');
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'usb-alert';
      return;
    }
    el.textContent = text;
    el.className = 'usb-alert' + (kind ? ' ' + kind : '');
    el.hidden = false;
  }

  function showToast(text, isError) {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    var el = $('usb-toast');
    if (!text) {
      el.hidden = true;
      return;
    }
    $('usb-toast-text').textContent = text;
    el.className = 'usb-toast' + (isError ? ' error' : '');
    el.hidden = false;
    if (!isError) {
      toastTimer = setTimeout(function () { el.hidden = true; }, 6000);
    }
  }

  function stopProgress() {
    if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
    $('usb-progress').hidden = true;
    $('usb-progress-fill').style.width = '0%';
  }

  function watchProgress(fallbackName) {
    stopProgress();
    $('usb-progress').hidden = false;
    $('usb-progress-name').textContent = fallbackName || 'Opération en cours…';
    $('usb-progress-meta').textContent = 'Préparation…';
    $('usb-progress-fill').style.width = '0%';
    progressTimer = setInterval(async function () {
      var plugin = activePlugin();
      if (!plugin || typeof plugin.progress !== 'function') return;
      try {
        var p = await plugin.progress();
        if (!p.copying) return;
        $('usb-progress-name').textContent = p.name || fallbackName || 'Fichier';
        var pct = p.total > 0 ? Math.min(100, Math.floor((p.done * 100) / p.total)) : 0;
        var totalTxt = p.total > 0 ? ' / ' + formatBytes(p.total) + ' · ' + pct + ' %' : '';
        $('usb-progress-meta').textContent = formatBytes(p.done) + totalTxt;
        $('usb-progress-fill').style.width = pct + '%';
      } catch (e) { /* ignoré */ }
    }, 400);
  }

  // ---- PC associé & Partage système Android (ACTION_SEND) ---------------------------------

  async function refreshPairedPc() {
    var lan = lanPlugin();
    if (!lan || typeof lan.getPairedPc !== 'function') {
      pairedPc = { paired: false, origin: '', token: '', computerName: '' };
      return pairedPc;
    }
    try {
      var res = await lan.getPairedPc();
      if (res && res.paired && res.origin && res.token) {
        pairedPc = {
          paired: true,
          origin: res.origin,
          token: res.token,
          computerName: res.computerName || 'PC connecté',
        };
      } else {
        pairedPc = { paired: false, origin: '', token: '', computerName: '' };
      }
    } catch (e) {
      pairedPc = { paired: false, origin: '', token: '', computerName: '' };
    }
    return pairedPc;
  }

  function setShareStatus(text, kind) {
    var el = $('share-status');
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'usb-alert';
      return;
    }
    el.textContent = text;
    el.className = 'usb-alert' + (kind ? ' ' + kind : '');
    el.hidden = false;
  }

  function renderShareBanner() {
    var banner = $('share-banner');
    if (!pendingShareItems.length) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    var totalSize = pendingShareItems.reduce(function (acc, it) { return acc + (it.size || 0); }, 0);
    $('share-summary').textContent = pendingShareItems.length + ' fichier' + (pendingShareItems.length > 1 ? 's' : '') + ' · ' + formatBytes(totalSize);
    var previewNames = pendingShareItems.slice(0, 4).map(function (it) { return it.name; });
    if (pendingShareItems.length > 4) previewNames.push('+ ' + (pendingShareItems.length - 4) + ' autre(s)');
    $('share-list-preview').textContent = previewNames.join(', ');

    var pcBtn = $('share-to-pc');
    if (pairedPc.paired) {
      pcBtn.disabled = false;
      pcBtn.textContent = 'Envoyer à « ' + pairedPc.computerName + ' »';
    } else {
      pcBtn.disabled = true;
      pcBtn.textContent = 'Aucun PC associé (scannez le QR code d\u2019abord)';
    }
  }

  function renderHomeState() {
    var pcCard = $('paired-pc-card');
    if (pcCard) {
      if (pairedPc.paired) {
        $('paired-pc-name').textContent = pairedPc.computerName || 'PC connecté';
        $('paired-pc-origin').textContent = pairedPc.origin;
        pcCard.hidden = false;
      } else {
        pcCard.hidden = true;
      }
    }
    var resumeBtn = $('usb-resume');
    if (resumeBtn) {
      if (usbMode !== null && !usbExplorerOpen) {
        $('usb-resume-title').textContent = usbDriveMeta.deviceName || usbCurrentName || 'Support USB connecté';
        $('usb-resume-sub').textContent = (usbDriveMeta.type ? usbDriveMeta.type + ' · ' : '') + "Rouvrir l'explorateur sans réinitialiser";
        resumeBtn.hidden = false;
      } else {
        resumeBtn.hidden = true;
      }
    }
  }

  async function refreshPendingShares() {
    await refreshPairedPc();
    renderHomeState();
    var lan = lanPlugin();
    if (!lan || typeof lan.getPendingShares !== 'function') {
      pendingShareItems = [];
      renderShareBanner();
      return;
    }
    try {
      var res = await lan.getPendingShares();
      pendingShareItems = (res && Array.isArray(res.items)) ? res.items : [];
      pendingSharePaths = pendingShareItems.map(function (it) { return it.filePath; }).filter(Boolean);
    } catch (e) {
      pendingShareItems = [];
    }
    renderShareBanner();
    renderHomeState();
    refreshPhoneFolderCount();
    if (usbExplorerOpen) updateExplorerHeader();
  }

  // ---- Dossier du téléphone (Téléchargements/TRANSFERT) ----------------------------------

  var phoneFolderProgressTimer = null;

  function setPhoneFolderStatus(text, kind) {
    var el = $('phone-folder-status');
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'usb-alert';
      return;
    }
    el.textContent = text;
    el.className = 'usb-alert' + (kind ? ' ' + kind : '');
    el.hidden = false;
  }

  function stopPhoneFolderProgress() {
    if (phoneFolderProgressTimer) { clearInterval(phoneFolderProgressTimer); phoneFolderProgressTimer = null; }
    $('phone-folder-progress').hidden = true;
    $('phone-folder-progress-fill').style.width = '0%';
  }

  async function refreshPhoneFolderCount() {
    var countEl = $('phone-folder-count');
    if (!countEl) return;
    var lan = lanPlugin();
    if (!lan || typeof lan.listLocalDownloads !== 'function') {
      countEl.textContent = 'Accessible dans l\u2019application Android installée';
      return;
    }
    try {
      var res = await lan.listLocalDownloads();
      var items = (res && Array.isArray(res.items)) ? res.items : [];
      if (!items.length) {
        countEl.textContent = 'Aucun fichier pour le moment · Téléchargements/TRANSFERT';
      } else {
        var totalSize = items.reduce(function (acc, it) { return acc + (it.size || 0); }, 0);
        countEl.textContent = items.length + ' fichier' + (items.length > 1 ? 's' : '') + ' · ' + formatBytes(totalSize);
      }
    } catch (e) {
      countEl.textContent = 'Fichiers reçus du PC et copiés depuis l\u2019USB';
    }
  }

  function formatShortDate(ms) {
    if (!ms || ms <= 0) return '';
    try {
      return new Date(ms).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' });
    } catch (e) { return ''; }
  }

  async function sendPhoneFolderItemToPc(item) {
    var lan = lanPlugin();
    if (!lan || typeof lan.sendLocalFilesToPc !== 'function' || !pairedPc.paired) return;
    setPhoneFolderStatus('');
    $('phone-folder-progress').hidden = false;
    $('phone-folder-progress-name').textContent = 'Envoi de « ' + item.name + ' » vers ' + pairedPc.computerName + '…';
    $('phone-folder-progress-meta').textContent = 'Préparation…';
    $('phone-folder-progress-fill').style.width = '0%';

    phoneFolderProgressTimer = setInterval(async function () {
      try {
        var p = await lan.shareProgress();
        if (!p || !p.sharing) return;
        $('phone-folder-progress-name').textContent = p.name || item.name;
        var pct = p.total > 0 ? Math.min(100, Math.floor((p.done * 100) / p.total)) : 0;
        $('phone-folder-progress-meta').textContent = formatBytes(p.done) + (p.total > 0 ? ' / ' + formatBytes(p.total) + ' · ' + pct + ' %' : '');
        $('phone-folder-progress-fill').style.width = pct + '%';
      } catch (e) { /* ignoré */ }
    }, 350);

    try {
      await lan.sendLocalFilesToPc({
        origin: pairedPc.origin,
        deviceToken: pairedPc.token,
        uris: [item.contentUri],
        names: [item.name],
      });
      stopPhoneFolderProgress();
      setPhoneFolderStatus('« ' + item.name + ' » envoyé vers « ' + pairedPc.computerName + ' ».', 'ok');
    } catch (e) {
      stopPhoneFolderProgress();
      var msg = (e && e.message) ? e.message : 'Envoi vers le PC impossible.';
      if (msg.indexOf('401') !== -1 || msg.indexOf('Session') !== -1) {
        if (lan.clearPairedPc) await lan.clearPairedPc().catch(function () {});
        await refreshPairedPc();
        renderHomeState();
      }
      setPhoneFolderStatus(msg, 'error');
    }
  }

  async function loadPhoneFolderItems() {
    var ul = $('phone-folder-list');
    ul.textContent = '';
    var lan = lanPlugin();
    if (!lan || typeof lan.listLocalDownloads !== 'function') {
      setPhoneFolderStatus('Cette liste est disponible uniquement dans l\u2019application Android (APK).', 'error');
      return;
    }
    setPhoneFolderStatus('Lecture du dossier Téléchargements/TRANSFERT…');
    await refreshPairedPc();
    renderHomeState();

    try {
      var res = await lan.listLocalDownloads();
      var items = (res && Array.isArray(res.items)) ? res.items : [];
      refreshPhoneFolderCount();
      if (!items.length) {
        setPhoneFolderStatus('Le dossier Téléchargements/TRANSFERT est vide. Les fichiers envoyés depuis le PC ou copiés depuis une clé USB apparaîtront ici.');
        return;
      }
      if (!pairedPc.paired) {
        setPhoneFolderStatus('Connectez un PC en Wi-Fi pour pouvoir envoyer directement ces fichiers vers l\u2019ordinateur.');
      } else {
        setPhoneFolderStatus('');
      }

      items.forEach(function (item) {
        var li = document.createElement('li');
        li.className = 'phone-folder-row';

        var main = document.createElement('div');
        main.className = 'row-main';
        var title = document.createElement('span');
        title.className = 'row-title';
        title.textContent = item.name;
        var subParts = [formatBytes(item.size)];
        if (item.subFolder) subParts.push(item.subFolder);
        var dt = formatShortDate(item.modifiedAt);
        if (dt) subParts.push(dt);
        var sub = document.createElement('span');
        sub.className = 'row-sub tabular';
        sub.textContent = subParts.join(' · ');
        main.appendChild(title);
        main.appendChild(sub);

        var actions = document.createElement('div');
        actions.className = 'phone-folder-actions';

        var openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn-row-secondary';
        openBtn.textContent = 'Ouvrir';
        openBtn.addEventListener('click', async function () {
          try {
            await lan.openDownloadedFile({ contentUri: item.contentUri, mimeType: item.mimeType || '' });
          } catch (e) {
            setPhoneFolderStatus(e && e.message ? e.message : 'Ouverture impossible.', 'error');
          }
        });

        var sendBtn = document.createElement('button');
        sendBtn.type = 'button';
        sendBtn.className = 'btn-row-open';
        sendBtn.textContent = 'Vers PC';
        sendBtn.disabled = !pairedPc.paired;
        sendBtn.addEventListener('click', function () {
          sendPhoneFolderItemToPc(item);
        });

        actions.appendChild(openBtn);
        actions.appendChild(sendBtn);
        li.appendChild(main);
        li.appendChild(actions);
        ul.appendChild(li);
      });
    } catch (e) {
      setPhoneFolderStatus(e && e.message ? e.message : 'Impossible de lire le dossier.', 'error');
    }
  }

  function openPhoneFolderModal() {
    $('phone-folder-modal').hidden = false;
    loadPhoneFolderItems();
  }

  function closePhoneFolderModal() {
    stopPhoneFolderProgress();
    $('phone-folder-modal').hidden = true;
    $('phone-folder-list').textContent = '';
    setPhoneFolderStatus('');
  }

  function stopShareProgress() {
    if (shareProgressTimer) { clearInterval(shareProgressTimer); shareProgressTimer = null; }
    $('share-progress').hidden = true;
    $('share-progress-fill').style.width = '0%';
  }

  $('share-to-pc').addEventListener('click', async function () {
    var lan = lanPlugin();
    if (!lan || !pairedPc.paired || !pendingShareItems.length) return;
    setShareStatus('');
    $('share-to-pc').disabled = true;
    $('share-progress').hidden = false;
    $('share-progress-name').textContent = 'Envoi vers ' + pairedPc.computerName + '…';
    $('share-progress-meta').textContent = 'Vérification et transfert…';
    $('share-progress-fill').style.width = '0%';
    shareProgressTimer = setInterval(async function () {
      try {
        var p = await lan.shareProgress();
        if (!p || !p.sharing) return;
        $('share-progress-name').textContent = p.name || 'Envoi…';
        var pct = p.total > 0 ? Math.min(100, Math.floor((p.done * 100) / p.total)) : 0;
        $('share-progress-meta').textContent = formatBytes(p.done) + (p.total > 0 ? ' / ' + formatBytes(p.total) + ' · ' + pct + ' %' : '');
        $('share-progress-fill').style.width = pct + '%';
      } catch (e) { /* ignoré */ }
    }, 350);
    try {
      var res = await lan.sendSharedFilesToPc({ origin: pairedPc.origin, deviceToken: pairedPc.token });
      stopShareProgress();
      var count = (res && res.files) || pendingShareItems.length;
      pendingShareItems = [];
      pendingSharePaths = [];
      renderShareBanner();
      say(count + ' fichier' + (count > 1 ? 's' : '') + ' envoyé' + (count > 1 ? 's' : '') + ' vers « ' + pairedPc.computerName + ' ».', true);
    } catch (e) {
      stopShareProgress();
      setShareStatus(e && e.message ? e.message : 'Envoi vers le PC impossible.', 'error');
      $('share-to-pc').disabled = false;
    }
  });

  $('share-progress-cancel').addEventListener('click', async function () {
    var lan = lanPlugin();
    if (lan && lan.cancelShareUpload) {
      try { await lan.cancelShareUpload(); } catch (e) { /* ignoré */ }
    }
  });

  $('share-to-usb').addEventListener('click', function () {
    pendingSharePaths = pendingShareItems.map(function (it) { return it.filePath; }).filter(Boolean);
    if (!pendingSharePaths.length) return;
    if (usbExplorerOpen && usbWritable) {
      dropPendingSharesToUsb();
    } else {
      $('usb-direct').click();
    }
  });

  $('share-clear').addEventListener('click', async function () {
    var lan = lanPlugin();
    if (lan && lan.clearPendingShares) {
      try { await lan.clearPendingShares(); } catch (e) { /* ignoré */ }
    }
    pendingShareItems = [];
    pendingSharePaths = [];
    renderShareBanner();
  });

  async function dropPendingSharesToUsb() {
    var plugin = activePlugin();
    var current = usbCurrentUri || usbTreeUri;
    if (!plugin || !current || !usbWritable || !pendingSharePaths.length || !plugin.copyLocalFilesToUsb) return;
    showToast('');
    try {
      watchProgress('Copie des fichiers partagés…');
      var res;
      try {
        res = usbMode === 'direct'
          ? await plugin.copyLocalFilesToUsb({ token: current, paths: pendingSharePaths })
          : await plugin.copyLocalFilesToUsb({ uri: current, paths: pendingSharePaths });
      } finally {
        stopProgress();
      }
      var lan = lanPlugin();
      if (lan && lan.clearPendingShares) {
        try { await lan.clearPendingShares(); } catch (e) { /* ignoré */ }
      }
      pendingShareItems = [];
      pendingSharePaths = [];
      renderShareBanner();
      await refreshUsb();
      var count = (res && res.count) || 1;
      showToast(count + ' fichier' + (count > 1 ? 's' : '') + ' copié' + (count > 1 ? 's' : '') + ' sur le support USB.', false);
    } catch (e) {
      showToast(e && e.message ? e.message : 'Copie vers USB impossible.', true);
    }
  }

  $('usb-share-drop-go').addEventListener('click', dropPendingSharesToUsb);
  $('usb-share-drop-dismiss').addEventListener('click', async function () {
    var lan = lanPlugin();
    if (lan && lan.clearPendingShares) {
      try { await lan.clearPendingShares(); } catch (e) { /* ignoré */ }
    }
    pendingShareItems = [];
    pendingSharePaths = [];
    renderShareBanner();
    $('usb-share-drop').hidden = true;
  });

  // ---- Explorateur USB : état, tri, sélection --------------------------------------------

  function clearSelection() {
    selectMode = false;
    selectedMap = {};
    $('usb-select-toggle').classList.remove('active');
    $('usb-select-toggle').textContent = 'Sélectionner';
    $('usb-select-bar').hidden = true;
    $('usb-explorer').classList.remove('has-select-bar');
  }

  function setExplorerOpen(open) {
    usbExplorerOpen = open;
    $('home').hidden = open;
    $('usb-explorer').hidden = !open;
    if (open) window.scrollTo(0, 0);
    renderHomeState();
  }

  function minimizeExplorer() {
    closePreview();
    closeActionModal();
    closePcImportModal();
    userMinimizedUsb = true;
    setExplorerOpen(false);
  }

  async function resumeExplorer() {
    if (usbMode === null) return;
    userMinimizedUsb = false;
    setExplorerOpen(true);
    await refreshUsb();
  }

  function resetUsbUi() {
    stopProgress();
    hideLoading();
    clearSelection();
    closeActionModal();
    closePcImportModal();
    usbMode = null;
    usbTreeUri = null;
    usbCurrentUri = null;
    usbCurrentName = 'Racine';
    usbStack = [];
    usbWritable = false;
    usbWriteNotice = '';
    usbDriveMeta = { deviceName: '', title: '', type: '', size: -1, free: -1 };
    usbItems = [];
    usbFilter = '';
    $('usb-search').value = '';
    $('usb-search-clear').hidden = true;
    $('usb-mkdir-form').hidden = true;
    $('usb-mkdir-name').value = '';
    $('usb-devices').textContent = '';
    $('usb-devices-wrap').hidden = true;
    $('usb-volumes').textContent = '';
    $('usb-volumes-wrap').hidden = true;
    $('usb-list').textContent = '';
    $('usb-empty').hidden = true;
    $('usb-rw-note').hidden = true;
    $('usb-share-drop').hidden = true;
    showToast('');
    setExplorerOpen(false);
  }

  function renderBreadcrumbs() {
    var nav = $('usb-breadcrumbs');
    nav.textContent = '';
    var trail = usbStack.concat([{ uri: usbCurrentUri, name: usbCurrentName, current: true }]);
    trail.forEach(function (node, idx) {
      if (idx > 0) {
        var sep = document.createElement('span');
        sep.className = 'crumb-sep';
        sep.textContent = '›';
        sep.setAttribute('aria-hidden', 'true');
        nav.appendChild(sep);
      }
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'crumb-btn' + (node.current ? ' current' : '');
      btn.textContent = node.name;
      if (node.current) {
        btn.setAttribute('aria-current', 'page');
      } else {
        btn.addEventListener('click', function () {
          clearSelection();
          usbCurrentUri = node.uri;
          usbCurrentName = node.name;
          usbStack = usbStack.slice(0, idx);
          refreshUsb();
        });
      }
      nav.appendChild(btn);
    });
    nav.scrollLeft = nav.scrollWidth;
  }

  function updateExplorerHeader() {
    var atRoot = usbStack.length === 0;
    $('usb-up').hidden = atRoot;
    $('usb-root-mark').hidden = !atRoot;
    $('usb-folder-title').textContent = usbCurrentName || 'Support USB';

    var subParts = [];
    if (usbDriveMeta.deviceName) subParts.push(usbDriveMeta.deviceName);
    if (usbDriveMeta.type) subParts.push(usbDriveMeta.type);
    else if (usbMode === 'saf') subParts.push('Android SAF');
    $('usb-drive-sub').textContent = subParts.join(' · ') || 'Support USB OTG';

    var hasCap = typeof usbDriveMeta.size === 'number' && usbDriveMeta.size > 0 && typeof usbDriveMeta.free === 'number' && usbDriveMeta.free >= 0;
    $('usb-capacity-wrap').hidden = !hasCap;
    if (hasCap) {
      var used = Math.max(0, usbDriveMeta.size - usbDriveMeta.free);
      var pct = Math.min(100, Math.max(2, Math.round((used * 100) / usbDriveMeta.size)));
      $('usb-capacity-free').textContent = formatBytes(usbDriveMeta.free) + ' libres';
      $('usb-capacity-total').textContent = 'sur ' + formatBytes(usbDriveMeta.size);
      $('usb-capacity-bar').style.width = pct + '%';
    }

    var metaParts = [];
    if (usbDriveMeta.type) metaParts.push(usbDriveMeta.type);
    else if (usbMode === 'saf') metaParts.push('SAF');
    metaParts.push(usbItems.length + ' élément' + (usbItems.length > 1 ? 's' : ''));
    metaParts.push(usbWritable ? 'Lecture et écriture' : 'Lecture seule');
    $('usb-drive-meta').textContent = metaParts.join(' · ');

    $('usb-open-pc').hidden = !pairedPc.paired;
    $('usb-write-bar').hidden = !usbWritable;
    $('usb-from-pc').hidden = !(usbWritable && pairedPc.paired);
    $('usb-readonly-bar').hidden = usbWritable;
    $('usb-try-saf').hidden = usbWritable || usbMode !== 'direct';
    $('usb-ro-open-pc').hidden = usbWritable || !pairedPc.paired;
    if (!usbWritable) $('usb-mkdir-form').hidden = true;

    if (usbWritable && pendingSharePaths.length > 0) {
      $('usb-share-drop-title').textContent = pendingSharePaths.length + ' fichier' + (pendingSharePaths.length > 1 ? 's' : '') + ' partagé' + (pendingSharePaths.length > 1 ? 's' : '') + ' prêt' + (pendingSharePaths.length > 1 ? 's' : '');
      $('usb-share-drop').hidden = false;
    } else {
      $('usb-share-drop').hidden = true;
    }

    var noteEl = $('usb-rw-note');
    if (usbWriteNotice && !usbWritable) {
      noteEl.textContent = usbWriteNotice;
      noteEl.hidden = false;
    } else {
      noteEl.textContent = '';
      noteEl.hidden = true;
    }

    renderBreadcrumbs();
  }

  function getVisibleSortedItems() {
    var q = usbFilter.trim().toLowerCase();
    var filtered = q ? usbItems.filter(function (item) {
      return (item.name || '').toLowerCase().indexOf(q) !== -1;
    }) : usbItems.slice();

    filtered.sort(function (a, b) {
      if (!!a.directory !== !!b.directory) return a.directory ? -1 : 1;
      if (usbSortMode === 'size' && !a.directory) {
        var diff = (b.size || 0) - (a.size || 0);
        if (diff !== 0) return diff;
      } else if (usbSortMode === 'type' && !a.directory) {
        var ea = fileExtension(a.name);
        var eb = fileExtension(b.name);
        if (ea !== eb) return ea.localeCompare(eb);
      }
      return (a.name || '').localeCompare(b.name || '', 'fr', { numeric: true, sensitivity: 'base' });
    });
    return filtered;
  }

  function selectedItemsList() {
    return Object.keys(selectedMap).map(function (k) { return selectedMap[k]; }).filter(Boolean);
  }

  function updateSelectBar() {
    if (!selectMode) {
      $('usb-select-bar').hidden = true;
      $('usb-explorer').classList.remove('has-select-bar');
      return;
    }
    var visible = getVisibleSortedItems();
    var sel = selectedItemsList();
    $('usb-select-bar').hidden = false;
    $('usb-explorer').classList.add('has-select-bar');
    $('usb-select-count').textContent = sel.length + ' sélectionné' + (sel.length > 1 ? 's' : '');
    var allSelected = visible.length > 0 && visible.every(function (it) { return !!selectedMap[it.uri]; });
    $('usb-select-all').textContent = allSelected ? 'Tout décocher' : 'Tout cocher';

    $('usb-batch-copy').disabled = sel.length === 0;
    $('usb-batch-pc').hidden = !pairedPc.paired;
    $('usb-batch-pc').disabled = sel.length === 0 || !pairedPc.paired;
    $('usb-batch-delete').hidden = !usbWritable;
    $('usb-batch-delete').disabled = sel.length === 0 || !usbWritable;
  }

  async function loadThumbnails(jobs, seq) {
    var plugin = directPlugin();
    if (!plugin || typeof plugin.thumbnail !== 'function') return;
    for (var i = 0; i < jobs.length; i++) {
      if (seq !== renderSeq || !usbExplorerOpen || usbMode !== 'direct') return;
      var job = jobs[i];
      try {
        var res = await plugin.thumbnail({ token: job.token });
        if (seq !== renderSeq) return;
        if (res && res.dataUrl && job.slot && job.slot.parentNode) {
          var img = document.createElement('img');
          img.className = 'file-thumb';
          img.src = res.dataUrl;
          img.alt = '';
          job.slot.parentNode.replaceChild(img, job.slot);
        }
      } catch (e) { /* vignette facultative */ }
    }
  }

  function renderUsb(items) {
    renderSeq++;
    var mySeq = renderSeq;
    var ul = $('usb-list');
    ul.textContent = '';
    var visible = getVisibleSortedItems();
    var thumbJobs = [];

    visible.forEach(function (item) {
      var li = document.createElement('li');
      var isSelected = selectMode && !!selectedMap[item.uri];
      li.className = 'file-row' + (item.directory ? ' is-dir' : ' is-file') + (isSelected ? ' selected' : '');

      if (selectMode) {
        var checkWrap = document.createElement('div');
        checkWrap.className = 'row-check';
        var box = document.createElement('div');
        box.className = 'row-check-box';
        if (isSelected) {
          box.appendChild(svgIcon([['polyline', { points: '20 6 9 17 4 12' }]], 14));
        }
        checkWrap.appendChild(box);
        li.appendChild(checkWrap);
      }

      var ext = item.directory ? '' : fileExtension(item.name);
      var iconBox = makeEntryIcon(item.directory, ext);
      li.appendChild(iconBox);
      if (isThumbEligible(item, ext) && thumbJobs.length < 36) {
        thumbJobs.push({ token: item.uri, slot: iconBox });
      }

      var info = document.createElement('div');
      info.className = 'file-info';
      var title = document.createElement('span');
      title.className = 'file-name';
      title.textContent = item.name;
      var meta = document.createElement('span');
      meta.className = 'file-meta tabular';
      if (item.directory) {
        meta.textContent = 'Dossier';
      } else {
        var parts = [formatBytes(item.size)];
        if (ext) parts.push(ext);
        meta.textContent = parts.join(' · ');
      }
      info.appendChild(title);
      info.appendChild(meta);
      li.appendChild(info);

      li.setAttribute('role', 'button');
      li.tabIndex = 0;

      if (selectMode) {
        var toggleRow = function () {
          if (selectedMap[item.uri]) delete selectedMap[item.uri];
          else selectedMap[item.uri] = item;
          renderUsb(usbItems);
        };
        li.addEventListener('click', toggleRow);
        li.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggleRow(); }
        });
      } else {
        if (item.directory) {
          var dirCopy = document.createElement('button');
          dirCopy.type = 'button';
          dirCopy.className = 'btn-folder-copy';
          dirCopy.setAttribute('aria-label', 'Copier le dossier ' + item.name + ' vers le téléphone');
          dirCopy.appendChild(svgIcon([
            ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
            ['polyline', { points: '7 10 12 15 17 10' }],
            ['line', { x1: '12', y1: '15', x2: '12', y2: '3' }],
          ], 16));
          dirCopy.addEventListener('click', function (ev) {
            ev.stopPropagation();
            downloadUsbFolder(item);
          });
          li.appendChild(dirCopy);
        } else {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn-download';
          btn.setAttribute('aria-label', 'Copier ' + item.name + ' vers le téléphone');
          btn.appendChild(svgIcon([
            ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
            ['polyline', { points: '7 10 12 15 17 10' }],
            ['line', { x1: '12', y1: '15', x2: '12', y2: '3' }],
          ], 16));
          var lbl = document.createElement('span');
          lbl.textContent = 'Copier';
          btn.appendChild(lbl);
          btn.addEventListener('click', function (ev) {
            ev.stopPropagation();
            downloadUsbFile(item);
          });
          li.appendChild(btn);
        }

        var menuBtn = document.createElement('button');
        menuBtn.type = 'button';
        menuBtn.className = 'row-menu-btn';
        menuBtn.setAttribute('aria-label', 'Plus d\u2019actions pour ' + item.name);
        menuBtn.appendChild(svgIcon([
          ['circle', { cx: '12', cy: '5', r: '1.2' }],
          ['circle', { cx: '12', cy: '12', r: '1.2' }],
          ['circle', { cx: '12', cy: '19', r: '1.2' }],
        ], 18));
        menuBtn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          openItemActionSheet(item);
        });
        li.appendChild(menuBtn);

        if (item.directory) {
          var chev = document.createElement('span');
          chev.className = 'dir-chevron';
          chev.setAttribute('aria-hidden', 'true');
          chev.appendChild(svgIcon([['polyline', { points: '9 18 15 12 9 6' }]], 18));
          li.appendChild(chev);
          li.addEventListener('click', function () { openFolder(item); });
          li.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openFolder(item); }
          });
        } else {
          li.addEventListener('click', function () { previewUsbFile(item); });
          li.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); previewUsbFile(item); }
          });
        }
      }

      ul.appendChild(li);
    });

    var emptyEl = $('usb-empty');
    if (!visible.length) {
      $('usb-empty-text').textContent = usbFilter.trim()
        ? 'Aucun élément ne correspond à « ' + usbFilter.trim() + ' ».'
        : 'Ce dossier est vide.';
      emptyEl.hidden = false;
    } else {
      emptyEl.hidden = true;
    }

    updateSelectBar();
    if (thumbJobs.length && !selectMode) loadThumbnails(thumbJobs, mySeq);
  }

  async function openFolder(item) {
    clearSelection();
    usbStack.push({ uri: usbCurrentUri, name: usbCurrentName });
    usbCurrentUri = item.uri;
    usbCurrentName = item.name;
    usbFilter = '';
    $('usb-search').value = '';
    $('usb-search-clear').hidden = true;
    await refreshUsb();
  }

  async function downloadUsbFile(item) {
    var plugin = activePlugin();
    if (!plugin) return;
    showToast('');
    try {
      watchProgress(item.name);
      var result;
      try {
        result = usbMode === 'direct'
          ? await plugin.copyToDownloads({ token: item.uri, name: item.name })
          : await plugin.copyToDownloads({ uri: item.uri, name: item.name });
      } finally {
        stopProgress();
      }
      showToast('Enregistré : ' + (result.name || item.name) + ' (Téléchargements/TRANSFERT)', false);
      refreshPhoneFolderCount();
    } catch (e) {
      showToast(e && e.message ? e.message : 'Copie annulée ou impossible.', true);
    }
  }

  async function downloadUsbFolder(item) {
    var plugin = activePlugin();
    if (!plugin || !plugin.copyFolderToDownloads) return;
    showToast('');
    try {
      watchProgress('Dossier ' + item.name);
      var result;
      try {
        result = usbMode === 'direct'
          ? await plugin.copyFolderToDownloads({ token: item.uri, name: item.name })
          : await plugin.copyFolderToDownloads({ uri: item.uri, name: item.name });
      } finally {
        stopProgress();
      }
      var count = typeof result.files === 'number' ? result.files : 0;
      showToast('Dossier enregistré : ' + (result.name || item.name) + ' (' + count + ' fichier' + (count > 1 ? 's' : '') + ' dans Téléchargements/TRANSFERT)', false);
      refreshPhoneFolderCount();
    } catch (e) {
      showToast(e && e.message ? e.message : 'Copie du dossier impossible.', true);
    }
  }

  async function copySelectedToPhone(items) {
    var plugin = activePlugin();
    if (!plugin || !items.length || !plugin.copyEntriesToDownloads) return;
    showToast('');
    try {
      watchProgress(items.length + ' élément(s)…');
      var res;
      try {
        res = usbMode === 'direct'
          ? await plugin.copyEntriesToDownloads({ tokens: items.map(function (i) { return i.uri; }) })
          : await plugin.copyEntriesToDownloads({
              uris: items.map(function (i) { return i.uri; }),
              names: items.map(function (i) { return i.name; }),
              dirs: items.map(function (i) { return !!i.directory; }),
            });
      } finally {
        stopProgress();
      }
      clearSelection();
      renderUsb(usbItems);
      var count = (res && res.files) || items.length;
      showToast(count + ' fichier' + (count > 1 ? 's' : '') + ' copié' + (count > 1 ? 's' : '') + ' dans Téléchargements/TRANSFERT', false);
      refreshPhoneFolderCount();
    } catch (e) {
      showToast(e && e.message ? e.message : 'Copie multiple impossible.', true);
    }
  }

  async function sendItemsToPc(items) {
    var plugin = activePlugin();
    if (!plugin || !pairedPc.paired || !items.length || !plugin.sendEntriesToPc) return;
    showToast('');
    try {
      watchProgress('Envoi vers ' + pairedPc.computerName + '…');
      var res;
      try {
        res = usbMode === 'direct'
          ? await plugin.sendEntriesToPc({
              tokens: items.map(function (i) { return i.uri; }),
              origin: pairedPc.origin,
              deviceToken: pairedPc.token,
            })
          : await plugin.sendEntriesToPc({
              uris: items.map(function (i) { return i.uri; }),
              names: items.map(function (i) { return i.name; }),
              dirs: items.map(function (i) { return !!i.directory; }),
              origin: pairedPc.origin,
              deviceToken: pairedPc.token,
            });
      } finally {
        stopProgress();
      }
      clearSelection();
      renderUsb(usbItems);
      var count = (res && res.files) || items.length;
      showToast(count + ' fichier' + (count > 1 ? 's' : '') + ' envoyé' + (count > 1 ? 's' : '') + ' vers « ' + pairedPc.computerName + ' ».', false);
    } catch (e) {
      var msg = (e && e.message) || 'Envoi vers le PC impossible.';
      if (msg.indexOf('401') !== -1 || msg.indexOf('Session') !== -1) {
        var lan = lanPlugin();
        if (lan && lan.clearPairedPc) await lan.clearPairedPc().catch(function () {});
        await refreshPairedPc();
        updateExplorerHeader();
      }
      showToast(msg, true);
    }
  }

  // ---- Modale in-app (Menu ligne / Renommer / Supprimer) ----------------------------------

  var actionRenameTarget = null;
  var actionDeleteTargets = [];

  function closeActionModal() {
    $('usb-action-modal').hidden = true;
    $('usb-action-menu').hidden = true;
    $('usb-action-menu').textContent = '';
    $('usb-rename-form').hidden = true;
    $('usb-delete-confirm').hidden = true;
    actionRenameTarget = null;
    actionDeleteTargets = [];
  }

  function addSheetMenuButton(label, danger, onClick) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sheet-menu-btn' + (danger ? ' danger' : '');
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    $('usb-action-menu').appendChild(btn);
  }

  function openItemActionSheet(item) {
    closeActionModal();
    $('usb-action-title').textContent = item.name;
    $('usb-action-sub').textContent = item.directory ? 'Dossier' : formatBytes(item.size);
    var menu = $('usb-action-menu');
    menu.hidden = false;

    addSheetMenuButton(item.directory ? 'Ouvrir le dossier' : 'Lire / Aperçu', false, function () {
      closeActionModal();
      if (item.directory) openFolder(item);
      else previewUsbFile(item);
    });

    addSheetMenuButton('Copier vers le téléphone', false, function () {
      closeActionModal();
      if (item.directory) downloadUsbFolder(item);
      else downloadUsbFile(item);
    });

    if (pairedPc.paired) {
      addSheetMenuButton('Envoyer directement au PC (« ' + pairedPc.computerName + ' »)', false, function () {
        closeActionModal();
        sendItemsToPc([item]);
      });
    }

    if (usbWritable) {
      addSheetMenuButton('Renommer', false, function () {
        openRenameDialog(item);
      });
      addSheetMenuButton('Supprimer', true, function () {
        openDeleteConfirm([item]);
      });
    }

    $('usb-action-modal').hidden = false;
  }

  function openRenameDialog(item) {
    closeActionModal();
    actionRenameTarget = item;
    $('usb-action-title').textContent = 'Renommer';
    $('usb-action-sub').textContent = item.name;
    $('usb-rename-input').value = item.name || '';
    $('usb-rename-form').hidden = false;
    $('usb-action-modal').hidden = false;
    setTimeout(function () { $('usb-rename-input').focus(); }, 60);
  }

  function openDeleteConfirm(items) {
    closeActionModal();
    actionDeleteTargets = items.slice();
    $('usb-action-title').textContent = 'Confirmer la suppression';
    $('usb-action-sub').textContent = items.length === 1 ? items[0].name : items.length + ' éléments sélectionnés';
    $('usb-delete-msg').textContent = items.length === 1
      ? 'Supprimer définitivement « ' + items[0].name + ' » du support USB ?'
      : 'Supprimer définitivement ces ' + items.length + ' éléments (et leur contenu) du support USB ?';
    $('usb-delete-confirm').hidden = false;
    $('usb-action-modal').hidden = false;
  }

  $('usb-action-close').addEventListener('click', closeActionModal);
  $('usb-rename-cancel').addEventListener('click', closeActionModal);
  $('usb-delete-cancel').addEventListener('click', closeActionModal);
  $('usb-action-modal').addEventListener('click', function (ev) {
    if (ev.target === $('usb-action-modal')) closeActionModal();
  });

  $('usb-rename-form').addEventListener('submit', async function (ev) {
    ev.preventDefault();
    var item = actionRenameTarget;
    var newName = ($('usb-rename-input').value || '').trim();
    var plugin = activePlugin();
    if (!item || !newName || !plugin || !plugin.renameEntry) return;
    closeActionModal();
    try {
      if (usbMode === 'direct') {
        await plugin.renameEntry({ parentToken: usbCurrentUri || usbTreeUri, token: item.uri, name: newName });
      } else {
        await plugin.renameEntry({ uri: item.uri, name: newName });
      }
      await refreshUsb();
      showToast('Renommé en « ' + newName + ' ».', false);
    } catch (e) {
      showToast(e && e.message ? e.message : 'Renommage impossible.', true);
    }
  });

  $('usb-delete-go').addEventListener('click', async function () {
    var items = actionDeleteTargets.slice();
    var plugin = activePlugin();
    closeActionModal();
    if (!items.length || !plugin || !plugin.deleteEntries) return;
    try {
      if (usbMode === 'direct') {
        await plugin.deleteEntries({ parentToken: usbCurrentUri || usbTreeUri, tokens: items.map(function (i) { return i.uri; }) });
      } else {
        await plugin.deleteEntries({ uris: items.map(function (i) { return i.uri; }) });
      }
      clearSelection();
      await refreshUsb();
      showToast(items.length + ' élément' + (items.length > 1 ? 's' : '') + ' supprimé' + (items.length > 1 ? 's' : '') + '.', false);
    } catch (e) {
      showToast(e && e.message ? e.message : 'Suppression impossible.', true);
    }
  });

  // ---- Importer depuis le PC directement sur le support USB --------------------------------

  var pcTab = 'outbox';
  var pcCurrentRoot = null;
  var pcCurrentPath = '';

  function setPcImportStatus(text, isError) {
    var el = $('pc-import-status');
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'usb-alert';
      return;
    }
    el.textContent = text;
    el.className = 'usb-alert' + (isError ? ' error' : '');
    el.hidden = false;
  }

  function closePcImportModal() {
    $('pc-import-modal').hidden = true;
    $('pc-import-list').textContent = '';
    setPcImportStatus('');
  }

  async function pcApiGet(pathAndQuery) {
    var lan = lanPlugin();
    if (!lan || !lan.pcRequest) throw new Error('Passerelle LAN indisponible.');
    var res = await lan.pcRequest({ url: pairedPc.origin + pathAndQuery, method: 'GET', token: pairedPc.token });
    if (res.status === 401) throw new Error('Session PC expirée ou révoquée. Reconnectez le PC.');
    if (res.status < 200 || res.status >= 300) throw new Error('Erreur PC (HTTP ' + res.status + ')');
    return JSON.parse(res.body || '{}');
  }

  async function importFromPcToUsb(params) {
    var plugin = activePlugin();
    var current = usbCurrentUri || usbTreeUri;
    if (!plugin || !current || !plugin.downloadFromPcToUsb) return;
    closePcImportModal();
    showToast('');
    try {
      watchProgress('Téléchargement depuis le PC…');
      var res;
      try {
        if (usbMode === 'direct') {
          res = await plugin.downloadFromPcToUsb({
            targetToken: current,
            origin: pairedPc.origin,
            deviceToken: pairedPc.token,
            source: params.source,
            root: params.root || '',
            path: params.path || '',
            id: params.id || '',
          });
        } else {
          res = await plugin.downloadFromPcToUsb({
            uri: current,
            origin: pairedPc.origin,
            deviceToken: pairedPc.token,
            source: params.source,
            root: params.root || '',
            path: params.path || '',
            id: params.id || '',
          });
        }
      } finally {
        stopProgress();
      }
      await refreshUsb();
      showToast('Enregistré sur la clé USB : ' + ((res && res.name) || 'fichier'), false);
    } catch (e) {
      showToast(e && e.message ? e.message : 'Échec du téléchargement PC vers USB.', true);
    }
  }

  async function loadPcImportView() {
    var ul = $('pc-import-list');
    ul.textContent = '';
    setPcImportStatus('Chargement depuis ' + pairedPc.computerName + '…', false);
    $('pc-import-nav').hidden = pcTab !== 'files' || !pcCurrentRoot;
    if (pcCurrentRoot) {
      $('pc-import-path').textContent = pcCurrentRoot.label + (pcCurrentPath ? ' / ' + pcCurrentPath : '');
    }

    try {
      if (pcTab === 'outbox') {
        var outbox = await pcApiGet('/api/device/outbox');
        var items = Array.isArray(outbox.items) ? outbox.items : [];
        if (!items.length) {
          setPcImportStatus('Aucun fichier envoyé dans « Reçus » sur le PC.', false);
          return;
        }
        setPcImportStatus('');
        items.forEach(function (item) {
          var li = document.createElement('li');
          var main = document.createElement('div');
          main.className = 'row-main';
          var t = document.createElement('span');
          t.className = 'row-title';
          t.textContent = item.name;
          var s = document.createElement('span');
          s.className = 'row-sub tabular';
          s.textContent = formatBytes(item.size);
          main.appendChild(t);
          main.appendChild(s);
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn-row-open';
          btn.textContent = 'Sur USB';
          btn.addEventListener('click', function () {
            importFromPcToUsb({ source: 'outbox', id: item.id });
          });
          li.appendChild(main);
          li.appendChild(btn);
          ul.appendChild(li);
        });
      } else if (!pcCurrentRoot) {
        var roots = await pcApiGet('/api/device/roots');
        var list = Array.isArray(roots.items) ? roots.items : [];
        if (!list.length) {
          setPcImportStatus('Aucun dossier partagé configuré sur le PC.', false);
          return;
        }
        setPcImportStatus('');
        list.forEach(function (root) {
          var li = document.createElement('li');
          var main = document.createElement('div');
          main.className = 'row-main';
          var t = document.createElement('span');
          t.className = 'row-title';
          t.textContent = root.label;
          var s = document.createElement('span');
          s.className = 'row-sub';
          s.textContent = 'Dossier partagé PC';
          main.appendChild(t);
          main.appendChild(s);
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn-row-open';
          btn.textContent = 'Ouvrir';
          btn.addEventListener('click', function () {
            pcCurrentRoot = root;
            pcCurrentPath = '';
            loadPcImportView();
          });
          li.appendChild(main);
          li.appendChild(btn);
          ul.appendChild(li);
        });
      } else {
        var q = '/api/device/files?root=' + encodeURIComponent(pcCurrentRoot.id) + '&path=' + encodeURIComponent(pcCurrentPath);
        var data = await pcApiGet(q);
        var entries = Array.isArray(data.entries) ? data.entries : [];
        if (!entries.length) {
          setPcImportStatus('Ce dossier PC est vide.', false);
          return;
        }
        setPcImportStatus('');
        entries.forEach(function (entry) {
          var li = document.createElement('li');
          var main = document.createElement('div');
          main.className = 'row-main';
          var t = document.createElement('span');
          t.className = 'row-title';
          t.textContent = entry.name;
          var s = document.createElement('span');
          s.className = 'row-sub tabular';
          s.textContent = entry.type === 'dir' ? 'Dossier' : formatBytes(entry.size);
          main.appendChild(t);
          main.appendChild(s);
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn-row-open';
          btn.textContent = entry.type === 'dir' ? 'Ouvrir' : 'Sur USB';
          btn.addEventListener('click', function () {
            var nextPath = pcCurrentPath ? pcCurrentPath + '/' + entry.name : entry.name;
            if (entry.type === 'dir') {
              pcCurrentPath = nextPath;
              loadPcImportView();
            } else {
              importFromPcToUsb({ source: 'folder', root: pcCurrentRoot.id, path: nextPath });
            }
          });
          li.appendChild(main);
          li.appendChild(btn);
          ul.appendChild(li);
        });
      }
    } catch (e) {
      setPcImportStatus(e && e.message ? e.message : 'PC inaccessible.', true);
    }
  }

  function openPcImportModal() {
    if (!pairedPc.paired) return;
    pcTab = 'outbox';
    pcCurrentRoot = null;
    pcCurrentPath = '';
    document.querySelectorAll('#pc-import-modal [data-pc-tab]').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-pc-tab') === pcTab);
    });
    $('pc-import-sub').textContent = pairedPc.computerName + ' · ' + pairedPc.origin;
    $('pc-import-modal').hidden = false;
    loadPcImportView();
  }

  $('usb-from-pc').addEventListener('click', openPcImportModal);
  $('pc-import-close').addEventListener('click', closePcImportModal);
  $('pc-import-modal').addEventListener('click', function (ev) {
    if (ev.target === $('pc-import-modal')) closePcImportModal();
  });
  $('pc-import-back').addEventListener('click', function () {
    if (!pcCurrentPath) {
      pcCurrentRoot = null;
    } else {
      var parts = pcCurrentPath.split('/');
      parts.pop();
      pcCurrentPath = parts.join('/');
    }
    loadPcImportView();
  });
  document.querySelectorAll('#pc-import-modal [data-pc-tab]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      pcTab = btn.getAttribute('data-pc-tab') || 'outbox';
      pcCurrentRoot = null;
      pcCurrentPath = '';
      document.querySelectorAll('#pc-import-modal [data-pc-tab]').forEach(function (b) {
        b.classList.toggle('active', b === btn);
      });
      loadPcImportView();
    });
  });

  // ---- Aperçu instantané (streaming Range 127.0.0.1 + cache sur demande) -----------------

  var activePreview = null;

  function closePreview() {
    var modal = $('usb-preview-modal');
    if (modal.hidden) return;
    modal.hidden = true;
    $('usb-preview-stage').textContent = '';
    activePreview = null;
    if (usbMode === 'direct' && directPlugin() && directPlugin().clearPreviewCache) {
      directPlugin().clearPreviewCache().catch(function () {});
    }
  }

  function fileUrlForWebView(filePath) {
    if (window.Capacitor && typeof window.Capacitor.convertFileSrc === 'function') {
      return window.Capacitor.convertFileSrc(filePath);
    }
    return 'file://' + filePath;
  }

  function isInlinePreviewMime(mime, ext) {
    if (!mime) return false;
    if (mime.indexOf('image/') === 0) return /^(JPG|JPEG|PNG|WEBP|GIF|BMP)$/.test(ext) || mime !== 'image/heic';
    if (mime === 'video/mp4' || mime === 'video/webm' || mime === 'video/quicktime' || mime === 'video/3gpp') return true;
    if (mime.indexOf('audio/') === 0) return true;
    if (mime.indexOf('text/') === 0 || mime === 'application/json') return true;
    return false;
  }

  async function previewUsbFile(item) {
    var plugin = activePlugin();
    if (!plugin || !plugin.previewFile) return;
    showToast('');
    var ext = fileExtension(item.name);
    var streamableDirect = usbMode === 'direct'
      && typeof plugin.startPreviewStream === 'function'
      && /^(MP4|WEBM|MOV|3GP|M4V|MP3|M4A|WAV|OGG|FLAC)$/.test(ext);

    try {
      if (streamableDirect) {
        var streamRes = await plugin.startPreviewStream({ token: item.uri });
        activePreview = {
          name: streamRes.name || item.name,
          mimeType: streamRes.mimeType || 'video/mp4',
          streamUrl: streamRes.streamUrl,
          isStream: true,
          usbItem: item,
        };
        var stageStream = $('usb-preview-stage');
        stageStream.textContent = '';
        $('usb-preview-title').textContent = activePreview.name;
        $('usb-preview-sub').textContent = 'Lecture directe USB (sans copie)';
        if (activePreview.mimeType.indexOf('audio/') === 0) {
          var sAudio = document.createElement('audio');
          sAudio.src = streamRes.streamUrl;
          sAudio.controls = true;
          sAudio.autoplay = true;
          stageStream.appendChild(sAudio);
        } else {
          var sVideo = document.createElement('video');
          sVideo.src = streamRes.streamUrl;
          sVideo.controls = true;
          sVideo.autoplay = true;
          sVideo.playsInline = true;
          stageStream.appendChild(sVideo);
        }
        $('usb-preview-modal').hidden = false;
        return;
      }

      watchProgress('Ouverture de ' + item.name + '…');
      var res;
      try {
        res = usbMode === 'direct'
          ? await plugin.previewFile({ token: item.uri, name: item.name })
          : await plugin.previewFile({ uri: item.uri, name: item.name });
      } finally {
        stopProgress();
      }
      var resExt = fileExtension(res.name || item.name);
      var mime = res.mimeType || 'application/octet-stream';
      activePreview = res;

      if (!isInlinePreviewMime(mime, resExt) || (item.size && item.size > 400 * 1024 * 1024 && mime.indexOf('video/') === 0)) {
        await plugin.openExternal({ contentUri: res.contentUri, mimeType: mime });
        return;
      }

      var stage = $('usb-preview-stage');
      stage.textContent = '';
      $('usb-preview-title').textContent = res.name || item.name;
      $('usb-preview-sub').textContent = 'Lecture temporaire (non copié)';
      var srcUrl = fileUrlForWebView(res.filePath);

      if (mime.indexOf('image/') === 0) {
        var img = document.createElement('img');
        img.src = srcUrl;
        img.alt = res.name || item.name;
        stage.appendChild(img);
      } else if (mime.indexOf('video/') === 0) {
        var video = document.createElement('video');
        video.src = srcUrl;
        video.controls = true;
        video.autoplay = true;
        video.playsInline = true;
        stage.appendChild(video);
      } else if (mime.indexOf('audio/') === 0) {
        var audio = document.createElement('audio');
        audio.src = srcUrl;
        audio.controls = true;
        audio.autoplay = true;
        stage.appendChild(audio);
      } else {
        var textRes = await fetch(srcUrl);
        var txt = await textRes.text();
        var pre = document.createElement('pre');
        pre.className = 'preview-text';
        pre.textContent = txt.slice(0, 200000);
        stage.appendChild(pre);
      }
      $('usb-preview-modal').hidden = false;
    } catch (e) {
      showToast(e && e.message ? e.message : 'Ouverture impossible.', true);
    }
  }

  async function refreshUsb() {
    var plugin = activePlugin();
    if (!plugin) {
      setEntryAlert('La lecture USB nécessite l\u2019application Android installée (APK), pas le navigateur web.', 'error');
      return;
    }
    await refreshPairedPc();
    try {
      var current = usbCurrentUri || usbTreeUri;
      var result = await (usbMode === 'direct' ? plugin.list({ token: current }) : plugin.list({ uri: current }));
      if (typeof result.writable === 'boolean') usbWritable = result.writable;
      if (typeof result.writeNotice === 'string') usbWriteNotice = result.writeNotice;
      if (typeof result.type === 'string' && result.type) usbDriveMeta.type = result.type;
      if (usbStack.length === 0) {
        usbCurrentName = result.name || usbDriveMeta.title || 'Racine';
      } else if (result.name) {
        usbCurrentName = result.name;
      }
      usbItems = result.items || [];
      setExplorerOpen(true);
      updateExplorerHeader();
      renderUsb(usbItems);
    } catch (e) {
      if (usbExplorerOpen) {
        showToast('Impossible de lire ce dossier : ' + (e.message || e), true);
      } else {
        setEntryAlert('Impossible de lire ce support : ' + (e.message || e), 'error');
      }
    }
  }

  function renderVolumes(volumes) {
    var wrap = $('usb-volumes-wrap');
    var ul = $('usb-volumes');
    ul.textContent = '';
    wrap.hidden = volumes.length === 0;
    volumes.forEach(function (v) {
      var li = document.createElement('li');
      var body = document.createElement('div');
      body.className = 'volume-row-body';
      var title = document.createElement('span');
      title.className = 'row-title';
      title.textContent = v.title;

      var details = [];
      if (v.type) details.push(v.type);
      details.push(v.writable ? 'Lecture/écriture' : 'Lecture seule');
      if (typeof v.free === 'number' && v.free >= 0) details.push(formatBytes(v.free) + ' libres');
      var sub = document.createElement('span');
      sub.className = 'row-sub tabular';
      sub.textContent = details.join(' · ');

      body.appendChild(title);
      body.appendChild(sub);

      if (typeof v.size === 'number' && v.size > 0 && typeof v.free === 'number' && v.free >= 0) {
        var barWrap = document.createElement('div');
        barWrap.className = 'volume-mini-bar';
        var fill = document.createElement('div');
        var usedPct = Math.min(100, Math.max(3, Math.round(((v.size - v.free) * 100) / v.size)));
        fill.style.width = usedPct + '%';
        barWrap.appendChild(fill);
        body.appendChild(barWrap);
      }

      var open = document.createElement('button');
      open.type = 'button';
      open.className = 'btn-row-open';
      open.textContent = 'Ouvrir';
      open.addEventListener('click', function () { selectVolume(v); });

      li.appendChild(body);
      li.appendChild(open);
      ul.appendChild(li);
    });
  }

  async function selectVolume(v) {
    usbTreeUri = 'v' + v.index;
    usbCurrentUri = usbTreeUri;
    usbCurrentName = v.label || v.title || 'Racine';
    usbStack = [];
    usbWritable = !!v.writable;
    usbWriteNotice = v.writeNotice || '';
    usbDriveMeta.title = v.title || '';
    usbDriveMeta.type = v.type || '';
    usbDriveMeta.size = typeof v.size === 'number' ? v.size : -1;
    usbDriveMeta.free = typeof v.free === 'number' ? v.free : -1;
    $('usb-volumes').textContent = '';
    $('usb-volumes-wrap').hidden = true;
    await refreshUsb();
  }

  var usbOpening = false;

  async function openDirectDevice(dev) {
    var plugin = directPlugin();
    if (!plugin || usbOpening) return;
    usbOpening = true;
    $('usb-devices').textContent = '';
    $('usb-devices-wrap').hidden = true;
    $('usb-volumes').textContent = '';
    $('usb-volumes-wrap').hidden = true;
    setEntryAlert('');
    showLoading(
      dev.name || 'Support USB',
      dev.permission ? 'Initialisation du support (jusqu\u2019à 40 s pour un disque dur)…' : 'Acceptez la demande d\u2019accès Android…'
    );
    var poll = setInterval(async function () {
      try {
        var st = await plugin.status();
        if (st && st.phase) $('usb-loading-phase').textContent = st.phase;
      } catch (e) { /* ignoré */ }
    }, 650);
    try {
      var opened;
      try { opened = await plugin.open({ id: dev.id }); } finally {
        clearInterval(poll);
        hideLoading();
      }
      usbMode = 'direct';
      usbDriveMeta.deviceName = dev.name || '';
      if (!opened.volumes || !opened.volumes.length) {
        setEntryAlert('Support détecté (' + formatBytes(opened.capacity || 0) + ') mais aucun volume lisible. ' + (opened.notes || []).join(' '), 'error');
        return;
      }
      if (opened.volumes.length === 1) {
        await selectVolume(opened.volumes[0]);
      } else {
        setEntryAlert('Plusieurs partitions détectées : sélectionnez celle à ouvrir.');
        renderVolumes(opened.volumes);
      }
    } catch (e) {
      setEntryAlert(e && e.message ? e.message : 'Connexion impossible.', 'error');
    } finally {
      usbOpening = false;
    }
  }

  function renderDevices(devices) {
    var wrap = $('usb-devices-wrap');
    var ul = $('usb-devices');
    ul.textContent = '';
    wrap.hidden = devices.length === 0;
    devices.forEach(function (dev) {
      var li = document.createElement('li');
      var info = document.createElement('div');
      info.className = 'row-main';
      var title = document.createElement('span');
      title.className = 'row-title';
      title.textContent = dev.name;
      var sub = document.createElement('span');
      sub.className = 'row-sub';
      sub.textContent = dev.permission ? 'Accès autorisé · Prêt' : 'Autorisation USB requise';
      info.appendChild(title);
      info.appendChild(sub);

      var open = document.createElement('button');
      open.type = 'button';
      open.className = 'btn-row-open';
      open.textContent = 'Connecter';
      open.addEventListener('click', function () { openDirectDevice(dev); });

      li.appendChild(info);
      li.appendChild(open);
      ul.appendChild(li);
    });
  }

  $('usb-direct').addEventListener('click', async function () {
    var plugin = directPlugin();
    if (!plugin) {
      setEntryAlert('Fonction disponible uniquement dans l\u2019APK Android avec OTG.', 'error');
      return;
    }
    resetUsbUi();
    setEntryAlert('');
    showLoading('Recherche USB OTG…', 'Détection des périphériques branchés');
    try {
      var scan = await plugin.scan();
      hideLoading();
      if (!scan.devices || !scan.devices.length) {
        var other = scan.others && scan.others.length ? ' Périphérique(s) détecté(s) hors stockage : ' + scan.others.join(', ') + '.' : '';
        setEntryAlert('Aucun support détecté.' + other + ' Vérifiez l\u2019adaptateur OTG et le câble. Un disque dur mécanique nécessite souvent une alimentation externe.', 'error');
        return;
      }
      if (scan.devices.length === 1) {
        await openDirectDevice(scan.devices[0]);
      } else {
        setEntryAlert('Plusieurs supports détectés : choisissez celui à explorer.');
        renderDevices(scan.devices);
      }
    } catch (e) {
      hideLoading();
      setEntryAlert(e && e.message ? e.message : 'Erreur USB.', 'error');
    }
  });

  $('usb-connect').addEventListener('click', async function () {
    var plugin = usbPlugin();
    if (!plugin) {
      setEntryAlert('Fonction disponible uniquement dans l\u2019APK Android avec OTG.', 'error');
      return;
    }
    userMinimizedUsb = false;
    userEjected = false;
    setEntryAlert('');
    try {
      var result = await plugin.pickUsb();
      resetUsbUi();
      usbMode = 'saf';
      usbTreeUri = result.uri;
      usbCurrentUri = result.uri;
      usbCurrentName = 'Support USB';
      usbStack = [];
      usbDriveMeta = { deviceName: 'Sélecteur Android', title: 'Support USB', type: 'SAF', size: -1, free: -1 };
      await refreshUsb();
    } catch (e) {
      setEntryAlert('Sélection annulée ou impossible : ' + (e.message || e) + ' — si le disque n\u2019apparaît pas, utilisez « Ouvrir le support USB ».', 'error');
    }
  });

  $('usb-up').addEventListener('click', async function () {
    if (usbStack.length) {
      clearSelection();
      var prev = usbStack.pop();
      usbCurrentUri = prev.uri;
      usbCurrentName = prev.name;
      usbFilter = '';
      $('usb-search').value = '';
      $('usb-search-clear').hidden = true;
      await refreshUsb();
    }
  });

  $('usb-search').addEventListener('input', function () {
    usbFilter = $('usb-search').value || '';
    $('usb-search-clear').hidden = !usbFilter;
    renderUsb(usbItems);
  });

  $('usb-search-clear').addEventListener('click', function () {
    usbFilter = '';
    $('usb-search').value = '';
    $('usb-search-clear').hidden = true;
    renderUsb(usbItems);
    $('usb-search').focus();
  });

  document.querySelectorAll('.toolbar-row [data-sort]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      usbSortMode = btn.getAttribute('data-sort') || 'name';
      document.querySelectorAll('.toolbar-row [data-sort]').forEach(function (b) {
        b.classList.toggle('active', b === btn);
      });
      renderUsb(usbItems);
    });
  });

  $('usb-select-toggle').addEventListener('click', function () {
    selectMode = !selectMode;
    selectedMap = {};
    $('usb-select-toggle').classList.toggle('active', selectMode);
    $('usb-select-toggle').textContent = selectMode ? 'Terminer' : 'Sélectionner';
    renderUsb(usbItems);
  });

  $('usb-select-all').addEventListener('click', function () {
    var visible = getVisibleSortedItems();
    var allSelected = visible.length > 0 && visible.every(function (it) { return !!selectedMap[it.uri]; });
    if (allSelected) {
      selectedMap = {};
    } else {
      visible.forEach(function (it) { selectedMap[it.uri] = it; });
    }
    renderUsb(usbItems);
  });

  $('usb-batch-copy').addEventListener('click', function () {
    copySelectedToPhone(selectedItemsList());
  });
  $('usb-batch-pc').addEventListener('click', function () {
    sendItemsToPc(selectedItemsList());
  });
  $('usb-batch-delete').addEventListener('click', function () {
    var sel = selectedItemsList();
    if (sel.length) openDeleteConfirm(sel);
  });

  $('usb-mkdir').addEventListener('click', function () {
    if (!usbWritable) return;
    $('usb-mkdir-form').hidden = false;
    $('usb-mkdir-name').value = '';
    $('usb-mkdir-name').focus();
  });

  $('usb-mkdir-cancel').addEventListener('click', function () {
    $('usb-mkdir-form').hidden = true;
    $('usb-mkdir-name').value = '';
  });

  $('usb-mkdir-form').addEventListener('submit', async function (event) {
    event.preventDefault();
    var plugin = activePlugin();
    var folderName = ($('usb-mkdir-name').value || '').trim();
    if (!plugin || !folderName) return;
    var current = usbCurrentUri || usbTreeUri;
    try {
      var res = usbMode === 'direct'
        ? await plugin.createDirectory({ token: current, name: folderName })
        : await plugin.createDirectory({ uri: current, name: folderName });
      $('usb-mkdir-form').hidden = true;
      $('usb-mkdir-name').value = '';
      await refreshUsb();
      showToast('Dossier créé : ' + (res.name || folderName), false);
    } catch (e) {
      showToast('Création impossible : ' + (e.message || e), true);
    }
  });

  $('usb-to-phone').addEventListener('click', async function () {
    var plugin = activePlugin();
    var current = usbCurrentUri || usbTreeUri;
    if (!plugin || !current || !usbWritable) return;
    showToast('');
    try {
      watchProgress('Envoi vers le support USB…');
      var result;
      try {
        result = usbMode === 'direct'
          ? await plugin.copyFromPhone({ token: current })
          : await plugin.copyFromPhone({ uri: current, treeUri: usbTreeUri });
      } finally {
        stopProgress();
      }
      await refreshUsb();
      var sizeTxt = typeof result.bytes === 'number' && result.bytes > 0 ? ' (' + formatBytes(result.bytes) + ')' : '';
      showToast('Importé sur le support USB : ' + (result.name || 'fichier') + sizeTxt, false);
    } catch (e) {
      showToast(e && e.message ? e.message : 'Copie non effectuée.', true);
    }
  });

  $('usb-progress-cancel').addEventListener('click', async function () {
    var plugin = activePlugin();
    if (plugin && typeof plugin.cancel === 'function') {
      try { await plugin.cancel(); } catch (e) { /* ignoré */ }
    }
  });

  $('usb-toast-close').addEventListener('click', function () {
    showToast('');
  });

  $('usb-preview-close').addEventListener('click', closePreview);
  $('usb-preview-ext').addEventListener('click', async function () {
    var plugin = activePlugin();
    if (!plugin || !activePreview || !plugin.openExternal) return;
    try {
      if (activePreview.isStream && !activePreview.contentUri && activePreview.usbItem && plugin.previewFile) {
        closePreview();
        watchProgress('Préparation pour lecteur externe…');
        try {
          var cached = await plugin.previewFile({ token: activePreview.usbItem.uri, name: activePreview.usbItem.name });
          await plugin.openExternal({ contentUri: cached.contentUri, mimeType: cached.mimeType });
        } finally {
          stopProgress();
        }
        return;
      }
      await plugin.openExternal({ contentUri: activePreview.contentUri, mimeType: activePreview.mimeType });
    } catch (e) {
      showToast(e && e.message ? e.message : 'Aucune application compatible trouvée.', true);
    }
  });

  $('usb-eject').addEventListener('click', async function () {
    closePreview();
    stopProgress();
    if (usbMode === 'direct' && directPlugin()) {
      try { await directPlugin().close(); } catch (e) { /* ignoré */ }
    }
    resetUsbUi();
    setEntryAlert('Support USB déconnecté en toute sécurité.', 'ok');
  });

  var userEjected = false;
  var userMinimizedUsb = false;
  var autoPermissionAttempted = {};
  $('usb-eject').addEventListener('click', function () { userEjected = true; userMinimizedUsb = false; });
  $('usb-direct').addEventListener('click', function () {
    userEjected = false;
    userMinimizedUsb = false;
    autoPermissionAttempted = {};
  });
  $('usb-home').addEventListener('click', minimizeExplorer);
  $('usb-resume').addEventListener('click', resumeExplorer);
  $('open-paired-pc').addEventListener('click', function () {
    if (pairedPc.paired) openPc(pairedPc.origin, null, false);
  });
  $('usb-open-pc').addEventListener('click', function () {
    if (pairedPc.paired) openPc(pairedPc.origin, null, false);
  });
  $('usb-ro-open-pc').addEventListener('click', function () {
    if (pairedPc.paired) openPc(pairedPc.origin, null, false);
  });
  $('usb-try-saf').addEventListener('click', function () {
    $('usb-connect').click();
  });

  $('open-phone-folder').addEventListener('click', openPhoneFolderModal);
  $('phone-folder-close').addEventListener('click', closePhoneFolderModal);
  $('phone-folder-refresh').addEventListener('click', loadPhoneFolderItems);
  $('phone-folder-modal').addEventListener('click', function (ev) {
    if (ev.target === $('phone-folder-modal')) closePhoneFolderModal();
  });
  $('phone-folder-system').addEventListener('click', async function () {
    var lan = lanPlugin();
    if (!lan || typeof lan.openDownloadsFolder !== 'function') {
      setPhoneFolderStatus('Disponible uniquement dans l\u2019application Android (APK).', 'error');
      return;
    }
    try {
      await lan.openDownloadsFolder();
    } catch (e) {
      setPhoneFolderStatus(e && e.message ? e.message : 'Impossible d\u2019ouvrir Fichiers Android.', 'error');
    }
  });
  $('phone-folder-progress-cancel').addEventListener('click', async function () {
    var lan = lanPlugin();
    if (lan && lan.cancelShareUpload) {
      try { await lan.cancelShareUpload(); } catch (e) { /* ignoré */ }
    }
  });

  window.__transfertHandleBack = function () {
    if (!$('usb-preview-modal').hidden) {
      closePreview();
      return true;
    }
    if (!$('usb-action-modal').hidden) {
      closeActionModal();
      return true;
    }
    if (!$('pc-import-modal').hidden) {
      closePcImportModal();
      return true;
    }
    if (!$('phone-folder-modal').hidden) {
      closePhoneFolderModal();
      return true;
    }
    if (!$('scanner').hidden) {
      stopScan();
      return true;
    }
    if (usbExplorerOpen) {
      if (selectMode) {
        clearSelection();
        renderUsb(usbItems);
        return true;
      }
      if (!$('usb-mkdir-form').hidden) {
        $('usb-mkdir-form').hidden = true;
        $('usb-mkdir-name').value = '';
        return true;
      }
      if (usbStack.length > 0) {
        $('usb-up').click();
        return true;
      }
      minimizeExplorer();
      return true;
    }
    return false;
  };

  async function autoDetectUsb(allowPrompt) {
    var plugin = directPlugin();
    if (!plugin || usbExplorerOpen || usbOpening || scanning) return;
    try {
      var scan = await plugin.scan();
      if (!scan.devices || !scan.devices.length) return;
      if (scan.devices.length === 1) {
        var dev = scan.devices[0];
        if (dev.permission) {
          await openDirectDevice(dev);
        } else if (allowPrompt && !autoPermissionAttempted[dev.id]) {
          autoPermissionAttempted[dev.id] = true;
          await openDirectDevice(dev);
        } else {
          renderDevices(scan.devices);
        }
      } else {
        renderDevices(scan.devices);
      }
    } catch (e) { /* détection silencieuse */ }
  }

  var dp = directPlugin();
  if (dp && typeof dp.addListener === 'function') {
    dp.addListener('usbAttached', function (ev) {
      userEjected = false;
      userMinimizedUsb = false;
      if (ev && ev.id) delete autoPermissionAttempted[ev.id];
      else autoPermissionAttempted = {};
      setTimeout(function () { autoDetectUsb(true); }, 650);
    });
    dp.addListener('usbDetached', function () {
      closePreview();
      if (usbMode === 'direct') {
        userMinimizedUsb = false;
        resetUsbUi();
        setEntryAlert('Support USB débranché.', 'error');
      }
    });
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      refreshPendingShares();
      if (!userEjected && !userMinimizedUsb && usbMode === null) autoDetectUsb(true);
    }
  });

  renderList();
  refreshPendingShares();

  var bootAction = new URLSearchParams(window.location.search).get('action');
  if (bootAction === 'scan') {
    window.history.replaceState(null, '', window.location.pathname);
    startScan();
  } else if (bootAction === 'usb') {
    window.history.replaceState(null, '', window.location.pathname);
    $('usb-direct').click();
  } else if (bootAction === 'home') {
    window.history.replaceState(null, '', window.location.pathname);
    userMinimizedUsb = true;
    refreshPendingShares();
  } else if (bootAction === 'share') {
    window.history.replaceState(null, '', window.location.pathname);
    refreshPendingShares();
  } else {
    autoDetectUsb(true);
  }
})();
