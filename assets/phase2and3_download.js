// =============================================================================
// AO3 File Downloader — Phases 2 + 3 combined (browser console)
//
// Goes straight from your Phase 1 CSV(s) to downloaded files in staging/,
// skipping the separate Phase 2 "find the download link" pass. AO3 serves a
// fic's download from its work ID alone, so the link can be built directly:
//   https://download.archiveofourown.org/downloads/{work_id}/{Title_Slug}.html
// That's one request per fic instead of two.
//
// How to use:
//   1. Log into AO3 in Chrome, then open
//      https://download.archiveofourown.org/robots.txt in a tab. (It just needs
//      a page that stays on the download site: the home page redirects back to
//      AO3, and fic download links save a file instead of staying open.)
//   2. Paste this whole script into that tab's DevTools console, press Enter.
//   3. Click the "Start Phases 2+3" button that appears at the top of the page.
//   4. Pick your Phase 1 CSV(s) — you can select both the "bookmarked" and
//      "updated" ones at once; duplicates are merged.
//   5. Pick your staging folder (ficArchive/staging) and allow Chrome to edit it.
//
// Files are saved with the same names phase3_download.py uses
// ({work_id}_{title_slug}.html, lowercased). Files already there are skipped,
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

  // AO3 serves files from download.archiveofourown.org, and the browser won't
  // let a script on one site read another site's responses (CORS), so this
  // has to run from a tab on the download site itself.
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

  // Minimal CSV parser that handles quoted fields (Phase 1 quotes everything).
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
    return m ? m[1] : null;
  }

  // Rebuilds the title part of AO3's download filename: accents stripped,
  // non-ASCII and punctuation dropped, words joined with "_", and only as many
  // whole words as fit in 24 characters. Matched AO3 on all 86 fics checked.
  function ao3TitleSlug(title) {
    const ascii = title.normalize('NFKD').replace(/[^\x00-\x7F]/g, '');
    const words = ascii.replace(/[^\w\s]/g, '').split(/\s+/).filter(Boolean);
    let slug = '';
    for (const w of words) {
      const next = slug ? `${slug}_${w}` : w;
      if (next.length > 24) break;
      slug = next;
    }
    return slug || ascii.replace(/[^\w]/g, '').slice(0, 24) || 'work';
  }

  // Mirrors safe_filename() in phase3_download.py so both scripts name files alike.
  function safeFilename(workId, name) {
    let safe = name.replace(/[^\p{L}\p{M}\p{N}_\s\-.()\[\]]/gu, '_');
    safe = safe.replace(/[\s_]+/g, '_').replace(/^_+|_+$/g, '');
    return `${workId}_${safe}`.toLowerCase();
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
        const res   = await fetch(downloadUrl, { credentials: 'include' });
        const bytes = await res.arrayBuffer();
        const text  = new TextDecoder().decode(bytes.slice(0, 20_000));
        const title = (text.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '').trim();

        if (/Shields are up/i.test(text)) {
          return { status: 'shields_up', fatal: true };
        }
        if (res.status === 429) {
          return { status: 'http_429', fatal: true };
        }
        if (res.ok) {
          if (bytes.byteLength === 0) return { status: 'empty_response' };
          // Fic files are titled with just the fic name. AO3's own site pages
          // (log in, error, etc.) end in "| Archive of Our Own" — don't save those.
          if (/\|\s*Archive of Our Own\s*$/i.test(title)) {
            return { status: `not_a_fic_file: ${title}` };
          }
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
    const csvHandles = await window.showOpenFilePicker({
      id: 'ao3-phase1-csv',
      multiple: true,
      types: [{ description: 'Phase 1 CSV', accept: { 'text/csv': ['.csv'] } }],
    });

    // Merge all picked CSVs, one entry per work ID (first one seen wins).
    const works = new Map();
    for (const h of csvHandles) {
      for (const r of parseCSV(await (await h.getFile()).text())) {
        const workId = extractWorkId(r.work_url || '');
        if (r.status !== 'success' || !workId || works.has(workId)) continue;
        works.set(workId, { work_url: r.work_url, title: r.title || '' });
      }
    }

    const dir = await window.showDirectoryPicker({ id: 'ao3-staging', mode: 'readwrite' });

    if (!works.size) {
      console.error('❌ No usable rows found (need work_url + status "success" — is this a Phase 1 CSV?).');
      return;
    }

    // Resume support: note non-empty .html files already in the folder.
    const alreadyDone = new Set();
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'file' && name.endsWith('.html')) {
        if ((await handle.getFile()).size > 0) alreadyDone.add(name);
      }
    }

    console.log(`\n📂 AO3 File Downloader — Phases 2+3 (browser)`);
    console.log(`   Phase 1 CSV : ${csvHandles.map(h => h.name).join(', ')}`);
    console.log(`   Folder      : ${dir.name}`);
    console.log(`   ✓ ${works.size} unique fics listed, ${alreadyDone.size} .html files already in folder\n`);

    // ------------------------------------------------------------------------
    // Download loop
    // ------------------------------------------------------------------------
    const list    = [...works.entries()];
    const summary = [];
    let failsInARow = 0;
    let stopReason  = '';

    for (let i = 0; i < list.length; i++) {
      if (stopRequested) { stopReason = 'Stopped by you.'; break; }

      const [workId, { work_url, title }] = list[i];
      const slug        = ao3TitleSlug(title);
      const downloadUrl = `https://${DOWNLOAD_HOST}/downloads/${workId}/${slug}.html`;
      const filename    = safeFilename(workId, `${slug}.html`);
      const entry       = { work_url, download_url: downloadUrl, filename: '', updated_at: '' };

      console.log(`[${i + 1}/${list.length}] ${filename}  (${title})`);

      if (alreadyDone.has(filename)) {
        console.log('  ⏭️  Already downloaded — skipping.');
        summary.push({ ...entry, filename, attempted_at: timestamp(), status: 'skipped_already_exists' });
        continue;
      }

      const result = await fetchFile(downloadUrl);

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

      if (i < list.length - 1) {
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
    console.log(`✅ Phases 2+3 ${stopReason ? 'stopped' : 'complete'}.`);
    console.log(`   Downloaded : ${done}`);
    console.log(`   Skipped    : ${skipped}  (already existed)`);
    console.log(`   Failed     : ${summary.length - done - skipped}`);
    console.log(`   Not reached: ${list.length - summary.length}  (re-run to continue)`);
    downloadSummary(summary);
  }

  // --------------------------------------------------------------------------
  // On-page controls (Chrome only opens file pickers from a real click)
  // --------------------------------------------------------------------------
  document.getElementById('phase23-controls')?.remove();
  const bar = document.createElement('div');
  bar.id = 'phase23-controls';
  bar.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:99999;' +
                      'background:#900;color:#fff;padding:8px 12px;border-radius:6px;font:14px sans-serif;' +
                      'display:flex;gap:8px;align-items:center;box-shadow:0 2px 8px rgba(0,0,0,.3)';
  const label = document.createElement('span');
  label.textContent = 'Phases 2+3 downloader';
  const startBtn = document.createElement('button');
  startBtn.textContent = 'Start Phases 2+3';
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
        console.log('Picker cancelled — click Start Phases 2+3 to try again.');
      } else {
        label.textContent = 'Error — see console';
        console.error('❌ Phases 2+3 error:', err);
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

  console.log('👆 Click "Start Phases 2+3" at the top of the page to begin.');

})();
