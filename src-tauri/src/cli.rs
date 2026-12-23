//! Lightweight `farledge` CLI dispatcher.
//!
//! Runs only for the known subcommands listed in [`is_cli_command`]; launching
//! the desktop app with no arguments (or with macOS Finder's `-psn_*` argument)
//! still boots the GUI. The CLI talks to a running Farledge instance over its
//! local Unix control socket (`src-tauri/src/ipc_control.rs`).
//!
//! Exit codes: 0 = success, 1 = runtime error (not running, timeout, rejected
//! path), 2 = CLI usage / argument error.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use farledge_lib::ipc_control::{
    resolve_socket_path, send_request, ControlClientError, ControlRequest, ControlResponse,
};
use serde_json::{json, Map, Value};

pub const EXIT_OK: i32 = 0;
pub const EXIT_RUNTIME_ERROR: i32 = 1;
pub const EXIT_USAGE_ERROR: i32 = 2;

static NEXT_REQUEST_ID: AtomicU64 = AtomicU64::new(1);

// ---------------------------------------------------------------------------
// Parsed command model
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffSection {
    Staged,
    Unstaged,
    Untracked,
}

impl DiffSection {
    pub fn as_str(self) -> &'static str {
        match self {
            DiffSection::Staged => "staged",
            DiffSection::Unstaged => "unstaged",
            DiffSection::Untracked => "untracked",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenArgs {
    pub path: String,
    pub line: Option<u32>,
    pub end_line: Option<u32>,
    pub project: Option<String>,
    pub json: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffArgs {
    pub path: String,
    pub section: DiffSection,
    pub project: Option<String>,
    pub json: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevealArgs {
    pub path: String,
    pub os: bool,
    pub project: Option<String>,
    pub json: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextArgs {
    pub with_text: bool,
    pub json: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PingArgs {
    pub json: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliCommand {
    Open(OpenArgs),
    Diff(DiffArgs),
    Reveal(RevealArgs),
    Context(ContextArgs),
    Ping(PingArgs),
    Help,
    Version,
}

impl CliCommand {
    fn json(&self) -> bool {
        match self {
            CliCommand::Open(args) => args.json,
            CliCommand::Diff(args) => args.json,
            CliCommand::Reveal(args) => args.json,
            CliCommand::Context(args) => args.json,
            CliCommand::Ping(args) => args.json,
            CliCommand::Help | CliCommand::Version => false,
        }
    }
}

/// First-argument keywords that run the CLI instead of launching the GUI.
pub fn is_cli_command(arg: &str) -> bool {
    matches!(
        arg,
        "open"
            | "diff"
            | "reveal"
            | "context"
            | "ping"
            | "help"
            | "--help"
            | "-h"
            | "--version"
            | "-V"
    )
}

// ---------------------------------------------------------------------------
// Argument parsing (pure, unit-tested)
// ---------------------------------------------------------------------------

/// Resolve a CLI path argument against the current working directory.
pub fn resolve_against_cwd(input: &str, cwd: &Path) -> String {
    let path = Path::new(input);
    if path.is_absolute() {
        return input.to_string();
    }
    cwd.join(path).to_string_lossy().into_owned()
}

fn parse_positive_digits(value: &str) -> Option<u32> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let number: u32 = value.parse().ok()?;
    (number > 0).then_some(number)
}

fn parse_line_suffix(value: &str) -> Option<(u32, Option<u32>)> {
    let (start_text, end_text) = match value.split_once('-') {
        Some((start, end)) => (start, Some(end)),
        None => (value, None),
    };
    let start = parse_positive_digits(start_text)?;
    let end = match end_text {
        Some(end) => Some(parse_positive_digits(end)?),
        None => None,
    };
    if let Some(end) = end {
        if end < start {
            return None;
        }
    }
    Some((start, end))
}

/// Split a trailing `:LINE` / `:LINE-END` suffix, but only when the literal
/// path (including any `:`) does not itself exist on disk.
pub fn split_path_and_line(path: &str) -> (String, Option<u32>, Option<u32>) {
    if Path::new(path).exists() {
        return (path.to_string(), None, None);
    }
    if let Some(index) = path.rfind(':') {
        let prefix = &path[..index];
        let suffix = &path[index + 1..];
        if !prefix.is_empty() {
            if let Some((start, end)) = parse_line_suffix(suffix) {
                return (prefix.to_string(), Some(start), end);
            }
        }
    }
    (path.to_string(), None, None)
}

fn parse_line_option(flag: &str, value: &str) -> Result<u32, String> {
    let parsed: u32 = value
        .parse()
        .map_err(|_| format!("Invalid {flag} value: {value} (expected a positive integer)"))?;
    if parsed == 0 {
        return Err(format!(
            "Invalid {flag} value: {value} (expected a positive integer)"
        ));
    }
    Ok(parsed)
}

fn option_value(
    args: &[String],
    index: &mut usize,
    arg: &str,
    flag: &str,
) -> Result<String, String> {
    if let Some(value) = arg.strip_prefix(&format!("{flag}=")) {
        if value.is_empty() {
            return Err(format!("Option {flag} requires a value"));
        }
        return Ok(value.to_string());
    }
    let next = *index + 1;
    if next >= args.len() {
        return Err(format!("Option {flag} requires a value"));
    }
    let value = &args[next];
    if value.is_empty() {
        return Err(format!("Option {flag} requires a value"));
    }
    *index = next;
    Ok(value.clone())
}

fn require_single_path(command: &str, positionals: &[String]) -> Result<String, String> {
    match positionals {
        [path] => Ok(path.clone()),
        [] => Err(format!("Missing path argument for `{command}`")),
        _ => Err(format!(
            "Unexpected extra argument for `{command}`: {}",
            positionals[1]
        )),
    }
}

fn parse_open(args: &[String]) -> Result<OpenArgs, String> {
    let mut positionals: Vec<String> = Vec::new();
    let mut line: Option<u32> = None;
    let mut end_line: Option<u32> = None;
    let mut project: Option<String> = None;
    let mut json = false;

    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--json" {
            json = true;
        } else if arg == "--line" || arg.starts_with("--line=") {
            let value = option_value(args, &mut index, arg, "--line")?;
            line = Some(parse_line_option("--line", &value)?);
        } else if arg == "--end-line" || arg.starts_with("--end-line=") {
            let value = option_value(args, &mut index, arg, "--end-line")?;
            end_line = Some(parse_line_option("--end-line", &value)?);
        } else if arg == "--project" || arg.starts_with("--project=") {
            project = Some(option_value(args, &mut index, arg, "--project")?);
        } else if arg == "--" {
            positionals.extend(args[index + 1..].iter().cloned());
            break;
        } else if arg.starts_with('-') && arg != "-" {
            return Err(format!("Unknown option for `open`: {arg}"));
        } else {
            positionals.push(arg.clone());
        }
        index += 1;
    }

    let raw_path = require_single_path("open", &positionals)?;
    let cwd = std::env::current_dir()
        .map_err(|err| format!("Cannot determine current directory: {err}"))?;
    let resolved_input = resolve_against_cwd(&raw_path, &cwd);
    let (resolved_path, suffix_line, suffix_end) = split_path_and_line(&resolved_input);

    let (final_line, final_end) = match (line, end_line) {
        (Some(line), Some(end_line)) => (Some(line), Some(end_line)),
        (Some(line), None) => (Some(line), None),
        (None, Some(end_line)) => {
            let start = suffix_line.ok_or_else(|| {
                "--end-line requires --line or a :line path suffix".to_string()
            })?;
            (Some(start), Some(end_line))
        }
        (None, None) => (suffix_line, suffix_end),
    };
    if let (Some(line), Some(end_line)) = (final_line, final_end) {
        if end_line < line {
            return Err(format!(
                "--end-line ({end_line}) must be greater than or equal to --line ({line})"
            ));
        }
    }
    let project = project.map(|value| resolve_against_cwd(&value, &cwd));

    Ok(OpenArgs {
        path: resolved_path,
        line: final_line,
        end_line: final_end,
        project,
        json,
    })
}

fn parse_diff(args: &[String]) -> Result<DiffArgs, String> {
    let mut positionals: Vec<String> = Vec::new();
    let mut project: Option<String> = None;
    let mut json = false;
    let mut staged = false;
    let mut unstaged = false;
    let mut untracked = false;

    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--json" {
            json = true;
        } else if arg == "--staged" {
            staged = true;
        } else if arg == "--unstaged" {
            unstaged = true;
        } else if arg == "--untracked" {
            untracked = true;
        } else if arg == "--project" || arg.starts_with("--project=") {
            project = Some(option_value(args, &mut index, arg, "--project")?);
        } else if arg == "--" {
            positionals.extend(args[index + 1..].iter().cloned());
            break;
        } else if arg.starts_with('-') && arg != "-" {
            return Err(format!("Unknown option for `diff`: {arg}"));
        } else {
            positionals.push(arg.clone());
        }
        index += 1;
    }

    let raw_path = require_single_path("diff", &positionals)?;
    let selected = [staged, unstaged, untracked]
        .iter()
        .filter(|selected| **selected)
        .count();
    if selected > 1 {
        return Err("Choose only one of --staged, --unstaged or --untracked".to_string());
    }
    let section = if staged {
        DiffSection::Staged
    } else if untracked {
        DiffSection::Untracked
    } else {
        DiffSection::Unstaged
    };

    let cwd = std::env::current_dir()
        .map_err(|err| format!("Cannot determine current directory: {err}"))?;
    Ok(DiffArgs {
        path: resolve_against_cwd(&raw_path, &cwd),
        section,
        project: project.map(|value| resolve_against_cwd(&value, &cwd)),
        json,
    })
}

fn parse_reveal(args: &[String]) -> Result<RevealArgs, String> {
    let mut positionals: Vec<String> = Vec::new();
    let mut project: Option<String> = None;
    let mut os = false;
    let mut json = false;

    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--json" {
            json = true;
        } else if arg == "--os" {
            os = true;
        } else if arg == "--project" || arg.starts_with("--project=") {
            project = Some(option_value(args, &mut index, arg, "--project")?);
        } else if arg == "--" {
            positionals.extend(args[index + 1..].iter().cloned());
            break;
        } else if arg.starts_with('-') && arg != "-" {
            return Err(format!("Unknown option for `reveal`: {arg}"));
        } else {
            positionals.push(arg.clone());
        }
        index += 1;
    }

    let raw_path = require_single_path("reveal", &positionals)?;
    let cwd = std::env::current_dir()
        .map_err(|err| format!("Cannot determine current directory: {err}"))?;
    Ok(RevealArgs {
        path: resolve_against_cwd(&raw_path, &cwd),
        os,
        project: project.map(|value| resolve_against_cwd(&value, &cwd)),
        json,
    })
}

fn parse_context(args: &[String]) -> Result<ContextArgs, String> {
    let mut with_text = false;
    let mut json = false;
    for arg in args {
        if arg == "--with-text" {
            with_text = true;
        } else if arg == "--json" {
            json = true;
        } else if arg.starts_with('-') {
            return Err(format!("Unknown option for `context`: {arg}"));
        } else {
            return Err(format!("Unexpected argument for `context`: {arg}"));
        }
    }
    Ok(ContextArgs { with_text, json })
}

fn parse_ping(args: &[String]) -> Result<PingArgs, String> {
    let mut json = false;
    for arg in args {
        if arg == "--json" {
            json = true;
        } else if arg.starts_with('-') {
            return Err(format!("Unknown option for `ping`: {arg}"));
        } else {
            return Err(format!("Unexpected argument for `ping`: {arg}"));
        }
    }
    Ok(PingArgs { json })
}

/// Parse arguments *after* the program name (args[0] of the slice is the
/// subcommand).
pub fn parse_args(args: &[String]) -> Result<CliCommand, String> {
    if args.iter().skip(1).any(|arg| arg == "--help" || arg == "-h") {
        return Ok(CliCommand::Help);
    }
    let Some((command, rest)) = args.split_first() else {
        return Err("Missing command. Run `farledge help` for usage.".to_string());
    };
    match command.as_str() {
        "help" | "--help" | "-h" => Ok(CliCommand::Help),
        "--version" | "-V" => Ok(CliCommand::Version),
        "open" => parse_open(rest).map(CliCommand::Open),
        "diff" => parse_diff(rest).map(CliCommand::Diff),
        "reveal" => parse_reveal(rest).map(CliCommand::Reveal),
        "context" => parse_context(rest).map(CliCommand::Context),
        "ping" => parse_ping(rest).map(CliCommand::Ping),
        other => Err(format!(
            "Unknown command: {other}. Run `farledge help` for usage."
        )),
    }
}

// ---------------------------------------------------------------------------
// Request execution
// ---------------------------------------------------------------------------

fn next_request_id() -> String {
    format!(
        "cli-{}-{}",
        std::process::id(),
        NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed)
    )
}

fn build_params(entries: Vec<(&str, Value)>) -> Value {
    let mut map = Map::new();
    for (key, value) in entries {
        if !value.is_null() {
            map.insert(key.to_string(), value);
        }
    }
    Value::Object(map)
}

fn request_parts(command: &CliCommand) -> Option<(&'static str, Value)> {
    match command {
        CliCommand::Open(args) => Some((
            "open",
            build_params(vec![
                ("path", json!(args.path)),
                (
                    "project",
                    args.project.as_ref().map(|p| json!(p)).unwrap_or(Value::Null),
                ),
                ("line", args.line.map(|l| json!(l)).unwrap_or(Value::Null)),
                (
                    "endLine",
                    args.end_line.map(|l| json!(l)).unwrap_or(Value::Null),
                ),
            ]),
        )),
        CliCommand::Diff(args) => Some((
            "diff",
            build_params(vec![
                ("path", json!(args.path)),
                ("section", json!(args.section.as_str())),
                (
                    "project",
                    args.project.as_ref().map(|p| json!(p)).unwrap_or(Value::Null),
                ),
            ]),
        )),
        CliCommand::Reveal(args) => Some((
            "reveal",
            build_params(vec![
                ("path", json!(args.path)),
                ("os", json!(args.os)),
                (
                    "project",
                    args.project.as_ref().map(|p| json!(p)).unwrap_or(Value::Null),
                ),
            ]),
        )),
        CliCommand::Context(args) => Some((
            "context",
            build_params(vec![("withText", json!(args.with_text))]),
        )),
        CliCommand::Ping(_) => Some(("ping", Value::Object(Map::new()))),
        CliCommand::Help | CliCommand::Version => None,
    }
}

fn emit_error(json_output: bool, message: &str) {
    if json_output {
        println!(
            "{}",
            json!({ "ok": false, "error": message })
        );
    } else {
        eprintln!("Error: {message}");
    }
}

fn string_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(|field| field.as_str())
}

fn print_human(command: &CliCommand, result: &Value) {
    match command {
        CliCommand::Ping(_) => {
            let version = string_field(result, "version").unwrap_or("unknown");
            let pid = result
                .get("pid")
                .and_then(|value| value.as_u64())
                .map(|value| value.to_string())
                .unwrap_or_else(|| "?".to_string());
            let socket = string_field(result, "socket").unwrap_or("?");
            println!("Farledge {version} (pid {pid})");
            println!("Control socket: {socket}");
        }
        CliCommand::Open(args) => {
            let shown = string_field(result, "relativePath")
                .or_else(|| string_field(result, "path"))
                .unwrap_or(&args.path);
            let project = string_field(result, "project")
                .or(args.project.as_deref())
                .unwrap_or("?");
            match (args.line, args.end_line) {
                (Some(line), Some(end_line)) if end_line != line => {
                    println!("Opened {shown} at line {line}-{end_line} ({project})")
                }
                (Some(line), _) => println!("Opened {shown} at line {line} ({project})"),
                _ => println!("Opened {shown} ({project})"),
            }
        }
        CliCommand::Diff(args) => {
            let shown = string_field(result, "relativePath")
                .or_else(|| string_field(result, "path"))
                .unwrap_or(&args.path);
            let project = string_field(result, "project")
                .or(args.project.as_deref())
                .unwrap_or("?");
            println!(
                "Opened {} diff for {shown} ({project})",
                args.section.as_str()
            );
        }
        CliCommand::Reveal(args) => {
            let os = result
                .get("os")
                .and_then(|value| value.as_bool())
                .unwrap_or(args.os);
            if os {
                let shown = string_field(result, "path").unwrap_or(&args.path);
                println!("Revealed {shown} in the OS file manager");
            } else {
                let shown = string_field(result, "relativePath")
                    .or_else(|| string_field(result, "path"))
                    .unwrap_or(&args.path);
                let project = string_field(result, "project")
                    .or(args.project.as_deref())
                    .unwrap_or("?");
                println!("Revealed {shown} in Explorer ({project})");
            }
        }
        CliCommand::Context(_) => print_context_human(result),
        CliCommand::Help | CliCommand::Version => {}
    }
}

fn print_context_human(result: &Value) {
    let active_root = string_field(result, "activeRoot").unwrap_or("none");
    println!("Active project: {active_root}");
    if let Some(projects) = result.get("openProjects").and_then(|value| value.as_array()) {
        if !projects.is_empty() {
            println!("Open projects:");
            for project in projects {
                let root = string_field(project, "root").unwrap_or("?");
                let name = string_field(project, "name").unwrap_or(root);
                println!("  - {name} ({root})");
            }
        }
    }
    match result.get("activeTab").and_then(|value| value.as_object()) {
        Some(tab_value_map) => {
            let tab_value = result.get("activeTab").unwrap();
            let relative = string_field(tab_value, "relativePath")
                .or_else(|| string_field(tab_value, "path"))
                .unwrap_or("?");
            let mode = string_field(tab_value, "mode").unwrap_or("view");
            println!("Active tab: {relative} [{mode}]");
            let selection = tab_value_map
                .get("selection")
                .and_then(|value| value.as_object());
            if let Some(selection) = selection {
                let start = selection
                    .get("startLine")
                    .and_then(|value| value.as_u64())
                    .unwrap_or(1);
                let end = selection
                    .get("endLine")
                    .and_then(|value| value.as_u64())
                    .unwrap_or(start);
                let column = selection
                    .get("column")
                    .and_then(|value| value.as_u64())
                    .map(|value| format!(":{value}"))
                    .unwrap_or_default();
                let range = if end > start {
                    format!("{start}-{end}")
                } else {
                    format!("{start}")
                };
                println!("Selection: L{range}{column}");
                if let Some(text) = selection.get("text").and_then(|value| value.as_str()) {
                    if !text.is_empty() {
                        println!("Selected text:\n{text}");
                    }
                }
            }
        }
        None => println!("Active tab: none"),
    }
    if let Some(tabs) = result.get("openTabs").and_then(|value| value.as_array()) {
        if !tabs.is_empty() {
            println!("Open tabs ({}):", tabs.len());
            for tab in tabs {
                let relative = string_field(tab, "relativePath").unwrap_or("?");
                let marker = if tab.get("active").and_then(|value| value.as_bool()) == Some(true) {
                    "*"
                } else {
                    " "
                };
                let dirty = if tab.get("dirty").and_then(|value| value.as_bool()) == Some(true) {
                    " (modified)"
                } else {
                    ""
                };
                println!("  {marker} {relative}{dirty}");
            }
        }
    }
}

fn execute(command: CliCommand) -> i32 {
    let json_output = command.json();
    let Some((method, params)) = request_parts(&command) else {
        return EXIT_OK;
    };
    let request = ControlRequest {
        id: next_request_id(),
        method: method.to_string(),
        params,
    };
    let socket_path = resolve_socket_path();
    match send_request(&socket_path, &request) {
        Ok(response) => handle_response(json_output, &command, response),
        Err(ControlClientError::NotRunning) => {
            emit_error(
                json_output,
                &format!(
                    "Farledge is not running (no control socket at {}). Launch Farledge first.",
                    socket_path.display()
                ),
            );
            EXIT_RUNTIME_ERROR
        }
        Err(ControlClientError::Timeout) => {
            emit_error(
                json_output,
                &format!("Timed out waiting for Farledge at {}", socket_path.display()),
            );
            EXIT_RUNTIME_ERROR
        }
        Err(ControlClientError::Other(message)) => {
            emit_error(json_output, &message);
            EXIT_RUNTIME_ERROR
        }
    }
}

fn handle_response(json_output: bool, command: &CliCommand, response: ControlResponse) -> i32 {
    if !response.ok {
        let message = response
            .error
            .unwrap_or_else(|| "Farledge reported an unknown error".to_string());
        emit_error(json_output, &message);
        return EXIT_RUNTIME_ERROR;
    }
    let result = response.result.unwrap_or(Value::Null);
    if json_output {
        match serde_json::to_string_pretty(&result) {
            Ok(text) => println!("{text}"),
            Err(err) => {
                emit_error(true, &format!("Cannot encode JSON output: {err}"));
                return EXIT_RUNTIME_ERROR;
            }
        }
    } else {
        print_human(command, &result);
    }
    EXIT_OK
}

// ---------------------------------------------------------------------------
// Entry point & help
// ---------------------------------------------------------------------------

pub fn help_text() -> &'static str {
    "\
Farledge CLI — inspect and navigate a running Farledge window

USAGE
  farledge <command> [options]

COMMANDS
  open <path[:line[-end]]> [--line N] [--end-line N] [--project DIR] [--json]
      Open a file in the active window. Trailing :line or :line-end is parsed
      only when the literal path does not exist. With a line, Markdown opens
      in Edit mode and code viewers jump/select that line.
  diff <path> [--staged | --unstaged | --untracked] [--project DIR] [--json]
      Open the Git diff for a file (default section: unstaged).
  reveal <path> [--os] [--project DIR] [--json]
      Reveal a file in Explorer, or in the OS file manager with --os.
  context [--with-text] [--json]
      Show open projects, tabs and the active tab's selection/current line.
      --with-text includes the selected text.
  ping [--json]
      Check that a Farledge instance is listening.
  help | --help | -h
      Show this help.
  --version | -V
      Print the Farledge version.

OPTIONS
  --json          Print machine-readable JSON on stdout
  --project DIR   Project root (default: nearest ancestor .git or parent dir)
  --line N        1-based start line for open
  --end-line N    1-based end line for open
  --staged | --unstaged | --untracked   Git diff section for diff
  --os            Reveal in the OS file manager instead of Farledge Explorer
  --with-text     Include selected text in context output

ENVIRONMENT
  FARLEDGE_SOCKET   Override the control socket path. Defaults to
                    $XDG_RUNTIME_DIR/farledge/control.sock, else
                    /tmp/farledge-<uid>/control.sock. Terminals opened inside
                    Farledge inherit FARLEDGE_SOCKET automatically.

  Input paths are resolved against the current directory. On success, --json
  prints the result object; on failure it prints {\"ok\":false,\"error\":\"...\"}
  on stdout and exits non-zero.

EXIT CODES
  0  success
  1  runtime error (Farledge not running, timeout, rejected path, ...)
  2  CLI usage / argument error

EXAMPLES
  farledge open src/main.tsx:42 --json
  farledge open README.md --line 10 --end-line 20 --project /path/to/repo
  farledge diff src/core/services/tabs.ts --staged
  farledge reveal src/lib/path.ts
  farledge reveal src/lib/path.ts --os
  farledge context --with-text --json
  farledge ping --json
"
}

/// Run the CLI. `args` is the full process argv (including argv[0]).
pub fn run_cli(args: &[String]) -> i32 {
    let command_args: &[String] = args.get(1..).unwrap_or(&[]);
    let json_requested = command_args.iter().any(|arg| arg == "--json");
    let command = match parse_args(command_args) {
        Ok(command) => command,
        Err(message) => {
            emit_error(json_requested, &message);
            return EXIT_USAGE_ERROR;
        }
    };
    match command {
        CliCommand::Help => {
            print!("{}", help_text());
            EXIT_OK
        }
        CliCommand::Version => {
            println!("farledge {}", env!("CARGO_PKG_VERSION"));
            EXIT_OK
        }
        other => execute(other),
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_string()).collect()
    }

    #[test]
    fn identifies_cli_keywords_without_hijacking_finder_launch() {
        for keyword in [
            "open", "diff", "reveal", "context", "ping", "help", "--help", "-h", "--version", "-V",
        ] {
            assert!(is_cli_command(keyword), "{keyword}");
        }
        assert!(!is_cli_command("-psn_0_123456"));
        assert!(!is_cli_command("--unknown"));
    }

    #[test]
    fn parses_help_and_version_commands() {
        assert_eq!(parse_args(&strings(&["help"])), Ok(CliCommand::Help));
        assert_eq!(parse_args(&strings(&["--help"])), Ok(CliCommand::Help));
        assert_eq!(parse_args(&strings(&["-h"])), Ok(CliCommand::Help));
        assert_eq!(parse_args(&strings(&["open", "--help"])), Ok(CliCommand::Help));
        assert_eq!(parse_args(&strings(&["--version"])), Ok(CliCommand::Version));
        assert_eq!(parse_args(&strings(&["-V"])), Ok(CliCommand::Version));
    }

    #[test]
    fn parses_open_with_line_suffixes() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("missing.ts");
        let base_text = base.to_string_lossy().into_owned();

        let plain = parse_args(&strings(&["open", &base_text])).unwrap();
        match plain {
            CliCommand::Open(args) => {
                assert_eq!(args.path, base_text);
                assert_eq!(args.line, None);
                assert_eq!(args.end_line, None);
                assert!(!args.json);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        let with_line = parse_args(&strings(&["open", &format!("{base_text}:42")])).unwrap();
        match with_line {
            CliCommand::Open(args) => {
                assert_eq!(args.path, base_text);
                assert_eq!(args.line, Some(42));
                assert_eq!(args.end_line, None);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        let with_range =
            parse_args(&strings(&["open", &format!("{base_text}:10-25")])).unwrap();
        match with_range {
            CliCommand::Open(args) => {
                assert_eq!(args.path, base_text);
                assert_eq!(args.line, Some(10));
                assert_eq!(args.end_line, Some(25));
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn parses_open_flags_and_resolves_project_against_cwd() {
        let cwd = std::env::current_dir().unwrap();
        let command = parse_args(&strings(&[
            "open",
            "src/main.tsx",
            "--line",
            "7",
            "--end-line=9",
            "--project",
            ".",
            "--json",
        ]))
        .unwrap();
        match command {
            CliCommand::Open(args) => {
                assert_eq!(args.path, cwd.join("src/main.tsx").to_string_lossy());
                assert_eq!(args.line, Some(7));
                assert_eq!(args.end_line, Some(9));
                assert_eq!(
                    args.project,
                    Some(cwd.join(".").to_string_lossy().into_owned())
                );
                assert!(args.json);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        let suffix = parse_args(&strings(&["open", "missing.ts:3-5", "--project", "."]))
            .unwrap();
        match suffix {
            CliCommand::Open(args) => {
                assert_eq!(args.path, cwd.join("missing.ts").to_string_lossy());
                assert_eq!(args.line, Some(3));
                assert_eq!(args.end_line, Some(5));
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn literal_filename_containing_colon_is_not_split_when_it_exists() {
        let dir = tempfile::tempdir().unwrap();
        let literal = dir.path().join("note:12");
        std::fs::write(&literal, "x").unwrap();
        let literal_text = literal.to_string_lossy().into_owned();

        let command = parse_args(&strings(&["open", &literal_text])).unwrap();
        match command {
            CliCommand::Open(args) => {
                assert_eq!(args.path, literal_text);
                assert_eq!(args.line, None);
                assert_eq!(args.end_line, None);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        // Same for a colon-number-range literal filename.
        let literal_range = dir.path().join("archive:3-4.txt");
        std::fs::write(&literal_range, "x").unwrap();
        let command = parse_args(&strings(&[
            "open",
            &literal_range.to_string_lossy(),
        ]))
        .unwrap();
        match command {
            CliCommand::Open(args) => {
                assert_eq!(args.path, literal_range.to_string_lossy());
                assert_eq!(args.line, None);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        // Even a literal path ending in :digits stays intact when it exists.
        let digits_name = dir.path().join("data:99");
        std::fs::write(&digits_name, "x").unwrap();
        let command = parse_args(&strings(&["open", &digits_name.to_string_lossy()])).unwrap();
        match command {
            CliCommand::Open(args) => {
                assert_eq!(args.path, digits_name.to_string_lossy());
                assert_eq!(args.line, None);
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn open_rejects_invalid_flags_and_line_spellings() {
        assert!(parse_args(&strings(&["open"])).is_err());
        assert!(parse_args(&strings(&["open", "a.ts", "b.ts"])).is_err());
        assert!(parse_args(&strings(&["open", "a.ts", "--bogus"])).is_err());
        assert!(parse_args(&strings(&["open", "a.ts", "--line"])).is_err());
        assert!(parse_args(&strings(&["open", "a.ts", "--line", "abc"])).is_err());
        assert!(parse_args(&strings(&["open", "a.ts", "--line", "0"])).is_err());
        assert!(parse_args(&strings(&["open", "a.ts", "--end-line", "5"])).is_err());
        assert!(
            parse_args(&strings(&["open", "a.ts", "--line", "9", "--end-line", "5"])).is_err()
        );
        assert!(parse_args(&strings(&["open", "a.ts", "--project"])).is_err());
        // Invalid suffix is treated as a literal path, not a line jump.
        let command = parse_args(&strings(&["open", "/definitely/missing.ts:0"])).unwrap();
        match command {
            CliCommand::Open(args) => {
                assert_eq!(args.path, "/definitely/missing.ts:0");
                assert_eq!(args.line, None);
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn parses_diff_sections_and_defaults_to_unstaged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("src/lib.ts");
        let path_text = path.to_string_lossy().into_owned();

        let default = parse_args(&strings(&["diff", &path_text])).unwrap();
        match default {
            CliCommand::Diff(args) => {
                assert_eq!(args.path, path_text);
                assert_eq!(args.section, DiffSection::Unstaged);
                assert_eq!(args.project, None);
                assert!(!args.json);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        for (flag, expected) in [
            ("--staged", DiffSection::Staged),
            ("--unstaged", DiffSection::Unstaged),
            ("--untracked", DiffSection::Untracked),
        ] {
            let command =
                parse_args(&strings(&["diff", &path_text, flag, "--json"])).unwrap();
            match command {
                CliCommand::Diff(args) => {
                    assert_eq!(args.section, expected);
                    assert!(args.json);
                }
                other => panic!("unexpected command: {other:?}"),
            }
        }

        assert!(parse_args(&strings(&["diff"])).is_err());
        assert!(parse_args(&strings(&["diff", &path_text, "extra"])).is_err());
        assert!(parse_args(&strings(&["diff", &path_text, "--bogus"])).is_err());
        assert!(
            parse_args(&strings(&["diff", &path_text, "--staged", "--unstaged"])).is_err()
        );
        assert!(parse_args(&strings(&["diff", &path_text, "--project"])).is_err());
    }

    #[test]
    fn parses_reveal_with_os_and_project() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("README.md");
        let path_text = path.to_string_lossy().into_owned();
        let project = dir.path().join("proj");
        let project_text = project.to_string_lossy().into_owned();

        let command = parse_args(&strings(&[
            "reveal",
            &path_text,
            "--os",
            "--project",
            &project_text,
            "--json",
        ]))
        .unwrap();
        match command {
            CliCommand::Reveal(args) => {
                assert_eq!(args.path, path_text);
                assert!(args.os);
                assert_eq!(args.project, Some(project_text));
                assert!(args.json);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        let default = parse_args(&strings(&["reveal", &path_text])).unwrap();
        match default {
            CliCommand::Reveal(args) => {
                assert!(!args.os);
                assert!(!args.json);
                assert_eq!(args.project, None);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        assert!(parse_args(&strings(&["reveal"])).is_err());
        assert!(parse_args(&strings(&["reveal", &path_text, "--bogus"])).is_err());
        assert!(parse_args(&strings(&["reveal", &path_text, "extra"])).is_err());
    }

    #[test]
    fn parses_context_and_ping() {
        assert_eq!(
            parse_args(&strings(&["context"])),
            Ok(CliCommand::Context(ContextArgs {
                with_text: false,
                json: false
            }))
        );
        assert_eq!(
            parse_args(&strings(&["context", "--with-text", "--json"])),
            Ok(CliCommand::Context(ContextArgs {
                with_text: true,
                json: true
            }))
        );
        assert!(parse_args(&strings(&["context", "extra"])).is_err());
        assert!(parse_args(&strings(&["context", "--bogus"])).is_err());

        assert_eq!(
            parse_args(&strings(&["ping"])),
            Ok(CliCommand::Ping(PingArgs { json: false }))
        );
        assert_eq!(
            parse_args(&strings(&["ping", "--json"])),
            Ok(CliCommand::Ping(PingArgs { json: true }))
        );
        assert!(parse_args(&strings(&["ping", "extra"])).is_err());
        assert!(parse_args(&strings(&["ping", "--bogus"])).is_err());
    }

    #[test]
    fn rejects_missing_or_unknown_commands() {
        assert!(parse_args(&[]).is_err());
        assert!(parse_args(&strings(&["frobnicate"])).is_err());
    }

    #[test]
    fn request_parts_use_expected_method_and_params() {
        let (method, params) = request_parts(&CliCommand::Ping(PingArgs { json: false })).unwrap();
        assert_eq!(method, "ping");
        assert_eq!(params, json!({}));

        let (method, params) = request_parts(&CliCommand::Context(ContextArgs {
            with_text: true,
            json: true,
        }))
        .unwrap();
        assert_eq!(method, "context");
        assert_eq!(params, json!({ "withText": true }));

        let (method, params) = request_parts(&CliCommand::Open(OpenArgs {
            path: "/tmp/a.ts".into(),
            line: Some(3),
            end_line: Some(5),
            project: None,
            json: false,
        }))
        .unwrap();
        assert_eq!(method, "open");
        assert_eq!(
            params,
            json!({ "path": "/tmp/a.ts", "line": 3, "endLine": 5 })
        );

        let (method, params) = request_parts(&CliCommand::Diff(DiffArgs {
            path: "/tmp/a.ts".into(),
            section: DiffSection::Staged,
            project: None,
            json: true,
        }))
        .unwrap();
        assert_eq!(method, "diff");
        assert_eq!(params, json!({ "path": "/tmp/a.ts", "section": "staged" }));

        let (method, params) = request_parts(&CliCommand::Reveal(RevealArgs {
            path: "/tmp/a.ts".into(),
            os: true,
            project: Some("/tmp/proj".into()),
            json: false,
        }))
        .unwrap();
        assert_eq!(method, "reveal");
        assert_eq!(
            params,
            json!({ "path": "/tmp/a.ts", "os": true, "project": "/tmp/proj" })
        );
    }
}
