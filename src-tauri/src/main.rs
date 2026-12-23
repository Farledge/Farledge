// Prevents an additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod cli;

fn main() {
    // Known CLI subcommands run headless and talk to a running Farledge
    // instance over its local control socket. With no arguments (or a macOS
    // Finder `-psn_*` launch argument) start the desktop app normally.
    if let Some(first) = std::env::args().nth(1) {
        if cli::is_cli_command(&first) {
            let args: Vec<String> = std::env::args().collect();
            let code = cli::run_cli(&args);
            std::process::exit(code);
        }
    }
    farledge_lib::run()
}
