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
  var usbExplorerOpen = false;
  var progressTimer = null;
  var toastTimer = null;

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
    $('usb-progress-name').textContent = fallbackName || 'Copie en cours…';
    $('usb-progress-meta').textContent = 'Préparation…';
    $('usb-progress-fill').style.width = '0%';
    progressTimer = setInterval(async function () {
      try {
        var p = await directPlugin().progress();
        if (!p.copying) return;
        $('usb-progress-name').textContent = p.name || fallbackName || 'Fichier';
        var pct = p.total > 0 ? Math.min(100, Math.floor((p.done * 100) / p.total)) : 0;
        var totalTxt = p.total > 0 ? ' / ' + formatBytes(p.total) + ' · ' + pct + ' %' : '';
        $('usb-progress-meta').textContent = formatBytes(p.done) + totalTxt;
        $('usb-progress-fill').style.width = pct + '%';
      } catch (e) { /* ignoré */ }
    }, 450);
  }

  function setExplorerOpen(open) {
    usbExplorerOpen = open;
    $('home').hidden = open;
    $('usb-explorer').hidden = !open;
    if (open) window.scrollTo(0, 0);
  }

  function resetUsbUi() {
    stopProgress();
    hideLoading();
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

    $('usb-write-bar').hidden = !usbWritable;
    if (!usbWritable) $('usb-mkdir-form').hidden = true;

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

  function renderUsb(items) {
    var ul = $('usb-list');
    ul.textContent = '';
    var q = usbFilter.trim().toLowerCase();
    var visible = q ? items.filter(function (item) {
      return (item.name || '').toLowerCase().indexOf(q) !== -1;
    }) : items;

    visible.forEach(function (item) {
      var li = document.createElement('li');
      li.className = 'file-row' + (item.directory ? ' is-dir' : '');

      var ext = item.directory ? '' : fileExtension(item.name);
      li.appendChild(makeEntryIcon(item.directory, ext));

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

        var chev = document.createElement('span');
        chev.className = 'dir-chevron';
        chev.setAttribute('aria-hidden', 'true');
        chev.appendChild(svgIcon([['polyline', { points: '9 18 15 12 9 6' }]], 18));
        li.appendChild(chev);
        li.setAttribute('role', 'button');
        li.tabIndex = 0;
        li.addEventListener('click', function () { openFolder(item); });
        li.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openFolder(item); }
        });
      } else {
        li.className = 'file-row is-file';
        li.setAttribute('role', 'button');
        li.tabIndex = 0;
        li.addEventListener('click', function () { previewUsbFile(item); });
        li.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); previewUsbFile(item); }
        });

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

      ul.appendChild(li);
    });

    var emptyEl = $('usb-empty');
    if (!visible.length) {
      $('usb-empty-text').textContent = q
        ? 'Aucun élément ne correspond à « ' + usbFilter.trim() + ' ».'
        : 'Ce dossier est vide.';
      emptyEl.hidden = false;
    } else {
      emptyEl.hidden = true;
    }
  }

  async function openFolder(item) {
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
      var result;
      if (usbMode === 'direct') {
        watchProgress(item.name);
        try { result = await plugin.copyToDownloads({ token: item.uri, name: item.name }); } finally { stopProgress(); }
      } else {
        showToast('Copie de ' + item.name + ' en cours…', false);
        result = await plugin.copyToDownloads({ uri: item.uri, name: item.name });
      }
      showToast('Enregistré : ' + (result.name || item.name) + ' (Téléchargements/TRANSFERT-USB)', false);
    } catch (e) {
      showToast(e && e.message ? e.message : 'Copie annulée ou impossible.', true);
    }
  }

  async function downloadUsbFolder(item) {
    var plugin = activePlugin();
    if (!plugin || !plugin.copyFolderToDownloads) return;
    showToast('');
    try {
      var result;
      if (usbMode === 'direct') {
        watchProgress('Dossier ' + item.name);
        try { result = await plugin.copyFolderToDownloads({ token: item.uri, name: item.name }); } finally { stopProgress(); }
      } else {
        showToast('Copie du dossier « ' + item.name + ' » en cours…', false);
        result = await plugin.copyFolderToDownloads({ uri: item.uri, name: item.name });
      }
      var count = typeof result.files === 'number' ? result.files : 0;
      showToast('Dossier enregistré : ' + (result.name || item.name) + ' (' + count + ' fichier' + (count > 1 ? 's' : '') + ' dans Téléchargements/TRANSFERT-USB)', false);
    } catch (e) {
      showToast(e && e.message ? e.message : 'Copie du dossier impossible.', true);
    }
  }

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
    try {
      var res;
      if (usbMode === 'direct') {
        watchProgress('Ouverture de ' + item.name + '…');
        try { res = await plugin.previewFile({ token: item.uri, name: item.name }); } finally { stopProgress(); }
      } else {
        showToast('Préparation de ' + item.name + '…', false);
        res = await plugin.previewFile({ uri: item.uri, name: item.name });
        showToast('');
      }
      var ext = fileExtension(res.name || item.name);
      var mime = res.mimeType || 'application/octet-stream';
      activePreview = res;

      if (!isInlinePreviewMime(mime, ext) || (item.size && item.size > 400 * 1024 * 1024 && mime.indexOf('video/') === 0)) {
        await plugin.openExternal({ contentUri: res.contentUri, mimeType: mime });
        return;
      }

      var stage = $('usb-preview-stage');
      stage.textContent = '';
      $('usb-preview-title').textContent = res.name || item.name;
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
      setEntryAlert('Sélection annulée ou impossible : ' + (e.message || e) + ' — si le disque n\u2019apparaît pas, utilisez « Explorer un support USB ».', 'error');
    }
  });

  $('usb-up').addEventListener('click', async function () {
    if (usbStack.length) {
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
      var result;
      if (usbMode === 'direct') {
        watchProgress('Envoi vers le support USB…');
        try { result = await plugin.copyFromPhone({ token: current }); } finally { stopProgress(); }
      } else {
        showToast('Envoi vers le support USB en cours…', false);
        result = await plugin.copyFromPhone({ uri: current, treeUri: usbTreeUri });
      }
      await refreshUsb();
      var sizeTxt = typeof result.bytes === 'number' && result.bytes > 0 ? ' (' + formatBytes(result.bytes) + ')' : '';
      showToast('Importé sur le support USB : ' + (result.name || 'fichier') + sizeTxt, false);
    } catch (e) {
      showToast(e && e.message ? e.message : 'Copie non effectuée.', true);
    }
  });

  $('usb-progress-cancel').addEventListener('click', async function () {
    if (usbMode === 'direct' && directPlugin()) {
      try { await directPlugin().cancel(); } catch (e) { /* ignoré */ }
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
  var autoPermissionAttempted = {};
  $('usb-eject').addEventListener('click', function () { userEjected = true; });
  $('usb-direct').addEventListener('click', function () {
    userEjected = false;
    autoPermissionAttempted = {};
  });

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
      if (ev && ev.id) delete autoPermissionAttempted[ev.id];
      else autoPermissionAttempted = {};
      setTimeout(function () { autoDetectUsb(true); }, 650);
    });
    dp.addListener('usbDetached', function () {
      closePreview();
      if (usbMode === 'direct') {
        resetUsbUi();
        setEntryAlert('Support USB débranché.', 'error');
      }
    });
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && !userEjected) {
      autoDetectUsb(true);
    }
  });

  renderList();

  var bootAction = new URLSearchParams(window.location.search).get('action');
  if (bootAction === 'scan') {
    window.history.replaceState(null, '', window.location.pathname);
    startScan();
  } else if (bootAction === 'usb') {
    window.history.replaceState(null, '', window.location.pathname);
    $('usb-direct').click();
  } else {
    autoDetectUsb(true);
  }
})();
