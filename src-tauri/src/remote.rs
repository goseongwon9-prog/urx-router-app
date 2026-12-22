// Phone remote: a small HTTP + WebSocket server on the LAN. A phone browser loads the
// remote page from `GET /` and talks JSON over a WebSocket on the same port. This module
// is the wire only — it serves the page, checks the pairing PIN, and relays text frames
// between authenticated clients and the main page, which owns the plan and decides what
// every message means (src/ui/remote.ts).
//
// std::net only, and the WebSocket framing is written here (RFC 6455: the handshake's
// SHA-1 + base64, text frames, ping/close) rather than pulled in as a crate: the subset a
// browser client needs is small, and the app keeps its dependency tree short.
//
// Errors are kebab-case codes like midi.rs: remote-bind-failed, remote-not-running.

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::ipc::Channel;

const PAGE: &str = include_str!("../remote/index.html");
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HEADER: usize = 8 * 1024;
const MAX_MESSAGE: usize = 64 * 1024;
/// Frames queued for one client before it is treated as gone: a phone that stopped
/// reading must not grow memory without bound or stall the sender.
const OUT_QUEUE: usize = 512;
/// A client that sends nothing for this long is dropped (the page pings every 5 s).
const IDLE_LIMIT: Duration = Duration::from_secs(20);
/// Wrong PINs before the server refuses every further hello until it is restarted.
const MAX_PIN_FAILURES: u32 = 10;

/// What the main page hears from the server.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum RemoteEvent {
    Join { client: u32, agent: String },
    Leave { client: u32 },
    Message { client: u32, text: String },
}

#[derive(Serialize, Clone, Debug)]
pub struct RemoteInfo {
    pub port: u16,
    /// LAN addresses the phone can try, best first.
    pub addresses: Vec<String>,
}

#[derive(Default)]
pub struct RemoteState {
    server: Mutex<Option<Server>>,
}

struct Server {
    owner: String,
    stop: Arc<AtomicBool>,
    clients: Clients,
}

type Clients = Arc<Mutex<HashMap<u32, SyncSender<Vec<u8>>>>>;

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Dropping the senders ends each writer thread, which shuts its socket down
        // and with it the reader.
        self.clients.lock().unwrap().clear();
    }
}

pub fn start(
    state: &RemoteState,
    owner: &str,
    port: u16,
    pin: String,
    channel: Channel<RemoteEvent>,
) -> Result<RemoteInfo, String> {
    // A restart replaces the old server, so the port is free again before the bind.
    *state.server.lock().unwrap() = None;
    let listener =
        TcpListener::bind(("0.0.0.0", port)).map_err(|e| format!("remote-bind-failed: {e}"))?;
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("remote-bind-failed: {e}"))?;
    let sink: Arc<dyn Fn(RemoteEvent) + Send + Sync> = Arc::new(move |ev| {
        let _ = channel.send(ev);
    });
    *state.server.lock().unwrap() = Some(spawn(listener, owner, pin, sink));
    Ok(RemoteInfo {
        port,
        addresses: lan_addresses(),
    })
}

pub fn stop(state: &RemoteState) {
    *state.server.lock().unwrap() = None;
}

pub fn close_owned_by(state: &RemoteState, label: &str) {
    let mut s = state.server.lock().unwrap();
    if s.as_ref().is_some_and(|srv| srv.owner == label) {
        *s = None;
    }
}

/// Send one text message to a client, or to every authenticated client when `client`
/// is None. A client whose queue is full is dropped.
pub fn send(state: &RemoteState, text: &str, client: Option<u32>) -> Result<(), String> {
    let guard = state.server.lock().unwrap();
    let server = guard.as_ref().ok_or("remote-not-running")?;
    broadcast(&server.clients, text, client);
    Ok(())
}

fn broadcast(clients: &Clients, text: &str, only: Option<u32>) {
    let frame = encode_frame(0x1, text.as_bytes());
    let mut map = clients.lock().unwrap();
    map.retain(|id, tx| {
        if only.is_some_and(|o| o != *id) {
            return true;
        }
        match tx.try_send(frame.clone()) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => false,
        }
    });
}

fn spawn(
    listener: TcpListener,
    owner: &str,
    pin: String,
    sink: Arc<dyn Fn(RemoteEvent) + Send + Sync>,
) -> Server {
    let stop = Arc::new(AtomicBool::new(false));
    let clients: Clients = Arc::default();
    let next_id = Arc::new(AtomicU32::new(1));
    let failures = Arc::new(AtomicU32::new(0));
    let pin = Arc::new(pin);
    {
        let stop = stop.clone();
        let clients = clients.clone();
        thread::spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let ctx = Conn {
                            stop: stop.clone(),
                            clients: clients.clone(),
                            sink: sink.clone(),
                            pin: pin.clone(),
                            failures: failures.clone(),
                            id: next_id.fetch_add(1, Ordering::SeqCst),
                        };
                        thread::spawn(move || ctx.run(stream));
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(100))
                    }
                    Err(_) => thread::sleep(Duration::from_millis(100)),
                }
            }
        });
    }
    Server {
        owner: owner.to_string(),
        stop,
        clients,
    }
}

struct Conn {
    stop: Arc<AtomicBool>,
    clients: Clients,
    sink: Arc<dyn Fn(RemoteEvent) + Send + Sync>,
    pin: Arc<String>,
    failures: Arc<AtomicU32>,
    id: u32,
}

impl Conn {
    fn run(self, mut stream: TcpStream) {
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let Some(head) = read_header(&mut stream) else {
            return;
        };
        let req = parse_request(&head);
        match req.ws_key {
            Some(key) => {
                let resp = format!(
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
                    accept_key(&key)
                );
                if stream.write_all(resp.as_bytes()).is_ok() {
                    self.websocket(stream, req.agent);
                }
            }
            None => serve_http(&mut stream, &req.path),
        }
    }

    fn websocket(self, stream: TcpStream, agent: String) {
        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
        let Ok(mut writer) = stream.try_clone() else {
            return;
        };
        let (tx, rx) = sync_channel::<Vec<u8>>(OUT_QUEUE);
        // The writer owns the outgoing half; when every sender is gone (the client was
        // dropped from the map, or the server stopped) it shuts the socket down, which
        // ends the reader below as well.
        thread::spawn(move || {
            while let Ok(frame) = rx.recv() {
                if writer.write_all(&frame).is_err() {
                    break;
                }
            }
            let _ = writer.shutdown(Shutdown::Both);
        });
        let mut reader = FrameReader::new(stream);
        let mut authed = false;
        let mut last_seen = Instant::now();
        // Until the PIN is checked the client is not in the map, so it receives nothing
        // but the answer to its hello.
        let pending = tx.clone();
        loop {
            if self.stop.load(Ordering::SeqCst) || last_seen.elapsed() > IDLE_LIMIT {
                break;
            }
            let msg = match reader.next() {
                Ok(Some(m)) => m,
                Ok(None) => continue,
                Err(()) => break,
            };
            last_seen = Instant::now();
            match msg {
                Frame::Ping(p) => {
                    let _ = tx.try_send(encode_frame(0xA, &p));
                }
                Frame::Close => {
                    let _ = tx.try_send(encode_frame(0x8, &[]));
                    break;
                }
                Frame::Text(text) => {
                    if !authed {
                        if self.check_hello(&text) {
                            authed = true;
                            let _ = pending.try_send(encode_frame(0x1, br#"{"t":"welcome"}"#));
                            self.clients.lock().unwrap().insert(self.id, tx.clone());
                            (self.sink)(RemoteEvent::Join {
                                client: self.id,
                                agent: agent.clone(),
                            });
                        } else {
                            self.failures.fetch_add(1, Ordering::SeqCst);
                            thread::sleep(Duration::from_secs(1));
                            let _ = pending.try_send(encode_frame(0x1, br#"{"t":"denied"}"#));
                            let _ = pending.try_send(encode_frame(0x8, &[]));
                            break;
                        }
                    } else if is_ping(&text) {
                        let _ = tx.try_send(encode_frame(0x1, br#"{"t":"pong"}"#));
                    } else {
                        (self.sink)(RemoteEvent::Message {
                            client: self.id,
                            text,
                        });
                    }
                }
            }
        }
        if authed {
            self.clients.lock().unwrap().remove(&self.id);
            (self.sink)(RemoteEvent::Leave { client: self.id });
        }
    }

    fn check_hello(&self, text: &str) -> bool {
        if self.failures.load(Ordering::SeqCst) >= MAX_PIN_FAILURES {
            return false;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(text) else {
            return false;
        };
        v["t"] == "hello" && v["pin"].as_str() == Some(self.pin.as_str())
    }
}

fn is_ping(text: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(text).is_ok_and(|v| v["t"] == "ping")
}

fn read_header(stream: &mut TcpStream) -> Option<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut byte = [0u8; 1];
    // Byte at a time so nothing past the header (a WebSocket frame sent eagerly) is
    // swallowed. Headers are small and this runs once per connection.
    while buf.len() < MAX_HEADER {
        match stream.read(&mut byte) {
            Ok(1) => {
                buf.push(byte[0]);
                if buf.ends_with(b"\r\n\r\n") {
                    return String::from_utf8(buf).ok();
                }
            }
            _ => return None,
        }
    }
    None
}

struct Request {
    path: String,
    ws_key: Option<String>,
    agent: String,
}

fn parse_request(head: &str) -> Request {
    let mut lines = head.split("\r\n");
    let first = lines.next().unwrap_or_default();
    let mut parts = first.split(' ');
    let method = parts.next().unwrap_or_default();
    let path = parts.next().unwrap_or_default().to_string();
    let mut upgrade = false;
    let mut ws_key = None;
    let mut agent = String::new();
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        match name.trim().to_ascii_lowercase().as_str() {
            "upgrade" => upgrade = value.eq_ignore_ascii_case("websocket"),
            "sec-websocket-key" => ws_key = Some(value.to_string()),
            "user-agent" => agent = value.chars().take(200).collect(),
            _ => {}
        }
    }
    Request {
        path,
        ws_key: if method == "GET" && upgrade {
            ws_key
        } else {
            None
        },
        agent,
    }
}

fn serve_http(stream: &mut TcpStream, path: &str) {
    let path = path.split('?').next().unwrap_or_default();
    let resp = if path == "/" || path == "/index.html" {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{}",
            PAGE.len(),
            PAGE
        )
    } else {
        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
    };
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.shutdown(Shutdown::Both);
}

/// The primary LAN address, found by asking the OS which interface would route to a
/// public address. A UDP connect sends nothing.
fn lan_addresses() -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(sock) = UdpSocket::bind(("0.0.0.0", 0)) {
        if sock.connect(("8.8.8.8", 80)).is_ok() {
            if let Ok(addr) = sock.local_addr() {
                out.push(addr.ip().to_string());
            }
        }
    }
    out
}

// ---- WebSocket framing --------------------------------------------------

#[derive(Debug, PartialEq)]
enum Frame {
    Text(String),
    Ping(Vec<u8>),
    Close,
}

struct FrameReader<R: Read> {
    src: R,
    buf: Vec<u8>,
    /// Payload of a fragmented text message still being assembled.
    partial: Option<Vec<u8>>,
}

impl<R: Read> FrameReader<R> {
    fn new(src: R) -> Self {
        Self {
            src,
            buf: Vec::new(),
            partial: None,
        }
    }

    /// The next complete message: Ok(None) when nothing arrived within the read
    /// timeout, Err when the connection ended or broke the protocol.
    fn next(&mut self) -> Result<Option<Frame>, ()> {
        loop {
            if let Some((frame, used)) = parse_frame(&self.buf)? {
                self.buf.drain(..used);
                if let Some(msg) = self.assemble(frame)? {
                    return Ok(Some(msg));
                }
                continue;
            }
            let mut chunk = [0u8; 4096];
            match self.src.read(&mut chunk) {
                Ok(0) => return Err(()),
                Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                    return Ok(None)
                }
                Err(_) => return Err(()),
            }
        }
    }

    fn assemble(&mut self, (fin, opcode, payload): RawFrame) -> Result<Option<Frame>, ()> {
        match opcode {
            0x1 | 0x0 => {
                let mut data = match (opcode, self.partial.take()) {
                    (0x1, None) => payload,
                    (0x0, Some(mut p)) => {
                        p.extend_from_slice(&payload);
                        p
                    }
                    _ => return Err(()),
                };
                if data.len() > MAX_MESSAGE {
                    return Err(());
                }
                if fin {
                    String::from_utf8(std::mem::take(&mut data))
                        .map(|s| Some(Frame::Text(s)))
                        .map_err(|_| ())
                } else {
                    self.partial = Some(data);
                    Ok(None)
                }
            }
            0x8 => Ok(Some(Frame::Close)),
            0x9 => Ok(Some(Frame::Ping(payload))),
            0xA => Ok(None),
            // Binary is not part of this protocol.
            _ => Err(()),
        }
    }
}

type RawFrame = (bool, u8, Vec<u8>);

/// One frame off the front of `buf`, with the bytes it used; None when incomplete.
fn parse_frame(buf: &[u8]) -> Result<Option<(RawFrame, usize)>, ()> {
    if buf.len() < 2 {
        return Ok(None);
    }
    let fin = buf[0] & 0x80 != 0;
    let opcode = buf[0] & 0x0F;
    let masked = buf[1] & 0x80 != 0;
    // Client frames are always masked (RFC 6455 §5.1).
    if !masked {
        return Err(());
    }
    let mut pos = 2;
    let len = match buf[1] & 0x7F {
        126 => {
            if buf.len() < 4 {
                return Ok(None);
            }
            pos = 4;
            u16::from_be_bytes([buf[2], buf[3]]) as usize
        }
        127 => {
            if buf.len() < 10 {
                return Ok(None);
            }
            pos = 10;
            let n = u64::from_be_bytes(buf[2..10].try_into().unwrap());
            if n > MAX_MESSAGE as u64 {
                return Err(());
            }
            n as usize
        }
        n => n as usize,
    };
    if len > MAX_MESSAGE {
        return Err(());
    }
    if buf.len() < pos + 4 + len {
        return Ok(None);
    }
    let mask = [buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]];
    pos += 4;
    let payload = buf[pos..pos + len]
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ mask[i % 4])
        .collect();
    Ok(Some(((fin, opcode, payload), pos + len)))
}

/// One unmasked server frame.
fn encode_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 10);
    out.push(0x80 | opcode);
    match payload.len() {
        n if n < 126 => out.push(n as u8),
        n if n <= u16::MAX as usize => {
            out.push(126);
            out.extend_from_slice(&(n as u16).to_be_bytes());
        }
        n => {
            out.push(127);
            out.extend_from_slice(&(n as u64).to_be_bytes());
        }
    }
    out.extend_from_slice(payload);
    out
}

fn accept_key(key: &str) -> String {
    base64(&sha1(format!("{key}{WS_GUID}").as_bytes()))
}

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let mut msg = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for block in msg.chunks(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes(block[i * 4..i * 4 + 4].try_into().unwrap());
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let t = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = t;
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e]) {
            *x = x.wrapping_add(y);
        }
    }
    let mut out = [0u8; 20];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn masked(opcode: u8, fin: bool, payload: &[u8]) -> Vec<u8> {
        let mask = [0x11, 0x22, 0x33, 0x44];
        let mut out = vec![(if fin { 0x80 } else { 0 }) | opcode];
        match payload.len() {
            n if n < 126 => out.push(0x80 | n as u8),
            n => {
                out.push(0x80 | 126);
                out.extend_from_slice(&(n as u16).to_be_bytes());
            }
        }
        out.extend_from_slice(&mask);
        out.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        out
    }

    #[test]
    fn accept_key_matches_the_rfc_example() {
        assert_eq!(
            accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[test]
    fn sha1_and_base64_known_vectors() {
        assert_eq!(base64(&sha1(b"")), "2jmj7l5rSw0yVb/vlWAYkK/YBwk=");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
    }

    #[test]
    fn reader_assembles_fragments_and_long_frames() {
        let long = "x".repeat(300);
        let mut bytes = masked(0x1, false, b"hel");
        bytes.extend(masked(0x0, true, b"lo"));
        bytes.extend(masked(0x1, true, long.as_bytes()));
        bytes.extend(masked(0x9, true, b"p"));
        bytes.extend(masked(0x8, true, b""));
        let mut r = FrameReader::new(&bytes[..]);
        assert_eq!(r.next(), Ok(Some(Frame::Text("hello".into()))));
        assert_eq!(r.next(), Ok(Some(Frame::Text(long))));
        assert_eq!(r.next(), Ok(Some(Frame::Ping(b"p".to_vec()))));
        assert_eq!(r.next(), Ok(Some(Frame::Close)));
        assert_eq!(r.next(), Err(()));
    }

    #[test]
    fn reader_refuses_unmasked_frames() {
        let bytes = encode_frame(0x1, b"hi");
        assert_eq!(FrameReader::new(&bytes[..]).next(), Err(()));
    }

    #[test]
    fn parse_request_reads_the_upgrade() {
        let r = parse_request(
            "GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: WebSocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: abc\r\nUser-Agent: phone\r\n\r\n",
        );
        assert_eq!(r.ws_key.as_deref(), Some("abc"));
        assert_eq!(r.agent, "phone");
        assert_eq!(parse_request("GET / HTTP/1.1\r\n\r\n").ws_key, None);
    }

    fn client(port: u16) -> TcpStream {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        s.write_all(b"GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n")
            .unwrap();
        let head = read_header(&mut s).unwrap();
        assert!(head.starts_with("HTTP/1.1 101"));
        s
    }

    fn read_text(s: &mut TcpStream) -> String {
        let mut hdr = [0u8; 2];
        s.read_exact(&mut hdr).unwrap();
        let len = match hdr[1] {
            126 => {
                let mut l = [0u8; 2];
                s.read_exact(&mut l).unwrap();
                u16::from_be_bytes(l) as usize
            }
            n => n as usize,
        };
        let mut p = vec![0u8; len];
        s.read_exact(&mut p).unwrap();
        String::from_utf8(p).unwrap()
    }

    #[test]
    fn loopback_pairing_relay_and_broadcast() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let server = spawn(
            listener,
            "main",
            "123456".into(),
            Arc::new(move |ev| tx.lock().unwrap().send(ev).unwrap()),
        );

        // Wrong PIN: denied and never joined.
        let mut bad = client(port);
        bad.write_all(&masked(0x1, true, br#"{"t":"hello","pin":"000000"}"#))
            .unwrap();
        assert_eq!(read_text(&mut bad), r#"{"t":"denied"}"#);

        let mut good = client(port);
        good.write_all(&masked(0x1, true, br#"{"t":"hello","pin":"123456"}"#))
            .unwrap();
        assert_eq!(read_text(&mut good), r#"{"t":"welcome"}"#);
        let joined = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let RemoteEvent::Join { client: id, .. } = joined else {
            panic!("{joined:?}")
        };

        good.write_all(&masked(
            0x1,
            true,
            br#"{"t":"set","id":"ch1/level","v":0.5}"#,
        ))
        .unwrap();
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5)).unwrap(),
            RemoteEvent::Message {
                client: id,
                text: r#"{"t":"set","id":"ch1/level","v":0.5}"#.into()
            }
        );

        good.write_all(&masked(0x1, true, br#"{"t":"ping"}"#))
            .unwrap();
        assert_eq!(read_text(&mut good), r#"{"t":"pong"}"#);

        broadcast(&server.clients, r#"{"t":"state"}"#, None);
        assert_eq!(read_text(&mut good), r#"{"t":"state"}"#);

        drop(good);
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5)).unwrap(),
            RemoteEvent::Leave { client: id }
        );
    }

    #[test]
    fn plain_get_serves_the_page() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let _server = spawn(listener, "main", "1".into(), Arc::new(|_| {}));
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
        let mut body = String::new();
        s.read_to_string(&mut body).unwrap();
        assert!(body.starts_with("HTTP/1.1 200 OK"));
        assert!(body.contains("<html"));
    }
}
