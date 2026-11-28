// =============================================================================
// AO3 File Downloader — Phase 3 (browser console version)
//
// Same job as phase3_download.py, but runs inside your logged-in Chrome tab, so
// it works while AO3's "Shields are up!" bot protection is blocking scripts.
//
// How to use:
//   1. Log into AO3 in Chrome, then open
//      https://download.archiveofourown.org/robots.txt in a tab. (It just needs
//      a page that stays on the download site: the home page redirects back to
//      AO3, and fic download links save a file instead of staying open.)
//   2. Paste this whole script into the DevTools console and press Enter.
//   3. A "Start Phase 3" button appears at the top of the page. Click it.
//   4. Pick your Phase 2 CSV (assets/downloadFiles/phase2_download_links_*.csv).
//   5. Pick your staging folder (ficArchive/staging) and allow Chrome to edit it.
//
// Files are saved straight into staging with the same names the Python script
// uses ({work_id}_{title}.html, lowercased). Files already there are skipped,
// so you can stop (Stop button, or close the tab) and re-run any time.
// A phase3_summary_*.csv is downloaded to your Downloads folder at the end.
//
// Be polite: AO3 only raises its shields when it's under strain. This script
// goes slowly and STOPS (rather than retrying) on 429s or the shields page.
// =============================================================================

(() => {

  // --------------------------------------------------------------------------
  // CONFIGURATION
  // --------------------------------------------------------------------------
  const DELAY_MS           = 15_000;          // wait between downloads
  const TRANSIENT_WAITS    = [30_000, 90_000]; // retries for 5xx / network errors
  const MAX_FAILS_IN_A_ROW = 5;               // stop if this many fics fail back-to-back
  // --------------------------------------------------------------------------

  // AO3 redirects downloads to download.archiveofourown.org, and the browser
  // won't let a script on archiveofourown.org read that other site's response
  // (CORS). Running from the download site itself avoids the problem.
  const DOWNLOAD_HOST = 'download.archiveofourown.org';
  if (location.hostname !== DOWNLOAD_HOST) {
    console.error(`❌ Run this from a ${DOWNLOAD_HOST} tab, not ${location.hostname}.\n` +
                  `   Open https://${DOWNLOAD_HOST}/robots.txt, ` +
                  `then paste the script into that tab's console.`);
    return;
  }
  if (!window.showDirectoryPicker) {
    console.error('❌ This browser can\'t write to folders. Use desktop Chrome or Edge.');
    return;
  }

  const sleep     = ms => new Promise(resolve => setTimeout(resolve, ms));
  const timestamp = () => new Date().toISOString();
  let stopRequested = false;

  // Minimal CSV parser that handles quoted fields (Phase 2 quotes everything).
  function parseCSV(text) {
    const rows = [];
    let row = [], field = '', inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') inQuotes = false;
        else field += c;
      } else if (c === '"') inQuotes = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else field += c;
    }
    if (field || row.length) { row.push(field); rows.push(row); }
    const [header, ...body] = rows.filter(r => r.some(v => v !== ''));
    return body.map(r => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] ?? ''])));
  }

  function extractWorkId(workUrl) {
    const m = workUrl.match(/\/works\/(\d+)/);
    return m ? m[1] : 'unknown';
  }

  // Mirrors safe_filename() in phase3_download.py so both scripts name files alike.
  function safeFilename(workId, downloadUrl) {
    const url = new URL(downloadUrl, location.origin);
    let name;
    try { name = decodeURIComponent(url.pathname.split('/').pop()); }
    catch { name = url.pathname.split('/').pop(); }
    let safe = name.replace(/[^\p{L}\p{M}\p{N}_\s\-.()\[\]]/gu, '_');
    safe = safe.replace(/[\s_]+/g, '_').replace(/^_+|_+$/g, '');
    return `${workId}_${safe}`.toLowerCase();
  }

  function updatedAt(downloadUrl) {
    return new URL(downloadUrl, location.origin).searchParams.get('updated_at') || '';
  }

  function downloadSummary(rows) {
    const fields = ['work_url', 'download_url', 'filename', 'updated_at', 'attempted_at', 'status'];
    const q      = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv    = [fields.join(','), ...rows.map(r => fields.map(f => q(r[f])).join(','))].join('\n');
    const stamp  = new Date().toISOString().slice(0, 16).replace(/[-T:]/g, ''); // YYYYMMDDHHMM
    const a      = document.createElement('a');
    a.href       = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download   = `phase3_summary${stamp}.csv`;
    a.click();
    console.log(`📥 Summary CSV downloaded: ${rows.length} rows (move it into assets/downloadFiles/)`);
  }

  // Returns { status, bytes?, fatal? }. fatal = stop the whole run.
  async function fetchFile(downloadUrl) {
    let transientTries = 0;
    while (true) {
      let reason;
      try {
        // Go straight to the download host (same site as this tab) instead of
        // following AO3's cross-site redirect.
        const url = new URL(downloadUrl, location.origin);
        url.hostname = DOWNLOAD_HOST;
        const res   = await fetch(url, { credentials: 'include' });
        const bytes = await res.arrayBuffer();
        const text  = new TextDecoder().decode(bytes.slice(0, 20_000));

        if (/Shields are up/i.test(text)) {
          return { status: 'shields_up', fatal: true };
        }
        if (res.status === 429) {
          return { status: 'http_429', fatal: true };
        }
        if (res.ok) {
          if (bytes.byteLength === 0) return { status: 'empty_response' };
          return { status: 'success', bytes };
        }
        if (res.status < 500) {
          return { status: `http_${res.status}` };   // 403/404: locked or deleted
        }
        reason = `HTTP ${res.status}`;
      } catch (err) {
        reason = `network error (${err.message})`;
      }

      if (transientTries >= TRANSIENT_WAITS.length) {
        return { status: `failed: ${reason}` };
      }
      const wait = TRANSIENT_WAITS[transientTries++];
      console.warn(`  ⚠️  ${reason} — AO3 may be overloaded, retrying in ${wait / 1000}s ` +
                   `(retry ${transientTries}/${TRANSIENT_WAITS.length})...`);
      await sleep(wait);
    }
  }

  async function run() {
    // ------------------------------------------------------------------------
    // Pick inputs (these need a click, which is why there's a button)
    // ------------------------------------------------------------------------
    const [csvHandle] = await window.showOpenFilePicker({
      id: 'ao3-phase2-csv',
      types: [{ description: 'Phase 2 CSV', accept: { 'text/csv': ['.csv'] } }],
    });
    const rows = parseCSV(await (await csvHandle.getFile()).text())
      .filter(r => r.status === 'success' && r.download_url);

    const dir = await window.showDirectoryPicker({ id: 'ao3-staging', mode: 'readwrite' });

    if (!rows.length) {
      console.error('❌ No downloadable rows found in that CSV (check the status column).');
      return;
    }

    // Resume support: note non-empty .html files already in the folder.
    const alreadyDone = new Set();
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'file' && name.endsWith('.html')) {
        if ((await handle.getFile()).size > 0) alreadyDone.add(name);
      }
    }

    console.log(`\n📂 AO3 File Downloader — Phase 3 (browser)`);
    console.log(`   Phase 2 CSV : ${csvHandle.name}`);
    console.log(`   Folder      : ${dir.name}`);
    console.log(`   ✓ ${rows.length} files listed, ${alreadyDone.size} .html files already in folder\n`);

    // ------------------------------------------------------------------------
    // Download loop
    // ------------------------------------------------------------------------
    const summary = [];
    let failsInARow = 0;
    let stopReason  = '';

    for (let i = 0; i < rows.length; i++) {
      if (stopRequested) { stopReason = 'Stopped by you.'; break; }

      const { work_url, download_url } = rows[i];
      const workId   = extractWorkId(work_url);
      const filename = safeFilename(workId, download_url);
      const entry    = { work_url, download_url, filename: '', updated_at: updatedAt(download_url) };

      console.log(`[${i + 1}/${rows.length}] ${filename}`);

      if (alreadyDone.has(filename)) {
        console.log('  ⏭️  Already downloaded — skipping.');
        summary.push({ ...entry, filename, attempted_at: timestamp(), status: 'skipped_already_exists' });
        continue;
      }

      const result = await fetchFile(download_url);

      if (result.status === 'success') {
        const fh       = await dir.getFileHandle(filename, { create: true });
        const writable = await fh.createWritable();
        await writable.write(result.bytes);
        await writable.close();
        console.log(`  ✓ Saved (${Math.round(result.bytes.byteLength / 1024)} KB)`);
        summary.push({ ...entry, filename, attempted_at: timestamp(), status: 'success' });
        failsInARow = 0;
      } else {
        console.warn(`  ✗ Failed (${result.status}): ${work_url}`);
        summary.push({ ...entry, attempted_at: timestamp(), status: result.status });
        failsInARow++;
      }

      if (result.fatal) {
        stopReason = result.status === 'shields_up'
          ? 'AO3 showed the "Shields are up!" page even in the browser — stopping. Try again later.'
          : 'AO3 returned 429 Too Many Requests — stopping. Wait a while before re-running.';
        break;
      }
      if (failsInARow >= MAX_FAILS_IN_A_ROW) {
        stopReason = `${MAX_FAILS_IN_A_ROW} fics failed in a row — AO3 looks down. Stopping.`;
        break;
      }

      if (i < rows.length - 1) {
        console.log(`  ⏳ Waiting ${DELAY_MS / 1000}s...`);
        await sleep(DELAY_MS);
      }
    }

    // ------------------------------------------------------------------------
    // Wrap up
    // ------------------------------------------------------------------------
    const count = s => summary.filter(r => r.status === s).length;
    const done  = count('success'), skipped = count('skipped_already_exists');
    if (stopReason) console.warn(`\n🛑 ${stopReason}`);
    console.log(`\n${'='.repeat(60)}`);
    console.log(`✅ Phase 3 ${stopReason ? 'stopped' : 'complete'}.`);
    console.log(`   Downloaded : ${done}`);
    console.log(`   Skipped    : ${skipped}  (already existed)`);
    console.log(`   Failed     : ${summary.length - done - skipped}`);
    console.log(`   Not reached: ${rows.length - summary.length}  (re-run to continue)`);
    downloadSummary(summary);
  }

  // --------------------------------------------------------------------------
  // On-page controls (Chrome only opens file pickers from a real click)
  // --------------------------------------------------------------------------
  document.getElementById('phase3-controls')?.remove();
  const bar = document.createElement('div');
  bar.id = 'phase3-controls';
  bar.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:99999;' +
                      'background:#900;color:#fff;padding:8px 12px;border-radius:6px;font:14px sans-serif;' +
                      'display:flex;gap:8px;align-items:center;box-shadow:0 2px 8px rgba(0,0,0,.3)';
  const label = document.createElement('span');
  label.textContent = 'Phase 3 downloader';
  const startBtn = document.createElement('button');
  startBtn.textContent = 'Start Phase 3';
  const stopBtn = document.createElement('button');
  stopBtn.textContent = 'Stop';
  stopBtn.disabled = true;
  bar.append(label, startBtn, stopBtn);
  document.body.append(bar);

  startBtn.onclick = async () => {
    stopRequested     = false;
    startBtn.disabled = true;
    stopBtn.disabled  = false;
    label.textContent = 'Running — see console';
    try {
      await run();
      label.textContent = 'Finished — see console';
    } catch (err) {
      if (err.name === 'AbortError') {
        label.textContent = 'Cancelled';
        console.log('Picker cancelled — click Start Phase 3 to try again.');
      } else {
        label.textContent = 'Error — see console';
        console.error('❌ Phase 3 error:', err);
      }
    }
    startBtn.disabled = false;
    stopBtn.disabled  = true;
  };

  stopBtn.onclick = () => {
    stopRequested = true;
    stopBtn.disabled = true;
    label.textContent = 'Stopping after this file...';
  };

  console.log('👆 Click "Start Phase 3" at the top of the page to begin.');

})();
