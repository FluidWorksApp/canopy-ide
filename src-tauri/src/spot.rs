// SpotSearch's persistent half: a SQLite FTS5 index over the two sources too
// big to scan per keystroke — agent conversation transcripts and live terminal
// scrollback. Everything else the palette shows (files, tabs, tickets,
// servers…) is queried live by the frontend; this module holds only what would
// otherwise mean re-reading tens of megabytes on every keystroke.
//
// Transcripts come from every agent CLI that keeps a readable store (see
// stores.rs), not just claude — a conversation you can find is a conversation
// you can reopen, and the two lists are built from the same enumeration.
//
// Ingestion is incremental and budgeted. Append-only stores (claude, codex,
// omp) are read from a per-file byte offset, so each call parses only what grew
// since the last one; stores that are rewritten in place (gemini's JSON docs,
// opencode's and Antigravity's SQLite) are re-read whole when their size or
// mtime moves, and not otherwise. A call that exhausts its byte budget reports
// `more: true` and the frontend simply calls again. Scrollback is a bounded
// ring per live PTY (pty::SCROLLBACK_CAP), re-indexed whole when its length
// moves and dropped when its PTY is gone — the terminal section of the index
// only ever describes terminals that still exist.
//
// Staleness is the thing an index of derived data gets wrong. Everything here
// is derived, so the rule is that the index may lag but must never claim what
// is gone: a file that shrank is re-read from zero, a file that vanished takes
// its documents with it, an agent switched off in Settings is purged rather
// than merely skipped, and anything past the retention window is dropped. The
// schema carries a version, and a mismatch rebuilds rather than migrates —
// there is nothing in here that cannot be read again from its source.

use rusqlite::Connection;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::State;

use crate::fsx::{check_scope, WorkspaceManager};
use crate::pty::PtyManager;
use crate::stores::{self, Layout};

#[derive(Default)]
pub struct SpotIndex(Mutex<Option<Connection>>);

/// Bump when the schema below changes. A mismatch drops and rebuilds: every row
/// is derived from a file that still exists, so a rebuild costs one ingest.
const SCHEMA_VERSION: i64 = 2;

/// Normal transcript budget. One oversized record may exceed it. Keeps the palette-open call quick;
/// a cold index (every transcript unread) catches up over a few calls instead
/// of stalling the first one for seconds.
const INGEST_BUDGET: u64 = 4 * 1024 * 1024;
/// How much of a terminal's ring to index. The ring itself is capped at 256KB
/// of raw bytes; stripped of escape codes it shrinks further.
const MAX_SCROLLBACK: usize = 256 * 1024;
/// Messages one whole-file store may contribute per read. A single opencode
/// database or Antigravity conversation can be enormous; this keeps one store
/// from owning the index.
const MAX_WHOLE_BODIES: usize = 4000;

fn db_path() -> Result<PathBuf, String> {
    let home = std::env::var("HOME").map_err(|_| "no home dir".to_string())?;
    let dir = PathBuf::from(home).join(".canopy");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("spot-index.sqlite"))
}

/// The schema. `title` and `body` are the only searchable columns: a path in a
/// searchable column made every message of a session match its own directory
/// name, which buried real hits under whole conversations.
fn create(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sources (
             path TEXT PRIMARY KEY,
             agent TEXT NOT NULL DEFAULT '',
             offset INTEGER NOT NULL DEFAULT 0,
             stamp INTEGER NOT NULL DEFAULT 0
         );
         CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(
             kind UNINDEXED, key UNINDEXED, agent UNINDEXED, cwd UNINDEXED,
             title, body, meta UNINDEXED, ts UNINDEXED
         );
         -- What was last written for each research entry and note: a hash of
         -- everything stored, and the row it went to (the full-text table
         -- cannot find a row by key without reading every row).
         CREATE TABLE IF NOT EXISTS doc_stamps (
             kind TEXT NOT NULL,
             key TEXT NOT NULL,
             stamp INTEGER NOT NULL,
             rowid_in_docs INTEGER NOT NULL,
             PRIMARY KEY (kind, key)
         );",
    )
    .map_err(|e| e.to_string())
}

fn open_db() -> Result<Connection, String> {
    let conn = Connection::open(db_path()?).map_err(|e| e.to_string())?;
    // Without these, every bare `execute` is its own implicit transaction —
    // journal write, fsync, journal delete, per row. An ingest inserts one row
    // per transcript line and up to a few thousand file bodies, so a palette
    // open was thousands of fsyncs. WAL plus NORMAL is the standard pairing for
    // a cache: a crash can lose the last commits, and this index is rebuilt
    // from files on disk anyway, which is what SCHEMA_VERSION already assumes.
    let _ = conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
    // Cap the WAL: it keeps its largest transaction's size, and the purge below measures file size.
    let _ = conn.execute_batch("PRAGMA journal_size_limit = 67108864;");
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap_or(0);
    if version != SCHEMA_VERSION {
        // Not a migration: the index is a cache of files on disk, and the
        // cheapest correct answer to "the shape changed" is to read them again.
        conn.execute_batch(
            "DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS sources; DROP TABLE IF EXISTS doc_stamps;",
        )
            .map_err(|e| e.to_string())?;
        create(&conn)?;
        conn.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))
            .map_err(|e| e.to_string())?;
    } else {
        create(&conn)?;
    }
    Ok(conn)
}

/// Run `f` against the connection, opening it on first use. A corrupt or
/// unopenable index is reported, never fatal — SpotSearch's live sources still
/// work without it.
fn with_db<T>(
    state: &State<'_, SpotIndex>,
    f: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = state.0.lock().unwrap();
    if guard.is_none() {
        *guard = Some(open_db()?);
    }
    f(guard.as_ref().unwrap())
}

/// Terminal output with the escape codes taken out. A replay-through-xterm
/// render (what the frontend's ptyText.ts does) would be more faithful to TUI
/// overdraw, but there is no xterm on this side; for search recall, dropping
/// CSI/OSC sequences and treating carriage returns as line breaks is enough —
/// an overdrawn status line indexes as several lines instead of one, and all
/// of them match.
fn strip_ansi(bytes: &[u8]) -> String {
    let s = String::from_utf8_lossy(bytes);
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            match chars.next() {
                // CSI: parameters then one final byte in @..~.
                Some('[') => {
                    for n in chars.by_ref() {
                        if ('@'..='~').contains(&n) {
                            break;
                        }
                    }
                }
                // OSC: runs to BEL or ESC-backslash.
                Some(']') => {
                    while let Some(n) = chars.next() {
                        if n == '\u{7}' {
                            break;
                        }
                        if n == '\u{1b}' {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else if c == '\r' {
            out.push('\n');
        } else if c == '\n' || c == '\t' || !c.is_control() {
            out.push(c);
        }
    }
    out
}

/// A change stamp for a scrollback ring.
///
/// The obvious stamp — the tail's length — is wrong for exactly the terminals
/// that matter: the ring is capped, so once a busy session fills it the length
/// is pinned at the cap and never moves again, and the old skip check then
/// matched forever and froze that terminal's index at the moment it saturated.
/// Mixing in an FNV-1a hash of the last few KB makes a full-but-moving ring
/// look different every time it moves, while staying O(1) rather than hashing
/// a quarter of a megabyte per terminal per ingest.
fn tail_stamp(tail: &[u8]) -> i64 {
    const WINDOW: usize = 4096;
    let start = tail.len().saturating_sub(WINDOW);
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in &tail[start..] {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x1000_0000_01b3);
    }
    // Length still carries most of the signal for a ring that has not filled;
    // the hash only has to break the tie once it has.
    ((tail.len() as i64) << 20) ^ ((hash & 0xf_ffff) as i64)
}

/// User input as an FTS5 MATCH expression: each word a quoted prefix term, so
/// `spo sea` finds "SpotSearch" and a stray `"` or `-` can't break the query
/// syntax.
fn fts_query(q: &str) -> String {
    q.split_whitespace()
        .map(|t| format!("\"{}\"*", t.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" ")
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Is `cwd` inside one of `roots`? Empty roots means "don't scope" — a caller
/// that knows no directories must get everything rather than nothing.
fn under_roots(cwd: &str, roots: &[String]) -> bool {
    if roots.is_empty() {
        return true;
    }
    roots.iter().any(|r| {
        let r = r.trim_end_matches('/');
        cwd == r || cwd.starts_with(&format!("{r}/"))
    })
}

/// How much worse an old hit ranks than a new one. FTS5's `rank` is bm25 —
/// negative, and more negative is better — so age is added as a penalty. A
/// month of age is worth about as much as a mediocre text match, which is the
/// tradeoff someone searching their own history actually wants: yesterday's
/// terminal beats a perfect match from March.
fn age_penalty(ts: i64, now: i64) -> f64 {
    if ts <= 0 {
        return 0.0;
    }
    let days = ((now - ts).max(0) as f64) / 86_400.0;
    // Flattens out: the difference between one and two years is not meaningful.
    (1.0 + days).ln() * 0.35
}

// Only other connections can introduce old-format rows. Keep this marker
// connection-local and transactional so a rollback or reopen forces a check.
fn external_changes(conn: &Connection) -> Result<bool, String> {
    conn.execute_batch("CREATE TEMP TABLE IF NOT EXISTS spot_checked(version INTEGER)")
        .map_err(|e| e.to_string())?;
    let version: i64 = conn
        .query_row("PRAGMA data_version", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let seen: Option<i64> = conn
        .query_row("SELECT max(version) FROM spot_checked", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if seen == Some(version) {
        return Ok(false);
    }
    conn.execute(
        "INSERT OR REPLACE INTO spot_checked(rowid,version) VALUES(1,?1)",
        [version],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

// Append bookmarks use stamp = 0 at a line boundary, positive for an
// incomplete EOF (retry on growth), and -1 while skipping a >16 MiB line.
// Never split a JSON record into independently parsed fragments.
const MAX_RECORD: u64 = 4 * INGEST_BUDGET;
fn append_chunk(
    reader: impl std::io::Read,
    available: u64,
    budget: &mut u64,
    skipping: bool,
) -> std::io::Result<(Vec<u8>, u64, i64)> {
    use std::io::{BufRead, BufReader, Read};
    let limit = available.min(*budget);
    let mut reader = BufReader::new(reader.take(available));
    let mut raw = Vec::with_capacity(limit as usize);
    reader.by_ref().take(limit).read_to_end(&mut raw)?;
    *budget -= raw.len() as u64;
    if skipping {
        let Some(end) = raw.iter().position(|b| *b == b'\n') else {
            return Ok((vec![], raw.len() as u64, -1));
        };
        return Ok((vec![], (end + 1) as u64, 0));
    }
    if let Some(end) = raw.iter().rposition(|b| *b == b'\n') {
        raw.truncate(end + 1);
        return Ok((raw, (end + 1) as u64, 0));
    }
    // A short remaining budget is no evidence of an oversized record.
    if limit == INGEST_BUDGET {
        reader
            .take(MAX_RECORD - limit)
            .read_until(b'\n', &mut raw)?;
    }
    let n = raw.len() as u64;
    if raw.last() == Some(&b'\n') {
        return Ok((raw, n, 0));
    }
    if n == MAX_RECORD {
        return Ok((vec![], n, -1));
    }
    Ok((vec![], 0, if n == available { n as i64 } else { 0 }))
}

/// Drop documents left in the pre-agent-column shape, and unbookmark the files
/// they came from. Returns how many rows went.
///
/// Two builds of Canopy can be running against one `~/.canopy` — a packaged app
/// and a dev build — and the older one's `CREATE TABLE IF NOT EXISTS` accepts
/// the newer table happily, so its six-column insert lands with agent and cwd
/// NULL. Nothing else here can clean that up: search drops such a row (a NULL
/// cwd cannot be scoped to a project) while `spot_index_stats` still counts it,
/// so the index reports messages it can never return; and the per-agent purge
/// looks for agents by name, which NULL is not. The bookmark goes with the row
/// because re-reading the file from zero is the only way that text comes back.
fn purge_legacy_shape(conn: &Connection) -> Result<usize, String> {
    let mut pruned = 0usize;
    let mut stmt = conn
        .prepare("SELECT path FROM sources WHERE agent = ''")
        .map_err(|e| e.to_string())?;
    let legacy: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);
    for path in legacy {
        pruned += conn
            .execute(
                "DELETE FROM docs WHERE kind = 'transcript' AND meta = ?1",
                [&path],
            )
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM sources WHERE path = ?1", [&path])
            .map_err(|e| e.to_string())?;
    }
    pruned += conn
        .execute(
            "DELETE FROM docs WHERE kind = 'transcript'
             AND (agent IS NULL OR cwd IS NULL)",
            [],
        )
        .map_err(|e| e.to_string())?;
    Ok(pruned)
}

/// One research entry or note, as it is stored in the index.
struct SyncDoc {
    key: String,
    agent: String,
    cwd: String,
    title: String,
    body: String,
    meta: String,
    ts: i64,
}

/// FNV-1a over every stored column, with a separator so field boundaries count.
fn doc_stamp(d: &SyncDoc) -> i64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut feed = |bytes: &[u8]| {
        for b in bytes {
            hash ^= *b as u64;
            hash = hash.wrapping_mul(0x1000_0000_01b3);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(0x1000_0000_01b3);
    };
    feed(d.agent.as_bytes());
    feed(d.cwd.as_bytes());
    feed(d.title.as_bytes());
    feed(d.body.as_bytes());
    feed(d.meta.as_bytes());
    feed(&d.ts.to_le_bytes());
    hash as i64
}

/// Sync the index to exactly `docs` for `kind`, writing only changes; returns rows written.
/// Rows are found via `doc_stamps` rowids (FTS has no `key` index); any mismatch rebuilds the kind.
#[cfg(test)]
fn sync_docs(conn: &Connection, kind: &str, docs: Vec<SyncDoc>) -> Result<usize, String> {
    sync_checked(conn, kind, docs, true)
}

fn sync_checked(
    conn: &Connection,
    kind: &str,
    docs: Vec<SyncDoc>,
    validate: bool,
) -> Result<usize, String> {
    use std::collections::HashMap;
    let err = |e: rusqlite::Error| e.to_string();

    // Dedupe by key (last wins) so the counts below stay consistent.
    let mut unique: HashMap<String, SyncDoc> = HashMap::new();
    for d in docs {
        unique.insert(d.key.clone(), d);
    }

    let stamped: HashMap<String, (i64, i64)> = {
        let mut stmt = conn
            .prepare("SELECT key, stamp, rowid_in_docs FROM doc_stamps WHERE kind = ?1")
            .map_err(err)?;
        let rows = stmt
            .query_map([kind], |r| {
                Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?)))
            })
            .map_err(err)?
            .filter_map(Result::ok)
            .collect();
        rows
    };
    let mut kept = stamped;
    if validate {
        let stored: i64 = conn
            .query_row("SELECT count(*) FROM docs WHERE kind = ?1", [kind], |r| {
                r.get(0)
            })
            .map_err(err)?;

        // Each stamp must point at its own document: an older build can rewrite rows under the same
        // count, and stale rowids would delete the wrong row.
        let pointing: i64 = conn
            .query_row(
                "SELECT count(*) FROM doc_stamps s JOIN docs d ON d.rowid = s.rowid_in_docs
             WHERE s.kind = ?1 AND d.kind = s.kind AND d.key = s.key",
                [kind],
                |r| r.get(0),
            )
            .map_err(err)?;
        if stored != kept.len() as i64 || pointing != kept.len() as i64 {
            conn.execute("DELETE FROM docs WHERE kind = ?1", [kind])
                .map_err(err)?;
            conn.execute("DELETE FROM doc_stamps WHERE kind = ?1", [kind])
                .map_err(err)?;
            kept.clear();
        }
    }

    let gone: Vec<String> = kept
        .keys()
        .filter(|k| !unique.contains_key(*k))
        .cloned()
        .collect();
    for key in gone {
        if let Some((_, rowid)) = kept.remove(&key) {
            conn.execute("DELETE FROM docs WHERE rowid = ?1", [rowid])
                .map_err(err)?;
        }
        conn.execute(
            "DELETE FROM doc_stamps WHERE kind = ?1 AND key = ?2",
            rusqlite::params![kind, key],
        )
        .map_err(err)?;
    }

    let mut written = 0usize;
    for (key, d) in unique {
        let stamp = doc_stamp(&d);
        if let Some((old, _)) = kept.get(&key) {
            if *old == stamp {
                continue;
            }
        }
        if let Some((_, rowid)) = kept.get(&key) {
            conn.execute("DELETE FROM docs WHERE rowid = ?1", [*rowid])
                .map_err(err)?;
        }
        conn.execute(
            "INSERT INTO docs (kind, key, agent, cwd, title, body, meta, ts)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![kind, key, d.agent, d.cwd, d.title, d.body, d.meta, d.ts],
        )
        .map_err(err)?;
        let rowid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO doc_stamps (kind, key, stamp, rowid_in_docs) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(kind, key) DO UPDATE SET stamp = ?3, rowid_in_docs = ?4",
            rusqlite::params![kind, key, stamp, rowid],
        )
        .map_err(err)?;
        written += 1;
    }
    Ok(written)
}

#[derive(Serialize)]
pub struct SpotIngestReport {
    /// The transcript budget ran out with files still unread — call again.
    pub more: bool,
    /// Transcript bytes still unread when this call returned. The one number
    /// that tells a catching-up index apart from a broken one: a count that
    /// climbs on every press is progress while this is falling.
    pub pending: u64,
    /// Transcript messages added this call.
    pub messages: usize,
    /// Terminals whose scrollback was (re)indexed this call.
    pub terminals: usize,
    /// Research entries in the index after this call.
    pub research: usize,
    /// Notes in the index after this call.
    pub notes: usize,
    /// Documents dropped: vanished files, disabled agents, retention.
    pub pruned: usize,
}

/// Bring the index up to date on palette open and during background maintenance.
///
/// `agents` is the list the user left switched on in Settings → SpotSearch, and
/// an agent missing from it is purged rather than skipped: "stop indexing my
/// conversations with X" has to mean the ones already in there too. `roots` are
/// the open project's directories, needed to find the stores that file
/// themselves by project (gemini hashes the path; aider writes into the repo).
#[tauri::command]
pub async fn spot_ingest(
    state: State<'_, SpotIndex>,
    ptys: State<'_, PtyManager>,
    agents: Option<Vec<String>>,
    terminals: Option<bool>,
    roots: Option<Vec<String>>,
    retention_days: Option<i64>,
) -> Result<SpotIngestReport, String> {
    let want_agents: Vec<String> =
        agents.unwrap_or_else(|| stores::STORE_AGENTS.iter().map(|s| s.to_string()).collect());
    let want_terminals = terminals.unwrap_or(true);
    let roots = roots.unwrap_or_default();
    let retention = retention_days.unwrap_or(0).max(0);
    let wanted = |a: &str| want_agents.iter().any(|w| w == a);

    // Snapshot the live terminals before taking the db lock: id, title, cwd,
    // and the ring's tail. Brief per-session locks, nothing held across the db
    // work.
    let live: Vec<(u32, String, String)> = if want_terminals {
        let sessions = ptys.sessions();
        let map = sessions.lock().unwrap();
        // Not a window onto another machine's terminal: its output is not
        // this machine's to index.
        map.values()
            .filter(|s| !ptys.is_proxy(s.id))
            .map(|s| (s.id, s.title.lock().unwrap().clone(), s.cwd.clone()))
            .collect()
    } else {
        Vec::new()
    };
    let tails: Vec<(u32, String, String, Vec<u8>)> = live
        .into_iter()
        .filter_map(|(id, title, cwd)| {
            ptys.scrollback_tail(id, MAX_SCROLLBACK)
                .map(|t| (id, title, cwd, t))
        })
        .collect();

    // The disk walk happens outside the db lock: it stats every transcript the
    // machine has, and the palette is waiting on this call.
    let files = stores::source_files(&roots, &wanted);

    with_db(&state, |conn| {
        // One transaction for the whole ingest. Every bare `execute` below
        // would otherwise commit on its own — an fsync per inserted row, and an
        // ingest inserts one row per transcript line plus up to a few thousand
        // file bodies. Committing once turns thousands of fsyncs into one.
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let mut messages = 0usize;
        let mut terminals = 0usize;
        let mut pruned = 0usize;
        let mut more = false;
        let mut pending = 0u64;
        let mut budget = INGEST_BUDGET;
        let now = now_secs();

        let validate = external_changes(conn)?;
        if validate {
            pruned += purge_legacy_shape(conn)?;
        }
        // ---- purges, before anything is read ----
        // An agent the user switched off, and everything it ever contributed.
        {
            let mut stmt = conn
                .prepare(if validate {
                    "SELECT DISTINCT agent FROM docs WHERE kind = 'transcript' UNION SELECT agent FROM sources WHERE agent NOT IN ('terminal', '')"
                } else {
                    "SELECT DISTINCT agent FROM sources WHERE agent NOT IN ('terminal', '')"
                })
                .map_err(|e| e.to_string())?;
            let indexed: Vec<String> = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
            drop(stmt);
            for agent in indexed {
                if wanted(&agent) {
                    continue;
                }
                pruned += conn
                    .execute(
                        "DELETE FROM docs WHERE kind = 'transcript' AND agent = ?1",
                        [&agent],
                    )
                    .map_err(|e| e.to_string())?;
                conn.execute("DELETE FROM sources WHERE agent = ?1", [&agent])
                    .map_err(|e| e.to_string())?;
            }
        }
        if !want_terminals
            && (validate
                || conn
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM sources WHERE agent = 'terminal')",
                        [],
                        |r| r.get::<_, bool>(0),
                    )
                    .map_err(|e| e.to_string())?)
        {
            pruned += conn
                .execute("DELETE FROM docs WHERE kind = 'terminal'", [])
                .map_err(|e| e.to_string())?;
            conn.execute("DELETE FROM sources WHERE agent = 'terminal'", [])
                .map_err(|e| e.to_string())?;
        }
        // Files that have since been deleted — a cleared conversation, a wiped
        // store. Nothing else drops these: ingestion is driven by a per-file
        // bookmark, so a file that stops existing simply stops being read, and
        // its messages would sit in the index (and in its ranking) forever.
        {
            let mut stmt = conn
                .prepare("SELECT path FROM sources WHERE agent <> 'terminal'")
                .map_err(|e| e.to_string())?;
            let known: Vec<String> = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
            drop(stmt);
            for path in known {
                if std::path::Path::new(&path).exists() {
                    continue;
                }
                pruned += conn
                    .execute(
                        "DELETE FROM docs WHERE kind = 'transcript' AND meta = ?1",
                        [&path],
                    )
                    .map_err(|e| e.to_string())?;
                conn.execute("DELETE FROM sources WHERE path = ?1", [&path])
                    .map_err(|e| e.to_string())?;
            }
        }
        // Retention: 0 means keep everything, which is the default — this is a
        // search index over the user's own work, not a log to be rotated.
        if retention > 0 {
            let cutoff = now - retention * 86_400;
            pruned += conn
                .execute(
                    "DELETE FROM docs WHERE kind = 'transcript' AND ts > 0 AND ts < ?1",
                    [cutoff],
                )
                .map_err(|e| e.to_string())?;
        }

        // ---- transcripts ----
        // `title` is left empty for transcripts on purpose: it is a searchable
        // column, and putting the cwd there made every message of a session
        // match its own directory name.
        const INSERT_DOC: &str = "INSERT INTO docs (kind, key, agent, cwd, title, body, meta, ts)
             VALUES ('transcript', ?1, ?2, ?3, '', ?4, ?5, ?6)";

        for f in files {
            let path_str = f.path.to_string_lossy().to_string();
            let Ok(md) = std::fs::metadata(&f.path) else {
                continue;
            };
            let len = md.len();
            let mtime = md
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);

            match f.layout {
                Layout::Whole => {
                    // Rewritten in place, so there is no offset to trust: the
                    // bookmark is (size, mtime) and a change re-reads the file.
                    let stamp = (len as i64) ^ (mtime << 20);
                    let seen: i64 = conn
                        .query_row(
                            "SELECT stamp FROM sources WHERE path = ?1",
                            [&path_str],
                            |r| r.get(0),
                        )
                        .unwrap_or(-1);
                    if seen == stamp {
                        continue;
                    }
                    // Out of budget, but keep walking: the rest of the list is
                    // what "how much is left" is measured from, and the stat
                    // for it has already been paid for above.
                    if budget == 0 {
                        more = true;
                        pending += len;
                        continue;
                    }
                    budget = budget.saturating_sub(len.min(budget));
                    conn.execute(
                        "DELETE FROM docs WHERE kind = 'transcript' AND meta = ?1",
                        [&path_str],
                    )
                    .map_err(|e| e.to_string())?;
                    let mut written = 0usize;
                    for session in stores::whole_sessions(f.agent, &f.path, &roots) {
                        let mut stmt =
                            conn.prepare_cached(INSERT_DOC).map_err(|e| e.to_string())?;
                        for body in session.bodies {
                            if written >= MAX_WHOLE_BODIES {
                                break;
                            }
                            stmt.execute(rusqlite::params![
                                session.session_id,
                                f.agent,
                                session.cwd,
                                body,
                                path_str,
                                if session.updated > 0 {
                                    session.updated
                                } else {
                                    mtime
                                },
                            ])
                            .map_err(|e| e.to_string())?;
                            written += 1;
                            messages += 1;
                        }
                    }
                    conn.execute(
                        "INSERT INTO sources (path, agent, offset, stamp) VALUES (?1, ?2, 0, ?3)
                         ON CONFLICT(path) DO UPDATE SET agent = ?2, stamp = ?3",
                        rusqlite::params![path_str, f.agent, stamp],
                    )
                    .map_err(|e| e.to_string())?;
                }
                Layout::Append => {
                    let (mut offset, mut stamp) = conn
                        .query_row(
                            "SELECT offset, stamp FROM sources WHERE path = ?1",
                            [&path_str],
                            |r| Ok((r.get::<_, u64>(0)?, r.get::<_, i64>(1)?)),
                        )
                        .unwrap_or_default();
                    if len < offset {
                        conn.execute(
                            "DELETE FROM docs WHERE kind = 'transcript' AND meta = ?1",
                            [&path_str],
                        )
                        .map_err(|e| e.to_string())?;
                        conn.execute("DELETE FROM sources WHERE path = ?1", [&path_str])
                            .map_err(|e| e.to_string())?;
                        offset = 0;
                        stamp = 0;
                    }
                    let available = len - offset;
                    if available == 0 || stamp == available as i64 {
                        continue;
                    }
                    if budget == 0 {
                        more = true;
                        pending += available;
                        continue;
                    }
                    use std::io::{Seek, SeekFrom};
                    let Ok(mut fh) = std::fs::File::open(&f.path) else {
                        continue;
                    };
                    if fh.seek(SeekFrom::Start(offset)).is_err() {
                        continue;
                    }
                    let Ok((raw, consumed, next_stamp)) =
                        append_chunk(fh, available, &mut budget, stamp < 0)
                    else {
                        continue;
                    };
                    if consumed < available && next_stamp <= 0 {
                        more = true;
                        pending += available - consumed;
                    }
                    if consumed == 0 && next_stamp == 0 {
                        continue;
                    }
                    if !raw.is_empty() {
                        let text = String::from_utf8_lossy(&raw);
                        let (session_id, cwd) = stores::append_meta(f.agent, &f.path);
                        if session_id.is_empty() {
                            continue;
                        }
                        let mut stmt =
                            conn.prepare_cached(INSERT_DOC).map_err(|e| e.to_string())?;
                        for line in text.lines() {
                            let Some(body) = stores::append_line_text(f.agent, line) else {
                                continue;
                            };
                            stmt.execute(rusqlite::params![
                                session_id, f.agent, cwd, body, path_str, mtime
                            ])
                            .map_err(|e| e.to_string())?;
                            messages += 1;
                        }
                    }
                    conn.execute(
                        "INSERT INTO sources (path, agent, offset, stamp)
                         VALUES (?1, ?2, ?3, ?4)
                         ON CONFLICT(path) DO UPDATE SET agent = ?2, offset = ?3, stamp = ?4",
                        rusqlite::params![path_str, f.agent, offset + consumed, next_stamp],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
        }

        // ---- terminal scrollback ----
        // The set of terminal docs mirrors the set of live PTYs exactly: dead
        // ones go (their pty id means nothing after a relaunch, and a result
        // that can't be opened is a dead row), changed ones are replaced whole.
        if want_terminals {
            let live_keys: Vec<String> = tails.iter().map(|(id, ..)| format!("pty:{id}")).collect();
            let mut stale = conn
                .prepare(if validate {
                    "SELECT key FROM docs WHERE kind = 'terminal' UNION SELECT path FROM sources WHERE agent = 'terminal'"
                } else {
                    "SELECT path FROM sources WHERE agent = 'terminal'"
                })
                .map_err(|e| e.to_string())?;
            let existing: Vec<String> = stale
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
            drop(stale);
            for key in existing {
                if !live_keys.contains(&key) {
                    conn.execute(
                        "DELETE FROM docs WHERE kind = 'terminal' AND key = ?1",
                        [&key],
                    )
                    .map_err(|e| e.to_string())?;
                    conn.execute("DELETE FROM sources WHERE path = ?1", [&key])
                        .map_err(|e| e.to_string())?;
                    pruned += 1;
                }
            }
            for (id, title, cwd, tail) in tails {
                let key = format!("pty:{id}");
                let seen: i64 = conn
                    .query_row("SELECT offset FROM sources WHERE path = ?1", [&key], |r| {
                        r.get(0)
                    })
                    .unwrap_or(-1);
                // Length alone is not a change stamp. The ring is capped at
                // MAX_SCROLLBACK, so a busy terminal's tail is exactly that
                // length forever once it saturates — and its index froze at the
                // moment it filled, which is precisely the terminal worth
                // searching. Fold in a hash of the tail's end so a ring that is
                // full but moving still re-indexes.
                if seen == tail_stamp(&tail) {
                    continue;
                }
                let body: String = strip_ansi(&tail).chars().take(MAX_SCROLLBACK).collect();
                conn.execute(
                    "DELETE FROM docs WHERE kind = 'terminal' AND key = ?1",
                    [&key],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "INSERT INTO docs (kind, key, agent, cwd, title, body, meta, ts)
                     VALUES ('terminal', ?1, 'terminal', ?2, ?3, ?4, ?2, ?5)",
                    rusqlite::params![key, cwd, title, body, now],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "INSERT INTO sources (path, agent, offset, stamp)
                     VALUES (?1, 'terminal', ?2, 0)
                     ON CONFLICT(path) DO UPDATE SET agent = 'terminal', offset = ?2",
                    rusqlite::params![key, tail_stamp(&tail)],
                )
                .map_err(|e| e.to_string())?;
                terminals += 1;
            }
        }

        // ---- research and notes ----
        // Written only where changed (rewriting everything once wrote 137 GB in 73 min).
        let research_docs: Vec<SyncDoc> = crate::research::index_docs()
            .into_iter()
            .map(|doc| SyncDoc {
                // Entry numbers restart per project; `key` must be unique.
                key: format!("{}/{}", doc.project_id, doc.id),
                agent: if doc.agent.is_empty() {
                    "research".to_string()
                } else {
                    doc.agent
                },
                // under_roots() scopes hits by this cwd.
                cwd: doc.cwd,
                title: doc.title,
                body: doc.body,
                meta: doc.dir,
                ts: doc.ts.max(0),
            })
            .collect();
        let research = research_docs.len();
        sync_checked(conn, "research", research_docs, validate)?;

        let note_docs: Vec<SyncDoc> = crate::notes::index_docs()
            .into_iter()
            .map(|doc| SyncDoc {
                key: format!("{}/{}", doc.project_id, doc.id),
                agent: "note".to_string(),
                cwd: doc.cwd,
                title: doc.title,
                body: doc.body,
                meta: doc.dir,
                ts: doc.ts.max(0),
            })
            .collect();
        let notes = note_docs.len();
        sync_checked(conn, "note", note_docs, validate)?;

        let report = SpotIngestReport {
            more,
            pending,
            messages,
            terminals,
            research,
            notes,
            pruned,
        };
        tx.commit().map_err(|e| e.to_string())?;
        Ok(report)
    })
}

#[derive(Serialize)]
pub struct SpotHit {
    /// "transcript" | "terminal".
    pub kind: String,
    /// Session id for a transcript, "pty:<id>" for a terminal.
    pub key: String,
    /// Registry id of the CLI that wrote it, or "terminal".
    pub agent: String,
    /// Where the conversation was running — what scopes it to a project, and
    /// what a resume has to run in.
    pub cwd: String,
    /// Tab title for a terminal; empty for a transcript, whose row is named
    /// from its session digest.
    pub title: String,
    /// The matched text, trimmed to the match by FTS5.
    pub snippet: String,
    /// The file the hit came from — a transcript path, or the terminal's cwd.
    pub meta: String,
    pub ts: i64,
}

/// Search the persistent index. Hits come back deduplicated to one per
/// container (a session, a terminal) — the palette opens containers, and five
/// rows for five messages of one conversation would drown everything else.
///
/// `roots` scopes to the open project. Without it a query answers from every
/// project on the machine, and the frontend throws most of it away after the
/// round trip — a filter here is both faster and the only version that can
/// honestly say it searched what you were looking at.
#[tauri::command]
pub async fn spot_search(
    state: State<'_, SpotIndex>,
    query: String,
    limit: Option<u32>,
    roots: Option<Vec<String>>,
    all_projects: Option<bool>,
) -> Result<Vec<SpotHit>, String> {
    let match_q = fts_query(&query);
    if match_q.is_empty() {
        return Ok(Vec::new());
    }
    let cap = limit.unwrap_or(20) as usize;
    let roots = if all_projects.unwrap_or(false) {
        Vec::new()
    } else {
        roots.unwrap_or_default()
    };
    let now = now_secs();
    with_db(&state, |conn| {
        let mut stmt = conn
            .prepare_cached(
                "SELECT kind, key, agent, cwd, title, snippet(docs, 5, '', '', ' … ', 14),
                        meta, ts, rank
                 FROM docs WHERE docs MATCH ?1 ORDER BY rank LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        // Wider than the cap because scoping, dedup and the recency re-rank all
        // happen on this side: the best row for a project can sit behind
        // another project's better text match.
        let rows = stmt
            .query_map(
                rusqlite::params![match_q, (cap * 20).max(200) as i64],
                |r| {
                    Ok((
                        SpotHit {
                            kind: r.get(0)?,
                            key: r.get(1)?,
                            agent: r.get(2)?,
                            cwd: r.get(3)?,
                            title: r.get(4)?,
                            snippet: r.get(5)?,
                            meta: r.get(6)?,
                            ts: r.get::<_, Option<i64>>(7)?.unwrap_or(0),
                        },
                        r.get::<_, f64>(8)?,
                    ))
                },
            )
            .map_err(|e| e.to_string())?;
        let mut scored: Vec<(SpotHit, f64)> = Vec::new();
        for (hit, rank) in rows.filter_map(Result::ok) {
            if !under_roots(&hit.cwd, &roots) {
                continue;
            }
            let score = rank + age_penalty(hit.ts, now);
            match scored
                .iter_mut()
                .find(|(h, _)| h.kind == hit.kind && h.key == hit.key)
            {
                // One row per container, and it should be the container's best
                // line — not whichever message FTS5 happened to return first.
                Some((_, best)) if *best > score => *best = score,
                Some(_) => {}
                None => scored.push((hit, score)),
            }
        }
        scored.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
        Ok(scored.into_iter().take(cap).map(|(h, _)| h).collect())
    })
}

#[derive(Serialize)]
pub struct SpotIndexStats {
    /// Indexed transcript messages.
    pub messages: usize,
    /// Conversations those messages came from.
    pub sessions: usize,
    /// Terminals whose scrollback is indexed.
    pub terminals: usize,
    /// Size of the database file on disk.
    pub bytes: u64,
    /// Messages per agent, registry id -> count.
    pub by_agent: Vec<(String, usize)>,
}

/// What the index currently holds — for Settings → SpotSearch, which is the
/// only place anyone can see that this database exists at all.
#[tauri::command]
pub async fn spot_index_stats(state: State<'_, SpotIndex>) -> Result<SpotIndexStats, String> {
    let bytes = db_path()
        .ok()
        .and_then(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .unwrap_or(0);
    with_db(&state, |conn| {
        let count = |sql: &str| -> Result<usize, String> {
            conn.query_row(sql, [], |r| r.get::<_, i64>(0))
                .map(|v| v as usize)
                .map_err(|e| e.to_string())
        };
        let mut stmt = conn
            .prepare(
                "SELECT agent, count(*) FROM docs WHERE kind = 'transcript'
                 GROUP BY agent ORDER BY count(*) DESC",
            )
            .map_err(|e| e.to_string())?;
        let by_agent: Vec<(String, usize)> = stmt
            .query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as usize))
            })
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        drop(stmt);
        Ok(SpotIndexStats {
            messages: count("SELECT count(*) FROM docs WHERE kind = 'transcript'")?,
            sessions: count("SELECT count(DISTINCT key) FROM docs WHERE kind = 'transcript'")?,
            terminals: count("SELECT count(*) FROM docs WHERE kind = 'terminal'")?,
            bytes,
            by_agent,
        })
    })
}

/// Empty the index. Everything in it is derived — transcripts on disk, live
/// scrollback — so this costs recall until the next ingest and nothing else.
/// VACUUM because the point of the button is usually to get the disk back.
#[tauri::command]
pub async fn spot_index_clear(state: State<'_, SpotIndex>) -> Result<(), String> {
    with_db(&state, |conn| {
        conn.execute_batch("DELETE FROM docs; DELETE FROM sources; DELETE FROM doc_stamps; VACUUM;")
            .map_err(|e| e.to_string())
    })
}

/// Write a captured page screenshot where a micro-task brief can point at it:
/// `<dir>/.canopy/spot/ctx-<stamp>.png`, inside a registered workspace root so
/// the agent's own file tools can read it back. Returns the absolute path.
///
/// Never overwrites: the preview's Screenshot button can take several in a row,
/// and a second-resolution stamp alone would hand the second shot the first
/// one's name — the brief would then point two entries at the same picture.
#[tauri::command]
pub async fn spot_save_context_image(
    ws: State<'_, WorkspaceManager>,
    dir: String,
    base64_png: String,
) -> Result<String, String> {
    use base64::Engine;
    const MAX_BYTES: usize = 12 * 1024 * 1024;
    const MAX_BASE64_CHARS: usize = ((MAX_BYTES + 2) / 3) * 4;
    let target = PathBuf::from(&dir).join(".canopy/spot");
    check_scope(&ws, &target)?;
    let encoded = base64_png.trim();
    if encoded.len() > MAX_BASE64_CHARS {
        return Err("context images are limited to 12 MB each".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("context images are limited to 12 MB each".into());
    }
    std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    let path = free_path(&target, now_secs(), "ctx", "png");
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

/// Stage dropped images under `.canopy/spot/`. Any other file (pdf, csv, ...)
/// passes through as its original path, so a local drop accepts every file type.
/// Remote workspaces use `execution_remote_stage_images`, which uploads every file.
#[tauri::command]
pub async fn spot_stage_drop_images(
    ws: State<'_, WorkspaceManager>,
    dir: String,
    paths: Vec<String>,
) -> Result<Vec<String>, String> {
    const MAX_FILES: usize = 16;
    const MAX_BYTES: u64 = 25 * 1024 * 1024;
    if paths.len() > MAX_FILES {
        return Err(format!("a drop is limited to {MAX_FILES} files"));
    }
    let target = PathBuf::from(&dir).join(".canopy/spot");
    check_scope(&ws, &target)?;
    std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;

    let image_exts = ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg"];
    let mut staged = Vec::with_capacity(paths.len());
    for path in paths {
        let source = PathBuf::from(&path);
        let ext = source
            .extension()
            .and_then(|value| value.to_str())
            .map(str::to_ascii_lowercase);
        let Some(ext) = ext.filter(|value| image_exts.contains(&value.as_str())) else {
            staged.push(path);
            continue;
        };
        let copy = source
            .metadata()
            .ok()
            .filter(|meta| meta.is_file() && meta.len() <= MAX_BYTES)
            .and_then(|_| {
                let destination = free_path(&target, now_secs(), "drop", &ext);
                std::fs::copy(&source, &destination).ok()?;
                Some(destination.to_string_lossy().to_string())
            });
        staged.push(copy.unwrap_or(path));
    }
    Ok(staged)
}

/// Write a brief too long to type at a shell prompt, and return its path.
///
/// A new agent is started by typing its command into a freshly spawned shell,
/// and a canonical-mode tty drops everything past MAX_CANON (1024 on Darwin) on
/// one line — silently, so a long brief arrived cut mid-word with its closing
/// quote gone and the shell stuck at a continuation prompt. Past that size the
/// brief goes to a file and the agent is started pointed at it. Beside the
/// screenshots it refers to, for the same reason: the agent's file tools can
/// read it, and it survives the terminal it was meant for.
#[tauri::command]
pub async fn spot_save_context_text(
    ws: State<'_, WorkspaceManager>,
    dir: String,
    text: String,
) -> Result<String, String> {
    let target = PathBuf::from(&dir).join(".canopy/spot");
    check_scope(&ws, &target)?;
    std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    let path = free_path(&target, now_secs(), "brief", "md");
    std::fs::write(&path, text.as_bytes()).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

// ---------------------------------------------------------------------------
// The index's disk footprint, for the maintenance scheduler.

/// Combined db+WAL size past which maintenance deletes the index outright.
/// A healthy index sits far below this; 1.36GB was observed in the field —
/// FTS5 never returns pages to the OS, so retention drops and rebuilds leave
/// the file at its high-water mark until something deletes it.
const INDEX_CAP_BYTES: u64 = 512 * 1024 * 1024;

/// Delete the index once it outgrows [`INDEX_CAP_BYTES`]; `Ok(Some(bytes))`
/// says how much was on disk, `Ok(None)` that it was left alone.
///
/// Deleting the whole file rather than `VACUUM`ing it: a vacuum rewrites the
/// database — up to the same gigabyte of disk traffic — to keep rows that are
/// all derived data, while `open_db` already treats a missing file as "create
/// and re-ingest from source". The connection is dropped before the files go,
/// and the state lock is held across the delete so a palette query cannot
/// lazily reopen against a half-removed WAL set.
pub fn purge_oversized_index(app: &tauri::AppHandle) -> Result<Option<u64>, String> {
    use tauri::Manager;
    let db = db_path()?;
    let state = app.state::<SpotIndex>();
    let mut guard = state.0.lock().unwrap();
    if index_footprint(&db) <= INDEX_CAP_BYTES {
        return Ok(None);
    }
    *guard = None;
    // Closing may have checkpointed the WAL into the db; measure what is
    // actually freed, then take all three files together.
    let freed = index_footprint(&db);
    delete_index_files(&db)?;
    Ok(Some(freed))
}

/// What the index costs on disk: the database plus its WAL. The `-shm` file
/// is a page of shared memory, noise next to the other two.
fn index_footprint(db: &std::path::Path) -> u64 {
    [db.to_path_buf(), sibling(db, "-wal")]
        .iter()
        .filter_map(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .sum()
}

/// Remove the database and both sidecars. Missing files are fine — a partial
/// earlier delete finishes here — but any other failure is reported so the
/// scheduler retries rather than leaving a WAL orphaned beside a fresh db.
fn delete_index_files(db: &std::path::Path) -> Result<(), String> {
    for path in [db.to_path_buf(), sibling(db, "-wal"), sibling(db, "-shm")] {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("delete {}: {e}", path.display())),
        }
    }
    Ok(())
}

/// `spot-index.sqlite` → `spot-index.sqlite-wal`: SQLite appends, it does not
/// swap extensions, so neither can we.
fn sibling(db: &std::path::Path, suffix: &str) -> PathBuf {
    let mut name = db.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// `<prefix>-<stamp>.<ext>`, then `<prefix>-<stamp>-2.<ext>`, … until one is
/// free. Bounded so a directory that cannot be written to fails at the write
/// rather than here.
fn free_path(dir: &std::path::Path, stamp: i64, prefix: &str, ext: &str) -> PathBuf {
    let first = dir.join(format!("{prefix}-{stamp}.{ext}"));
    if !first.exists() {
        return first;
    }
    for n in 2..1000 {
        let candidate = dir.join(format!("{prefix}-{stamp}-{n}.{ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    first
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_message_advances_to_the_next_record() {
        let mut data = br#"{"type":"user","message":{"content":"hello"},"padding":""#.to_vec();
        data.resize(4_331_844, b'x');
        data.extend_from_slice(b"\"}\nnext\n");
        let mut budget = INGEST_BUDGET;
        let (first, consumed, stamp) =
            append_chunk(&data[..], data.len() as u64, &mut budget, false).unwrap();
        assert_eq!((budget, consumed, stamp), (0, 4_331_847, 0));
        assert_eq!(
            stores::append_line_text("claude", std::str::from_utf8(&first).unwrap()).as_deref(),
            Some("hello")
        );
        let mut budget = INGEST_BUDGET;
        let (rest, n, _) = append_chunk(&data[consumed as usize..], 5, &mut budget, false).unwrap();
        assert_eq!((rest, n), (b"next\n".to_vec(), 5));
    }

    #[test]
    fn append_bookmarks_preserve_partial_lines_and_count_original_bytes() {
        let mut budget = 4;
        assert_eq!(
            append_chunk(&b"unfinished"[..], 10, &mut budget, false).unwrap(),
            (vec![], 0, 0)
        );
        let mut budget = INGEST_BUDGET;
        assert_eq!(
            append_chunk(&b"tail"[..], 4, &mut budget, false).unwrap(),
            (vec![], 0, 4)
        );
        assert_eq!(
            append_chunk(&b"tail!\n"[..], 6, &mut budget, false).unwrap(),
            (b"tail!\n".to_vec(), 6, 0)
        );
        assert_eq!(
            append_chunk(&b"\xff\na"[..], 3, &mut budget, false).unwrap(),
            (vec![255, 10], 2, 0)
        );
    }

    #[test]
    fn corrupt_unbounded_record_cannot_block_later_messages() {
        let mut budget = INGEST_BUDGET;
        assert_eq!(
            append_chunk(std::io::repeat(b'x'), MAX_RECORD + 20, &mut budget, false).unwrap(),
            (vec![], MAX_RECORD, -1)
        );
        let mut budget = INGEST_BUDGET;
        assert_eq!(
            append_chunk(&b"tail\nok\n"[..], 8, &mut budget, true).unwrap(),
            (vec![], 5, 0)
        );
    }

    #[test]
    fn validation_runs_on_open_rollback_and_external_commit_only() {
        let path = std::env::temp_dir().join(format!("spot-version-{}.sqlite", std::process::id()));
        let conn = Connection::open(&path).unwrap();
        create(&conn).unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        assert!(external_changes(&tx).unwrap());
        tx.rollback().unwrap();
        assert!(external_changes(&conn).unwrap());
        conn.execute(
            "INSERT INTO sources(path,agent) VALUES('local','claude')",
            [],
        )
        .unwrap();
        assert!(!external_changes(&conn).unwrap());
        let other = Connection::open(&path).unwrap();
        other
            .execute("INSERT INTO sources(path) VALUES('old')", [])
            .unwrap();
        assert!(external_changes(&conn).unwrap());
        assert!(!external_changes(&conn).unwrap());
        drop(other);
        drop(conn);
        std::fs::remove_file(path).unwrap();
    }

    fn memory_index() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        create(&conn).unwrap();
        conn
    }

    fn doc(key: &str, body: &str) -> SyncDoc {
        SyncDoc {
            key: key.into(),
            agent: "research".into(),
            cwd: "/p".into(),
            title: format!("title {key}"),
            body: body.into(),
            meta: "/dir".into(),
            ts: 7,
        }
    }

    fn bodies(conn: &Connection, kind: &str) -> Vec<(String, String)> {
        let mut stmt = conn
            .prepare("SELECT key, body FROM docs WHERE kind = ?1 ORDER BY key")
            .unwrap();
        stmt.query_map([kind], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    /// Re-syncing unchanged entries must write nothing.
    #[test]
    fn a_second_pass_over_unchanged_entries_writes_nothing() {
        let conn = memory_index();
        let set = || vec![doc("a/1", "one"), doc("a/2", "two"), doc("b/1", "three")];
        assert_eq!(sync_docs(&conn, "research", set()).unwrap(), 3);
        let before = conn.total_changes();
        assert_eq!(sync_checked(&conn, "research", set(), false).unwrap(), 0);
        assert_eq!(
            conn.total_changes(),
            before,
            "an unchanged pass touched rows"
        );
        assert_eq!(bodies(&conn, "research").len(), 3);
    }

    #[test]
    fn an_edited_entry_is_replaced_and_the_others_are_left_alone() {
        let conn = memory_index();
        sync_docs(
            &conn,
            "research",
            vec![doc("a/1", "one"), doc("a/2", "two")],
        )
        .unwrap();
        let rowid_of = |key: &str| -> i64 {
            conn.query_row(
                "SELECT rowid_in_docs FROM doc_stamps WHERE kind = 'research' AND key = ?1",
                [key],
                |r| r.get(0),
            )
            .unwrap()
        };
        let untouched = rowid_of("a/2");
        let written = sync_docs(
            &conn,
            "research",
            vec![doc("a/1", "one, edited"), doc("a/2", "two")],
        )
        .unwrap();
        assert_eq!(written, 1);
        assert_eq!(rowid_of("a/2"), untouched);
        assert_eq!(
            bodies(&conn, "research"),
            vec![
                ("a/1".into(), "one, edited".into()),
                ("a/2".into(), "two".into())
            ]
        );
    }

    #[test]
    fn a_removed_entry_leaves_the_index_and_its_stamp() {
        let conn = memory_index();
        sync_docs(&conn, "note", vec![doc("p/1", "keep"), doc("p/2", "drop")]).unwrap();
        assert_eq!(
            sync_docs(&conn, "note", vec![doc("p/1", "keep")]).unwrap(),
            0
        );
        assert_eq!(bodies(&conn, "note"), vec![("p/1".into(), "keep".into())]);
        let stamps: i64 = conn
            .query_row(
                "SELECT count(*) FROM doc_stamps WHERE kind = 'note'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stamps, 1);
        // Emptied out entirely.
        sync_docs(&conn, "note", vec![]).unwrap();
        assert!(bodies(&conn, "note").is_empty());
    }

    #[test]
    fn kinds_do_not_touch_each_other() {
        let conn = memory_index();
        sync_docs(&conn, "research", vec![doc("a/1", "r")]).unwrap();
        sync_docs(&conn, "note", vec![doc("a/1", "n")]).unwrap();
        sync_docs(&conn, "note", vec![]).unwrap();
        assert_eq!(bodies(&conn, "research"), vec![("a/1".into(), "r".into())]);
    }

    /// Unstamped or stray rows (older build) trigger one rebuild, never duplicates.
    #[test]
    fn rows_the_bookkeeping_does_not_know_about_are_rebuilt_not_duplicated() {
        let conn = memory_index();
        conn.execute(
            "INSERT INTO docs (kind, key, agent, cwd, title, body, meta, ts)
             VALUES ('research', 'a/1', 'research', '/p', 't', 'old build row', '/d', 1)",
            [],
        )
        .unwrap();
        assert_eq!(
            sync_docs(&conn, "research", vec![doc("a/1", "fresh")]).unwrap(),
            1
        );
        assert_eq!(
            bodies(&conn, "research"),
            vec![("a/1".into(), "fresh".into())]
        );
        assert_eq!(
            sync_docs(&conn, "research", vec![doc("a/1", "fresh")]).unwrap(),
            0
        );
    }

    /// Stamps pointing at other documents (older build, same count) force a rebuild.
    #[test]
    fn stamps_pointing_at_other_rows_are_rebuilt_not_trusted() {
        let conn = memory_index();
        sync_docs(
            &conn,
            "research",
            vec![doc("a/1", "one"), doc("a/2", "two")],
        )
        .unwrap();
        let rowid_of = |key: &str| -> i64 {
            conn.query_row(
                "SELECT rowid_in_docs FROM doc_stamps WHERE kind = 'research' AND key = ?1",
                [key],
                |r| r.get(0),
            )
            .unwrap()
        };
        let (one, two) = (rowid_of("a/1"), rowid_of("a/2"));
        // Simulate an older build: swap the two documents' rows (explicit rowids, since
        // hash map order decides them otherwise).
        conn.execute("DELETE FROM docs WHERE kind = 'research'", [])
            .unwrap();
        for (rowid, k, b) in [(two, "a/1", "one"), (one, "a/2", "two")] {
            conn.execute(
                "INSERT INTO docs (rowid, kind, key, agent, cwd, title, body, meta, ts)
                 VALUES (?1, 'research', ?2, 'research', '/p', 't', ?3, '/dir', 7)",
                rusqlite::params![rowid, k, b],
            )
            .unwrap();
        }
        let written = sync_docs(
            &conn,
            "research",
            vec![doc("a/1", "one, edited"), doc("a/2", "two")],
        )
        .unwrap();
        assert_eq!(written, 2); // rebuilt, not patched in place
        assert_eq!(
            bodies(&conn, "research"),
            vec![
                ("a/1".into(), "one, edited".into()),
                ("a/2".into(), "two".into())
            ]
        );
    }

    #[test]
    fn a_repeated_key_cannot_make_every_pass_rebuild() {
        let conn = memory_index();
        let set = || vec![doc("a/1", "first"), doc("a/1", "last")];
        sync_docs(&conn, "research", set()).unwrap();
        assert_eq!(
            bodies(&conn, "research"),
            vec![("a/1".into(), "last".into())]
        );
        assert_eq!(sync_docs(&conn, "research", set()).unwrap(), 0);
    }

    /// Any stored column changing must change the stamp, not just the body.
    #[test]
    fn every_stored_column_is_part_of_the_stamp() {
        let base = doc("a/1", "b");
        let s0 = doc_stamp(&base);
        let mut m = doc("a/1", "b");
        m.cwd = "/q".into();
        assert_ne!(doc_stamp(&m), s0);
        let mut m = doc("a/1", "b");
        m.title = "x".into();
        assert_ne!(doc_stamp(&m), s0);
        let mut m = doc("a/1", "b");
        m.meta = "/other".into();
        assert_ne!(doc_stamp(&m), s0);
        let mut m = doc("a/1", "b");
        m.ts = 8;
        assert_ne!(doc_stamp(&m), s0);
        let mut m = doc("a/1", "b");
        m.agent = "claude".into();
        assert_ne!(doc_stamp(&m), s0);
        // "ab"+"" and "a"+"b" must not collide.
        let mut x = doc("k", "");
        x.title = "ab".into();
        let mut y = doc("k", "b");
        y.title = "a".into();
        assert_ne!(doc_stamp(&x), doc_stamp(&y));
    }

    #[test]
    fn footprint_counts_db_plus_wal_and_delete_takes_the_whole_set() {
        let dir = std::env::temp_dir().join(format!("canopy-spot-purge-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("spot-index.sqlite");

        assert_eq!(index_footprint(&db), 0); // nothing there yet
        std::fs::write(&db, vec![b'x'; 300]).unwrap();
        std::fs::write(sibling(&db, "-wal"), vec![b'x'; 50]).unwrap();
        std::fs::write(sibling(&db, "-shm"), vec![b'x'; 7]).unwrap();
        assert_eq!(index_footprint(&db), 350); // shm is deliberately not counted

        // A full set goes together; a partial set (earlier delete interrupted)
        // finishes without complaint.
        delete_index_files(&db).unwrap();
        assert_eq!(index_footprint(&db), 0);
        assert!(!sibling(&db, "-shm").exists());
        delete_index_files(&db).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The bug this replaced: the skip check compared the tail's *length*, and
    /// the ring is capped — so once a busy terminal filled it, the length was
    /// pinned at the cap and every later ingest skipped it. Its index froze at
    /// the moment it saturated, which is exactly the terminal worth searching.
    #[test]
    fn a_full_ring_that_keeps_moving_still_looks_different() {
        let full_a = vec![b'a'; MAX_SCROLLBACK];
        let mut full_b = vec![b'a'; MAX_SCROLLBACK];
        // The ring slid: same length, new content at the end.
        let n = full_b.len();
        full_b[n - 1] = b'z';
        assert_eq!(
            full_a.len(),
            full_b.len(),
            "the length cannot tell these apart"
        );
        assert_ne!(tail_stamp(&full_a), tail_stamp(&full_b));
    }

    #[test]
    fn an_unchanged_ring_stamps_the_same_every_time() {
        let tail = vec![b'x'; 4096];
        assert_eq!(tail_stamp(&tail), tail_stamp(&tail));
    }

    #[test]
    fn a_growing_ring_below_the_cap_still_moves() {
        assert_ne!(tail_stamp(b"hello"), tail_stamp(b"hello world"));
    }

    #[test]
    fn free_path_never_reuses_a_name_within_the_same_second() {
        let dir = std::env::temp_dir().join(format!("canopy-freepath-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = free_path(&dir, 1700, "ctx", "png");
        std::fs::write(&a, b"a").unwrap();
        let b = free_path(&dir, 1700, "ctx", "png");
        assert_ne!(a, b);
        std::fs::write(&b, b"b").unwrap();
        assert_ne!(free_path(&dir, 1700, "ctx", "png"), b);
        // A different second starts clean again.
        assert_eq!(
            free_path(&dir, 1701, "ctx", "png"),
            dir.join("ctx-1701.png")
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn briefs_and_shots_taken_in_the_same_second_do_not_collide() {
        // A brief is written beside the screenshots it refers to, in the same
        // second, so the two kinds have to be able to share a directory.
        let dir = std::env::temp_dir().join(format!("canopy-brief-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shot = free_path(&dir, 1700, "ctx", "png");
        let brief = free_path(&dir, 1700, "brief", "md");
        assert_eq!(shot, dir.join("ctx-1700.png"));
        assert_eq!(brief, dir.join("brief-1700.md"));
        std::fs::write(&brief, b"one").unwrap();
        assert_eq!(
            free_path(&dir, 1700, "brief", "md"),
            dir.join("brief-1700-2.md")
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rows_from_an_older_build_are_dropped_and_their_files_rewound() {
        let conn = Connection::open_in_memory().unwrap();
        create(&conn).unwrap();
        // What the pre-agent-column build writes into this table: six columns,
        // so agent and cwd come out NULL, and a source row with no agent.
        conn.execute(
            "INSERT INTO docs (kind, key, title, body, meta, ts)
             VALUES ('transcript', 'sess-old', '/Users/dev/app', 'old text', '/t/old.jsonl', 10)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sources (path, offset) VALUES ('/t/old.jsonl', 4096)",
            [],
        )
        .unwrap();
        // And a well-formed row, which must survive untouched.
        conn.execute(
            "INSERT INTO docs (kind, key, agent, cwd, title, body, meta, ts)
             VALUES ('transcript', 'sess-new', 'claude', '/Users/dev/app', '', 'new text', '/t/new.jsonl', 20)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sources (path, agent, offset, stamp) VALUES ('/t/new.jsonl', 'claude', 99, 0)",
            [],
        )
        .unwrap();

        assert_eq!(purge_legacy_shape(&conn).unwrap(), 1);
        let left: Vec<String> = conn
            .prepare("SELECT key FROM docs")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(left, vec!["sess-new".to_string()]);
        // The old file loses its bookmark so it is read again from zero; the
        // good one keeps its offset, or every ingest would re-read everything.
        let paths: Vec<(String, i64)> = conn
            .prepare("SELECT path, offset FROM sources")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(paths, vec![("/t/new.jsonl".to_string(), 99)]);
        // Idempotent: a clean index is left alone.
        assert_eq!(purge_legacy_shape(&conn).unwrap(), 0);
    }

    #[test]
    fn strip_ansi_drops_csi_and_osc() {
        let raw = b"\x1b[31mred\x1b[0m line\r\x1b]0;title\x07tail";
        assert_eq!(strip_ansi(raw), "red line\ntail");
    }

    #[test]
    fn fts_query_quotes_and_prefixes() {
        assert_eq!(fts_query("spo sea"), "\"spo\"* \"sea\"*");
        assert_eq!(fts_query("a\"b"), "\"a\"\"b\"*");
        assert_eq!(fts_query("  "), "");
    }

    #[test]
    fn scoping_is_by_directory_not_by_string_prefix() {
        let roots = vec!["/Users/dev/app".to_string()];
        assert!(under_roots("/Users/dev/app", &roots));
        assert!(under_roots("/Users/dev/app/src", &roots));
        // The sibling shares a prefix but is a different project.
        assert!(!under_roots("/Users/dev/app-old", &roots));
        assert!(!under_roots("/Users/dev/other", &roots));
        // No roots is "everything", not "nothing".
        assert!(under_roots("/anywhere", &[]));
    }

    #[test]
    fn age_costs_a_hit_something_but_never_everything() {
        let now = 1_800_000_000;
        let day = 86_400;
        assert_eq!(age_penalty(0, now), 0.0, "no timestamp, no penalty");
        let fresh = age_penalty(now - day, now);
        let month = age_penalty(now - 30 * day, now);
        let year = age_penalty(now - 365 * day, now);
        assert!(fresh < month && month < year);
        // Flattening: a year is not twelve times worse than a month.
        assert!(year < month * 2.0);
    }
}
