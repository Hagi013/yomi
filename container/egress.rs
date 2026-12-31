//! 依存の取得だけを外に通す、最小の CONNECT プロキシ。
//!
//! 索引用コンテナは外に出られないネットワークに置き、出口はこれ1つにする。
//! 通すのは EGRESS_ALLOW（`ホスト:ポート` をカンマ区切り）に書いた宛先だけ。
//! 中身は TLS のまま素通しするので、見ることも変えることもしない。

use std::collections::HashSet;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

const MAX_HEADER: u64 = 16 * 1024;

fn main() -> io::Result<()> {
    let allow: Arc<HashSet<String>> = Arc::new(
        std::env::var("EGRESS_ALLOW")
            .unwrap_or_default()
            .split(',')
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect(),
    );
    let addr = std::env::var("EGRESS_LISTEN").unwrap_or_else(|_| "0.0.0.0:3128".into());
    let listener = TcpListener::bind(&addr)?;
    println!("listening {}", listener.local_addr()?);
    for client in listener.incoming().flatten() {
        let allow = Arc::clone(&allow);
        thread::spawn(move || {
            if let Err(e) = serve(client, &allow) {
                eprintln!("error {e}");
            }
        });
    }
    Ok(())
}

fn serve(mut client: TcpStream, allow: &HashSet<String>) -> io::Result<()> {
    client.set_read_timeout(Some(Duration::from_secs(10)))?;
    let mut reader = BufReader::new(client.try_clone()?.take(MAX_HEADER));
    let mut first = String::new();
    reader.read_line(&mut first)?;
    // 残りのヘッダーは読み捨てる
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 || line == "\r\n" || line == "\n" {
            break;
        }
    }
    let mut words = first.split_whitespace();
    let (method, target) = (words.next().unwrap_or(""), words.next().unwrap_or(""));
    let target = target.to_ascii_lowercase();
    if method != "CONNECT" || !allow.contains(&target) {
        eprintln!("deny {method} {target}");
        return client.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }
    let Some(mut server) = connect(&target) else {
        eprintln!("unreachable {target}");
        return client.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    };
    client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")?;
    client.set_read_timeout(None)?;
    // ヘッダーと一緒に届いた続きがあれば、先に送る
    let rest = reader.buffer().to_vec();
    server.write_all(&rest)?;

    let (mut c2, mut s2) = (client.try_clone()?, server.try_clone()?);
    let up = thread::spawn(move || {
        let _ = io::copy(&mut c2, &mut s2);
        let _ = s2.shutdown(Shutdown::Write);
    });
    let _ = io::copy(&mut server, &mut client);
    let _ = client.shutdown(Shutdown::Write);
    let _ = up.join();
    Ok(())
}

fn connect(target: &str) -> Option<TcpStream> {
    target
        .to_socket_addrs()
        .ok()?
        .find_map(|a| TcpStream::connect_timeout(&a, Duration::from_secs(10)).ok())
}
