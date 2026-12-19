//! Outil du mainteneur : crée la clé et signe une mise à jour de NOD.
//!   sign-update keygen <clé.pk8>          affiche la clé publique
//!   sign-update sign <clé.pk8> <version> <NOD.exe> <nod-update.json> [notes]
use anyhow::{anyhow, ensure, Result};
use opendm_core::{postprocess::compute_sha256, updates};
use ring::signature::{Ed25519KeyPair, KeyPair};
use std::path::Path;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        ["keygen", path] => {
            ensure!(!Path::new(path).exists(), "Cette clé existe déjà");
            let key = Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new())
                .map_err(|_| anyhow!("Création impossible"))?;
            std::fs::write(path, key.as_ref())?;
            let pair = Ed25519KeyPair::from_pkcs8(key.as_ref()).map_err(|_| anyhow!("Clé invalide"))?;
            println!("{}", hex(pair.public_key().as_ref()));
        }
        ["sign", key, version, exe, out, rest @ ..] => {
            let pair = Ed25519KeyPair::from_pkcs8(&std::fs::read(key)?).map_err(|_| anyhow!("Clé invalide"))?;
            let sha256 = tokio::runtime::Runtime::new()?.block_on(compute_sha256(Path::new(exe)))?;
            let signature = hex(pair.sign(updates::signed_text(version, &sha256).as_bytes()).as_ref());
            let release = updates::AppRelease {
                version: version.to_string(),
                sha256,
                signature,
                notes: rest.join(" "),
            };
            std::fs::write(out, serde_json::to_string_pretty(&release)?)?;
            println!("{version} signée");
        }
        _ => return Err(anyhow!("Usage : keygen <clé> | sign <clé> <version> <NOD.exe> <json> [notes]")),
    }
    Ok(())
}
