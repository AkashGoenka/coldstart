import { watch } from 'node:fs';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, dirname, basename, extname } from 'node:path';
import type { CodebaseIndex } from './types.js';
import { startWatcher } from './watcher.js';
import { renderIds, notebookExists, notebookDir } from './kb/store.js';
import { buildKbNotesIndex, saveKbNotesIndex, type KbNotesIndex } from './kb/notes-index.js';
import { kbView } from './kb/view.js';
import { VIEW_TEMPLATE } from './kb/view-template.js';
import { patchIndex } from './indexer/patch.js';
import { getGitHead, getGitChangedFiles } from './indexer/git.js';
import { watchGitHead } from './git-head-watch.js';
import { EXTENSION_TO_LANGUAGE, isUnderExcludedDir } from './constants.js';
import { deriveCoChange, saveCoChange } from './indexer/cochange.js';
import { lintIndexInvariants } from './indexer/invariants.js';
import { saveCachedIndex, getCacheDir, updateCachedGitHead } from './cache/disk-cache.js';
import { notifySketchesSaved } from './embedder/notify.js';
import { updateKeeperState, appendRepairLog } from './keeper-state.js';
import { patchThreshold } from './constants.js';
import { daemonDir } from './daemon-lock.js';
import { resetParsers } from './indexer/extractors/parser-factory.js';

/** The keeper drops the tree-sitter runtime + grammars (~32 MB on JMRI) after this long without a patch; the next
 *  patch reloads them (~70 ms on JMRI, measured 2026-12-10). Edits come in bursts, so this rarely costs anything. */
const PARSER_IDLE_UNLOAD_MS = 5 * 60_000;

export type RebuildFn = () => Promise<CodebaseIndex>;

export interface IndexContext {
  index: CodebaseIndex;
  /** True while a full rebuild is running. Tool calls served from previous snapshot. */
  isRebuilding: boolean;
}

/**
 * Owns the live in-memory index and orchestrates incremental patches vs full rebuilds.
 *
 * Decision logic (fires on each debounced batch from the file watcher):
 *   - batch.size === 0        → no-op
 *   - batch.size <= 30        → incremental patch (serial, ~2-5ms per file)
 *   - batch.size > 30         → full rebuild in background, serve stale index until complete
 *   - patch throws            → fallback to full rebuild
 *
 * Changes that arrive WHILE a rebuild is running are collected into a pending set.
 * After the rebuild completes, the pending set is processed as a new batch so no
 * changes are silently dropped.
 *
 * Tool calls always read `getContext().index` which is the last stable snapshot.
 * Index swaps are atomic (single JS assignment).
 */
export class IndexManager {
  private activeIndex: CodebaseIndex;
  private rebuilding = false;
  private stopWatcherFn: (() => void) | null = null;
  private stopCacheWatcherFn: (() => void) | null = null;
  private stopHeadWatcherFn: (() => void) | null = null;
  private pendingCacheSave: ReturnType<typeof setTimeout> | null = null;

  /**
   * Paths that changed while a rebuild was in progress.
   * Processed as a follow-up batch once the rebuild completes.
   */
  private pendingDuringRebuild = new Set<string>();

  constructor(
    initialIndex: CodebaseIndex,
    private readonly rebuild: RebuildFn,
    private readonly cacheDir: string | undefined,
    private readonly noCache: boolean,
    private readonly quiet: boolean,
  ) {
    this.activeIndex = initialIndex;
  }

  /** Returns the current index snapshot and rebuild status for tool calls. */
  getContext(): IndexContext {
    return { index: this.activeIndex, isRebuilding: this.rebuilding };
  }

  /** Start watching the project root for file changes. */
  startWatching(): void {
    this.stopWatcherFn = startWatcher(
      this.activeIndex.rootDir,
      (batch) => { void this.handleBatch(batch); },
      (batch) => { this.handleNotebookRawBatch(batch); },
    );
    this.log('[coldstart] File watcher active');

    // Fix #2: Watch cache directory for manual deletes
    this.stopCacheWatcherFn = this.startCacheWatcher();

    // A commit changes no working-tree file, so the watcher above never sees
    // it; without this the cache keeps the old head and every reader pays the
    // 12 s HEAD-drift wait until the next source edit.
    this.stopHeadWatcherFn = watchGitHead(this.activeIndex.rootDir, () => { void this.onGitHeadMoved(); });

    // Seed the KB notes index so kb readers (which never load the code index)
    // have lane-2 inventories + absence stamps from the first query on.
    void this.refreshKbNotesIndex();

    // Seed the co-change sidecar. Independent of the notes index and of the
    // cache save — a repo with no notebook still gets it.
    void this.refreshCoChange();

    // A startup reconcile patch may already have loaded the parsers.
    this.armParserUnload();
  }

  /** (Re)start the idle countdown after which the parsers are unloaded. Runs through `exclusive`, so it can never
   *  land in the middle of a patch's parse. */
  private parserIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private armParserUnload(): void {
    if (this.parserIdleTimer) clearTimeout(this.parserIdleTimer);
    this.parserIdleTimer = setTimeout(() => {
      this.parserIdleTimer = null;
      void this.exclusive(async () => {
        resetParsers();
        // The runtime's wasm memory is external to the JS heap and only goes back once a GC runs, and an idle
        // keeper allocates nothing, so none would (JMRI: 191 MB footprint before and after an unload without this).
        // The keeper is spawned with --expose-gc (src/keeper.ts); elsewhere gc is absent and this is a no-op.
        (globalThis as { gc?: () => void }).gc?.();
        this.log('[coldstart] Parsers unloaded (idle)');
      });
    }, PARSER_IDLE_UNLOAD_MS);
    this.parserIdleTimer.unref?.();
  }

  /** Stop watching (called on process exit). */
  stopWatching(): void {
    this.stopWatcherFn?.();
    this.stopWatcherFn = null;
    this.stopCacheWatcherFn?.();
    this.stopCacheWatcherFn = null;
    this.stopHeadWatcherFn?.();
    this.stopHeadWatcherFn = null;
    if (this.pendingCacheSave) clearTimeout(this.pendingCacheSave);
    if (this.rebuildRetryTimer) clearTimeout(this.rebuildRetryTimer);
    if (this.parserIdleTimer) clearTimeout(this.parserIdleTimer);
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  private log(...args: unknown[]): void {
    if (!this.quiet) process.stderr.write(args.join(' ') + '\n');
  }

  /**
   * Notebook `.raw` logs changed (an agent wrote a note, or a git merge
   * unioned two logs) — re-fold and re-render the derived md for those ids.
   * Never touches the code index; md here is a browsability nicety (search
   * folds from `.raw` directly), so failures only log.
   */
  private handleNotebookRawBatch(batch: Set<string>): void {
    try {
      const ids = [...batch]
        .filter((p) => p.endsWith('.jsonl'))
        .map((p) => basename(p, '.jsonl'));
      if (!ids.length) return;
      const rendered = renderIds(this.activeIndex.rootDir, ids);
      this.log(`[coldstart] notebook: re-rendered ${rendered.length} note(s)`);
    } catch (err) {
      this.log(`[coldstart] notebook render failed: ${err}`);
    }
    // Note anchors / absence terms may have changed — refresh the notes index.
    void this.refreshKbNotesIndex();
  }

  /**
   * Rebuild the keeper-maintained KB notes index (per-anchor symbol
   * inventories + absence verdict stamps) from the live code index, and
   * persist it beside the cache. Single-flight: a refresh landing while one
   * runs is coalesced into one follow-up pass, so stamps never go stale
   * silently. kb readers only ever READ this file (C1 decoupling).
   */
  private refreshingKb = false;
  private kbRefreshQueued = false;
  private async refreshKbNotesIndex(): Promise<void> {
    if (this.noCache) return; // disk writes disabled
    if (!notebookExists(this.activeIndex.rootDir)) return;
    if (this.refreshingKb) { this.kbRefreshQueued = true; return; }
    this.refreshingKb = true;
    try {
      const kb = await buildKbNotesIndex(this.activeIndex, this.activeIndex.rootDir);
      await saveKbNotesIndex(this.activeIndex.rootDir, kb, this.cacheDir);
      this.log(`[coldstart] KB notes index refreshed (${Object.keys(kb.anchors).length} anchors, ${Object.keys(kb.absence).length} absence stamps, ${Object.keys(kb.renames).length} renames)`);
      await this.autoMechanicalSymbolRepair(kb);
      this.regenerateKbViewIfPresent();
    } catch (err) {
      this.log(`[coldstart] KB notes index refresh failed: ${err}`);
    } finally {
      this.refreshingKb = false;
      if (this.kbRefreshQueued) {
        this.kbRefreshQueued = false;
        void this.refreshKbNotesIndex();
      }
    }
  }

  /**
   * Auto-backfill new single-file notes' anchor symbols right after the
   * sidecar they depend on is rebuilt, so an agent's `kb write` gets its
   * symbols filled within this same debounce cycle instead of waiting for the
   * next `kb repair`/`init`. Passes the just-built `kb` in memory — no
   * redundant disk read of the file this process just wrote.
   *
   * Self-triggering by construction: a fix appends to a note's `.raw`, which
   * re-fires the watcher, which re-enters this refresh. That should converge
   * in one extra no-op pass (the anchor now has symbols, nothing left to fix),
   * but MAX_AUTO_REPAIR_STREAK is a hard backstop in case it doesn't — a pass
   * that fixes nothing resets the streak, so the common (idle) case never
   * pays this cost at all.
   *
   * Tripping the backstop DISABLES this for the keeper's remaining lifetime
   * (a capped streak never runs again, so it can never reset), which is the
   * safe direction but is invisible unless it says so — hence the one-time
   * log line. If it ever appears, something is un-fixable and re-firing every
   * cycle; `kb repair` from the CLI still works and will show what.
   */
  private mechanicalRepairStreak = 0;
  private static readonly MAX_AUTO_REPAIR_STREAK = 3;
  private async autoMechanicalSymbolRepair(kb: KbNotesIndex): Promise<void> {
    if (this.mechanicalRepairStreak >= IndexManager.MAX_AUTO_REPAIR_STREAK) {
      if (this.mechanicalRepairStreak === IndexManager.MAX_AUTO_REPAIR_STREAK) {
        this.mechanicalRepairStreak++; // log once, then stay quiet
        this.log('[coldstart] auto symbol repair disabled for this keeper — '
          + `${IndexManager.MAX_AUTO_REPAIR_STREAK} consecutive passes each fixed something, `
          + 'which means a note is not converging. Run `coldstart kb repair` to see it.');
      }
      return;
    }
    try {
      const { mechanicalSymbolRepair } = await import('./kb/repair.js');
      const { fixed } = await mechanicalSymbolRepair(this.activeIndex.rootDir, this.cacheDir, kb);
      if (fixed.length) {
        this.mechanicalRepairStreak++;
        this.log(`[coldstart] auto-backfilled anchor symbols on ${fixed.length} note(s) (streak ${this.mechanicalRepairStreak}/${IndexManager.MAX_AUTO_REPAIR_STREAK})`);
      } else {
        this.mechanicalRepairStreak = 0;
      }
    } catch (err) {
      this.log(`[coldstart] auto symbol repair failed: ${err}`);
    }
  }

  /**
   * Rebuild the co-change sidecar ("which files move together", derived from
   * git history) and persist it beside the cache.
   *
   * Keyed on HEAD, not on file edits: history only changes when a commit
   * lands, so re-walking on every debounced patch would burn ~800ms repeatedly
   * for a byte-identical result. An uncommitted edit legitimately doesn't move
   * this signal at all — the pairing is about what SHIPPED together.
   *
   * Silent on failure and on shallow clones (a 1-commit CI checkout yields
   * nothing to pair). `status` prints commitsScanned so that silence is
   * explainable rather than looking like a bug.
   */
  private coChangeHead: string | null = null;
  private refreshingCoChange = false;
  private async refreshCoChange(head?: string): Promise<void> {
    if (this.noCache) return; // disk writes disabled
    if (this.refreshingCoChange) return;
    this.refreshingCoChange = true;
    try {
      const at = head ?? (await getGitHead(this.activeIndex.rootDir));
      if (!at) return; // not a git repo — nothing to derive, ever
      if (at === this.coChangeHead) return;
      const files = this.activeIndex.files;
      const data = await deriveCoChange(this.activeIndex.rootDir, (p) => files.has(p), at);
      if (!data) return;
      await saveCoChange(this.activeIndex.rootDir, data, this.cacheDir);
      this.coChangeHead = at;
      this.log(`[coldstart] co-change refreshed (${data.commitsScanned} commits, ${Object.keys(data.partners).length} files with partners)`);
    } catch (err) {
      this.log(`[coldstart] co-change refresh failed: ${err}`);
    } finally {
      this.refreshingCoChange = false;
    }
  }

  /**
   * Keep an already-generated notebook `index.html` current. `kb view` is
   * opt-in (generate-and-open); once the user has opened it, the browser tab
   * otherwise shows a frozen snapshot until they re-run the command. When the
   * file exists we re-render it on every notes refresh so a plain tab reload
   * shows the latest notes — no command re-run. We never CREATE the file (that
   * stays the user's explicit `kb view`), and this is best-effort: a render
   * failure must never wedge the keeper.
   */
  private regenerateKbViewIfPresent(): void {
    const root = this.activeIndex.rootDir;
    try {
      if (!existsSync(join(notebookDir(root), 'index.html'))) return;
      kbView(root, VIEW_TEMPLATE, { open: false, generated: new Date().toISOString().slice(0, 10) });
    } catch (err) {
      this.log(`[coldstart] KB view regen skipped: ${err}`);
    }
  }

  /**
   * Patches, rebuilds and saves of the index run one at a time. A save that overlapped a patch used to be
   * harmless (the next save caught up); with the keeper's paged index it is not: a save drops every file it
   * encoded back to light, so a patch still holding one of those files would lose its later edits. Work queued
   * here never awaits other queued work (a follow-up batch is `void`-queued), so this cannot deadlock.
   */
  private chain: Promise<unknown> = Promise.resolve();
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => { /* surfaced to the caller */ });
    return run;
  }

  private handleBatch(batch: Set<string>): Promise<void> {
    if (batch.size === 0) return Promise.resolve();
    return this.exclusive(() => this.handleBatchLocked(batch));
  }

  private async handleBatchLocked(batch: Set<string>): Promise<void> {

    if (this.rebuilding) {
      // Collect changes that arrive mid-rebuild. They are processed as a
      // follow-up batch once the rebuild completes (see triggerRebuild finally).
      for (const p of batch) this.pendingDuringRebuild.add(p);
      this.log(`[coldstart] Rebuild in progress — queued ${batch.size} change(s) for post-rebuild patch`);
      return;
    }

    const threshold = patchThreshold(this.activeIndex.files.size);
    if (batch.size <= threshold) {
      this.log(`[coldstart] ${batch.size} file(s) changed — patching incrementally`);
      await this.stamp({ inProgress: { kind: 'patch', at: Date.now(), detail: `${batch.size} file(s)` } });
      try {
        await patchIndex(this.activeIndex, batch, this.activeIndex.rootDir);
        // Invariant lint: a patch that left the graph inconsistent must not
        // be served or persisted — rebuild from scratch instead.
        const problems = lintIndexInvariants(this.activeIndex);
        if (problems.length > 0) {
          this.log(`[coldstart] INVARIANT VIOLATION after patch — rebuilding. ${problems.join(' | ')}`);
          void this.report('invariant-violation', problems.join(' | '));
          await this.rebuildLocked();
          return;
        }
        this.log('[coldstart] Incremental patch done');
        this.armParserUnload();
        void this.stamp({ inProgress: null, lastPatch: { at: Date.now(), detail: `${batch.size} file(s)` } });
        this.scheduleCacheSave();
      } catch (err) {
        this.log(`[coldstart] Patch failed (${err}) — falling back to full rebuild`);
        void this.report('patch-failed', String(err));
        await this.rebuildLocked();
      }
    } else {
      this.log(`[coldstart] ${batch.size} files changed (> ${threshold}) — triggering full rebuild`);
      await this.rebuildLocked();
    }
  }

  /**
   * git HEAD moved (src/git-head-watch.ts). Bring the cached head up to date
   * so readers stop waiting on HEAD drift:
   *   - a save is pending / running, or a rebuild is → nothing to do, the save
   *     stamps the live head (scheduleCacheSave);
   *   - the files that differ between the two commits all still match their
   *     index fingerprints (a plain commit of already-patched edits, a
   *     notebook-only commit) → write ONLY the new head into meta.json;
   *   - some differ (checkout / pull / reset rewrote files) → patch them the
   *     normal way; the save after the patch stamps the head. Stamping the
   *     head first would tell readers an old-content index is current.
   *   - git can't diff the old head (gc'd, rebased away) → fall back to a
   *     save, which re-reads HEAD; the fs watcher covers the content.
   */
  private headCheck: Promise<void> = Promise.resolve();
  private onGitHeadMoved(): Promise<void> {
    this.headCheck = this.headCheck.then(() => this.checkGitHead()).catch((err) => {
      this.log(`[coldstart] HEAD check failed: ${err}`);
    });
    return this.headCheck;
  }

  private async checkGitHead(): Promise<void> {
    const root = this.activeIndex.rootDir;
    const head = await getGitHead(root);
    const old = this.activeIndex.gitHead;
    if (!head || head === old) return;
    if (this.rebuilding || this.pendingCacheSave !== null || this.savingCache) return;

    const changed = old ? await getGitChangedFiles(root, old) : null;
    if (changed === null) {
      this.log(`[coldstart] git HEAD moved to ${head.slice(0, 8)} (old head not diffable) — re-saving`);
      this.scheduleCacheSave();
      return;
    }
    const drifted = new Set<string>();
    for (const rel of changed) {
      if (!EXTENSION_TO_LANGUAGE[extname(rel).toLowerCase()] || isUnderExcludedDir(rel)) continue;
      const abs = join(root, rel);
      const f = this.activeIndex.files.get(rel); // file id = repo-relative, forward slashes (git prints the same)
      // Only INDEXED files decide. An unindexed path in the diff was either
      // skipped by the walker on purpose (user --exclude, size, vendor) — the
      // patch knows none of those rules — or is new from a checkout, which the
      // fs watcher delivers itself.
      if (!f) continue;
      try {
        const st = await stat(abs);
        if (f.mtimeMs !== st.mtimeMs || f.sizeBytes !== st.size) drifted.add(abs);
      } catch {
        drifted.add(abs); // indexed but gone → patch plans the delete
      }
    }
    if (drifted.size > 0) {
      this.log(`[coldstart] git HEAD moved to ${head.slice(0, 8)} — ${drifted.size} file(s) differ from the index, patching`);
      await this.handleBatch(drifted);
      return;
    }
    this.activeIndex.gitHead = head;
    if (!this.noCache) await updateCachedGitHead(root, head, this.cacheDir);
    this.log(`[coldstart] git HEAD moved to ${head.slice(0, 8)} — index already current, head stamped`);
    void this.refreshCoChange(head);
  }

  /** Best-effort observability writers (skipped under --no-cache). Stamps are
   *  serialized through one promise chain: updateKeeperState is read-merge-
   *  write, so two in-flight stamps would silently drop each other's fields. */
  private stampChain: Promise<void> = Promise.resolve();
  private async stamp(patch: Parameters<typeof updateKeeperState>[1]): Promise<void> {
    if (this.noCache) return;
    this.stampChain = this.stampChain
      .then(() => updateKeeperState(this.activeIndex.rootDir, patch, this.cacheDir))
      .catch(() => { /* best-effort */ });
    await this.stampChain;
  }

  private async report(event: 'patch-failed' | 'rebuild-failed' | 'invariant-violation', detail: string): Promise<void> {
    if (this.noCache) return;
    await appendRepairLog(this.activeIndex.rootDir, event, detail, this.cacheDir);
  }

  private triggerRebuild(): Promise<void> {
    return this.exclusive(() => this.rebuildLocked());
  }

  private async rebuildLocked(): Promise<void> {
    if (this.rebuilding) return;
    this.rebuilding = true;
    // Published BEFORE the work, not after: the whole point is that a reader
    // arriving mid-rebuild can see it and stop waiting. A stamp written on
    // completion would tell it exactly when it no longer needed one.
    await this.stamp({
      inProgress: { kind: 'rebuild', at: Date.now(), detail: `${this.activeIndex.files.size} files` },
    });
    try {
      const newIndex = await this.rebuild();
      this.activeIndex = newIndex; // atomic swap
      this.log(`[coldstart] Rebuild complete (${newIndex.files.size} files)`);
      this.rebuildFailures = 0;
      void this.stamp({ inProgress: null, lastRebuild: { at: Date.now(), detail: `${newIndex.files.size} files` } });
      this.scheduleCacheSave();
    } catch (err) {
      this.log(`[coldstart] Rebuild failed: ${err}`);
      void this.report('rebuild-failed', String(err));
      void this.stamp({ inProgress: null });
      this.scheduleRebuildRetry();
    } finally {
      this.rebuilding = false;

      // Process any changes that arrived while the rebuild was running.
      // These may not be reflected in the freshly built snapshot.
      if (this.pendingDuringRebuild.size > 0) {
        const pending = new Set(this.pendingDuringRebuild);
        this.pendingDuringRebuild.clear();
        this.log(`[coldstart] Processing ${pending.size} change(s) that arrived during rebuild`);
        void this.handleBatch(pending);
      }
    }
  }

  /**
   * A failed rebuild leaves the keeper serving a stale snapshot with no
   * guarantee another change event ever arrives — retry on a timer, backing
   * off, and give up (until the next real change) after a few attempts.
   */
  private rebuildFailures = 0;
  private rebuildRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduleRebuildRetry(): void {
    this.rebuildFailures++;
    if (this.rebuildFailures > 3) {
      this.log(`[coldstart] Rebuild failed ${this.rebuildFailures - 1} time(s) — giving up until the next file change`);
      this.rebuildFailures = 0;
      return;
    }
    const delayMs = 60_000 * this.rebuildFailures;
    this.log(`[coldstart] Retrying rebuild in ${delayMs / 1000}s (attempt ${this.rebuildFailures})`);
    if (this.rebuildRetryTimer) clearTimeout(this.rebuildRetryTimer);
    this.rebuildRetryTimer = setTimeout(() => {
      this.rebuildRetryTimer = null;
      void this.triggerRebuild();
    }, delayMs);
  }

  /**
   * Sampled fingerprint audit — after each cache save, stat a rotating window
   * of indexed files against their parse-time fingerprints. Catches changes
   * the watcher missed (dropped fs events, edits in paths fs.watch didn't
   * cover); drifted files are re-fed through the normal patch path.
   */
  private auditCursor = 0;
  private async auditFingerprints(sample = 50): Promise<void> {
    const files = [...this.activeIndex.files.values()];
    if (files.length === 0) return;
    const n = Math.min(sample, files.length);
    const stale = new Set<string>();
    for (let i = 0; i < n; i++) {
      const f = files[(this.auditCursor + i) % files.length];
      try {
        const st = await stat(f.path);
        if (f.mtimeMs === undefined || f.sizeBytes === undefined
          || st.mtimeMs !== f.mtimeMs || st.size !== f.sizeBytes) stale.add(f.path);
      } catch {
        stale.add(f.path); // gone — patch plans the delete
      }
    }
    this.auditCursor = (this.auditCursor + n) % files.length;
    if (stale.size > 0) {
      this.log(`[coldstart] Fingerprint audit: ${stale.size}/${n} sampled file(s) drifted — re-patching (watcher may have missed events)`);
      void this.handleBatch(stale);
    }
  }

  /** Debounced cache write — avoids hammering disk on rapid successive patches. */
  private savingCache = false;
  private scheduleCacheSave(): void {
    if (this.noCache) return; // --no-cache: watcher is active but disk writes are disabled
    if (this.pendingCacheSave) clearTimeout(this.pendingCacheSave);
    this.pendingCacheSave = setTimeout(() => {
      this.pendingCacheSave = null;
      this.savingCache = true;
      // Refresh the stored head at save time: watcher patches track file
      // content but a checkout also moves HEAD, and a save stamped with the
      // old head makes every reader burn the full HEAD-drift wait forever.
      void this.exclusive(() => getGitHead(this.activeIndex.rootDir)
        .then((head) => {
          if (head) this.activeIndex.gitHead = head;
          // A commit landed (or a branch moved) → history changed → re-pair.
          // No-op when HEAD hasn't moved since the last derivation.
          if (head) void this.refreshCoChange(head);
          return saveCachedIndex(this.activeIndex, this.cacheDir);
        })
        .then(() => notifySketchesSaved(this.activeIndex.rootDir, this.cacheDir))
        .then(() => this.stamp({ lastSave: { at: Date.now(), detail: `${this.activeIndex.files.size} files` } }))
        .then(() => this.auditFingerprints())
        .catch(err => this.log(`[coldstart] Cache write failed: ${err}`))
        .finally(() => { this.savingCache = false; }));
      // Code changed → anchored files' symbols and absence-search results may
      // have too; re-stamp the KB notes index alongside the cache save.
      void this.refreshKbNotesIndex();
    }, 5_000); // write 5s after last change settles
  }

  /**
   * Fix #2: Watch the cache directory for manual deletes (e.g., user runs
   * `rm -rf ~/.coldstart/indexes/<x>/meta.json`). If meta.json is missing,
   * trigger a rebuild so the cache is recreated.
   *
   * Uses fs.watch on the parent directory (Windows quirk) and checks for
   * meta.json existence. The existence check prevents a loop: the daemon
   * itself writes meta.json on every save, which would fire the watch event,
   * but we only rebuild if meta.json is MISSING.
   */
  private startCacheWatcher(): () => void {
    if (this.noCache) return () => {}; // No cache watching if caching is disabled

    const cacheDir = getCacheDir(this.activeIndex.rootDir, this.cacheDir);
    const metaPath = join(cacheDir, 'meta.json');

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let watcher: ReturnType<typeof watch> | null = null;

    try {
      watcher = watch(cacheDir, { recursive: false }, (_eventType, filename) => {
        // Watch fires on file changes in the cache dir. Only rebuild if meta.json
        // is missing (e.g., user deleted it via `rm meta.json`).
        // The existence check is the safety gate: if meta.json was just written
        // by the daemon, it exists and we don't rebuild.
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          // Only rebuild if meta.json is missing (user deleted cache manually).
          // Stand down while a rebuild or save is already in flight: the keeper
          // itself writes to this dir between rebuild and (debounced) meta save
          // (keeper-state stamps, segments), and treating those events as "cache
          // still missing" turned one heal into an infinite rebuild loop.
          if (!existsSync(metaPath)) {
            if (this.rebuilding || this.pendingCacheSave !== null || this.savingCache) return;
            this.log('[coldstart] Cache meta.json missing — triggering rebuild');
            void this.triggerRebuild();
          }
        }, 200);
      });
    } catch (err) {
      this.log(`[coldstart] Cache watcher unavailable: ${err}`);
      return () => {};
    }

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      watcher?.close();
    };
  }
}
