import { existsSync } from "node:fs";
import { join } from "node:path";
import { rootCertificates } from "node:tls";

const systemBundles = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/ssl/cert.pem",
];

// The standalone OpenSSL build can look for roots in its build machine's
// directories. HTTP inputs also need roots when a provider redirects to HTTPS.
let bundle: string | undefined;

export async function prepareCertificates(dataPath: string) {
  bundle =
    process.env.SSL_CERT_FILE || systemBundles.find((file) => existsSync(file));

  if (bundle || process.env.SSL_CERT_DIR) return;

  // Systems such as Windows may have no OpenSSL-compatible PEM file.
  const path = join(dataPath, "probe-roots.pem");

  await Bun.write(path, rootCertificates.join("\n"));

  bundle = path;
}

export function probeEnvironment() {
  if (!bundle) return process.env;

  return { ...process.env, SSL_CERT_FILE: bundle };
}
