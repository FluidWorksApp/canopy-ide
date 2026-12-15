//! Lightweight streaming VT mode tracker for bounded PTY replay rings.
//!
//! Full-screen TUIs (Codex CLI, vim, tmux, htop) emit their screen and input
//! mode setup once at startup (`?1049h`, `?1000h`/`?1002h`/`?1003h`, `?1006h`,
//! `?1007l`, `?2004h`, `?1004h`, kitty keyboard `>7u`). When a long-running
//! session produces more output than the bounded replay ring holds, those
//! startup bytes are evicted from the front of the ring. Without restoring the
//! evicted mode state on a gapped reattach or adoption, the terminal wakes up
//! on the primary screen with mouse tracking off and zero scrollback — leaving
//! wheel scrolling and TUI clicks dead even after SIGWINCH redraws the cells.
//!
//! Feeding evicted bytes into [`TerminalModeTracker`] before dropping them
//! captures the exact mode state at the new ring start, so a gapped replay can
//! prepend [`TerminalModeTracker::preamble`] before the kept tail while still
//! letting any mode changes inside the kept tail play in stream order.

use std::collections::VecDeque;
use std::fmt::Write;

const MAX_PARAMS: usize = 16;
const MAX_KITTY_STACK: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Ground,
    Esc,
    EscInter,
    /// Inside a CSI; holds the optional private/prefix byte (`<`, `=`, `>`, `?`).
    Csi(Option<u8>),
    /// Inside an OSC (`ESC ] ...`), skipping until BEL or ST (`ESC \`).
    Osc,
    /// Inside DCS/SOS/PM/APC, skipping until ST (`ESC \`).
    Str,
    /// Saw ESC inside a string (OSC/DCS/SOS/PM/APC); `\` finishes it.
    StrEsc,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TerminalModeTracker {
    state: State,
    params: Vec<u16>,
    cur: Option<u32>,
    inter: bool,
    alt_screen: Option<u16>,
    mouse_mode: Option<u16>,
    mouse_encoding: Option<u16>,
    alt_scroll: Option<bool>,
    bracketed_paste: bool,
    focus_events: bool,
    app_cursor_keys: bool,
    app_keypad: bool,
    /// Kitty keyboard flags stack per screen (`0` = primary, `1` = alternate).
    kitty: [Vec<u16>; 2],
}

impl Default for TerminalModeTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl TerminalModeTracker {
    pub fn new() -> Self {
        Self {
            state: State::Ground,
            params: Vec::new(),
            cur: None,
            inter: false,
            alt_screen: None,
            mouse_mode: None,
            mouse_encoding: None,
            alt_scroll: None,
            bracketed_paste: false,
            focus_events: false,
            app_cursor_keys: false,
            app_keypad: false,
            kitty: [Vec::new(), Vec::new()],
        }
    }

    fn reset_modes(&mut self) {
        self.alt_screen = None;
        self.mouse_mode = None;
        self.mouse_encoding = None;
        self.alt_scroll = None;
        self.bracketed_paste = false;
        self.focus_events = false;
        self.app_cursor_keys = false;
        self.app_keypad = false;
        self.kitty[0].clear();
        self.kitty[1].clear();
    }

    fn start_csi(&mut self) {
        self.params.clear();
        self.cur = None;
        self.inter = false;
        self.state = State::Csi(None);
    }

    /// Advance the tracker over `bytes`. Any chunk split of the same stream
    /// produces the same tracked state.
    pub fn feed(&mut self, bytes: &[u8]) {
        let mut i = 0;
        while i < bytes.len() {
            if self.state == State::Ground {
                // Fast-skip plain text; only ESC can start a mode sequence.
                while i < bytes.len() && bytes[i] != 0x1b {
                    i += 1;
                }
                if i == bytes.len() {
                    return;
                }
            }
            self.byte(bytes[i]);
            i += 1;
        }
    }

    /// Feed the first `count` bytes of a `VecDeque` without copying.
    pub fn feed_deque_prefix(&mut self, bytes: &VecDeque<u8>, count: usize) {
        let count = count.min(bytes.len());
        if count == 0 {
            return;
        }
        let (a, b) = bytes.as_slices();
        let from_a = count.min(a.len());
        self.feed(&a[..from_a]);
        if count > from_a {
            self.feed(&b[..count - from_a]);
        }
    }

    #[inline]
    fn byte(&mut self, b: u8) {
        match self.state {
            State::Osc => match b {
                0x07 | 0x18 | 0x1a => self.state = State::Ground,
                0x1b => self.state = State::StrEsc,
                _ => {}
            },
            State::Str => match b {
                0x18 | 0x1a => self.state = State::Ground,
                0x1b => self.state = State::StrEsc,
                _ => {}
            },
            State::StrEsc => {
                if b == b'\\' {
                    self.state = State::Ground;
                } else {
                    // ESC started a new escape sequence instead of ST.
                    self.state = State::Esc;
                    self.byte(b);
                }
            }
            State::Ground | State::Esc | State::EscInter | State::Csi(_) => {
                if b == 0x18 || b == 0x1a {
                    self.state = State::Ground;
                    return;
                }
                if b == 0x1b {
                    self.state = State::Esc;
                    return;
                }
                match self.state {
                    State::Ground => {}
                    State::Esc => match b {
                        b'[' => self.start_csi(),
                        b']' => self.state = State::Osc,
                        b'P' | b'X' | b'^' | b'_' => self.state = State::Str,
                        b'c' => {
                            self.reset_modes();
                            self.state = State::Ground;
                        }
                        b'=' => {
                            self.app_keypad = true;
                            self.state = State::Ground;
                        }
                        b'>' => {
                            self.app_keypad = false;
                            self.state = State::Ground;
                        }
                        0x20..=0x2f => self.state = State::EscInter,
                        0x00..=0x1f => {}
                        _ => self.state = State::Ground,
                    },
                    State::EscInter => {
                        if (0x30..=0x7e).contains(&b) {
                            self.state = State::Ground;
                        }
                    }
                    State::Csi(prefix) => match b {
                        b'<' | b'=' | b'>' | b'?'
                            if prefix.is_none()
                                && self.params.is_empty()
                                && self.cur.is_none() =>
                        {
                            self.state = State::Csi(Some(b));
                        }
                        b'0'..=b'9' => {
                            let d = (b - b'0') as u32;
                            self.cur = Some(
                                self.cur
                                    .unwrap_or(0)
                                    .saturating_mul(10)
                                    .saturating_add(d),
                            );
                        }
                        b';' => {
                            if self.params.len() < MAX_PARAMS {
                                self.params
                                    .push(self.cur.unwrap_or(0).min(u16::MAX as u32) as u16);
                            }
                            self.cur = None;
                        }
                        0x20..=0x2f => self.inter = true,
                        0x40..=0x7e => {
                            if !self.inter {
                                if (self.cur.is_some() || !self.params.is_empty())
                                    && self.params.len() < MAX_PARAMS
                                {
                                    self.params
                                        .push(self.cur.unwrap_or(0).min(u16::MAX as u32) as u16);
                                }
                                self.apply_csi(prefix, b);
                            }
                            self.state = State::Ground;
                        }
                        _ => {}
                    },
                    State::Osc | State::Str | State::StrEsc => unreachable!(),
                }
            }
        }
    }

    fn apply_csi(&mut self, prefix: Option<u8>, final_byte: u8) {
        match (prefix, final_byte) {
            (Some(b'?'), b'h' | b'l') => {
                let set = final_byte == b'h';
                for &p in &self.params {
                    match (p, set) {
                        (47 | 1047 | 1049, true) => self.alt_screen = Some(p),
                        (47 | 1047 | 1049, false) => self.alt_screen = None,
                        (9 | 1000 | 1002 | 1003, true) => self.mouse_mode = Some(p),
                        (9 | 1000 | 1002 | 1003, false) => self.mouse_mode = None,
                        (1005 | 1006 | 1015 | 1016, true) => self.mouse_encoding = Some(p),
                        (1005 | 1006 | 1015 | 1016, false) => self.mouse_encoding = None,
                        (1007, s) => self.alt_scroll = Some(s),
                        (2004, s) => self.bracketed_paste = s,
                        (1004, s) => self.focus_events = s,
                        (1, s) => self.app_cursor_keys = s,
                        _ => {}
                    }
                }
            }
            (Some(b'>'), b'u') => {
                let flags = self.params.first().copied().unwrap_or(0);
                let stack = &mut self.kitty[self.alt_screen.is_some() as usize];
                if stack.len() >= MAX_KITTY_STACK {
                    stack.remove(0);
                }
                stack.push(flags);
            }
            (Some(b'<'), b'u') => {
                let count = self.params.first().copied().unwrap_or(1).max(1) as usize;
                let stack = &mut self.kitty[self.alt_screen.is_some() as usize];
                let keep = stack.len().saturating_sub(count);
                stack.truncate(keep);
            }
            (Some(b'='), b'u') => {
                let flags = self.params.first().copied().unwrap_or(0);
                let mode = self.params.get(1).copied().unwrap_or(1);
                let stack = &mut self.kitty[self.alt_screen.is_some() as usize];
                if stack.is_empty() {
                    stack.push(0);
                }
                if let Some(top) = stack.last_mut() {
                    match mode {
                        1 => *top = flags,
                        2 => *top |= flags,
                        3 => *top &= !flags,
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    /// Escape sequences that restore every tracked non-default mode. Empty when
    /// all tracked modes are at their defaults.
    pub fn preamble(&self) -> String {
        let mut out = String::new();
        for &flags in &self.kitty[0] {
            let _ = write!(out, "\x1b[>{flags}u");
        }
        if let Some(code) = self.alt_screen {
            let _ = write!(out, "\x1b[?{code}h");
            for &flags in &self.kitty[1] {
                let _ = write!(out, "\x1b[>{flags}u");
            }
        }
        if let Some(set) = self.alt_scroll {
            out.push_str(if set { "\x1b[?1007h" } else { "\x1b[?1007l" });
        }
        if let Some(code) = self.mouse_mode {
            let _ = write!(out, "\x1b[?{code}h");
        }
        if let Some(code) = self.mouse_encoding {
            let _ = write!(out, "\x1b[?{code}h");
        }
        if self.bracketed_paste {
            out.push_str("\x1b[?2004h");
        }
        if self.focus_events {
            out.push_str("\x1b[?1004h");
        }
        if self.app_cursor_keys {
            out.push_str("\x1b[?1h");
        }
        if self.app_keypad {
            out.push_str("\x1b=");
        }
        out
    }

    pub fn preamble_if_nonempty(&self) -> Option<String> {
        let p = self.preamble();
        (!p.is_empty()).then_some(p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_output_produces_no_preamble() {
        let mut t = TerminalModeTracker::new();
        t.feed(b"hello world\r\n\x1b[32mgreen\x1b[0m\r\n");
        assert_eq!(t.preamble(), "");
        assert_eq!(t.preamble_if_nonempty(), None);
    }

    #[test]
    fn tracks_codex_startup_modes_and_split_independence() {
        let startup = concat!(
            "\x1b[?2004h",
            "\x1b[>4;0m",
            "\x1b[>7u",
            "\x1b[?1004h",
            "\x1b[?2026h",
            "\x1b[?1049h",
            "\x1b[>7u",
            "\x1b[?1007l",
            "\x1b[?1000h",
            "\x1b[?1002h",
            "\x1b[?1003h",
            "\x1b[?1006h",
            "\x1b[?2026l",
        )
        .as_bytes();

        let mut whole = TerminalModeTracker::new();
        whole.feed(startup);

        let mut byte_by_byte = TerminalModeTracker::new();
        for b in startup {
            byte_by_byte.feed(&[*b]);
        }

        let expected = "\x1b[>7u\x1b[?1049h\x1b[>7u\x1b[?1007l\x1b[?1003h\x1b[?1006h\x1b[?2004h\x1b[?1004h";
        assert_eq!(whole.preamble(), expected);
        assert_eq!(byte_by_byte.preamble(), expected);
    }

    #[test]
    fn tracks_combined_private_modes_and_clean_exit() {
        let mut t = TerminalModeTracker::new();
        t.feed(b"\x1b[?1049;1000;1002;1006;2004h\x1b[?1h\x1b=");
        assert_eq!(
            t.preamble(),
            "\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[?2004h\x1b[?1h\x1b="
        );

        t.feed(b"\x1b[?1006;1002;1049;2004;1l\x1b>");
        assert_eq!(t.preamble(), "");
    }

    #[test]
    fn full_reset_clears_all_tracked_modes() {
        let mut t = TerminalModeTracker::new();
        t.feed(b"\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[>7u");
        assert!(!t.preamble().is_empty());
        t.feed(b"\x1bc");
        assert_eq!(t.preamble(), "");
    }

    #[test]
    fn skips_osc_and_dcs_strings_and_resumes_tracking_after_st() {
        let mut t = TerminalModeTracker::new();
        t.feed(b"\x1b]8;;https://example.com/?1049h\x07normal\x1b]8;;\x1b\\");
        t.feed(b"\x1bP1003h;1006h\x1b\\");
        assert_eq!(t.preamble(), "");
        // After ST terminates DCS, subsequent mode sequences are tracked normally.
        t.feed(b"\x1b[?1049h\x1b[?1006h");
        assert_eq!(t.preamble(), "\x1b[?1049h\x1b[?1006h");
    }

    #[test]
    fn feed_deque_prefix_handles_wrapped_ring_slices() {
        let mut dq = VecDeque::with_capacity(64);
        dq.extend(b"0123456789");
        dq.drain(..6);
        dq.extend(b"\x1b[?1049h\x1b[?1003h\x1b[?1006hTAIL");
        let mut t = TerminalModeTracker::new();
        // Feed everything before "TAIL".
        let prefix_len = dq.len() - 4;
        t.feed_deque_prefix(&dq, prefix_len);
        assert_eq!(t.preamble(), "\x1b[?1049h\x1b[?1003h\x1b[?1006h");
    }
}
