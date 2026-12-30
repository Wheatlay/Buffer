//! Settings files. Two rules, because everything a user set up lives in them: a file is replaced whole or not at all (a
//! crash or a power cut in the middle of writing must not leave half of one), and one entry nobody can read costs that entry,
//! never the rest. A file that cannot be read as it is stays next to the new one as `<name>.broken.json`.

use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use std::path::Path;

/// The settings in `path`; a missing file gives the defaults.
pub fn load<T: Default + Serialize + DeserializeOwned>(path: &Path) -> T {
    let Ok(bytes) = std::fs::read(path) else { return T::default() };
    if let Ok(t) = serde_json::from_slice(&bytes) {
        return t;
    }
    keep_broken(path);
    serde_json::from_slice(&bytes).map(lenient).unwrap_or_default()
}

/// What can be read of `v`, entry by entry; the defaults for the rest.
pub fn lenient<T: Default + Serialize + DeserializeOwned>(v: Value) -> T {
    let mut good = serde_json::to_value(T::default()).unwrap_or_default();
    if let (Value::Object(all), true) = (v, good.is_object()) {
        for (k, x) in all {
            let mut with = good.clone();
            with[&k] = x;
            if serde_json::from_value::<T>(with.clone()).is_ok() {
                good = with;
            }
        }
    }
    serde_json::from_value(good).unwrap_or_default()
}

/// The next save would write over what could not be read: a copy stays.
pub fn keep_broken(path: &Path) {
    let _ = std::fs::copy(path, path.with_extension("broken.json"));
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    // the app and the recorder may write the same file at once: each has its own temporary one
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path).inspect_err(|_| drop(std::fs::remove_file(&tmp)))
}

pub fn save<T: Serialize>(path: &Path, t: &T) -> Result<(), String> {
    write_atomic(path, &serde_json::to_vec_pretty(t).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[derive(serde::Serialize, serde::Deserialize, Default, PartialEq, Debug)]
    #[serde(default)]
    struct S {
        speed: u32,
        name: String,
        curves: BTreeMap<String, u32>,
    }

    #[test]
    fn one_bad_entry_does_not_cost_the_rest() {
        let dir = std::env::temp_dir().join(format!("buffer-store-{}", std::process::id()));
        let f = dir.join("s.json");
        assert_eq!(load::<S>(&f), S::default());
        write_atomic(&f, br#"{"speed":"fast","name":"Mine","curves":{"a":1},"later":true}"#).unwrap();
        let s: S = load(&f);
        assert_eq!((s.speed, s.name.as_str(), s.curves["a"]), (0, "Mine", 1));
        assert!(std::fs::read_to_string(dir.join("s.broken.json")).unwrap().contains("fast"));
        save(&f, &s).unwrap();
        assert_eq!(load::<S>(&f), s);
        // cut off in the middle
        write_atomic(&f, br#"{"speed":3,"na"#).unwrap();
        assert_eq!(load::<S>(&f), S::default());
        assert!(std::fs::read_to_string(dir.join("s.broken.json")).unwrap().ends_with("na"));
        assert!(!std::fs::read_dir(&dir).unwrap().any(|e| e.unwrap().path().extension().is_some_and(|x| x == "tmp")));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
