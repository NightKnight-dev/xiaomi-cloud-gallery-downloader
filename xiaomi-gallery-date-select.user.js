// ==UserScript==
// @name         小米云相册批量下载助手
// @namespace    local.xiaomi-gallery-date-select
// @version      2.2.3
// @license      MIT
// @description  多选月份，保存照片和视频到所选目录，大文件优先流式保存并记录失败项目。
// @match        https://i.mi.com/gallery/h5
// @match        https://i.mi.com/gallery/h5/*
// @run-at       document-idle
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @connect      mi.com
// @connect      mi-img.com
// @connect      xiaomi.com
// @connect      xiaomi.net
// @sandbox      JavaScript
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  const hostId = 'xiaomi-gallery-date-select';
  if (document.getElementById(hostId)) return;

  const timelineSelector = '[class*="galleries-pc-"] [class*="photo-list-"]';
  const dayButtonSelector = ':scope > [class*="title-"] > [class*="ico-select-"]';
  const batchSize = 8;
  const retryDelay = 5_000;
  const batchTimeout = 20_000;
  const transferIdleTimeout = 120_000;
  const streamFileThreshold = 512 * 1_048_576;
  const checksumChunkSize = 4 * 1_048_576;
  const formHeaders = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const failureListStem = '下载失败清单';
  const failureListName = '下载失败清单.csv';
  const failureListHeader = '记录时间（UTC）,原文件名,拍摄时间,拍摄时间来源,相册日期,大小（字节）,失败阶段,失败原因\r\n';
  const localTimeFormat = new Intl.DateTimeFormat('sv-SE', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let activeJob = null;
  let shownDays = null;
  let directory = null;
  let refreshRequired = false;
  let drainingHandoff = false;
  const selectedByYear = new Map();
  const unsavedFailureRows = [];

  const onPhotosPage = () => /^#?(?:\/photo\/?|\/)?$/.test(location.hash);

  function findPhotoList() {
    const timeline = document.querySelector(timelineSelector);
    if (!timeline) return null;

    // React 16/17 attach a fiber to mounted DOM nodes. The desktop list owns
    // the timeline, its loading action and the current native selection.
    const fiberKey = Object.keys(timeline).find((key) =>
      /^__react(?:Fiber|InternalInstance)\$/.test(key));
    for (let fiber = timeline[fiberKey]; fiber; fiber = fiber.return) {
      const instance = fiber.stateNode;
      const props = instance?.props;
      if (typeof instance?.getNodes === 'function' &&
          typeof props?.loadPhotosOfAlbum === 'function' &&
          props.albumId != null && typeof props.days?.toArray === 'function' &&
          typeof props.byDay?.get === 'function' && typeof props.selected?.get === 'function') {
        return { timeline, instance };
      }
    }
    return null;
  }

  const host = document.createElement('div');
  host.id = hostId;
  host.style.cssText = 'position:fixed;right:24px;bottom:20px;z-index:10000';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      :host{font:14px/1.5 system-ui,sans-serif;color:#20242a;color-scheme:light}
      button,select{font:inherit;color:inherit;box-sizing:border-box}
      button{cursor:pointer;border:1px solid #d7dce3;border-radius:8px;background:#fff;padding:6px 12px}
      button:disabled{cursor:default;opacity:.48}
      button.primary{background:#b64400;border-color:#b64400;color:#fff}
      #open{display:block;margin-left:auto;box-shadow:0 2px 10px #0002}
      section{width:min(290px,calc(100vw - 80px));padding:14px;margin-bottom:8px;
        border:1px solid #d7dce3;border-radius:12px;background:#fff;box-shadow:0 5px 24px #0002}
      .row{display:flex;gap:8px;margin-top:10px}
      label{flex:1;min-width:0}
      select{display:block;width:100%;padding:4px 6px;margin-top:3px;
        background:#fff;border:1px solid #d7dce3;border-radius:6px}
      fieldset{margin:10px 0 0;border:1px solid #d7dce3;border-radius:8px;padding:6px 9px 9px}
      legend{padding:0 4px}
      #months{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-top:5px}
      #months label{display:flex;align-items:center;white-space:nowrap;font-size:12px}
      #months input,#allMonths{accent-color:#b64400}
      #folderName{align-self:center;min-width:0;overflow-wrap:anywhere}
      p{margin:10px 0 0;color:#4b5563;overflow-wrap:anywhere}
    </style>
    <section id="panel" hidden aria-label="按月或按年勾选">
      <strong>按日期勾选和下载</strong>
      <div class="row"><label>年份<select id="year" disabled></select></label></div>
      <fieldset id="monthField" disabled>
        <legend>月份</legend>
        <label><input id="allMonths" type="checkbox"> 本年全选</label>
        <div id="months"></div>
      </fieldset>
      <p id="periodSummary">尚未选择月份</p>
      <div class="row">
        <button type="button" id="folder">选择保存文件夹</button>
        <span id="folderName">尚未选择</span>
      </div>
      <div class="row">
        <button type="button" id="select" disabled>只勾选</button>
        <button type="button" id="download" class="primary" disabled>下载缺少的文件</button>
        <button type="button" id="stop" hidden>停止</button>
      </div>
      <p id="status" role="status" aria-live="polite">正在读取相册日期…</p>
      <button type="button" id="exportFailures" hidden>导出未保存的失败记录</button>
    </section>
    <button type="button" id="open" aria-controls="panel" aria-expanded="false">按月／年勾选</button>`;
  document.body.append(host);

  const panel = root.getElementById('panel');
  const open = root.getElementById('open');
  const year = root.getElementById('year');
  const monthField = root.getElementById('monthField');
  const months = root.getElementById('months');
  const allMonths = root.getElementById('allMonths');
  const periodSummary = root.getElementById('periodSummary');
  const folder = root.getElementById('folder');
  const folderName = root.getElementById('folderName');
  const select = root.getElementById('select');
  const download = root.getElementById('download');
  const stop = root.getElementById('stop');
  const status = root.getElementById('status');
  const exportFailures = root.getElementById('exportFailures');
  const setStatus = (message) => { status.textContent = message; };

  function setOptions(control, options) {
    const previous = control.value;
    control.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    if (options.some(([value]) => previous === value)) control.value = previous;
  }

  function monthInputs() {
    return Array.from(months.querySelectorAll('input'));
  }

  function updateButtons() {
    const disabled = Boolean(activeJob) || !year.value;
    year.disabled = monthField.disabled = disabled;
    select.disabled = disabled || !selectedByYear.size;
    download.disabled = select.disabled || refreshRequired || drainingHandoff;
    folder.disabled = Boolean(activeJob);
  }

  function availableMonths(yearValue) {
    return [...new Set((shownDays?.toArray() || [])
      .filter((day) => /^\d{8}$/.test(day) && day.startsWith(yearValue))
      .map((day) => day.slice(4, 6)))].sort();
  }

  function fillMonths() {
    const previous = selectedByYear.get(year.value) || new Set();
    const available = availableMonths(year.value);
    months.replaceChildren(...available.map((value) => {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = value;
      input.checked = previous.has(value);
      label.append(input, `${Number(value)} 月`);
      return label;
    }));
    updateAllMonths();
  }

  function updateAllMonths() {
    const inputs = monthInputs();
    const checkedMonths = inputs.filter((input) => input.checked).map((input) => input.value);
    const checked = checkedMonths.length;
    if (checked) selectedByYear.set(year.value, new Set(checkedMonths));
    else selectedByYear.delete(year.value);
    allMonths.checked = inputs.length > 0 && checked === inputs.length;
    allMonths.indeterminate = checked > 0 && checked < inputs.length;
    periodSummary.textContent = selectedRange()?.label || '尚未选择月份';
    updateButtons();
  }

  function refreshPanel() {
    host.hidden = !onPhotosPage();
    if (host.hidden || panel.hidden || activeJob) return;
    const list = findPhotoList();
    const days = list?.instance.props.days || null;
    if (days === shownDays && year.options.length) return;
    shownDays = days;
    const hadYears = year.options.length > 0;
    const dates = (days?.toArray() || []).filter((day) => /^\d{8}$/.test(day));
    const years = [...new Set(dates.map((day) => day.slice(0, 4)))].sort().reverse();
    setOptions(year, years.map((value) => [value, `${value} 年`]));
    fillMonths();
    if (years.length && !hadYears) {
      setStatus('可跨年选择多个月份。');
    } else if (!years.length) {
      setStatus('暂未读到日期。请确认已登录，并打开「照片」页。');
    }
  }

  function setRunning(running) {
    updateButtons();
    stop.hidden = !running;
    stop.disabled = false;
  }

  function selectedRange() {
    if (!selectedByYear.size) return null;
    const byYear = new Map(selectedByYear);
    const label = [...byYear].sort(([a], [b]) => b.localeCompare(a)).map(([yearValue, values]) => {
      if (values.size === availableMonths(yearValue).length) return `${yearValue} 年全年`;
      return `${yearValue} 年 ${[...values].map(Number).join('、')} 月`;
    }).join(' / ');
    return {
      label,
      includes: (day) => /^\d{8}$/.test(day) && byYear.get(day.slice(0, 4))?.has(day.slice(4, 6)),
    };
  }

  function stillOnList(job) {
    return !job.stopped && onPhotosPage() && job.timeline.isConnected &&
      job.instance.props.albumId === job.albumId;
  }

  function pendingDates(job, dates) {
    const { byDay } = job.instance.props;
    return dates.filter((day) => byDay.get(day)?.get('hasMore'));
  }

  async function loadDates(job, dates) {
    let deadline = Date.now() + batchTimeout;
    let nextRequest = 0;
    let previousProgress = '';
    while (stillOnList(job)) {
      const pending = pendingDates(job, dates);
      const now = Date.now();
      const { byDay } = job.instance.props;
      const progress = pending.map((day) => `${day}:${byDay.get(day).get('pageIndex')}`).join();
      if (progress !== previousProgress) {
        deadline = now + batchTimeout;
        previousProgress = progress;
      }
      if (!pending.length || now >= deadline) return;
      if (now >= nextRequest) {
        // The site's own lazy loader handles paging and concurrency.
        job.instance.props.loadPhotosOfAlbum(pending.map((date) => ({ albumId: job.albumId, date })));
        nextRequest = now + retryDelay;
      }
      await pause(120);
    }
  }

  function clickDay(job, day) {
    const { byDay, selected } = job.instance.props;
    const group = byDay.get(day);
    if (!group || group.get('hasMore')) return;
    const ids = group.get('ids');
    if (!ids?.size || ids.every((id) => selected.get(id))) return;

    // Only this exact date header can receive a click. In the site's reducer,
    // clicking a partially selected day selects the rest of that day's media.
    job.timeline.querySelector(`[data-day="${day}"]`)
      ?.querySelector(dayButtonSelector)?.click();
  }

  function summarize(job, dates) {
    const { byDay, selected } = job.instance.props;
    const verifiedIds = new Set();
    let missing = 0;
    for (const day of dates) {
      const group = byDay.get(day);
      if (!group) continue; // The site can remove dates with no distinct media.
      const ids = group.get('ids');
      if (group.get('hasMore') || !ids || !ids.every((id) => selected.get(id))) {
        missing += 1;
        continue;
      }
      ids.forEach((id) => verifiedIds.add(id));
    }
    return { count: verifiedIds.size, missing };
  }

  async function selectRange() {
    if (activeJob || !onPhotosPage()) return;
    const list = findPhotoList();
    if (!list) {
      setStatus('暂时无法连接相册列表。请刷新「照片」页后重试。');
      return;
    }
    const range = selectedRange();
    if (!range) return;
    const { days, albumId } = list.instance.props;
    const { label } = range;
    const dates = days.toArray().filter(range.includes);
    if (!dates.length) {
      setStatus(`${label}暂无照片或视频。`);
      return;
    }

    const job = { ...list, albumId, stopped: false };
    activeJob = job;
    setRunning(true);
    try {
      for (let offset = 0; offset < dates.length && stillOnList(job); offset += batchSize) {
        const batch = dates.slice(offset, offset + batchSize);
        setStatus(`${label} · 正在处理第 ${offset + 1}–${offset + batch.length} 天，共 ${dates.length} 天…`);
        await loadDates(job, batch);
        for (const day of batch) {
          if (!stillOnList(job)) break;
          clickDay(job, day);
        }
        // Give the page time to update the selection toolbar between batches.
        await pause(35);
      }

      if (!job.timeline.isConnected || !onPhotosPage()) {
        setStatus('已离开照片页，本次勾选已结束。');
        return;
      }
      const { count, missing } = summarize(job, dates);
      if (job.stopped) {
        setStatus(`${label} · 已停止，已确认勾选 ${count} 项。可以再次运行以继续。`);
      } else if (missing) {
        setStatus(`${label} · 已确认勾选 ${count} 项，另有 ${missing} 天未完成。请再次点击以继续。`);
      } else {
        setStatus(`${label} · 已勾选 ${count} 项照片和视频。可使用网页的「下载」按钮。`);
      }
    } catch (error) {
      console.warn('[小米云相册按月／年勾选]', error);
      setStatus('勾选中断。可以再次尝试，网页中已经完成的勾选会保留。');
    } finally {
      activeJob = null;
      setRunning(false);
    }
  }

  async function chooseDirectory() {
    if (typeof window.showDirectoryPicker !== 'function') {
      setStatus('这里无法打开文件夹选择器，请用 Edge 的普通窗口打开小米云相册。');
      return null;
    }
    try {
      directory = await window.showDirectoryPicker({ mode: 'readwrite', id: 'xiaomi-gallery-export' });
      folderName.textContent = directory.name;
      setStatus('保存文件夹已选定。');
      return directory;
    } catch (error) {
      if (error.name !== 'AbortError') setStatus('无法访问该位置，请选择一个可写的普通文件夹。');
      return null;
    }
  }

  function fileNameFor(name, id) {
    let safe = String(name || `mi-${id}`).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[ .]+$/, '');
    if (!safe) safe = '小米云相册文件';
    if (/^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(safe)) safe = `_${safe}`;
    return safe;
  }

  async function readDirectory(job, target) {
    const index = { names: new Set(), bySize: new Map() };
    for await (const [name, handle] of target.entries()) {
      if (!stillOnList(job)) break;
      index.names.add(name.toLowerCase());
      if (handle.kind !== 'file' || /^下载失败清单(?:-.+)?\.csv$/i.test(name)) continue;
      try {
        const file = await withTransferDeadline(handle.getFile(), job.controller.signal);
        if (file.size <= 0) continue;
        const files = index.bySize.get(file.size) || [];
        files.push({ handle, lastModified: file.lastModified, digest: null });
        index.bySize.set(file.size, files);
      } catch (error) {
        if (error.name !== 'NotFoundError') throw error;
      }
    }
    return index;
  }

  function digestAsHex(bytes) {
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function fileSha1(file, signal) {
    if (file.size <= checksumChunkSize) {
      const bytes = await withTransferDeadline(file.arrayBuffer(), signal);
      return digestAsHex(await withTransferDeadline(crypto.subtle.digest('SHA-1', bytes), signal));
    }

    // Album metadata supplies a SHA-1 checksum. Read aligned slices so a
    // multi-gigabyte file never has to fit in a single ArrayBuffer.
    const state = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
    const words = new Int32Array(80);
    const rotate = (word, places) => (word << places) | (word >>> (32 - places));

    function hashBlock(view, offset) {
      for (let i = 0; i < 16; i++) words[i] = view.getInt32(offset + i * 4);
      for (let i = 16; i < 80; i++) words[i] = rotate(words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16], 1);
      let a = state[0];
      let b = state[1];
      let c = state[2];
      let d = state[3];
      let e = state[4];
      for (let i = 0; i < 80; i++) {
        let mix;
        let constant;
        if (i < 20) {
          mix = (b & c) | (~b & d);
          constant = 0x5a827999;
        } else if (i < 40) {
          mix = b ^ c ^ d;
          constant = 0x6ed9eba1;
        } else if (i < 60) {
          mix = (b & c) | (b & d) | (c & d);
          constant = 0x8f1bbcdc;
        } else {
          mix = b ^ c ^ d;
          constant = 0xca62c1d6;
        }
        const next = (rotate(a, 5) + mix + e + constant + words[i]) | 0;
        e = d;
        d = c;
        c = rotate(b, 30);
        b = a;
        a = next;
      }
      state[0] += a;
      state[1] += b;
      state[2] += c;
      state[3] += d;
      state[4] += e;
    }

    const alignedSize = file.size - (file.size % 64);
    for (let offset = 0; offset < alignedSize; offset += checksumChunkSize) {
      signal.throwIfAborted();
      const part = file.slice(offset, Math.min(alignedSize, offset + checksumChunkSize));
      const view = new DataView(await withTransferDeadline(part.arrayBuffer(), signal));
      for (let position = 0; position < view.byteLength; position += 64) hashBlock(view, position);
    }
    const tailSize = file.size - alignedSize;
    const padding = new Uint8Array(tailSize < 56 ? 64 : 128);
    if (tailSize) {
      padding.set(new Uint8Array(await withTransferDeadline(file.slice(alignedSize).arrayBuffer(), signal)));
    }
    padding[tailSize] = 0x80;
    const finalBlocks = new DataView(padding.buffer);
    finalBlocks.setBigUint64(padding.length - 8, BigInt(file.size) * 8n);
    for (let position = 0; position < padding.length; position += 64) hashBlock(finalBlocks, position);
    return Array.from(state, (word) => word.toString(16).padStart(8, '0')).join('');
  }

  async function findDuplicate(job, index, media) {
    if (!media.size || !/^[a-f0-9]{40}$/.test(media.digest)) return false;
    const signal = job.controller.signal;
    let unreadable;
    for (const candidate of index.bySize.get(media.size) || []) {
      if (!stillOnList(job)) return false;
      try {
        const file = await withTransferDeadline(candidate.handle.getFile(), signal);
        if (file.size !== media.size) continue;
        if (!candidate.digest || file.lastModified !== candidate.lastModified) {
          candidate.digest = await fileSha1(file, signal);
          candidate.lastModified = file.lastModified;
        }
        if (candidate.digest === media.digest) return true;
      } catch (error) {
        signal.throwIfAborted();
        if (error.name === 'NotAllowedError' || error.name === 'SecurityError') throw error;
        if (error.name !== 'NotFoundError') unreadable = error;
      }
    }
    if (unreadable) {
      const error = new Error('无法校验本地同大小文件，已暂缓下载以免产生副本');
      error.name = 'LocalChecksumUnavailable';
      throw error;
    }
    return false;
  }

  function nameWithSuffix(baseName, number) {
    const dot = baseName.lastIndexOf('.');
    const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
    const extension = dot > 0 ? baseName.slice(dot) : '';
    return `${stem} (${number})${extension}`;
  }

  function captureTimeFor(media) {
    const value = String(media.dateTaken ?? '').trim();
    if (value) {
      const numeric = Number(value);
      const time = Number.isFinite(numeric) && numeric > 0 ?
        (numeric < 10_000_000_000 ? numeric * 1000 : numeric) :
        (/\d{2}:\d{2}/.test(value) ? Date.parse(value) : NaN);
      if (Number.isFinite(new Date(time).getTime())) {
        return [localTimeFormat.format(time), '小米云相册'];
      }
    }
    const stamp = /^(?:IMG|VID|MVIMG)_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?=[_.]|$)/i.exec(media.originalName || '');
    if (stamp) {
      const [, year, month, day, hour, minute, second] = stamp;
      const dateTime = `${year}-${month}-${day} ${hour}:${minute}:${second}`;
      const time = Date.parse(dateTime.replace(' ', 'T'));
      if (Number.isFinite(time) && localTimeFormat.format(time) === dateTime) {
        return [dateTime, '根据文件名推算'];
      }
    }
    return ['', '无拍摄时间'];
  }

  function csvCell(value) {
    const text = String(value ?? '').replace(/[\u0000-\u001f]/g, ' ');
    const safeText = /^\s*[=+@-]/.test(text) ? `'${text}` : text;
    return `"${safeText.replace(/"/g, '""')}"`;
  }

  async function appendFailureRows(target, name, rows) {
    const handle = await target.getFileHandle(name, { create: true });
    const snapshot = await handle.getFile();
    // Detach file contents from the disk snapshot before opening a write stream.
    const previous = await snapshot.arrayBuffer();
    const contents = new TextDecoder('utf-8', { fatal: true }).decode(previous);
    if (previous.byteLength && contents.split(/\r?\n/, 1)[0] !== failureListHeader.trimEnd()) {
      throw new Error('已有同名文件，表头不匹配');
    }
    const writer = await handle.createWritable({ mode: 'exclusive' });
    try {
      const current = await handle.getFile();
      if (current.size !== snapshot.size || current.lastModified !== snapshot.lastModified) {
        throw new DOMException('失败清单在写入前发生了变化', 'InvalidStateError');
      }
      if (previous.byteLength) await writer.write(previous);
      const prefix = !previous.byteLength ? `\ufeff${failureListHeader}` : contents.endsWith('\n') ? '' : '\r\n';
      await writer.write(prefix + rows.join(''));
      await writer.close();
    } catch (error) {
      await writer.abort().catch(() => {});
      throw error;
    }
  }

  async function saveFailureRows(target, name, rows) {
    const write = async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await appendFailureRows(target, name, rows);
          return;
        } catch (error) {
          if (attempt === 3 || !/^(?:InvalidStateError|NotReadableError|NoModificationAllowedError|AbortError)$/.test(error?.name)) {
            throw error;
          }
          await pause(attempt * 200);
        }
      }
    };
    if (navigator.locks?.request) await navigator.locks.request(`xiaomi-gallery:${target.name}:${name}`, write);
    else await write();
  }

  function newFailureListName() {
    return `${failureListStem}-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 8)}.csv`;
  }

  function failureRow(media, stage, error) {
    const reason = String(error?.message || '操作失败').replace(/https?:\/\/[^\s]+/gi, '[下载地址已省略]');
    return [new Date().toISOString(), media.originalName || `mi-${media.id}`,
      ...captureTimeFor(media), media.day.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'),
      media.size || '', stage, reason].map(csvCell).join(',') + '\r\n';
  }

  function transferError(downloadStage, message) {
    return Object.assign(new Error(message), { downloadStage });
  }

  async function withTransferDeadline(promise, signal, message) {
    let timer;
    let onAbort;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        if (message) timer = setTimeout(() => reject(new Error(message)), transferIdleTimeout);
      })]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  async function copyMedia(body, writer, expectedSize, reportProgress, signal) {
    const reader = body.getReader();
    let size = 0;
    let readToEnd = false;
    try {
      for (;;) {
        signal.throwIfAborted();
        let chunk;
        try {
          chunk = await withTransferDeadline(reader.read(), signal, '小米文件连续 120 秒未返回数据');
        } catch (error) {
          signal.throwIfAborted();
          throw transferError('下载原文件', error?.message || '读取下载数据流失败');
        }
        if (chunk.done) {
          readToEnd = true;
          break;
        }
        signal.throwIfAborted();
        size += chunk.value.byteLength;
        if (expectedSize > 0 && size > expectedSize) break;
        await withTransferDeadline(writer.write(chunk.value), signal);
        reportProgress(size);
      }
      if (!size || (expectedSize > 0 && size !== expectedSize)) {
        throw transferError('校验文件大小', `文件大小与相册记录不一致（收到 ${size} 字节，预计 ${expectedSize} 字节）`);
      }
      return size;
    } finally {
      if (!readToEnd) reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async function writeNewFile(target, index, baseName, source, expectedSize, reportProgress, signal) {
    for (let suffix = 0; ; suffix += 1) {
      signal.throwIfAborted();
      const name = suffix ? nameWithSuffix(baseName, suffix) : baseName;
      const key = name.toLowerCase();
      if (index.names.has(key)) continue;
      try {
        await target.getFileHandle(name);
        index.names.add(key);
        continue;
      } catch (error) {
        if (error.name === 'TypeMismatchError') {
          index.names.add(key);
          continue;
        }
        if (error.name !== 'NotFoundError') throw error;
      }

      const handle = await target.getFileHandle(name, { create: true });
      index.names.add(key);
      let writer;
      try {
        signal.throwIfAborted();
        writer = await handle.createWritable({ mode: 'exclusive' });
        if ((await handle.getFile()).size !== 0) {
          await writer.abort();
          continue;
        }
        signal.throwIfAborted();
        const size = await copyMedia(source.body, writer, expectedSize, reportProgress, signal);
        if (source.verify) await source.verify();
        signal.throwIfAborted();
        await writer.close();
        return { handle, size };
      } catch (error) {
        await writer?.abort().catch(() => {});
        // Only remove the empty placeholder from this attempted write.
        try {
          const current = await target.getFileHandle(name);
          if (await current.isSameEntry(handle) && (await current.getFile()).size === 0) {
            await target.removeEntry(name);
          }
        } catch { /* The directory may no longer be available. */ }
        throw error;
      }
    }
  }

  function getSiteStore(timeline) {
    const key = Object.keys(timeline).find((name) => /^__react(?:Fiber|InternalInstance)\$/.test(name));
    for (let fiber = timeline[key]; fiber; fiber = fiber.return) {
      const store = fiber.memoizedProps?.store || fiber.memoizedProps?.value?.store || fiber.stateNode?.store;
      if (typeof store?.dispatch === 'function' && typeof store.getState === 'function') return store;
    }
    throw new Error('找不到小米网页的下载入口');
  }

  function getSiteDownloader() {
    // Locate the already loaded Xiaomi download library in its Webpack runtime.
    const chunks = page.webpackJsonp;
    if (!Array.isArray(chunks) || chunks.push === Array.prototype.push) throw new Error('小米网页下载模块尚未就绪');
    const key = `xiaomi-date-export-${Math.random().toString(36).slice(2)}`;
    let result;
    chunks.push([[key], { [key]: (_module, _exports, require) => { result = require('gCAr').a; } }, [[key]]]);
    if (typeof result?.downloadByBlocks !== 'function' || typeof result.fetchFileByBlocks !== 'function') {
      throw new Error('当前小米网页版本的下载模块不兼容');
    }
    return result;
  }

  function safeDownloadURL(address) {
    const url = new URL(address);
    const allowed = ['mi.com', 'mi-img.com', 'xiaomi.com', 'xiaomi.net'];
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      allowed.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
  }

  function validateMediaResponse(status, url, contentType) {
    if (status !== 200 || !safeDownloadURL(url) || /(?:text\/html|json|xml)/i.test(contentType || '')) {
      throw new Error(`小米服务器未返回媒体文件（HTTP ${status}）`);
    }
  }

  async function requestBufferedFile(url, data, signal) {
    signal.throwIfAborted();
    let request;
    const abort = () => request?.abort?.();
    const response = new Promise((resolve, reject) => {
      request = GM_xmlhttpRequest({
        method: 'POST', url, headers: formHeaders, data, responseType: 'blob', timeout: 180_000,
        onload(response) {
          try {
            const blob = response.response;
            validateMediaResponse(response.status, response.finalUrl || url, blob?.type);
            if (!blob?.size) throw new Error('小米服务器返回了空文件');
            resolve({ body: blob.stream(), abort });
          } catch (error) { reject(error); }
        },
        onerror: () => reject(new Error('无法连接小米文件服务器')),
        ontimeout: () => reject(new Error('小米文件下载超时')),
        onabort: () => reject(new Error('小米文件下载已中断')),
      });
    });
    try {
      return await withTransferDeadline(response, signal);
    } catch (error) {
      if (signal.aborted) abort();
      throw error;
    }
  }

  async function requestOfficialFile(url, meta, size, signal) {
    signal.throwIfAborted();
    if (typeof GM_xmlhttpRequest !== 'function') throw new Error('油猴的下载权限不可用');
    if (!safeDownloadURL(url)) throw new Error('小米返回的下载地址不在脚本支持的域名内');
    const data = new URLSearchParams({ meta }).toString();
    if (!(size >= streamFileThreshold)) return requestBufferedFile(url, data, signal);

    const controller = new AbortController();
    let directError;
    try {
      const response = await withTransferDeadline(fetch(url, {
        method: 'POST', headers: formHeaders, body: data, signal: AbortSignal.any([signal, controller.signal]),
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      }), signal, '等待浏览器流式请求返回响应超时');
      validateMediaResponse(response.status, response.url || url, response.headers.get('Content-Type'));
      if (!response.body) throw new Error('浏览器未返回下载数据流');
      return { body: response.body, abort: () => controller.abort() };
    } catch (error) {
      controller.abort();
      signal.throwIfAborted();
      directError = error;
    }

    try {
      return await requestStreamedFile(url, data, signal);
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`${error?.message || '油猴流式请求失败'}；浏览器流式请求：${directError?.message || '失败'}`);
    }
  }

  function requestStreamedFile(url, data, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      let request;
      let delivered = false;
      let finished = false;
      let requestAborted = false;
      let acceptedHeaders = false;
      let lastReadyState = 0;
      let confirmResponse;
      let rejectResponse;
      const verifiedResponse = new Promise((accept, deny) => { confirmResponse = accept; rejectResponse = deny; });
      verifiedResponse.catch(() => {});
      const abort = () => {
        if (!request || requestAborted) return;
        requestAborted = true;
        request.abort?.();
      };
      const timer = setTimeout(() => fail(new Error(`等待小米文件数据流超时（请求状态 ${lastReadyState}）`)), transferIdleTimeout);
      const onAbort = () => fail(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      function closeRequest() {
        finished = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      }
      function fail(error) {
        if (finished) return;
        closeRequest();
        reject(error);
        rejectResponse(error);
        abort();
      }
      function readResponse(response, complete = false) {
        if (finished || !response) return;
        const readyState = Number(response.readyState) || 0;
        lastReadyState = Math.max(lastReadyState, readyState);
        try {
          if (response.status) {
            const contentType = /^content-type:[ \t]*([^\r\n]+)/im.exec(response.responseHeaders || '')?.[1] || '';
            validateMediaResponse(response.status, response.finalUrl || url, contentType);
            acceptedHeaders = true;
            confirmResponse();
          }
          // Some Tampermonkey releases deliver the stream at HEADERS_RECEIVED,
          // before the HTTP status is available in the callback.
          if (!delivered && (readyState >= 2 || response.status) && typeof response.response?.getReader === 'function') {
            delivered = true;
            clearTimeout(timer);
            resolve({ body: response.response, abort, async verify() {
              try {
                await withTransferDeadline(verifiedResponse, signal, '小米文件传输结束后仍未返回 HTTP 状态');
              } catch (error) {
                signal.throwIfAborted();
                throw transferError('下载原文件', error?.message || '下载响应校验失败');
              }
            } });
          }
          if (complete) {
            if (!delivered) throw new Error('油猴没有交付下载数据流');
            if (!acceptedHeaders) throw new Error('小米文件请求结束但没有有效的 HTTP 状态');
            closeRequest();
          }
        } catch (error) { fail(error); }
      }
      try {
        request = GM_xmlhttpRequest({
          method: 'POST', url, headers: formHeaders, data,
          responseType: 'stream', fetch: true,
          onloadstart: (response) => readResponse(response),
          onreadystatechange: (response) => readResponse(response),
          onload: (response) => readResponse(response, true),
          onerror: (event) => {
            const detail = event?.error?.message || (typeof event?.error === 'string' ? event.error : '');
            fail(new Error(detail ? `小米文件请求失败（${detail}）` : '无法连接小米文件服务器'));
          },
          ontimeout: () => fail(new Error('等待小米文件服务器响应超时')),
          onabort: () => fail(new Error('小米文件下载已中断')),
        });
      } catch (error) { fail(error); }
    });
  }

  function makeDownloadBridge(timeline, signal) {
    const store = getSiteStore(timeline);
    const downloader = getSiteDownloader();
    const formPrototype = page.HTMLFormElement.prototype;
    const nativeBlocks = downloader.downloadByBlocks;
    const nativeSubmit = formPrototype.submit;
    let waiting = null;
    let disposing = false;

    function restore() {
      if (downloader.downloadByBlocks === captureBlocks) downloader.downloadByBlocks = nativeBlocks;
      if (formPrototype.submit === captureForm) formPrototype.submit = nativeSubmit;
    }

    function finish(transfer) {
      if (waiting !== transfer) return;
      waiting = null;
      clearTimeout(transfer.timer);
      signal.removeEventListener('abort', transfer.onAbort);
      if (disposing) {
        restore();
        drainingHandoff = false;
        updateButtons();
      }
    }

    function accept(read) {
      const transfer = waiting;
      finish(transfer);
      if (transfer.expired) return;
      const source = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return read();
      });
      withTransferDeadline(source, signal).then(transfer.resolve, transfer.reject);
    }

    function captureBlocks(name, ...nativeArguments) {
      if (!waiting || name !== waiting.fileName) return nativeBlocks.call(this, name, ...nativeArguments);
      // This version of Xiaomi's encrypted-file API delivers a completed Blob.
      accept(async () => ({ body: (await downloader.fetchFileByBlocks(...nativeArguments)).stream(), abort() {} }));
      return true;
    }

    function captureForm(...args) {
      const target = this.getAttribute('target');
      const meta = this.querySelector('input[type="hidden"][name="meta"]');
      if (!waiting || !meta?.value || this.method !== 'post' || !/^\d{13}-\d+$/.test(target || '') ||
          !Array.from(document.querySelectorAll('html > iframe')).some((frame) => frame.name === target && frame.style.display === 'none')) {
        return nativeSubmit.apply(this, args);
      }
      const address = this.action;
      const payload = meta.value;
      const size = waiting.size;
      accept(() => requestOfficialFile(address, payload, size, signal));
      return undefined;
    }

    try {
      downloader.downloadByBlocks = captureBlocks;
      formPrototype.submit = captureForm;
    } catch (error) {
      if (downloader.downloadByBlocks === captureBlocks) downloader.downloadByBlocks = nativeBlocks;
      throw error;
    }

    return {
      read(media) {
        return new Promise((resolve, reject) => {
          signal.throwIfAborted();
          const transfer = { resolve, reject, fileName: media.originalName, size: media.size, expired: false };
          transfer.onAbort = () => {
            transfer.expired = true;
            clearTimeout(transfer.timer);
            reject(signal.reason);
          };
          signal.addEventListener('abort', transfer.onAbort, { once: true });
          transfer.timer = setTimeout(() => {
            transfer.expired = true;
            const error = new Error('小米网页迟迟未交付文件，请刷新相册后重试');
            error.name = 'GalleryDeliveryTimeout';
            reject(error);
          }, 30_000);
          waiting = transfer;
          const ids = [media.id];
          // The official download action consumes the queue with shift(). An empty
          // queue without a handoff means the site finished processing with an error.
          Object.defineProperty(ids, 'shift', { value() {
            const id = transfer.expired ? undefined : Array.prototype.shift.call(this);
            if (id === undefined && waiting === transfer) {
              finish(transfer);
              if (!transfer.expired) reject(new Error('小米网页没有返回这个文件'));
            }
            return id;
          } });
          try { store.dispatch({ type: 'DOWNLOAD', payload: { ids } }); }
          catch (error) {
            finish(transfer);
            reject(error);
          }
        });
      },
      dispose() {
        disposing = true;
        // A timed-out site request may still hand off later. Suppress that handoff
        // until the original action settles, so it cannot open a Save As dialog.
        if (!waiting) restore();
        else drainingHandoff = true;
      },
    };
  }

  function mediaForDates(job, dates) {
    const { byDay, photosById } = job.instance.props;
    const media = new Map();
    let incomplete = 0;
    for (const day of dates) {
      const group = byDay.get(day);
      if (!group) continue;
      let partial = group.get('hasMore');
      group.get('ids')?.forEach((id) => {
        const item = photosById?.get(id);
        if (!item) {
          partial = true;
          return;
        }
        media.set(id, {
          id, day, originalName: item.get('fileName'), dateTaken: item.get('dateTaken'),
          size: Number(item.get('size')) || 0,
          digest: String(item.get('sha1') || '').toLowerCase(),
        });
      });
      if (partial) incomplete += 1;
    }
    return { media: [...media.values()], incomplete };
  }

  async function downloadRange() {
    if (activeJob || refreshRequired || drainingHandoff || !onPhotosPage()) return;
    const list = findPhotoList();
    const range = selectedRange();
    if (!list || !range) return;
    const { days, albumId } = list.instance.props;
    const dates = days.toArray().filter(range.includes);
    if (!dates.length) return;
    const job = { ...list, albumId, stopped: false, downloading: true, controller: new AbortController() };
    const signal = job.controller.signal;
    activeJob = job;
    setRunning(true);
    let bridge = null;
    let saved = 0;
    let skipped = 0;
    let failed = 0;
    let incomplete = 0;
    let processed = 0;
    let total = 0;
    const pendingFailureRows = [];
    const savedFailureLists = new Set();
    let reportName = failureListName;
    let failureListError = '';

    async function logFailure(target, media, stage, error) {
      failed += 1;
      pendingFailureRows.push(failureRow(media, stage, error));
      try {
        try {
          await saveFailureRows(target, reportName, pendingFailureRows);
        } catch (error) {
          if (reportName !== failureListName) throw error;
          reportName = newFailureListName();
          await saveFailureRows(target, reportName, pendingFailureRows);
        }
        savedFailureLists.add(reportName);
        pendingFailureRows.length = 0;
        failureListError = '';
      } catch (logError) {
        failureListError = logError?.message || '无法写入文件夹';
      }
    }

    function failureListStatus() {
      const savedLists = savedFailureLists.size ? `。失败记录已保存：${[...savedFailureLists].join('、')}` : '';
      if (!pendingFailureRows.length) return savedLists;
      return `${savedLists}。${pendingFailureRows.length} 项未能写入失败清单（${failureListError}），可用面板按钮导出`;
    }

    function downloadSummary(state) {
      const failures = failed ? `，下载失败 ${failed} 项` : '';
      const remaining = !job.stopped && incomplete ? `。${incomplete} 天的部分项目未载入` : '';
      const retry = failed || (!job.stopped && incomplete) ? '。再次下载可重试未完成的项目' : '';
      const handoff = drainingHandoff ? '。小米网页仍在结束上一个请求' : '';
      setStatus(`${state}。已保存 ${saved} 项，跳过已有文件 ${skipped} 项${failures}${remaining}${retry}${failureListStatus()}${handoff}。`);
    }

    try {
      // The picker and permission request must originate from this button click.
      const target = directory || await chooseDirectory();
      if (!target || !stillOnList(job)) return;
      if (await target.queryPermission({ mode: 'readwrite' }) !== 'granted' &&
          await target.requestPermission({ mode: 'readwrite' }) !== 'granted') {
        setStatus('需要授予所选文件夹的读写权限。');
        return;
      }
      setStatus('正在读取目标文件夹…');
      const index = await readDirectory(job, target);
      for (let offset = 0; offset < dates.length && stillOnList(job); offset += batchSize) {
        const batch = dates.slice(offset, offset + batchSize);
        setStatus(`正在载入第 ${offset + 1}–${offset + batch.length} 个日期，共 ${dates.length} 天…`);
        await loadDates(job, batch);
      }

      const result = mediaForDates(job, dates);
      incomplete = result.incomplete;
      total = result.media.length;
      for (const media of result.media) {
        if (!stillOnList(job)) break;
        const itemProgress = `第 ${processed + 1} / ${total} 项。已保存 ${saved} 项，已跳过 ${skipped} 项`;
        setStatus(`正在处理${itemProgress}。`);
        const baseName = fileNameFor(media.originalName, media.id);
        let stage = '检查本地文件';
        let source;
        try {
          if (await findDuplicate(job, index, media)) {
            skipped += 1;
          } else if (stillOnList(job)) {
            stage = '初始化下载';
            bridge ||= makeDownloadBridge(job.timeline, signal);
            stage = '下载原文件';
            source = await bridge.read(media);
            stage = '写入目标文件夹';
            let lastUpdate = -Infinity;
            const progress = (bytes) => {
              const now = performance.now();
              if (now - lastUpdate < 750) return;
              lastUpdate = now;
              const written = (bytes / 1_048_576).toFixed(1);
              const expected = media.size ? ` / ${(media.size / 1_048_576).toFixed(1)}` : '';
              if (!signal.aborted) setStatus(`${itemProgress}。${baseName} 已写入 ${written}${expected} MiB。`);
            };
            const { handle, size } = await writeNewFile(target, index, baseName, source, media.size, progress, signal);
            const matches = index.bySize.get(size) || [];
            matches.push({ handle, lastModified: null, digest: null });
            index.bySize.set(size, matches);
            saved += 1;
          }
        } catch (error) {
          source?.abort();
          if (signal.aborted) break;
          stage = error?.downloadStage || stage;
          await logFailure(target, media, stage, error);
          if (error?.name === 'GalleryDeliveryTimeout' ||
              (!['下载原文件', '校验文件大小'].includes(stage) && error?.name !== 'LocalChecksumUnavailable')) throw error;
        }
        processed += 1;
      }
      if (!signal.aborted) downloadSummary(stillOnList(job) ? '处理完成' : '已停止');
    } catch (error) {
      if (!signal.aborted) {
        refreshRequired = error?.name === 'GalleryDeliveryTimeout';
        const reason = error instanceof Error && !/^(?:TypeError|ReferenceError)$/.test(error.name) ? error.message : '无法读取或写入文件';
        setStatus(`下载中断。已保存 ${saved} 项，跳过 ${skipped} 项，失败 ${failed} 项。${reason}${failureListStatus()}。`);
      }
    } finally {
      bridge?.dispose();
      if (signal.aborted) downloadSummary('已停止');
      if (pendingFailureRows.length) {
        unsavedFailureRows.push(...pendingFailureRows);
        exportFailures.hidden = false;
      }
      activeJob = null;
      setRunning(false);
    }
  }

  open.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    open.setAttribute('aria-expanded', String(!panel.hidden));
    refreshPanel();
  });
  year.addEventListener('change', fillMonths);
  allMonths.addEventListener('change', () => {
    for (const input of monthInputs()) input.checked = allMonths.checked;
    updateAllMonths();
  });
  months.addEventListener('change', updateAllMonths);
  folder.addEventListener('click', chooseDirectory);
  select.addEventListener('click', selectRange);
  download.addEventListener('click', downloadRange);
  exportFailures.addEventListener('click', () => {
    const file = new Blob([`\ufeff${failureListHeader}`, ...unsavedFailureRows], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = newFailureListName();
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  });
  stop.addEventListener('click', () => {
    if (!activeJob) return;
    activeJob.stopped = true;
    stop.disabled = true;
    setStatus(activeJob.downloading ? '正在取消传输并清理未完成的文件…' : '正在停止勾选…');
    activeJob.controller?.abort();
  });
  window.addEventListener('hashchange', () => {
    if (activeJob && !onPhotosPage()) {
      activeJob.stopped = true;
      activeJob.controller?.abort();
    }
    refreshPanel();
  });
  window.setInterval(refreshPanel, 700);
  refreshPanel();
})();
