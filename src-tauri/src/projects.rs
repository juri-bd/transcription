use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State};
use tempfile::NamedTempFile;

const VERSION: u32 = 1;
const PROJECT_FILE: &str = "project.json";
const LAST_FILE: &str = "last-project.json";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectDocument {
    version: u32,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    media_name: Option<String>,
    updated_at: u64,
    media_size: u64,
    state: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    id: String,
    name: String,
    file_path: String,
    updated_at: u64,
    media_size: u64,
    state: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    id: String,
    name: String,
    updated_at: u64,
    media_size: u64,
    status: String,
    segment_count: usize,
    preview: String,
}

#[derive(Clone, Default)]
pub struct ProjectStore(Arc<Mutex<()>>);

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let mut temporary = NamedTempFile::new_in(path.parent().ok_or("Invalid project path.")?)
        .map_err(|error| error.to_string())?;
    serde_json::to_writer(temporary.as_file_mut(), value).map_err(|error| error.to_string())?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    temporary.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T, String> {
    let file = fs::File::open(path).map_err(|error| error.to_string())?;
    serde_json::from_reader(std::io::BufReader::new(file)).map_err(|error| error.to_string())
}

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("projects");
    fs::create_dir_all(&root).map_err(|error| error.to_string())?;
    Ok(root)
}

fn project_dir(root: &Path, id: &str) -> Result<PathBuf, String> {
    if !id.starts_with("project-")
        || id.len() <= "project-".len()
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err("Invalid project identifier.".into());
    }
    let directory = root.join(id);
    if !fs::symlink_metadata(&directory).is_ok_and(|metadata| metadata.is_dir()) {
        return Err("Project no longer exists.".into());
    }
    Ok(directory)
}

fn read_document(directory: &Path) -> Result<ProjectDocument, String> {
    let document: ProjectDocument = read_json(&directory.join(PROJECT_FILE))?;
    if document.version != VERSION || !document.state.is_object() {
        return Err("Unsupported project format.".into());
    }
    Ok(document)
}

fn managed_media(directory: &Path, name: &str) -> Result<PathBuf, String> {
    let filename = Path::new(name);
    if filename.file_name() != Some(filename.as_os_str()) || name.is_empty() {
        return Err("Invalid saved media name.".into());
    }
    let path = directory.join("media").join(filename);
    if !fs::symlink_metadata(&path).is_ok_and(|metadata| metadata.is_file()) {
        return Err("The project's media file is missing.".into());
    }
    Ok(path)
}

fn read_last(root: &Path) -> Result<Option<String>, String> {
    let path = root.join(LAST_FILE);
    match fs::File::open(path) {
        Ok(file) => serde_json::from_reader(file).map_err(|error| error.to_string()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn project_record(
    id: String,
    directory: &Path,
    document: ProjectDocument,
) -> Result<Project, String> {
    let file_path = managed_media(
        directory,
        document.media_name.as_deref().unwrap_or(&document.name),
    )?
    .to_string_lossy()
    .into_owned();
    Ok(Project {
        id,
        name: document.name,
        file_path,
        updated_at: document.updated_at,
        media_size: document.media_size,
        state: document.state,
    })
}

impl ProjectStore {
    pub(crate) fn clear_saved_projects(&self, app_data: &Path) -> Result<(), String> {
        let _lock = self.0.lock().unwrap();
        crate::uninstall::remove_managed(app_data, "projects")
    }

    fn import(&self, root: &Path, source: &Path, state: Value) -> Result<Project, String> {
        if !state.is_object() {
            return Err("Invalid project state.".into());
        }
        let name = source
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("Invalid media filename.")?
            .to_owned();
        let source = source
            .canonicalize()
            .map_err(|error| format!("Couldn't open media: {error}"))?;
        let metadata = fs::metadata(&source).map_err(|error| error.to_string())?;
        if !metadata.is_file() {
            return Err("Select an audio or video file.".into());
        }
        let _lock = self.0.lock().unwrap();
        let temporary = tempfile::Builder::new()
            .prefix("project-")
            .tempdir_in(root)
            .map_err(|error| error.to_string())?;
        let id = temporary
            .path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let media = temporary.path().join("media");
        fs::create_dir(&media).map_err(|error| error.to_string())?;
        let size = fs::copy(&source, media.join(&name))
            .map_err(|error| format!("Couldn't save a local copy of the media: {error}"))?;
        if size != metadata.len() {
            return Err("The media changed while importing. Please try again.".into());
        }
        let document = ProjectDocument {
            version: VERSION,
            media_name: Some(name.clone()),
            name,
            updated_at: now(),
            media_size: size,
            state,
        };
        write_json(&temporary.path().join(PROJECT_FILE), &document)?;
        let project = project_record(id.clone(), temporary.path(), document)?;
        write_json(&root.join(LAST_FILE), &Some(&id))?;
        let _ = temporary.keep();
        Ok(project)
    }

    fn list(&self, root: &Path) -> Result<Vec<ProjectSummary>, String> {
        let _lock = self.0.lock().unwrap();
        let mut projects = Vec::new();
        for entry in fs::read_dir(root).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            let id = entry.file_name().to_string_lossy().into_owned();
            let Ok(directory) = project_dir(root, &id) else {
                continue;
            };
            let Ok(document) = read_document(&directory) else {
                continue;
            };
            let preview = document.state["segments"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|segment| segment["text"].as_str())
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .take(3)
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(180)
                .collect();
            projects.push(ProjectSummary {
                id,
                name: document.name,
                updated_at: document.updated_at,
                media_size: document.media_size,
                status: document.state["status"]
                    .as_str()
                    .unwrap_or("ready")
                    .to_owned(),
                segment_count: document.state["segments"].as_array().map_or(0, Vec::len),
                preview,
            });
        }
        projects.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.name.cmp(&right.name))
        });
        Ok(projects)
    }

    fn load_locked(&self, root: &Path, id: &str) -> Result<Project, String> {
        let directory = project_dir(root, id)?;
        let mut document = read_document(&directory)?;
        document.updated_at = now();
        write_json(&directory.join(PROJECT_FILE), &document)?;
        let record = project_record(id.to_owned(), &directory, document)?;
        write_json(&root.join(LAST_FILE), &Some(id))?;
        Ok(record)
    }

    fn open(&self, root: &Path, id: &str) -> Result<Project, String> {
        let _lock = self.0.lock().unwrap();
        self.load_locked(root, id)
    }

    fn last(&self, root: &Path) -> Result<Option<Project>, String> {
        let _lock = self.0.lock().unwrap();
        let Some(id) = read_last(root)? else {
            return Ok(None);
        };
        if project_dir(root, &id).is_err() {
            return Ok(None);
        }
        self.load_locked(root, &id).map(Some)
    }

    fn save(&self, root: &Path, id: &str, state: Value) -> Result<(), String> {
        if !state.is_object() {
            return Err("Invalid project state.".into());
        }
        let _lock = self.0.lock().unwrap();
        let directory = project_dir(root, id)?;
        let mut document = read_document(&directory)?;
        document.state = state;
        document.updated_at = now();
        write_json(&directory.join(PROJECT_FILE), &document)
    }

    fn rename(&self, root: &Path, id: &str, name: &str) -> Result<String, String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("Enter a project name.".into());
        }
        let _lock = self.0.lock().unwrap();
        let directory = project_dir(root, id)?;
        let mut document = read_document(&directory)?;
        // Older projects used the display name to locate the imported media.
        if document.media_name.is_none() {
            document.media_name = Some(document.name.clone());
        }
        document.name = name.to_owned();
        document.updated_at = now();
        write_json(&directory.join(PROJECT_FILE), &document)?;
        Ok(document.name)
    }

    fn delete(&self, root: &Path, id: &str) -> Result<(), String> {
        let _lock = self.0.lock().unwrap();
        let directory = project_dir(root, id)?;
        // Only managed project directories may be removed; the original
        // imported file is outside this directory and is never deleted.
        read_document(&directory)?;
        let was_last = read_last(root).ok().flatten().as_deref() == Some(id);
        fs::remove_dir_all(directory)
            .map_err(|error| format!("Couldn't delete project: {error}"))?;
        if was_last {
            write_json(&root.join(LAST_FILE), &Option::<String>::None)?;
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn import_project(
    file_path: String,
    data: Value,
    app: AppHandle,
    store: State<'_, ProjectStore>,
) -> Result<Project, String> {
    let root = root(&app)?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.import(&root, Path::new(&file_path), data))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command(async)]
pub fn list_projects(
    app: AppHandle,
    store: State<'_, ProjectStore>,
) -> Result<Vec<ProjectSummary>, String> {
    store.list(&root(&app)?)
}

#[tauri::command(async)]
pub fn open_project(
    id: String,
    app: AppHandle,
    store: State<'_, ProjectStore>,
) -> Result<Project, String> {
    store.open(&root(&app)?, &id)
}

#[tauri::command(async)]
pub fn restore_project(
    app: AppHandle,
    store: State<'_, ProjectStore>,
) -> Result<Option<Project>, String> {
    store.last(&root(&app)?)
}

#[tauri::command(async)]
pub fn save_project(
    id: String,
    data: Value,
    app: AppHandle,
    store: State<'_, ProjectStore>,
) -> Result<(), String> {
    store.save(&root(&app)?, &id, data)
}

#[tauri::command(async)]
pub fn rename_project(
    id: String,
    name: String,
    app: AppHandle,
    store: State<'_, ProjectStore>,
) -> Result<String, String> {
    store.rename(&root(&app)?, &id, &name)
}

#[tauri::command(async)]
pub fn delete_project(
    id: String,
    app: AppHandle,
    store: State<'_, ProjectStore>,
) -> Result<(), String> {
    store.delete(&root(&app)?, &id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn projects_keep_media_edits_and_last_opened_project() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().join("projects");
        fs::create_dir(&root).unwrap();
        let original = folder.path().join("interview.mp4");
        fs::write(&original, b"original media bytes").unwrap();
        let store = ProjectStore::default();
        let first = store
            .import(&root, &original, json!({"status":"ready","segments":[]}))
            .unwrap();
        assert_eq!(
            fs::read(&first.file_path).unwrap(),
            fs::read(&original).unwrap()
        );
        let data = json!({"status":"completed","segments":[{"text":"Corrected caption","startMs":250,"endMs":1200,"characterStartsMs":[250,300]}],"playbackPosition":0.75});
        store.save(&root, &first.id, data.clone()).unwrap();
        let second = store
            .import(&root, &original, json!({"status":"ready","segments":[]}))
            .unwrap();
        assert_eq!(store.last(&root).unwrap().unwrap().id, second.id);
        // Simulate a project created before display names were editable.
        let document_path = project_dir(&root, &first.id).unwrap().join(PROJECT_FILE);
        let mut legacy: Value = read_json(&document_path).unwrap();
        legacy.as_object_mut().unwrap().remove("mediaName");
        write_json(&document_path, &legacy).unwrap();
        assert_eq!(
            store
                .rename(&root, &first.id, "  Interview notes  ")
                .unwrap(),
            "Interview notes"
        );
        assert!(store.rename(&root, &first.id, "  ").is_err());
        assert_eq!(store.last(&root).unwrap().unwrap().id, second.id);
        store.save(&root, &first.id, data.clone()).unwrap();
        let reopened = store.open(&root, &first.id).unwrap();
        assert_eq!(reopened.name, "Interview notes");
        assert_eq!(reopened.file_path, first.file_path);
        let files = store.list(&root).unwrap();
        let saved = files.iter().find(|project| project.id == first.id).unwrap();
        assert_eq!(saved.name, "Interview notes");
        assert_eq!(saved.preview, "Corrected caption");
        assert!(files
            .iter()
            .find(|project| project.id == second.id)
            .unwrap()
            .preview
            .is_empty());
        assert_eq!(reopened.state, data);
        assert_eq!(store.last(&root).unwrap().unwrap().id, first.id);
        assert_eq!(store.list(&root).unwrap().len(), 2);
        store.delete(&root, &first.id).unwrap();
        assert!(!Path::new(&first.file_path).exists());
        assert!(original.exists() && Path::new(&second.file_path).exists());
        assert!(store.last(&root).unwrap().is_none());
        assert!(store.save(&root, &first.id, json!({})).is_err());
        assert!(store.delete(&root, "../interview.mp4").is_err());
    }
}
