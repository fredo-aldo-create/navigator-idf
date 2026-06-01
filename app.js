/* ===========================================================
   Navigator IDF — Main Application Logic (v2)
   ===========================================================
   Poco F6 Pro : pas de baromètre. GNSS dual-frequency L1+L5
   multi-constellation. Validation cohérence par altitude
   GNSS vs DEM. Détection d'activité automatique.

   Modules :
   - State            : état global
   - Storage          : IndexedDB (tuiles, DEM, POI, traces)
   - Sensors          : boussole, accéléromètre, GNSS
   - ActivityDetect   : immobile / marche / course / vélo / véhicule
   - DeadReckoning    : navigation à l'estime, distance adaptative
   - DEM              : modèle d'altitude
   - Coherence        : altitude GNSS vs altitude DEM
   - SolarTheme       : thème jour/nuit par calcul solaire
   - Track            : enregistrement / export GPX
   - POI              : points d'intérêt personnalisés
   - UI               : rendu carte + panneaux
   =========================================================== */

'use strict';

/* ===========================================================
   CONFIG
   =========================================================== */
const CONFIG = {
  BBOX: { minLat: 48.55, maxLat: 49.10, minLon: 1.40, maxLon: 2.65 },
  TILE_ZOOM_MIN: 10,
  TILE_ZOOM_MAX: 15,
  DEFAULT_CENTER: [48.8200, 1.9842],   // Les Clayes-sous-Bois
  DEFAULT_ZOOM: 14,

  STEP_PEAK_THRESHOLD: 1.2,
  STEP_MIN_INTERVAL_MS: 280,

  HEADING_SMOOTH: 0.20,

  DEM_RES_DEG: 0.002,                  // ~200 m

  ACTIVITY_WINDOW_MS: 4000,
  ACTIVITY_SAMPLE_HZ: 25,

  STRIDE_WALK_CM: 75,
  STRIDE_RUN_CM: 110,

  COH_GOOD_M: 20,
  COH_WARN_M: 50,
};

/* ===========================================================
   STATE
   =========================================================== */
const State = {
  running: false,
  source: 'auto',              // 'auto' | 'dr' | 'gnss'
  position: null,
  heading: null,
  altitudeGnss: null,
  altitudeMap: null,
  steps: 0,
  distance: 0,
  strideCm: CONFIG.STRIDE_WALK_CM,
  trace: [],
  gnssAvailable: false,
  compassAvailable: false,
  accelAvailable: false,
  lastStepAt: 0,
  accelBuffer: [],
  recalMode: false,
  coherenceLevel: 'unknown',
  activity: 'unknown',
  activityConfidence: 0,
  lastGnssAt: 0,
  lastGnssSpeed: null,
  recordingTrack: false,
  trackPoints: [],
  pois: [],
  theme: 'auto',
};

/* ===========================================================
   STORAGE
   =========================================================== */
const Storage = (() => {
  const DB_NAME = 'navigator-idf';
  const DB_VERSION = 2;
  let db = null;

  function open() {
    return new Promise((resolve, reject) => {
      if (db) return resolve(db);
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const _db = e.target.result;
        if (!_db.objectStoreNames.contains('tiles')) _db.createObjectStore('tiles');
        if (!_db.objectStoreNames.contains('dem'))   _db.createObjectStore('dem');
        if (!_db.objectStoreNames.contains('meta'))  _db.createObjectStore('meta');
        if (!_db.objectStoreNames.contains('pois'))  _db.createObjectStore('pois');
        if (!_db.objectStoreNames.contains('tracks')) _db.createObjectStore('tracks');
      };
      req.onsuccess = (e) => { db = e.target.result; resolve(db); };
      req.onerror = (e) => reject(e);
    });
  }
  async function put(store, key, value) {
    const _db = await open();
    return new Promise((resolve, reject) => {
      const tx = _db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = (e) => reject(e);
    });
  }
  async function get(store, key) {
    const _db = await open();
    return new Promise((resolve, reject) => {
      const tx = _db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = (e) => reject(e);
    });
  }
  async function getAll(store) {
    const _db = await open();
    return new Promise((resolve, reject) => {
      const tx = _db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = (e) => reject(e);
    });
  }
  async function del(store, key) {
    const _db = await open();
    return new Promise((resolve, reject) => {
      const tx = _db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = (e) => reject(e);
    });
  }
  async function count(store) {
    const _db = await open();
    return new Promise((resolve, reject) => {
      const tx = _db.transaction(store, 'readonly');
      const req = tx.objectStore(store).count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = (e) => reject(e);
    });
  }
  async function estimateUsage() {
    if (navigator.storage && navigator.storage.estimate) return await navigator.storage.estimate();
    return { usage: 0, quota: 0 };
  }
  return { open, put, get, getAll, del, count, estimateUsage };
})();

/* ===========================================================
   DEM
   =========================================================== */
const DEM = (() => {
  let grid = null, meta = null;

  async function load() {
    const cachedMeta = await Storage.get('meta', 'dem-meta');
    const data = await Storage.get('dem', 'dem-grid');
    if (cachedMeta && data) { meta = cachedMeta; grid = new Float32Array(data); return true; }
    return false;
  }
  async function isReady() { if (grid) return true; return await load(); }

  async function download(progressCb) {
    const { minLat, maxLat, minLon, maxLon } = CONFIG.BBOX;
    const res = CONFIG.DEM_RES_DEG;
    const nRows = Math.ceil((maxLat - minLat) / res) + 1;
    const nCols = Math.ceil((maxLon - minLon) / res) + 1;
    const total = nRows * nCols;
    const _grid = new Float32Array(total);
    const BATCH = 100;
    let done = 0;
    const points = [];
    for (let r = 0; r < nRows; r++)
      for (let c = 0; c < nCols; c++)
        points.push({ r, c, lat: minLat + r*res, lon: minLon + c*res });

    for (let i = 0; i < points.length; i += BATCH) {
      const slice = points.slice(i, i + BATCH);
      try {
        const resp = await fetch('https://api.open-elevation.com/api/v1/lookup', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ locations: slice.map(p => ({ latitude: p.lat, longitude: p.lon })) })
        });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const json = await resp.json();
        json.results.forEach((rr, idx) => {
          const p = slice[idx];
          _grid[p.r*nCols + p.c] = rr.elevation || 0;
        });
      } catch (e) { console.warn('DEM batch fail', i, e); }
      done += slice.length;
      if (progressCb) progressCb(done / total);
      await new Promise(r => setTimeout(r, 50));
    }
    meta = { minLat, maxLat, minLon, maxLon, nRows, nCols, res };
    grid = _grid;
    await Storage.put('meta', 'dem-meta', meta);
    await Storage.put('dem', 'dem-grid', _grid.buffer);
    return true;
  }

  function getAltitude(lat, lon) {
    if (!grid || !meta) return null;
    if (lat < meta.minLat || lat > meta.maxLat || lon < meta.minLon || lon > meta.maxLon) return null;
    const r = (lat - meta.minLat) / meta.res;
    const c = (lon - meta.minLon) / meta.res;
    const r0 = Math.floor(r), c0 = Math.floor(c);
    const r1 = Math.min(r0+1, meta.nRows-1), c1 = Math.min(c0+1, meta.nCols-1);
    const dr = r-r0, dc = c-c0;
    const a = grid[r0*meta.nCols+c0], b = grid[r0*meta.nCols+c1];
    const c_ = grid[r1*meta.nCols+c0], d = grid[r1*meta.nCols+c1];
    return a*(1-dr)*(1-dc) + b*(1-dr)*dc + c_*dr*(1-dc) + d*dr*dc;
  }
  return { download, load, isReady, getAltitude };
})();

/* ===========================================================
   ACTIVITY DETECTION
   =========================================================== */
const ActivityDetect = (() => {

  function classify() {
    const buf = State.accelBuffer;
    if (buf.length < 20) { State.activity = 'unknown'; State.activityConfidence = 0; return; }
    const now = Date.now();
    const win = buf.filter(s => now - s.t < CONFIG.ACTIVITY_WINDOW_MS);
    if (win.length < 20) return;

    const mags = win.map(s => s.m);
    const mean = mags.reduce((a,b)=>a+b,0) / mags.length;
    const variance = mags.reduce((a,m)=>a+(m-mean)**2,0) / mags.length;
    const std = Math.sqrt(variance);
    const detrended = mags.map(m => m - mean);

    const dt = estimateDt(win);
    const fs = dt > 0 ? 1/dt : CONFIG.ACTIVITY_SAMPLE_HZ;
    const { domFreq, hfEnergy, lfEnergy } = spectralFeatures(detrended, fs);

    const gnssSpeed = (State.lastGnssSpeed !== null && now - State.lastGnssAt < 5000)
      ? State.lastGnssSpeed : null;

    let activity = 'unknown', conf = 0.5;

    if (std < 0.25) { activity = 'immobile'; conf = 0.9; }
    else if (gnssSpeed !== null && gnssSpeed > 8) { activity = 'vehicule'; conf = 0.9; }
    else if (domFreq >= 2.5 && std > 2.5) { activity = 'course'; conf = 0.8; }
    else if (domFreq >= 1.4 && domFreq < 2.6 && std > 0.9) { activity = 'marche'; conf = 0.85; }
    else if (hfEnergy > lfEnergy * 1.3 && domFreq < 1.4) {
      if (gnssSpeed !== null && gnssSpeed > 4.5) { activity = 'vehicule'; conf = 0.7; }
      else { activity = 'velo'; conf = 0.65; }
    } else if (gnssSpeed !== null) {
      if (gnssSpeed < 0.5) activity = 'immobile';
      else if (gnssSpeed < 2.2) activity = 'marche';
      else if (gnssSpeed < 7) activity = 'velo';
      else activity = 'vehicule';
      conf = 0.6;
    } else { activity = 'marche'; conf = 0.4; }

    State.activity = activity;
    State.activityConfidence = conf;
  }

  function estimateDt(win) {
    if (win.length < 2) return 1/CONFIG.ACTIVITY_SAMPLE_HZ;
    const span = win[win.length-1].t - win[0].t;
    return (span / (win.length-1)) / 1000;
  }

  function spectralFeatures(signal, fs) {
    const N = signal.length;
    const freqs = [];
    for (let f = 0.3; f <= 5.0; f += 0.1) freqs.push(f);
    let domFreq = 0, domMag = 0, lfEnergy = 0, hfEnergy = 0;
    for (const f of freqs) {
      let re = 0, im = 0;
      const w = 2*Math.PI*f/fs;
      for (let n = 0; n < N; n++) { re += signal[n]*Math.cos(w*n); im -= signal[n]*Math.sin(w*n); }
      const mag = Math.sqrt(re*re+im*im) / N;
      if (mag > domMag) { domMag = mag; domFreq = f; }
      if (f < 1.4) lfEnergy += mag; else hfEnergy += mag;
    }
    return { domFreq, hfEnergy, lfEnergy };
  }

  function label(a) {
    return { immobile:'IMMOBILE', marche:'MARCHE', course:'COURSE',
             velo:'VÉLO', vehicule:'VÉHICULE', unknown:'--' }[a] || '--';
  }

  return { classify, label };
})();

/* ===========================================================
   SENSORS
   =========================================================== */
const Sensors = (() => {
  let watchId = null, compassHandler = null, motionHandler = null, smoothedHeading = null;

  async function requestPermissions() {
    if (typeof DeviceOrientationEvent !== 'undefined' &&
        typeof DeviceOrientationEvent.requestPermission === 'function') {
      try { if (await DeviceOrientationEvent.requestPermission() !== 'granted') return false; }
      catch (e) { return false; }
    }
    if (typeof DeviceMotionEvent !== 'undefined' &&
        typeof DeviceMotionEvent.requestPermission === 'function') {
      try { await DeviceMotionEvent.requestPermission(); } catch (e) {}
    }
    return true;
  }

  function startCompass() {
    return new Promise((resolve) => {
      compassHandler = (e) => {
        let h = null;
        if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;
        else if (e.alpha !== null) { h = 360 - e.alpha; if (h<0) h+=360; if (h>=360) h-=360; }
        if (h !== null) {
          if (smoothedHeading === null) smoothedHeading = h;
          else {
            let diff = h - smoothedHeading;
            if (diff > 180) diff -= 360; if (diff < -180) diff += 360;
            smoothedHeading += diff * CONFIG.HEADING_SMOOTH;
            if (smoothedHeading < 0) smoothedHeading += 360;
            if (smoothedHeading >= 360) smoothedHeading -= 360;
          }
          State.heading = smoothedHeading;
          State.compassAvailable = true;
        }
      };
      const evtName = 'ondeviceorientationabsolute' in window
        ? 'deviceorientationabsolute' : 'deviceorientation';
      window.addEventListener(evtName, compassHandler);
      setTimeout(() => resolve(State.compassAvailable), 1500);
    });
  }

  function startAccelerometer() {
    return new Promise((resolve) => {
      motionHandler = (e) => {
        const a = e.accelerationIncludingGravity;
        if (!a) return;
        State.accelAvailable = true;
        const mag = Math.sqrt((a.x||0)**2 + (a.y||0)**2 + (a.z||0)**2);
        State.accelBuffer.push({ t: Date.now(), m: mag, x: a.x, y: a.y, z: a.z });
        while (State.accelBuffer.length > 200) State.accelBuffer.shift();
        detectStep(mag);
      };
      window.addEventListener('devicemotion', motionHandler);
      setTimeout(() => resolve(State.accelAvailable), 1500);
    });
  }

  function detectStep(mag) {
    if (State.activity !== 'marche' && State.activity !== 'course' && State.activity !== 'unknown') return;
    const now = Date.now();
    if (now - State.lastStepAt < CONFIG.STEP_MIN_INTERVAL_MS) return;
    const buf = State.accelBuffer;
    if (buf.length < 5) return;
    const recent = buf.slice(-5);
    const mean = recent.reduce((s,x)=>s+x.m,0) / recent.length;
    const peak = mag - 9.81;
    if (peak > CONFIG.STEP_PEAK_THRESHOLD && mag > mean + 1.0) {
      State.lastStepAt = now;
      State.steps += 1;
      if (State.running) DeadReckoning.onStep();
    }
  }

  function startGNSS() {
    if (!navigator.geolocation) return false;
    try {
      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          State.gnssAvailable = true;
          handleGnssFix({
            lat: pos.coords.latitude, lon: pos.coords.longitude,
            accuracy: pos.coords.accuracy, altitude: pos.coords.altitude,
            heading: pos.coords.heading, speed: pos.coords.speed, t: pos.timestamp
          });
        },
        (err) => { State.gnssAvailable = false; console.warn('GNSS', err.message); },
        { enableHighAccuracy: true, maximumAge: 1000, timeout: 12000 }
      );
      return true;
    } catch (e) { return false; }
  }
  function stopGNSS() { if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; } }

  function handleGnssFix(fix) {
    State.lastGnssAt = Date.now();
    if (fix.speed !== null && !isNaN(fix.speed)) State.lastGnssSpeed = fix.speed;
    if (fix.altitude !== null && !isNaN(fix.altitude)) State.altitudeGnss = fix.altitude;
    if (State.source === 'dr') return;
    State.position = { lat: fix.lat, lon: fix.lon, accuracy: fix.accuracy };
    State.trace.push([fix.lat, fix.lon]);
    if (State.trace.length > 5000) State.trace.shift();
    if (State.recordingTrack) State.trackPoints.push({ lat: fix.lat, lon: fix.lon, alt: fix.altitude, t: fix.t });
    UI.updatePosition();
  }

  function stop() {
    if (compassHandler) {
      window.removeEventListener('deviceorientationabsolute', compassHandler);
      window.removeEventListener('deviceorientation', compassHandler);
      compassHandler = null;
    }
    if (motionHandler) { window.removeEventListener('devicemotion', motionHandler); motionHandler = null; }
    stopGNSS();
  }
  return { requestPermissions, startCompass, startAccelerometer, startGNSS, stop };
})();

/* ===========================================================
   DEAD RECKONING — distance adaptative selon l'activité
   =========================================================== */
const DeadReckoning = (() => {
  let lastTickAt = 0;

  function onStep() {
    if (!State.position || State.heading === null) return;
    if (State.source === 'gnss' && State.gnssAvailable) return;
    let strideM = State.strideCm / 100;
    if (State.activity === 'course') strideM = CONFIG.STRIDE_RUN_CM / 100;
    advance(strideM);
  }

  function tickRolling() {
    if (!State.running || !State.position || State.heading === null) return;
    if (State.source === 'gnss' && State.gnssAvailable) return;
    if (State.activity !== 'velo' && State.activity !== 'vehicule') { lastTickAt = 0; return; }
    const now = Date.now();
    if (lastTickAt === 0) { lastTickAt = now; return; }
    const dt = (now - lastTickAt) / 1000;
    lastTickAt = now;
    let speed = (State.lastGnssSpeed !== null && now - State.lastGnssAt < 5000)
      ? State.lastGnssSpeed : (State.activity === 'velo' ? 4.0 : 11.0);
    const d = speed * dt;
    if (d > 0 && d < 200) advance(d);
  }

  function advance(meters) {
    State.distance += meters;
    const hr = State.heading * Math.PI / 180;
    const dLat = (meters * Math.cos(hr)) / 111320;
    const dLon = (meters * Math.sin(hr)) / (111320 * Math.cos(State.position.lat * Math.PI/180));
    State.position = {
      lat: State.position.lat + dLat,
      lon: State.position.lon + dLon,
      accuracy: (State.position.accuracy || 10) + meters * 0.10
    };
    State.trace.push([State.position.lat, State.position.lon]);
    if (State.trace.length > 5000) State.trace.shift();
    if (State.recordingTrack) State.trackPoints.push({
      lat: State.position.lat, lon: State.position.lon, alt: State.altitudeMap, t: Date.now()
    });
    UI.updatePosition();
  }

  function setStart(lat, lon, accuracy = 5) {
    State.position = { lat, lon, accuracy };
    State.distance = 0; State.steps = 0; State.trace = [[lat, lon]];
    UI.updatePosition();
  }
  return { onStep, tickRolling, setStart };
})();

/* ===========================================================
   COHERENCE — altitude GNSS vs altitude DEM
   =========================================================== */
const Coherence = (() => {
  function evaluate() {
    if (!State.position) { State.coherenceLevel = 'unknown'; return; }
    const altMap = DEM.getAltitude(State.position.lat, State.position.lon);
    State.altitudeMap = altMap;
    if (altMap === null || State.altitudeGnss === null) { State.coherenceLevel = 'unknown'; return; }
    const delta = Math.abs(State.altitudeGnss - altMap);
    if (delta < CONFIG.COH_GOOD_M)      State.coherenceLevel = 'good';
    else if (delta < CONFIG.COH_WARN_M) State.coherenceLevel = 'warn';
    else                                State.coherenceLevel = 'bad';
  }
  return { evaluate };
})();

/* ===========================================================
   SOLAR THEME — jour/nuit par calcul de hauteur du soleil
   =========================================================== */
const SolarTheme = (() => {
  function sunAltitude(lat, lon, date) {
    const rad = Math.PI/180, deg = 180/Math.PI;
    const jd = date.getTime()/86400000 + 2440587.5;
    const n = jd - 2451545.0;
    const g = (357.529 + 0.98560028*n) % 360;
    const q = (280.459 + 0.98564736*n) % 360;
    const L = (q + 1.915*Math.sin(g*rad) + 0.020*Math.sin(2*g*rad)) % 360;
    const e = 23.439 - 0.00000036*n;
    const decl = Math.asin(Math.sin(e*rad)*Math.sin(L*rad)) * deg;
    const RA = Math.atan2(Math.cos(e*rad)*Math.sin(L*rad), Math.cos(L*rad)) * deg;
    const RAh = (((RA % 360)+360)%360)/15;
    const qh = (((q % 360)+360)%360)/15;
    let eqTime = (qh - RAh)*60;
    if (eqTime > 720) eqTime -= 1440; if (eqTime < -720) eqTime += 1440;
    const utcMin = date.getUTCHours()*60 + date.getUTCMinutes() + date.getUTCSeconds()/60;
    const tst = (utcMin + eqTime + 4*lon) % 1440;
    let ha = tst/4 - 180; if (ha < -180) ha += 360;
    const sinAlt = Math.sin(lat*rad)*Math.sin(decl*rad) +
                   Math.cos(lat*rad)*Math.cos(decl*rad)*Math.cos(ha*rad);
    return Math.asin(Math.max(-1, Math.min(1, sinAlt))) * deg;
  }
  function isDay() {
    const pos = State.position || { lat: CONFIG.DEFAULT_CENTER[0], lon: CONFIG.DEFAULT_CENTER[1] };
    return sunAltitude(pos.lat, pos.lon, new Date()) > -6;
  }
  function apply() {
    let day;
    if (State.theme === 'day') day = true;
    else if (State.theme === 'night') day = false;
    else day = isDay();
    document.body.classList.toggle('theme-day', day);
    document.body.classList.toggle('theme-night', !day);
  }
  return { apply, isDay, sunAltitude };
})();

/* ===========================================================
   TRACK — GPX
   =========================================================== */
const Track = (() => {
  function start() {
    State.recordingTrack = true; State.trackPoints = [];
    if (State.position) State.trackPoints.push({
      lat: State.position.lat, lon: State.position.lon, alt: State.altitudeGnss, t: Date.now()
    });
  }
  function stop() { State.recordingTrack = false; }
  function toGPX() {
    const pts = State.trackPoints;
    const now = new Date().toISOString();
    let g = `<?xml version="1.0" encoding="UTF-8"?>\n`;
    g += `<gpx version="1.1" creator="Navigator IDF" xmlns="http://www.topografix.com/GPX/1/1">\n`;
    g += `  <metadata><time>${now}</time></metadata>\n  <trk><name>Trace ${now}</name><trkseg>\n`;
    for (const p of pts) {
      g += `    <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}">`;
      if (p.alt !== null && p.alt !== undefined) g += `<ele>${p.alt.toFixed(1)}</ele>`;
      g += `<time>${new Date(p.t).toISOString()}</time></trkpt>\n`;
    }
    g += `  </trkseg></trk>\n</gpx>\n`;
    return g;
  }
  function exportGPX() {
    if (State.trackPoints.length === 0) { UI.showToast('Aucun point enregistré'); return; }
    const blob = new Blob([toGPX()], { type: 'application/gpx+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `trace-${Date.now()}.gpx`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return { start, stop, exportGPX, toGPX };
})();

/* ===========================================================
   POI
   =========================================================== */
const POI = (() => {
  async function load() { State.pois = await Storage.getAll('pois').catch(() => []); }
  async function add(name, lat, lon) {
    const poi = { id: 'poi_'+Date.now(), name, lat, lon };
    State.pois.push(poi);
    await Storage.put('pois', poi.id, poi);
    return poi;
  }
  async function remove(id) {
    State.pois = State.pois.filter(p => p.id !== id);
    await Storage.del('pois', id);
  }
  return { load, add, remove };
})();

/* ===========================================================
   TILES
   =========================================================== */
const Tiles = (() => {
  function latLonToTile(lat, lon, zoom) {
    const x = Math.floor((lon+180)/360 * 2**zoom);
    const y = Math.floor((1 - Math.log(Math.tan(lat*Math.PI/180)+1/Math.cos(lat*Math.PI/180))/Math.PI)/2 * 2**zoom);
    return { x, y };
  }
  function tilesForBBox(zoom) {
    const { minLat, maxLat, minLon, maxLon } = CONFIG.BBOX;
    const tl = latLonToTile(maxLat, minLon, zoom);
    const br = latLonToTile(minLat, maxLon, zoom);
    const list = [];
    for (let x = tl.x; x <= br.x; x++) for (let y = tl.y; y <= br.y; y++) list.push({ z: zoom, x, y });
    return list;
  }
  function tileKey(z,x,y) { return `${z}/${x}/${y}`; }
  function tileUrl(z,x,y) { const s = ['a','b','c'][(x+y)%3]; return `https://${s}.tile.openstreetmap.org/${z}/${x}/${y}.png`; }
  async function download(progressCb) {
    const all = [];
    for (let z = CONFIG.TILE_ZOOM_MIN; z <= CONFIG.TILE_ZOOM_MAX; z++) all.push(...tilesForBBox(z));
    const total = all.length; let done = 0, failed = 0;
    const CONCURRENT = 4;
    for (let i = 0; i < all.length; i += CONCURRENT) {
      const batch = all.slice(i, i + CONCURRENT);
      await Promise.all(batch.map(async t => {
        const key = tileKey(t.z, t.x, t.y);
        if (await Storage.get('tiles', key)) { done++; return; }
        try {
          const resp = await fetch(tileUrl(t.z, t.x, t.y));
          if (!resp.ok) { failed++; done++; return; }
          await Storage.put('tiles', key, await resp.blob());
        } catch (e) { failed++; }
        done++;
      }));
      if (progressCb) progressCb(done/total, failed);
      await new Promise(r => setTimeout(r, 30));
    }
    return { total, done, failed };
  }
  return { download, tileKey, tileUrl, tilesForBBox };
})();

/* ===========================================================
   UI
   =========================================================== */
const UI = (() => {
  let map = null, positionMarker = null, accuracyCircle = null;
  let traceLine = null, tilesLayer = null, poiLayer = null;
  let addPoiMode = false;

  const OfflineTileLayer = L.TileLayer.extend({
    createTile: function(coords, done) {
      const tile = document.createElement('img'); tile.alt = '';
      const key = `${coords.z}/${coords.x}/${coords.y}`;
      Storage.get('tiles', key).then(blob => {
        if (blob) { tile.src = URL.createObjectURL(blob); tile.onload = () => done(null, tile); }
        else {
          const url = `https://${['a','b','c'][(coords.x+coords.y)%3]}.tile.openstreetmap.org/${coords.z}/${coords.x}/${coords.y}.png`;
          if (navigator.onLine) {
            fetch(url).then(r => r.blob()).then(b => {
              Storage.put('tiles', key, b);
              tile.src = URL.createObjectURL(b); tile.onload = () => done(null, tile);
            }).catch(() => { tile.src = ''; done(null, tile); });
          } else { tile.style.background = 'var(--map-bg)'; done(null, tile); }
        }
      }).catch(() => done(null, tile));
      return tile;
    }
  });

  function init() {
    map = L.map('map', { zoomControl: true, attributionControl: true })
          .setView(CONFIG.DEFAULT_CENTER, CONFIG.DEFAULT_ZOOM);
    tilesLayer = new OfflineTileLayer('', {
      minZoom: CONFIG.TILE_ZOOM_MIN, maxZoom: CONFIG.TILE_ZOOM_MAX + 2,
      attribution: '© OpenStreetMap · Navigator IDF'
    }).addTo(map);
    positionMarker = L.marker(CONFIG.DEFAULT_CENTER, {
      icon: L.divIcon({ className: 'position-marker', iconSize: [22,22], iconAnchor: [11,11] }),
      interactive: false
    });
    accuracyCircle = L.circle(CONFIG.DEFAULT_CENTER, { radius: 30, className: 'accuracy-circle' });
    traceLine = L.polyline([], { className: 'trace-line' });
    poiLayer = L.layerGroup().addTo(map);

    map.on('click', (e) => {
      if (State.recalMode) {
        DeadReckoning.setStart(e.latlng.lat, e.latlng.lng, 5);
        State.recalMode = false;
        document.getElementById('recalHint').classList.add('hidden');
        showToast('Position recalée ✓');
      } else if (addPoiMode) {
        promptAddPoi(e.latlng.lat, e.latlng.lng);
        addPoiMode = false;
        document.getElementById('recalHint').classList.add('hidden');
      }
    });

    bindUIEvents();
    renderPois();
    updateDiagnostic();
    refreshStorageInfo();
    SolarTheme.apply();
    startUiLoop();
  }

  function bindUIEvents() {
    document.getElementById('btnStart').onclick = onToggleStart;
    document.getElementById('btnRecal').onclick = () => {
      State.recalMode = true;
      document.getElementById('recalHint').querySelector('p').textContent =
        'Touchez la carte à votre position réelle';
      document.getElementById('recalHint').classList.remove('hidden');
    };
    document.getElementById('btnCenter').onclick = () => {
      if (State.position) map.setView([State.position.lat, State.position.lon], map.getZoom());
      else showToast('Position non définie');
    };
    document.getElementById('btnTrack').onclick = onToggleTrack;
    document.getElementById('btnMenu').onclick = () => document.getElementById('sideMenu').classList.remove('hidden');
    document.getElementById('btnCloseMenu').onclick = () => document.getElementById('sideMenu').classList.add('hidden');
    document.getElementById('btnDownloadTiles').onclick = onDownloadTiles;
    document.getElementById('btnDownloadDEM').onclick = onDownloadDEM;
    document.getElementById('btnExportGpx').onclick = () => Track.exportGPX();
    document.getElementById('btnAddPoi').onclick = () => {
      addPoiMode = true;
      document.getElementById('sideMenu').classList.add('hidden');
      document.getElementById('recalHint').querySelector('p').textContent =
        'Touchez la carte pour ajouter un repère';
      document.getElementById('recalHint').classList.remove('hidden');
    };
    document.getElementById('btnCancelRecal').onclick = () => {
      State.recalMode = false; addPoiMode = false;
      document.getElementById('recalHint').classList.add('hidden');
    };
    document.getElementById('inputStrideCm').oninput = (e) => {
      const v = parseInt(e.target.value);
      if (v >= 40 && v <= 120) State.strideCm = v;
    };
    document.querySelectorAll('input[name="posSource"]').forEach(el => {
      el.onchange = (e) => { State.source = e.target.value; };
    });
    document.querySelectorAll('input[name="theme"]').forEach(el => {
      el.onchange = (e) => { State.theme = e.target.value; SolarTheme.apply(); };
    });
    document.getElementById('panelHandle').onclick = () =>
      document.getElementById('infoPanel').classList.toggle('collapsed');
  }

  async function onToggleStart() {
    const btn = document.getElementById('btnStart');
    if (!State.running) {
      const ok = await Sensors.requestPermissions();
      if (!ok) { showToast('Permissions capteurs refusées'); return; }
      await Sensors.startCompass();
      await Sensors.startAccelerometer();
      Sensors.startGNSS();
      State.running = true;
      btn.classList.add('active');
      btn.querySelector('.btn-icon').textContent = '■';
      btn.querySelector('.btn-label').textContent = 'STOP';
      document.getElementById('btnRecal').disabled = false;
      document.getElementById('statusDot').className = 'status-dot active';
      showToast('Navigation activée');
      setTimeout(() => {
        if (!State.position) {
          State.recalMode = true;
          document.getElementById('recalHint').querySelector('p').textContent =
            'Touchez la carte à votre position réelle';
          document.getElementById('recalHint').classList.remove('hidden');
        }
      }, 6000);
    } else {
      Sensors.stop();
      State.running = false;
      btn.classList.remove('active');
      btn.querySelector('.btn-icon').textContent = '▶';
      btn.querySelector('.btn-label').textContent = 'DÉMARRER';
      document.getElementById('btnRecal').disabled = true;
      document.getElementById('statusDot').className = 'status-dot';
      document.getElementById('modeValue').textContent = 'STOP';
    }
  }

  function onToggleTrack() {
    const btn = document.getElementById('btnTrack');
    if (!State.recordingTrack) {
      Track.start();
      btn.classList.add('active');
      btn.querySelector('.btn-label').textContent = 'ARRÊT REC';
      showToast('Enregistrement démarré');
    } else {
      Track.stop();
      btn.classList.remove('active');
      btn.querySelector('.btn-label').textContent = 'ENREGISTRER';
      showToast(`Trace : ${State.trackPoints.length} points`);
    }
  }

  async function onDownloadTiles() {
    const btn = document.getElementById('btnDownloadTiles');
    const row = document.getElementById('tilesProgressRow');
    const fill = document.getElementById('tilesProgressFill');
    const text = document.getElementById('tilesProgressText');
    btn.disabled = true; row.classList.remove('hidden'); text.textContent = '0%';
    try {
      const r = await Tiles.download((p) => {
        const pct = Math.round(p*100); fill.style.width = pct+'%'; text.textContent = pct+'%';
      });
      showToast(`Tuiles : ${r.done}/${r.total} (${r.failed} échecs)`);
      refreshStorageInfo();
    } catch (e) { showToast('Erreur téléchargement tuiles'); }
    finally { btn.disabled = false; }
  }

  async function onDownloadDEM() {
    const btn = document.getElementById('btnDownloadDEM');
    const row = document.getElementById('demProgressRow');
    const fill = document.getElementById('demProgressFill');
    const text = document.getElementById('demProgressText');
    btn.disabled = true; row.classList.remove('hidden'); text.textContent = '0%';
    try {
      await DEM.download((p) => {
        const pct = Math.round(p*100); fill.style.width = pct+'%'; text.textContent = pct+'%';
      });
      showToast('DEM téléchargé ✓'); refreshStorageInfo();
    } catch (e) { showToast('Erreur téléchargement DEM'); }
    finally { btn.disabled = false; }
  }

  function promptAddPoi(lat, lon) {
    const name = prompt('Nom du repère :', 'Repère');
    if (name) POI.add(name, lat, lon).then(() => { renderPois(); showToast('Repère ajouté ✓'); });
  }

  function renderPois() {
    poiLayer.clearLayers();
    for (const p of State.pois) {
      const m = L.marker([p.lat, p.lon], {
        icon: L.divIcon({ className: 'poi-marker', html: '◆', iconSize: [20,20], iconAnchor: [10,10] })
      });
      m.bindPopup(`<b>${p.name}</b><br><button onclick="window._removePoi('${p.id}')">Supprimer</button>`);
      poiLayer.addLayer(m);
    }
  }
  window._removePoi = (id) => { POI.remove(id).then(() => { renderPois(); map.closePopup(); }); };

  function updatePosition() {
    if (!State.position) return;
    const { lat, lon, accuracy } = State.position;
    if (!map.hasLayer(positionMarker)) positionMarker.addTo(map);
    positionMarker.setLatLng([lat, lon]);
    if (!map.hasLayer(accuracyCircle)) accuracyCircle.addTo(map);
    accuracyCircle.setLatLng([lat, lon]);
    accuracyCircle.setRadius(accuracy || 20);
    if (State.trace.length > 1) {
      if (!map.hasLayer(traceLine)) traceLine.addTo(map);
      traceLine.setLatLngs(State.trace);
    }
    State.altitudeMap = DEM.getAltitude(lat, lon);
    Coherence.evaluate();
    updateDataPanel();
  }

  function updateDataPanel() {
    const p = State.position;
    set('dataLat', p ? p.lat.toFixed(5) : '--');
    set('dataLon', p ? p.lon.toFixed(5) : '--');
    set('dataAltGnss', State.altitudeGnss !== null ? `${State.altitudeGnss.toFixed(0)} m` : '-- m');
    set('dataAltMap', State.altitudeMap !== null ? `${State.altitudeMap.toFixed(0)} m` : '-- m');
    let dTxt = '-- m';
    if (State.altitudeGnss !== null && State.altitudeMap !== null) {
      const d = State.altitudeGnss - State.altitudeMap;
      dTxt = (d >= 0 ? '+' : '') + d.toFixed(0) + ' m';
    }
    set('dataAltDelta', dTxt);
    set('dataHeading', State.heading !== null ? `${State.heading.toFixed(0)}°` : '---°');
    set('dataSteps', State.steps);
    set('dataDist', State.distance < 1000 ? `${State.distance.toFixed(0)} m` : `${(State.distance/1000).toFixed(2)} km`);
    set('dataAcc', p && p.accuracy ? `±${Math.round(p.accuracy)} m` : '±-- m');
    set('dataActivity', ActivityDetect.label(State.activity));

    const badge = document.getElementById('coherenceBadge');
    const value = document.getElementById('coherenceValue');
    badge.classList.remove('good','warn','bad');
    if (State.coherenceLevel === 'good') { badge.classList.add('good'); value.textContent = 'OK'; }
    else if (State.coherenceLevel === 'warn') { badge.classList.add('warn'); value.textContent = 'ÉCART'; }
    else if (State.coherenceLevel === 'bad') { badge.classList.add('bad'); value.textContent = 'DOUTEUX'; }
    else value.textContent = '--';

    const mv = document.getElementById('modeValue');
    if (!State.running) mv.textContent = 'STOP';
    else if (State.source === 'dr') mv.textContent = 'ESTIME';
    else if (State.gnssAvailable && State.source !== 'dr') mv.textContent = 'GNSS';
    else mv.textContent = 'ESTIME';
  }

  function set(id, txt) { document.getElementById(id).textContent = txt; }

  function updateCompass() {
    if (State.heading !== null) {
      document.getElementById('compassNeedle').style.transform =
        `translate(-50%, -50%) rotate(${-State.heading}deg)`;
      document.getElementById('compassHeading').textContent = `${State.heading.toFixed(0)}°`;
    }
  }

  function updateDiagnostic() {
    pill('diagGnss', State.gnssAvailable ? 'ok':'wait', State.gnssAvailable ? 'OK':'WAIT');
    pill('diagCompass', State.compassAvailable ? 'ok':'wait', State.compassAvailable ? 'OK':'WAIT');
    pill('diagAccel', State.accelAvailable ? 'ok':'wait', State.accelAvailable ? 'OK':'WAIT');
    pill('diagActivity', State.activity !== 'unknown' ? 'ok':'wait', ActivityDetect.label(State.activity));
  }
  function pill(id, cls, txt) { const el = document.getElementById(id); el.className = 'status-pill '+cls; el.textContent = txt; }

  async function refreshStorageInfo() {
    const tilesCount = await Storage.count('tiles').catch(() => 0);
    const demReady = await DEM.isReady();
    const usage = await Storage.estimateUsage();
    const mb = (usage.usage/1024/1024).toFixed(0);
    document.getElementById('storageInfo').textContent =
      `Tuiles: ${tilesCount} · DEM: ${demReady ? 'OK':'--'} · Total: ${mb} Mo`;
  }

  let toastTimer = null;
  function showToast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 2500);
  }

  let lastThemeCheck = 0;
  function startUiLoop() {
    function tick() {
      ActivityDetect.classify();
      DeadReckoning.tickRolling();
      updateCompass();
      updateDataPanel();
      updateDiagnostic();
      if (Date.now() - lastThemeCheck > 60000) { lastThemeCheck = Date.now(); SolarTheme.apply(); }
      requestAnimationFrame(tick);
    }
    tick();
  }

  return { init, updatePosition, showToast, refreshStorageInfo, renderPois };
})();

/* ===========================================================
   BOOTSTRAP
   =========================================================== */
window.addEventListener('DOMContentLoaded', async () => {
  if ('serviceWorker' in navigator) {
    try { await navigator.serviceWorker.register('sw.js'); }
    catch (e) { console.warn('SW register failed', e); }
  }
  await Storage.open();
  await DEM.load();
  await POI.load();
  UI.init();
});
