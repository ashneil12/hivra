use std::{env, fs, path::Path};

fn collect_modules(root: &Path, dir: &Path, files: &mut Vec<String>) {
    println!("cargo:rerun-if-changed={}", dir.display());
    for item in fs::read_dir(dir).expect("read CLI modules") {
        let item = item.expect("read CLI module");
        let path = item.path();
        let kind = item.file_type().expect("read CLI module type");
        if kind.is_dir() {
            collect_modules(root, &path, files);
        } else if kind.is_file() && path.extension().is_some_and(|ext| ext == "mjs") {
            files.push(
                path.strip_prefix(root)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .replace('\\', "/"),
            );
        }
    }
}

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    let mut files = vec!["skills/hivra-hub/SKILL.md".to_owned()];
    for package in ["hivra-cli", "hivra-agent-link"] {
        let prefix = format!("services/{package}");
        files.push(format!("{prefix}/package.json"));
        for dir in ["src", "bin"] {
            collect_modules(&root, &root.join(&prefix).join(dir), &mut files);
        }
    }
    files.sort();
    let mut manifest = String::from("&[\n");
    for file in files {
        println!("cargo:rerun-if-changed={}", root.join(&file).display());
        manifest.push_str(&format!("({file:?}, include_bytes!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/../../../../{file}\")) as &[u8]),\n"));
    }
    manifest.push(']');
    fs::write(
        Path::new(&env::var_os("OUT_DIR").unwrap()).join("cli_files.rs"),
        manifest,
    )
    .unwrap();
    tauri_build::build()
}
