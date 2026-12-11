//! pi-one desktop window. Starts hubd (the Node server that runs the hub as `pi --mode rpc`),
//! waits for its start link and opens it in a native webview. The page talks only to hubd on
//! 127.0.0.1; it gets no Tauri IPC. Closing the window closes hubd's stdin, which stops it.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

struct Hubd(Mutex<Option<Child>>);

/// The pi-one folder: PI_ONE_DIR, else the checkout this binary was built from.
fn pi_one_dir() -> String {
    std::env::var("PI_ONE_DIR").unwrap_or_else(|_| format!("{}/../..", env!("CARGO_MANIFEST_DIR")))
}

fn start_hubd() -> Result<(Child, String), String> {
    let root = pi_one_dir();
    let node = std::env::var("PI_ONE_NODE").unwrap_or_else(|_| "node".into());
    let mut child = Command::new(&node)
        .args(["--experimental-transform-types", "--no-warnings", "hubd/main.ts", "--exit-with-stdin"])
        .current_dir(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("could not start hubd with `{node}` in {root}: {e}"))?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    for line in BufReader::new(stdout).lines() {
        let line = line.map_err(|e| e.to_string())?;
        if let Some(url) = line.strip_prefix("HUBD_READY ") {
            return Ok((child, url.trim().to_string()));
        }
    }
    Err("hubd exited before it was ready (see the terminal output)".into())
}

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let (child, url) = start_hubd()?;
            app.manage(Hubd(Mutex::new(Some(child))));
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse()?))
                .title("pi-one")
                .inner_size(1400.0, 900.0)
                .min_inner_size(800.0, 500.0)
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not start the pi-one window");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            if let Some(mut child) = handle.state::<Hubd>().0.lock().unwrap().take() {
                // EOF on stdin = orderly shutdown of hubd (it stops pi first).
                drop(child.stdin.take());
                let _ = child.wait();
            }
        }
    });
}
