use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::OnceLock,
};

const FILES: &[(&str, &[u8])] = include!(concat!(env!("OUT_DIR"), "/cli_files.rs"));
const ENTRY: &str = "services/hivra-cli/bin/hivra.mjs";

/// Agent configs and PATH shims outlive an AppImage's temporary mount.
pub fn entry(home: &Path) -> io::Result<PathBuf> {
    static REVISION: OnceLock<String> = OnceLock::new();
    let revision = REVISION.get_or_init(|| {
        let mut hash = Sha256::new();
        for (name, bytes) in FILES {
            hash.update(name.as_bytes());
            hash.update([0]);
            hash.update((bytes.len() as u64).to_be_bytes());
            hash.update(bytes);
        }
        format!("{:x}", hash.finalize())
    });
    let packages = home.join(".hivra").join("desktop-cli");
    let target = packages.join(revision);
    let entry = target.join(ENTRY);
    if entry.is_file() {
        return Ok(entry);
    }
    fs::create_dir_all(&packages)?;
    let staging = packages.join(format!("install-{:016x}", rand::random::<u64>()));
    fs::create_dir(&staging)?;
    let result = (|| {
        for (name, bytes) in FILES {
            let path = staging.join(name);
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(path, bytes)?;
        }
        match fs::rename(&staging, &target) {
            Ok(()) => Ok(entry),
            Err(_) if entry.is_file() => Ok(entry),
            Err(err) => Err(err),
        }
    })();
    if staging.exists() {
        fs::remove_dir_all(staging)?;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn installed_bundle_starts_without_an_npm_package_or_checkout() {
        let home = std::env::temp_dir().join(format!("hivra-cli-proof-{}", rand::random::<u64>()));
        let cli = entry(&home).unwrap();
        assert_eq!(entry(&home).unwrap(), cli);
        let result = std::process::Command::new("node")
            .arg(cli)
            .arg("--version")
            .output();
        fs::remove_dir_all(home).unwrap();
        let output = result.unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(!output.stdout.is_empty());
    }
}
