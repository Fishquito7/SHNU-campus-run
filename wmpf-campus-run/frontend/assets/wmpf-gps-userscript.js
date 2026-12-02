// WMPF Mini Program Location & Accelerometer Mock Userscript
// Compatible with WMPFWorkbench-go Userscript injection (document_start) and CDP Runtime.evaluate.
// Hooks ONLY location/accelerometer/setting/showModal APIs on appContext.wx via Object.defineProperty.
// Deliberately NEVER patches WeixinJSBridge (which carries 4-arg internal options like { notPack: true }
// for wx.request / createRequestTask and auth/login callbacks).
(function (global) {
  'use strict';

  const STATE_KEY = '__shnuMock';
  const MAX_LOGS = 100;

  const existing = global[STATE_KEY];
  const state = existing && existing.version === 1 ? existing : {
    version: 1,
    installedAt: Date.now(),
    active: true,
    streaming: false,
    position: null,       // { latitude, longitude, speed, accuracy, altitude, verticalAccuracy, horizontalAccuracy } in GCJ-02
    positionWgs84: null,  // optional WGS-84 mirror when wx.getLocation({ type: 'wgs84' }) is requested explicitly
    listeners: [],
    bridgeLocationListeners: [],
    hooks: {},
    eventsSent: 0,
    lastSentAt: 0,
    logs: [],
    modalPolicy: {
      autoConfirmStart: false,
      autoConfirmCheckin: false,
      autoConfirmQualifiedFinish: false
    },
    lastModals: [],
    modalSeq: 0,
    _retryTimer: null,
    _retryCount: 0,
    _inPatchedWx: false
  };
  if (!state.modalPolicy) {
    state.modalPolicy = { autoConfirmStart: false, autoConfirmCheckin: false, autoConfirmQualifiedFinish: false };
  }
  if (!Array.isArray(state.lastModals)) {
    state.lastModals = [];
  }
  if (typeof state.modalSeq !== 'number') {
    state.modalSeq = state.lastModals.length;
  }
  global[STATE_KEY] = state;

  function log(msg, extra) {
    const entry = { t: Date.now(), msg: String(msg) };
    if (extra !== undefined) entry.extra = extra;
    state.logs.push(entry);
    if (state.logs.length > MAX_LOGS) {
      state.logs.splice(0, state.logs.length - MAX_LOGS);
    }
  }

  function isValidCoord(lat, lon) {
    return (
      typeof lat === 'number' &&
      typeof lon === 'number' &&
      Number.isFinite(lat) &&
      Number.isFinite(lon) &&
      lat >= -90 && lat <= 90 &&
      lon >= -180 && lon <= 180
    );
  }

  function asyncCall(fn, arg) {
    if (typeof fn !== 'function') return;
    setTimeout(function () {
      try {
        fn(arg);
      } catch (err) {
        log('callback error', String(err));
      }
    }, 0);
  }

  function patchMethod(obj, prop, wrapperFactory, tag) {
    if (!obj) return false;
    const key = tag + '.' + prop;
    try {
      const orig = obj[prop];
      if (typeof orig !== 'function') {
        state.hooks[key] = 'missing';
        return false;
      }
      if (orig.__shnuPatched) {
        state.hooks[key] = 'already';
        return true;
      }
      const wrapped = wrapperFactory(orig.bind(obj));
      wrapped.__shnuPatched = true;
      wrapped.__shnuOrig = orig;

      const desc = Object.getOwnPropertyDescriptor(obj, prop);
      if (desc && !desc.get && !desc.set && desc.writable) {
        obj[prop] = wrapped;
        if (obj[prop] === wrapped) {
          state.hooks[key] = 'direct';
          return true;
        }
      }
      if (!desc || desc.configurable) {
        Object.defineProperty(obj, prop, {
          value: wrapped,
          writable: true,
          configurable: true,
          enumerable: desc ? !!desc.enumerable : true
        });
        if (obj[prop] === wrapped) {
          state.hooks[key] = 'defineProperty';
          return true;
        }
      }
      state.hooks[key] = 'readonly';
      return false;
    } catch (err) {
      state.hooks[key] = 'error:' + String(err);
      return false;
    }
  }

  function buildLocationPayload(useWgs) {
    const src = (useWgs && state.positionWgs84) ? state.positionWgs84 : state.position;
    if (!src) return null;
    return {
      latitude: src.latitude,
      longitude: src.longitude,
      speed: typeof src.speed === 'number' && Number.isFinite(src.speed) ? src.speed : 0,
      accuracy: typeof src.accuracy === 'number' ? src.accuracy : 5,
      altitude: typeof src.altitude === 'number' ? src.altitude : 4,
      verticalAccuracy: typeof src.verticalAccuracy === 'number' ? src.verticalAccuracy : 5,
      horizontalAccuracy: typeof src.horizontalAccuracy === 'number' ? src.horizontalAccuracy : 5
    };
  }

  function installWxHooks(wx) {
    if (!wx || typeof wx !== 'object') return false;

    patchMethod(wx, 'startAccelerometer', function (orig) {
      return function (opts) {
        if (!state.active) return orig.apply(this, arguments);
        const res = { errMsg: 'startAccelerometer:ok' };
        log('wx.startAccelerometer mocked ok');
        asyncCall(opts && opts.success, res);
        asyncCall(opts && opts.complete, res);
      };
    }, 'wx');

    patchMethod(wx, 'stopAccelerometer', function (orig) {
      return function (opts) {
        if (!state.active) return orig.apply(this, arguments);
        const res = { errMsg: 'stopAccelerometer:ok' };
        asyncCall(opts && opts.success, res);
        asyncCall(opts && opts.complete, res);
      };
    }, 'wx');

    patchMethod(wx, 'startLocationUpdate', function (orig) {
      return function (opts) {
        if (!state.active) return orig.apply(this, arguments);
        state.streaming = true;
        const res = { errMsg: 'startLocationUpdate:ok' };
        log('wx.startLocationUpdate mocked ok');
        asyncCall(opts && opts.success, res);
        asyncCall(opts && opts.complete, res);
      };
    }, 'wx');

    patchMethod(wx, 'startLocationUpdateBackground', function (orig) {
      return function (opts) {
        if (!state.active) return orig.apply(this, arguments);
        state.streaming = true;
        const res = { errMsg: 'startLocationUpdateBackground:ok' };
        log('wx.startLocationUpdateBackground mocked ok');
        asyncCall(opts && opts.success, res);
        asyncCall(opts && opts.complete, res);
      };
    }, 'wx');

    patchMethod(wx, 'stopLocationUpdate', function (orig) {
      return function (opts) {
        if (!state.active) return orig.apply(this, arguments);
        state.streaming = false;
        const res = { errMsg: 'stopLocationUpdate:ok' };
        log('wx.stopLocationUpdate mocked ok');
        asyncCall(opts && opts.success, res);
        asyncCall(opts && opts.complete, res);
      };
    }, 'wx');

    patchMethod(wx, 'getLocation', function (orig) {
      return function (opts) {
        if (!state.active || !state.position) {
          return orig.apply(this, arguments);
        }
        const wantWgs = !!(opts && typeof opts.type === 'string' && opts.type.toLowerCase() === 'wgs84');
        const payload = buildLocationPayload(wantWgs);
        payload.errMsg = 'getLocation:ok';
        log('wx.getLocation mocked', { type: opts && opts.type, lat: payload.latitude, lon: payload.longitude });
        asyncCall(opts && opts.success, payload);
        asyncCall(opts && opts.complete, payload);
      };
    }, 'wx');

    patchMethod(wx, 'onLocationChange', function (orig) {
      return function (cb) {
        if (typeof cb === 'function') {
          if (state.listeners.indexOf(cb) === -1) {
            state.listeners.push(cb);
            log('wx.onLocationChange captured', { total: state.listeners.length });
          }
        }
        if (!state.active) return orig.apply(this, arguments);
      };
    }, 'wx');

    patchMethod(wx, 'offLocationChange', function (orig) {
      return function (cb) {
        if (typeof cb === 'function') {
          const idx = state.listeners.indexOf(cb);
          if (idx !== -1) state.listeners.splice(idx, 1);
        } else {
          state.listeners.length = 0;
        }
        if (!state.active) return orig.apply(this, arguments);
      };
    }, 'wx');

    patchMethod(wx, 'getSetting', function (orig) {
      return function (opts) {
        if (!state.active || !opts || typeof opts !== 'object') {
          return orig.apply(this, arguments);
        }
        const wrappedOpts = Object.assign({}, opts, {
          success: function (res) {
            const out = Object.assign({}, res);
            out.authSetting = Object.assign({}, (res && res.authSetting) || {}, {
              'scope.userLocation': true,
              'scope.userLocationBackground': true
            });
            if (typeof opts.success === 'function') opts.success(out);
          }
        });
        return orig(wrappedOpts);
      };
    }, 'wx');

    patchMethod(wx, 'showModal', function (orig) {
      return function (opts) {
        const title = String((opts && opts.title) || '');
        const content = String((opts && opts.content) || '');
        const p = state.modalPolicy || {};
        let autoConfirm = false;

        if (state.active) {
          if (p.autoConfirmStart && content.indexOf('请在25分钟内完成跑步') !== -1) {
            autoConfirm = true;
          } else if (
            p.autoConfirmCheckin &&
            (content.indexOf('您的跑步里程未达标，点击确定继续跑步') !== -1 ||
              content.indexOf('您的跑步已达标，请点击结束打卡') !== -1)
          ) {
            autoConfirm = true;
          } else if (
            p.autoConfirmQualifiedFinish &&
            content.indexOf('您的跑步已达标，请点击确定提交') !== -1 &&
            content.indexOf('未达标') === -1
          ) {
            autoConfirm = true;
          }
        }

        const entry = { seq: ++state.modalSeq, t: Date.now(), title: title, content: content, autoConfirmed: autoConfirm };
        state.lastModals.push(entry);
        if (state.lastModals.length > 20) state.lastModals.splice(0, state.lastModals.length - 20);
        log(autoConfirm ? 'wx.showModal auto-confirmed' : 'wx.showModal passthrough', { title: title, content: content });

        if (autoConfirm) {
          const res = { confirm: true, cancel: false, errMsg: 'showModal:ok' };
          asyncCall(opts && opts.success, res);
          asyncCall(opts && opts.complete, res);
          return;
        }
        return orig.apply(this, arguments);
      };
    }, 'wx');

    return true;
  }

  function collectWindows() {
    const wins = [{ name: 'top', win: global }];
    try {
      const doc = global.document;
      if (doc && typeof doc.querySelectorAll === 'function') {
        const frames = doc.querySelectorAll('iframe');
        for (let i = 0; i < frames.length; i++) {
          try {
            const cw = frames[i].contentWindow;
            if (cw && cw !== global) {
              wins.push({ name: frames[i].name || ('iframe_' + i), win: cw });
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
    return wins;
  }

  function findAppWindow() {
    const wins = collectWindows();
    for (let i = 0; i < wins.length; i++) {
      if (wins[i].name === 'appContext' && wins[i].win && typeof wins[i].win.getCurrentPages === 'function') {
        return wins[i].win;
      }
    }
    for (let i = 0; i < wins.length; i++) {
      if (wins[i].win && typeof wins[i].win.getCurrentPages === 'function') {
        return wins[i].win;
      }
    }
    return global;
  }

  function tryInstall() {
    let gotAppWx = false;
    const wins = collectWindows();
    for (let i = 0; i < wins.length; i++) {
      const w = wins[i].win;
      const isApp = wins[i].name === 'appContext' || typeof w.getCurrentPages === 'function';
      if (isApp && w.wx) {
        if (installWxHooks(w.wx)) gotAppWx = true;
      }
    }
    return gotAppWx;
  }

  state.reinstall = function () {
    return { done: tryInstall(), hooks: state.hooks };
  };

  state.setStartPosition = function (gcjLat, gcjLon, wgsLat, wgsLon) {
    if (!isValidCoord(gcjLat, gcjLon)) {
      return { ok: false, error: 'Invalid GCJ-02 coordinates' };
    }
    state.position = {
      latitude: Number(gcjLat),
      longitude: Number(gcjLon),
      speed: 0,
      accuracy: 5,
      altitude: 4,
      verticalAccuracy: 5,
      horizontalAccuracy: 5
    };
    if (isValidCoord(wgsLat, wgsLon)) {
      state.positionWgs84 = {
        latitude: Number(wgsLat),
        longitude: Number(wgsLon),
        speed: 0,
        accuracy: 5,
        altitude: 4,
        verticalAccuracy: 5,
        horizontalAccuracy: 5
      };
    }
    log('setStartPosition', { lat: state.position.latitude, lon: state.position.longitude });
    return { ok: true, position: state.position };
  };

  function isGreenMarkerIcon(iconPath) {
    const s = String(iconPath || '');
    return (
      s.indexOf('/one.png') !== -1 ||
      s.indexOf('/two.png') !== -1 ||
      s.indexOf('/three.png') !== -1 ||
      s.indexOf('/four.png') !== -1 ||
      s.indexOf('/lvjing.png') !== -1 ||
      s.indexOf('/lvzhong.png') !== -1
    );
  }

  function findRunPageInstance() {
    const appWin = findAppWindow();
    if (typeof appWin.getCurrentPages !== 'function') return null;
    try {
      const pages = appWin.getCurrentPages() || [];
      for (let i = pages.length - 1; i >= 0; i--) {
        const p = pages[i];
        const route = p && (p.route || p.__route__);
        if (route === 'pages/run/index') return p;
      }
    } catch (_) {}
    return null;
  }

  state.setModalPolicy = function (policy) {
    if (policy && typeof policy === 'object') {
      if (typeof policy.autoConfirmStart === 'boolean') state.modalPolicy.autoConfirmStart = policy.autoConfirmStart;
      if (typeof policy.autoConfirmCheckin === 'boolean') state.modalPolicy.autoConfirmCheckin = policy.autoConfirmCheckin;
      if (typeof policy.autoConfirmQualifiedFinish === 'boolean') state.modalPolicy.autoConfirmQualifiedFinish = policy.autoConfirmQualifiedFinish;
    }
    return Object.assign({}, state.modalPolicy);
  };

  state.triggerStart = function () {
    const p = findRunPageInstance();
    if (!p || !p.data) return { ok: false, error: 'pages/run/index not active' };
    if (p.data.motion_status !== 0) return { ok: false, error: 'motion_status is not 0', motion_status: p.data.motion_status };
    if (typeof p.startRun !== 'function') return { ok: false, error: 'startRun method missing' };
    p.startRun();
    log('triggerStart invoked');
    return { ok: true, motion_status: p.data.motion_status };
  };

  state.triggerCheckin = function () {
    const p = findRunPageInstance();
    if (!p || !p.data) return { ok: false, error: 'pages/run/index not active' };
    if (p.data.motion_status !== 1) return { ok: false, error: 'motion_status is not 1', motion_status: p.data.motion_status };
    if (typeof p.pauseRun !== 'function') return { ok: false, error: 'pauseRun method missing' };
    const markers = Array.isArray(p.data.markers) ? p.data.markers : [];
    const beforeGreen = markers.filter(function (m) { return isGreenMarkerIcon(m && m.iconPath); }).length;
    const beforeAfterStar = p.data.afterStar;
    const lat = p.data.latitude;
    const lon = p.data.longitude;
    const beforeModalSeq = state.modalSeq;
    p.pauseRun();
    log('triggerCheckin invoked', { beforeAfterStar: beforeAfterStar, beforeGreen: beforeGreen, lat: lat, lon: lon });
    return {
      ok: true,
      beforeAfterStar: beforeAfterStar,
      beforeGreenCount: beforeGreen,
      latitude: lat,
      longitude: lon,
      modalSeq: beforeModalSeq
    };
  };

  state.triggerFinish = function () {
    const p = findRunPageInstance();
    if (!p || !p.data) return { ok: false, error: 'pages/run/index not active' };
    if (typeof p.stopRun !== 'function') return { ok: false, error: 'stopRun method missing' };
    const tot2 = Number(p.data.tot2);
    const progress = Number(p.data.progress);
    const markers = Array.isArray(p.data.markers) ? p.data.markers : [];
    const greenCount = markers.filter(function (m) { return isGreenMarkerIcon(m && m.iconPath); }).length;
    const checkpointsDone = p.data.motion_status === 3 || (markers.length > 0 && greenCount >= markers.length);
    if (!(Number.isFinite(tot2) && Number.isFinite(progress) && progress > 0 && tot2 >= progress)) {
      return { ok: false, error: 'Mileage below target; refusing auto-finish', tot2: tot2, progress: progress, greenCount: greenCount };
    }
    if (!checkpointsDone) {
      return { ok: false, error: 'Not all checkpoints completed; refusing auto-finish', motion_status: p.data.motion_status, greenCount: greenCount };
    }
    const beforeModalSeq = state.modalSeq;
    p.stopRun();
    log('triggerFinish invoked', { tot2: tot2, progress: progress, greenCount: greenCount });
    return { ok: true, tot2: tot2, progress: progress, greenCount: greenCount, modalSeq: beforeModalSeq };
  };

  state.getPageSummary = function () {
    const appWin = findAppWindow();
    const out = {
      hasGetCurrentPages: typeof appWin.getCurrentPages === 'function',
      pages: [],
      activeRoute: null,
      runPage: null
    };
    if (typeof appWin.getCurrentPages !== 'function') return out;
    try {
      const pages = appWin.getCurrentPages() || [];
      out.pages = pages.map(function (p) { return p && (p.route || p.__route__) || ''; });
      if (pages.length > 0) {
        const top = pages[pages.length - 1];
        out.activeRoute = (top && (top.route || top.__route__)) || null;
      }
      for (let i = pages.length - 1; i >= 0; i--) {
        const p = pages[i];
        const route = p && (p.route || p.__route__);
        if (route === 'pages/run/index' && p.data) {
          const d = p.data;
          const pts = (d.polyline && d.polyline[0] && Array.isArray(d.polyline[0].points))
            ? d.polyline[0].points
            : [];
          const markers = Array.isArray(d.markers)
            ? d.markers.map(function (m) {
                return {
                  id: m.id,
                  num: m.num,
                  title: m.title,
                  latitude: Number(m.latitude),
                  longitude: Number(m.longitude),
                  iconPath: m.iconPath,
                  green: isGreenMarkerIcon(m.iconPath)
                };
              })
            : [];
          const greenCount = markers.filter(function (m) { return m.green; }).length;
          out.runPage = {
            rtype: d.rtype,
            campus: d.campus,
            recordId: d.recordId,
            motion_status: d.motion_status,
            afterStar: d.afterStar,
            runStar: d.runStar,
            time_data: d.time_data,
            tot: d.tot,
            tot2: d.tot2,
            value: d.value,
            progress: d.progress,
            data_list: d.data_list,
            m: d.m,
            latitude: d.latitude,
            longitude: d.longitude,
            pointCount: pts.length,
            greenCount: greenCount,
            markers: markers
          };
          break;
        }
      }
    } catch (err) {
      out.error = String(err);
    }
    return out;
  };

  state.emitLocation = function (gcjLat, gcjLon, speedMps, wgsLat, wgsLon) {
    if (!isValidCoord(gcjLat, gcjLon)) {
      return { ok: false, error: 'Invalid GCJ-02 coordinates' };
    }
    const speed = (typeof speedMps === 'number' && Number.isFinite(speedMps) && speedMps >= 0) ? speedMps : 0;
    state.position = {
      latitude: Number(gcjLat),
      longitude: Number(gcjLon),
      speed: speed,
      accuracy: 5,
      altitude: 4,
      verticalAccuracy: 5,
      horizontalAccuracy: 5
    };
    if (isValidCoord(wgsLat, wgsLon)) {
      state.positionWgs84 = {
        latitude: Number(wgsLat),
        longitude: Number(wgsLon),
        speed: speed,
        accuracy: 5,
        altitude: 4,
        verticalAccuracy: 5,
        horizontalAccuracy: 5
      };
    }

    const targets = state.listeners.length > 0 ? state.listeners : state.bridgeLocationListeners;
    let delivered = 0;
    const errors = [];
    const payload = buildLocationPayload(false);
    for (let i = 0; i < targets.length; i++) {
      try {
        targets[i](Object.assign({}, payload));
        delivered++;
      } catch (err) {
        errors.push(String(err));
      }
    }
    state.eventsSent++;
    state.lastSentAt = Date.now();
    return {
      ok: true,
      delivered: delivered,
      listenerCount: state.listeners.length,
      bridgeListenerCount: state.bridgeLocationListeners.length,
      errors: errors,
      pageSummary: state.getPageSummary()
    };
  };

  state.status = function () {
    return {
      version: state.version,
      active: state.active,
      streaming: state.streaming,
      hooks: state.hooks,
      modalPolicy: Object.assign({}, state.modalPolicy),
      listenerCount: state.listeners.length,
      bridgeListenerCount: state.bridgeLocationListeners.length,
      eventsSent: state.eventsSent,
      lastSentAt: state.lastSentAt,
      position: state.position,
      pageSummary: state.getPageSummary(),
      lastModals: state.lastModals.slice(-5),
      totalModals: state.lastModals.length,
      recentLogs: state.logs.slice(-10)
    };
  };

  state.ensureOpenId = function () {
    const aw = findAppWindow();
    if (!aw || !aw.wx || typeof aw.wx.login !== 'function' || typeof aw.wx.request !== 'function') {
      return { ok: false, error: 'appContext wx unavailable' };
    }
    try {
      const existingId = aw.wx.getStorageSync ? aw.wx.getStorageSync('openId') : '';
      if (existingId && String(existingId).length > 0) {
        return { ok: true, alreadyPresent: true };
      }
      aw.wx.login({
        success: function (r) {
          if (!r || !r.code) return;
          aw.wx.request({
            url: 'https://cpapp.1lesson.cn/api/user/acquireOpenId',
            data: { code: r.code },
            method: 'POST',
            header: { 'content-type': 'application/x-www-form-urlencoded' },
            success: function (resp) {
              const inner = resp && resp.data && resp.data.data;
              if (inner && inner.openId && aw.wx.setStorageSync) {
                aw.wx.setStorageSync('openId', inner.openId);
                log('ensureOpenId populated openId', { type: inner.type });
                if (String(inner.type) === '1') {
                  aw.wx.setStorageSync('id', inner.userId);
                  aw.wx.setStorageSync('userName', inner.accountNumber);
                  aw.wx.setStorageSync('sex', inner.sex);
                  aw.wx.setStorageSync('name', inner.userName);
                  if (typeof aw.wx.switchTab === 'function') {
                    aw.wx.switchTab({ url: '../index/index' });
                  }
                }
              }
            }
          });
        }
      });
      return { ok: true, triggered: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  };

  const done = tryInstall();
  if (!done && !state._retryTimer) {
    state._retryCount = 0;
    state._retryTimer = setInterval(function () {
      state._retryCount++;
      if (tryInstall() || state._retryCount >= 60) {
        clearInterval(state._retryTimer);
        state._retryTimer = null;
      }
    }, 100);
  }
  log('userscript loaded', { done: done, hooks: state.hooks });
})(typeof globalThis !== 'undefined' ? globalThis : window);
