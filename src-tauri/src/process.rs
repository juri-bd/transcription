use std::{
    collections::VecDeque,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc, Mutex, OnceLock},
    thread,
    time::Duration,
};

#[derive(Default, Clone)]
pub struct ProcessingState(Arc<Mutex<Job>>);

#[derive(Default)]
struct Job {
    active: bool,
    cancelled: bool,
    child: Option<Child>,
}

impl ProcessingState {
    pub fn start(&self) -> Result<(), String> {
        let mut job = self.0.lock().unwrap();
        if job.active {
            return Err("Another media operation is already running.".into());
        }
        job.active = true;
        job.cancelled = false;
        Ok(())
    }

    pub fn finish(&self) -> bool {
        let mut job = self.0.lock().unwrap();
        job.active = false;
        job.cancelled
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.lock().unwrap().cancelled
    }

    pub fn cancel(&self) -> Result<(), String> {
        let mut job = self.0.lock().unwrap();
        if job.active {
            if let Some(child) = job.child.as_mut() {
                if let Err(error) = child.kill() {
                    if child.try_wait().ok().flatten().is_none() {
                        return Err(format!("Couldn't cancel operation: {error}"));
                    }
                }
            }
            job.cancelled = true;
        }
        Ok(())
    }
}

static RUNTIME_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn set_runtime_dir(path: PathBuf) {
    let _ = RUNTIME_DIR.set(path);
}

pub fn runtime_dir() -> PathBuf {
    if let Some(path) = RUNTIME_DIR.get() {
        return path.clone();
    }
    #[cfg(any(debug_assertions, test))]
    return Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    #[cfg(not(any(debug_assertions, test)))]
    panic!("Application runtime directory has not been initialized");
}

pub fn command(name: &str) -> Command {
    // Tauri launched from a terminal inherits PATH. Homebrew is also supported
    // when the app is launched directly on macOS.
    let mut program = PathBuf::from(name);
    #[cfg(target_os = "macos")]
    for directory in [
        "/opt/homebrew/opt/ffmpeg-full/bin",
        "/usr/local/opt/ffmpeg-full/bin",
        "/opt/homebrew/bin",
        "/usr/local/bin",
    ] {
        let candidate = Path::new(directory).join(name);
        if candidate.is_file() {
            program = candidate;
            break;
        }
    }
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    command.stdin(Stdio::null());
    command
}

pub fn run_process(
    mut command: Command,
    name: &str,
    state: &ProcessingState,
    mut on_line: impl FnMut(bool, &str),
) -> Result<(), String> {
    let (stdout, stderr) = {
        let mut job = state.0.lock().unwrap();
        if job.cancelled {
            return Ok(());
        }
        let mut child = command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| format!("Couldn't start {name}: {error}"))?;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        job.child = Some(child);
        (stdout, stderr)
    };

    let (sender, receiver) = mpsc::channel();
    read_lines(stdout, false, sender.clone());
    read_lines(stderr, true, sender);
    let mut errors = VecDeque::with_capacity(8);
    for (is_stderr, line) in receiver {
        if is_stderr && !line.trim().is_empty() {
            if errors.len() == 8 {
                errors.pop_front();
            }
            errors.push_back(line.clone());
        }
        on_line(is_stderr, &line);
    }

    let status = loop {
        let mut job = state.0.lock().unwrap();
        let child = job.child.as_mut().unwrap();
        match child.try_wait() {
            Ok(Some(status)) => {
                job.child = None;
                break status;
            }
            Ok(None) => {
                drop(job);
                thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                job.child = None;
                return Err(format!("Couldn't wait for {name}: {error}"));
            }
        }
    };

    if status.success() || state.0.lock().unwrap().cancelled {
        Ok(())
    } else {
        let details = errors.into_iter().collect::<Vec<_>>().join("\n");
        Err(format!("{name} failed ({status}).\n{details}"))
    }
}

fn read_lines(
    pipe: impl Read + Send + 'static,
    is_stderr: bool,
    sender: mpsc::Sender<(bool, String)>,
) {
    thread::spawn(move || {
        let mut reader = BufReader::new(pipe);
        let mut bytes = Vec::new();
        while reader.read_until(b'\n', &mut bytes).unwrap_or(0) > 0 {
            let line = String::from_utf8_lossy(&bytes).into_owned();
            if sender.send((is_stderr, line)).is_err() {
                break;
            }
            bytes.clear();
        }
    });
}
